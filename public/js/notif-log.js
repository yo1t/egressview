// ─── Notification Log View ────────────────────────────────────────────────────
import { t, tVars, currentLang } from './i18n.js?v=__ASSET_VERSION__';
import { threatTagText } from './threat-tag.js?v=__ASSET_VERSION__';
import { _BASE } from './utils.js?v=__ASSET_VERSION__';
import { selectedMac, selectedIp, updateSideHighlight, clearSelection } from './graph.js?v=__ASSET_VERSION__';
import { apiFetch } from './auth-socket.js?v=__ASSET_VERSION__';
import { appendDisplayScope } from './display-scope.js?v=__ASSET_VERSION__';
import { nlMode } from './view-tabs.js?v=__ASSET_VERSION__';
import { loadNotifMutes, muteButton } from './notif-mutes.js?v=__ASSET_VERSION__';
import { loadHubAccess } from './hub-access.js?v=__ASSET_VERSION__';
import { loadVulnWatchStatus, openingText } from './vuln-watch-status.js?v=__ASSET_VERSION__';

var nlAllRows = [];
var nlSortState = { col: 'detectedAt', dir: 'desc' };
var nlFilters = {}; // col → { mode, value }
var nlActiveFilterCol = null;


// Slack heard of this device and program before (src/cloud-metadata.js).
function nlAlreadyTold(row) {
  if (row.type !== 'cloud_metadata' || row.slackSent) return false;
  try { return JSON.parse(row.threatTag || 'null')?.repeat === true; } catch { return false; }
}

// 2: kept back by a mute (notif-mutes.js).
function nlSlackLabel(row) {
  if (row.slackSent === 2) return t('notif-log.slack.held');
  if (nlAlreadyTold(row)) return t('notif-log.slack.repeat');
  return row.slackSent ? t('notif-log.slack.sent') : t('notif-log.slack.none');
}

// Which of the three kinds of sign-in a row is about (notifier.js).
function nlSignInReason(row) {
  let reason;
  try { reason = JSON.parse(row?.threatTag || '')?.reason; } catch { reason = null; }
  return ['password', 'failures', 'newPlace'].includes(reason) ? reason : 'newPlace';
}

function nlRouterRestored(row) {
  try { return JSON.parse(row?.threatTag || '')?.state === 'restored'; } catch { return false; }
}

function nlRegionName(code) {
  try { return new Intl.DisplayNames([currentLang === 'ja' ? 'ja' : 'en'], { type: 'region' }).of(code); } catch { return code; }
}

function nlTypeLabel(type, row) {
  if (type === 'hub_sign_in') return t(`notif-log.type.hub_sign_in.${nlSignInReason(row)}`);
  if (type === 'router_login') return t(nlRouterRestored(row) ? 'notif-log.type.router_login.restored' : 'notif-log.type.router_login');
  if (type === 'threat') return t('notif-log.type.threat');
  if (type === 'lan_scan') return t('notif-log.type.lan_scan');
  if (type === 'agent_silent') return t('notif-log.type.agent_silent');
  if (type === 'kev_match') return t('notif-log.type.kev_match');
  if (type === 'router_firmware') return t('notif-log.type.router_firmware');
  if (type === 'outbound_change') return t('notif-log.type.outbound_change');
  if (type === 'cloud_metadata') return t('notif-log.type.cloud_metadata');
  if (type === 'decoy_port') return t('notif-log.type.decoy_port');
  if (type === 'router_exposure') return t('notif-log.type.router_exposure');
  if (type === 'relay_service') return t('notif-log.type.relay_service');
  return t('notif-log.type.new_device');
}

// A LAN-scan row keeps its details as JSON in threatTag (notifier.js); the
// words are put together here, in the reader's language.
function nlLanScan(row) {
  let detail;
  try { detail = JSON.parse(row.threatTag || ''); } catch { detail = null; }
  if (!detail || typeof detail !== 'object') {
    return { summary: row.threatTag || '—', sample: '', advice: t('notif-log.lanScan.advice'), probed: false };
  }
  const vars = {
    program: row.threatSource || '?',
    minutes: Math.max(1, Math.round((Number(detail.windowMs) || 120000) / 60000)),
    n: detail.kind === 'sweep' || detail.kind === 'admin-fanout' ? detail.addresses : detail.ports,
    ports: Array.isArray(detail.adminPorts) ? detail.adminPorts.join(', ') : '',
    target: detail.target || '',
    source: row.src || '?',
    host: detail.host || row.dstHost || row.dst || '?',
    protocol: String(detail.protocol || 'tcp').toUpperCase(),
  };
  const key = detail.kind === 'probed' ? 'notif-log.lanScan.probed'
    : detail.kind === 'port-probe' ? 'notif-log.lanScan.probe'
    : detail.kind === 'admin-fanout' ? 'notif-log.lanScan.fanout' : 'notif-log.lanScan.sweep';
  return {
    summary: tVars(key, vars),
    sample: Array.isArray(detail.sample) ? detail.sample.join(', ') : '',
    advice: t(detail.kind === 'probed' ? 'notif-log.lanScan.probedAdvice'
      : detail.kind === 'admin-fanout' ? 'notif-log.lanScan.fanoutAdvice' : 'notif-log.lanScan.advice'),
    probed: detail.kind === 'probed',
  };
}

// A quiet-Agent row, likewise JSON in threatTag (notifier.js).
function nlAgentSilent(row) {
  let detail;
  try { detail = JSON.parse(row.threatTag || ''); } catch { detail = null; }
  if (!detail || typeof detail !== 'object') {
    return { summary: row.threatTag || '—', last: '', advice: t('notif-log.agentSilent.advice') };
  }
  const last = Number(detail.lastDeliveredAt);
  return {
    summary: tVars('notif-log.agentSilent.summary', {
      host: detail.host || row.srcDnsName || row.src || '?',
      minutes: detail.minutes ?? '?',
      n: detail.routerConnections ?? '?',
    }),
    last: Number.isFinite(last) ? new Date(last).toLocaleString(currentLang === 'ja' ? 'ja-JP' : 'en-US') : '',
    advice: t('notif-log.agentSilent.advice'),
  };
}

// The vulnerability-surge rows (P3-201..P3-203) and relay services (P3-206), JSON in threatTag
// (notifier.js). Each returns a one-line summary, the detail rows and what to
// check; the wording never claims more than is known.
const VULN_TYPES = new Set(['kev_match', 'router_firmware', 'outbound_change', 'relay_service', 'router_exposure', 'decoy_port', 'cloud_metadata', 'hub_sign_in', 'router_login']);

// Until December 2026 a URLhaus listing made the Hub log these as malware
// distribution. The rows stay as they are in the database; say what they were.
const METADATA_ADDRESSES = new Set(['169.254.169.254', '169.254.170.2', '169.254.170.23', 'fd00:ec2::254', 'fd00:ec2::23']);

function nlRelabel(row) {
  if (row.type !== 'threat' || !METADATA_ADDRESSES.has(row.dst)) return row;
  return { ...row, relabelled: true, type: 'cloud_metadata', threatSource: null, threatTag: JSON.stringify({ kind: 'cloud-metadata' }) };
}

function nlVuln(row) {
  let d;
  try { d = JSON.parse(row.threatTag || ''); } catch { d = null; }
  if (!d || typeof d !== 'object') return { summary: row.threatTag || '—', rows: [], advice: '' };
  if (d.kind === 'kev') {
    const devices = Array.isArray(d.devices) ? d.devices.map(x => x.label && x.label !== x.ip ? `${x.label} (${x.ip})` : x.ip) : [];
    const more = Number(d.moreDevices) || 0;
    return {
      summary: tVars('notif-log.kev.summary', { cve: d.cve || '?', vendor: d.vendor || '?', product: d.product || '' }),
      rows: [
        [t('notif-log.kev.name'), d.name],
        [t('notif-log.kev.dateAdded'), d.dateAdded],
        [t('notif-log.kev.devices'), devices.join(', ') + (more ? tVars('notif-log.kev.more', { n: more }) : '')],
        [t('notif-log.kev.ransomware'), String(d.ransomware || '').toLowerCase() === 'known' ? t('notif-log.kev.ransomwareKnown') : ''],
        [t('notif-log.kev.requiredAction'), d.requiredAction],
      ],
      advice: t('notif-log.kev.advice'),
    };
  }
  if (d.kind === 'router-firmware' && d.vendor === 'cisco') {
    const condition = ['snmp', 'getvpn', 'webui'].includes(d.condition) ? d.condition : 'other';
    return {
      summary: tVars('notif-log.firmware.ciscoSummary', { model: d.model || 'Cisco', version: d.version || '?', cve: d.advisory || '?' }),
      rows: [
        [t('notif-log.kev.name'), d.name],
        [t('notif-log.firmware.condition'), t(`vulnWatch.condition.${condition}`)],
        [t('notif-log.firmware.fixedIn'), d.fixedIn],
        [t('notif-log.firmware.url'), d.url],
      ],
      advice: t('notif-log.firmware.ciscoAdvice'),
    };
  }
  if (d.kind === 'router-firmware') {
    return {
      summary: tVars('notif-log.firmware.summary', { model: d.model || '?', version: d.version || '?', advisory: d.advisory || '?' }),
      rows: [
        ['CVE', Array.isArray(d.cve) ? d.cve.join(', ') : ''],
        [t('notif-log.firmware.fixedIn'), d.fixedIn ? `Rev.${d.fixedIn}` : ''],
        [t('notif-log.firmware.url'), d.url],
      ],
      advice: t('notif-log.firmware.advice'),
    };
  }
  if (d.kind === 'router-kev') {
    return {
      summary: tVars('notif-log.firmware.kevSummary', { cve: d.cve || '?', train: d.train || '?', version: d.version || '?' }),
      rows: [
        [t('notif-log.kev.name'), d.name],
        [t('notif-log.kev.dateAdded'), d.dateAdded],
        [t('notif-log.firmware.checker'), d.url],
      ],
      advice: t('notif-log.firmware.kevAdvice'),
    };
  }
  if (d.kind === 'outbound-change') {
    const parts = [];
    if (Array.isArray(d.countries) && d.countries.length) parts.push(tVars('notif-log.outbound.countries', { list: d.countries.join(', ') }));
    if (Array.isArray(d.ports) && d.ports.length) parts.push(tVars('notif-log.outbound.ports', { list: d.ports.join(', ') }));
    if (d.burst) parts.push(tVars('notif-log.outbound.burst', { n: d.newDestinations ?? '?' }));
    const sample = Array.isArray(d.sample)
      ? d.sample.map(x => `${x.host || x.dst}:${x.dport}${x.country ? ` (${x.country})` : ''}`).join(', ') : '';
    return {
      summary: parts.join(' / ') || '—',
      rows: [
        [t('notif-log.outbound.baseline'), d.baselineDestinations == null ? '' : tVars('notif-log.outbound.baselineValue', { n: d.baselineDestinations })],
        [t('notif-log.detail.lanScan.sample'), sample],
      ],
      advice: t('notif-log.outbound.advice'),
    };
  }
  if (d.kind === 'cloud-metadata') {
    const program = row.threatSource || t('notif-log.metadata.noProgram');
    return {
      summary: tVars('notif-log.metadata.summary', { program }),
      rows: [[t('notif-log.detail.lanScan.program'), program]],
      advice: t('notif-log.metadata.advice'),
    };
  }
  if (d.kind === 'router-login') {
    const time = value => Number.isFinite(value) ? new Date(value).toLocaleString(currentLang === 'ja' ? 'ja-JP' : 'en-US') : '';
    const restored = d.state === 'restored';
    return {
      summary: t(restored ? 'notif-log.routerLogin.restored' : 'notif-log.routerLogin.lost'),
      rows: [[t('notif-log.routerLogin.since'), time(d.since)], [t('notif-log.routerLogin.until'), restored ? time(d.at) : '']],
      advice: restored ? '' : t(d.gaveUp ? 'notif-log.routerLogin.refusedAdvice' : 'notif-log.routerLogin.retryingAdvice'),
    };
  }
  if (d.kind === 'hub-sign-in') {
    const reason = nlSignInReason(row);
    const place = d.network ? [d.network] : [row.country && nlRegionName(row.country), row.org];
    return {
      summary: tVars(`notif-log.signIn.${reason}`, { n: d.failures ?? '?' }),
      rows: [[t('notif-log.signIn.from'), d.proxyUnknown ? t('access.proxy') : place.filter(Boolean).join(' / ')]],
      advice: t(d.method === 'oidc' ? 'notif-log.signIn.oidcAdvice'
        : reason === 'password' ? 'notif-log.signIn.passwordAdvice' : 'notif-log.signIn.advice'),
    };
  }
  if (d.kind === 'decoy-port') {
    return {
      summary: tVars('notif-log.decoy.summary', {
        source: row.src || '?', host: d.host || row.dst || '?', ports: Array.isArray(d.ports) ? d.ports.join(', ') : '?',
      }),
      rows: [],
      advice: t('notif-log.decoy.advice'),
    };
  }
  if (d.kind === 'router-exposure') {
    return {
      summary: openingText(d.opening || {}),
      rows: [],
      advice: [t('notif-log.exposure.advice'), d.behindNat ? t('exposure.behindNat') : ''].filter(Boolean).join(' '),
    };
  }
  if (d.kind === 'relay-service') {
    return {
      summary: tVars(d.category === 'tunnel' ? 'notif-log.relay.tunnel' : 'notif-log.relay.callback', { service: d.service || '?' }),
      rows: [[t('notif-log.detail.lanScan.program'), row.threatSource || t('notif-log.relay.noProgram')]],
      advice: t('notif-log.relay.advice'),
    };
  }
  return { summary: row.threatTag || '—', rows: [], advice: '' };
}

function nlTextElement(tagName, text, { className = '', id = '' } = {}) {
  const el = document.createElement(tagName);
  if (className) el.className = className;
  if (id) el.id = id;
  el.textContent = text == null ? '' : String(text);
  return el;
}

function nlAppendCell(row, text, className = '') {
  const cell = nlTextElement('td', text, { className });
  row.appendChild(cell);
  return cell;
}

function nlMessageRow(message, className) {
  const row = document.createElement('tr');
  const cell = nlAppendCell(row, message, className);
  cell.colSpan = 7;
  return row;
}

// ─── Data helpers ─────────────────────────────────────────────────────────────

function nlCellValue(row, col) {
  switch (col) {
    case 'type':       return row.type || '';
    case 'detectedAt': return String(row.detectedAt || 0);
    case 'src': {
      const name = row.srcMdnsName || row.srcDnsName || row.src || '';
      return name.replace(/\.local$/, '');
    }
    case 'dst':       return row.dstHost && row.dstHost !== row.dst ? row.dstHost : (row.dst || '');
    case 'threatTag': return threatTagText(row.threatTag) || '';
    case 'org':       return row.org || '';
    case 'slackSent': return String(row.slackSent || 0);
    default: return '';
  }
}

function nlMatchFilter(value, filter) {
  if (!filter || !filter.value) return true;
  const v = value.toLowerCase();
  const f = filter.value.toLowerCase();
  switch (filter.mode) {
    case 'contains':   return v.includes(f);
    case 'startsWith': return v.startsWith(f);
    case 'endsWith':   return v.endsWith(f);
    case 'regex':
      try { return new RegExp(filter.value, 'i').test(value); } catch { return true; }
    default: return true;
  }
}

function nlFilteredRows() {
  let rows = nlAllRows;
  // Node selection filter (mirrors log.js device filter logic)
  if (selectedMac || selectedIp) {
    rows = rows.filter(r =>
      (selectedMac && r.srcMac === selectedMac) ||
      (selectedIp  && r.src   === selectedIp)
    );
  }
  for (const [col, filter] of Object.entries(nlFilters)) {
    if (!filter || !filter.value) continue;
    rows = rows.filter(r => nlMatchFilter(nlCellValue(r, col), filter));
  }
  const { col, dir } = nlSortState;
  rows = [...rows].sort((a, b) => {
    const av = nlCellValue(a, col);
    const bv = nlCellValue(b, col);
    const cmp = col === 'detectedAt' || col === 'slackSent'
      ? Number(av) - Number(bv)
      : av.localeCompare(bv, undefined, { sensitivity: 'base' });
    return dir === 'asc' ? cmp : -cmp;
  });
  return rows;
}

// ─── Render ───────────────────────────────────────────────────────────────────

function nlRender() {
  if (!nlMode) return;
  const tbody  = document.getElementById('notif-log-tbody');
  const countEl = document.getElementById('notif-log-count');
  if (!tbody) return;

  // Node filter badge
  const filterBadge = document.getElementById('notif-log-device-filter');
  if (filterBadge) {
    if (selectedMac || selectedIp) {
      const label = selectedIp || selectedMac;
      filterBadge.classList.add('is-visible');
      const clearFilter = nlTextElement('span', tVars('log.deviceFilter.only', { value: label }), {
        className: 'log-device-filter-chip',
        id: 'nl-device-filter-clear',
      });
      clearFilter.title = t('log.deviceFilter.clear');
      clearFilter.addEventListener('click', () => {
        clearSelection();
        updateSideHighlight();
        nlRender();
      });
      filterBadge.replaceChildren(clearFilter);
    } else {
      filterBadge.classList.remove('is-visible');
    }
  }

  const rows = nlFilteredRows();
  countEl.textContent = tVars('notif-log.count', { n: rows.length });

  if (rows.length === 0) {
    tbody.replaceChildren(nlMessageRow(t('notif-log.empty'), 'notif-log-empty-cell'));
    nlUpdateSortIcons();
    return;
  }

  const frag = document.createDocumentFragment();
  for (const row of rows) {
    const tr = document.createElement('tr');
    tr.className = 'notif-log-clickable-row';
    tr.addEventListener('click', () => nlShowDetail(row));

    const typeCell = document.createElement('td');
    typeCell.appendChild(nlTextElement(
      'span',
      nlTypeLabel(row.type, row),
      { className: row.type === 'device' || row.type === 'new_device' ? 'notif-log-type-device' : 'notif-log-type-threat' }
    ));
    const narrowMute = muteButton(row, 'narrow');
    if (narrowMute) typeCell.appendChild(narrowMute);
    tr.appendChild(typeCell);

    const timeStr = row.detectedAt
      ? new Date(row.detectedAt).toLocaleString(currentLang === 'ja' ? 'ja-JP' : 'en-US')
      : '—';

    const srcName = (row.srcMdnsName || row.srcDnsName || row.src || '—').replace(/\.local$/, '');

    const dstHost = row.dstHost && row.dstHost !== row.dst ? row.dstHost : (row.dst || '—');

    nlAppendCell(tr, timeStr, 'notif-log-time-cell');
    const srcCell = nlAppendCell(tr, srcName);
    if (row.srcVendor) {
      srcCell.appendChild(document.createElement('br'));
      srcCell.appendChild(nlTextElement('span', row.srcVendor, { className: 'notif-log-subtext' }));
    }
    const dstCell = nlAppendCell(tr, dstHost);
    if (row.dport) {
      dstCell.appendChild(document.createElement('br'));
      dstCell.appendChild(nlTextElement('span', `${row.dport}/${row.proto || ''}`, { className: 'notif-log-subtext' }));
    }
    const lanScan = row.type === 'lan_scan' ? nlLanScan(row) : null;
    const agentSilent = row.type === 'agent_silent' ? nlAgentSilent(row) : null;
    const vuln = VULN_TYPES.has(row.type) ? nlVuln(row) : null;
    const threatText = lanScan ? lanScan.summary
      : agentSilent ? agentSilent.summary
      : vuln ? vuln.summary : (threatTagText(row.threatTag) || row.threatSource || '—');
    nlAppendCell(tr, threatText, lanScan || agentSilent || vuln || row.threatTag ? 'notif-log-threat-text' : 'notif-log-subtle-text');
    nlAppendCell(tr, row.org || '—', 'notif-log-org-cell');
    const slackCell = nlAppendCell(tr, nlSlackLabel(row), row.slackSent === 2 || nlAlreadyTold(row) ? 'notif-log-slack-held'
      : row.slackSent ? 'notif-log-slack-sent' : 'notif-log-slack-cell');
    const wideMute = muteButton(row, 'wide');
    if (wideMute) slackCell.append(document.createElement('br'), wideMute);
    frag.appendChild(tr);
  }
  tbody.replaceChildren(frag);
  nlUpdateSortIcons();
}

function nlUpdateSortIcons() {
  const table = document.getElementById('notif-log-table');
  if (!table) return;
  table.querySelectorAll('th[data-col]').forEach(th => {
    const icon = th.querySelector('.log-sort-icon');
    if (!icon) return;
    if (th.dataset.col === nlSortState.col) {
      icon.textContent = nlSortState.dir === 'asc' ? '↑' : '↓';
      icon.classList.add('active');
    } else {
      icon.textContent = '⇅';
      icon.classList.remove('active');
    }
  });
  // highlight active filter icons
  table.querySelectorAll('.log-search-icon[data-table="notif"]').forEach(ic => {
    const col = ic.dataset.col;
    ic.classList.toggle('active', Boolean(nlFilters[col]?.value));
  });
}

// ─── Detail popup ─────────────────────────────────────────────────────────────

function nlShowDetail(row) {
  const overlay = document.getElementById('notif-log-detail-overlay');
  const body    = document.getElementById('notif-log-detail-body');
  if (!overlay || !body) return;

  const timeStr = row.detectedAt
    ? new Date(row.detectedAt).toLocaleString(currentLang === 'ja' ? 'ja-JP' : 'en-US')
    : '—';
  const srcName = (row.srcMdnsName || row.srcDnsName || row.src || '—').replace(/\.local$/, '');
  const dstHost = row.dstHost && row.dstHost !== row.dst ? row.dstHost : (row.dst || '—');

  function appendDetailRow(table, label, value) {
    if (!value) return;
    const detailRow = document.createElement('tr');
    detailRow.appendChild(nlTextElement('th', label));
    detailRow.appendChild(nlTextElement('td', value));
    table.appendChild(detailRow);
  }
  function appendDetailSection(table, title) {
    const sectionRow = document.createElement('tr');
    const sectionCell = nlTextElement('td', title, { className: 'section-title' });
    sectionCell.colSpan = 2;
    sectionRow.appendChild(sectionCell);
    table.appendChild(sectionRow);
  }

  const table = document.createElement('table');
  appendDetailRow(table, t('notif-log.detail.type'), nlTypeLabel(row.type, row));
  appendDetailRow(table, t('notif-log.detail.time'), timeStr);
  appendDetailRow(table, t('notif-log.detail.slack'), nlSlackLabel(row));
  appendDetailSection(table, t('notif-log.detail.sec.src'));
  appendDetailRow(table, 'IP', row.src);
  appendDetailRow(table, t('notif-log.detail.srcName'), srcName !== row.src ? srcName : '');
  appendDetailRow(table, t('notif-log.detail.srcVendor'), row.srcVendor);
  appendDetailRow(table, 'MAC', row.srcMac);
  if (row.dst) {
    appendDetailSection(table, t('notif-log.detail.sec.dst'));
    appendDetailRow(table, 'IP', row.dst);
    appendDetailRow(table, t('notif-log.detail.dstHost'), dstHost !== row.dst ? dstHost : '');
    appendDetailRow(table, t('notif-log.detail.port'), row.dport ? `${row.dport} / ${row.proto || ''}` : '');
    appendDetailRow(table, t('notif-log.detail.country'), row.country);
    appendDetailRow(table, t('notif-log.detail.city'), row.city);
    appendDetailRow(table, t('notif-log.detail.org'), row.org);
  }
  const lanScan = row.type === 'lan_scan' ? nlLanScan(row) : null;
  const agentSilent = row.type === 'agent_silent' ? nlAgentSilent(row) : null;
  const vuln = VULN_TYPES.has(row.type) ? nlVuln(row) : null;
  if (vuln) {
    appendDetailSection(table, nlTypeLabel(row.type, row));
    appendDetailRow(table, t('notif-log.detail.lanScan.what'), vuln.summary);
    for (const [label, value] of vuln.rows) appendDetailRow(table, label, value);
    appendDetailRow(table, t('notif-log.detail.lanScan.advice'), vuln.advice);
  } else if (agentSilent) {
    appendDetailSection(table, t('notif-log.detail.sec.agentSilent'));
    appendDetailRow(table, t('notif-log.detail.lanScan.what'), agentSilent.summary);
    appendDetailRow(table, t('notif-log.detail.agentSilent.last'), agentSilent.last);
    appendDetailRow(table, t('notif-log.detail.lanScan.advice'), agentSilent.advice);
  } else if (lanScan) {
    appendDetailSection(table, t('notif-log.detail.sec.lanScan'));
    if (!lanScan.probed) appendDetailRow(table, t('notif-log.detail.lanScan.program'), row.threatSource);
    appendDetailRow(table, t('notif-log.detail.lanScan.what'), lanScan.summary);
    appendDetailRow(table, t('notif-log.detail.lanScan.sample'), lanScan.sample);
    appendDetailRow(table, t('notif-log.detail.lanScan.advice'), lanScan.advice);
  } else if (row.threatTag || row.threatSource) {
    appendDetailSection(table, t('notif-log.detail.sec.threat'));
    appendDetailRow(table, t('notif-log.detail.threatSource'), row.threatSource);
    appendDetailRow(table, t('notif-log.detail.threatTag'), threatTagText(row.threatTag));
  }
  body.replaceChildren(table);

  overlay.classList.remove('hidden');
}

function nlCloseDetail() {
  document.getElementById('notif-log-detail-overlay')?.classList.add('hidden');
}

function nlInitDetailPopup() {
  const overlay = document.getElementById('notif-log-detail-overlay');
  const closeBtn = document.getElementById('notif-log-detail-close');
  if (!overlay) return;

  closeBtn?.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    nlCloseDetail();
  });

  overlay.addEventListener('click', e => {
    if (e.target === overlay) nlCloseDetail();
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') nlCloseDetail();
  });
}

// ─── Sort ─────────────────────────────────────────────────────────────────────

function nlInitSort() {
  const table = document.getElementById('notif-log-table');
  if (!table) return;
  table.querySelectorAll('th[data-col]').forEach(th => {
    th.addEventListener('click', e => {
      if (e.target.classList.contains('log-search-icon')) return;
      const col = th.dataset.col;
      if (nlSortState.col === col) {
        nlSortState.dir = nlSortState.dir === 'asc' ? 'desc' : 'asc';
      } else {
        nlSortState.col = col;
        nlSortState.dir = col === 'detectedAt' ? 'desc' : 'asc';
      }
      nlRender();
    });
  });
}

// ─── Filter popup ─────────────────────────────────────────────────────────────

function nlInitFilterPopup() {
  const table   = document.getElementById('notif-log-table');
  const popup   = document.getElementById('notif-log-search-popup');
  const modeEl  = document.getElementById('notif-log-search-mode');
  const inputEl = document.getElementById('notif-log-search-input');
  if (!table || !popup) return;

  table.querySelectorAll('.log-search-icon[data-table="notif"]').forEach(icon => {
    icon.addEventListener('click', e => {
      e.stopPropagation();
      const col = icon.dataset.col;
      nlActiveFilterCol = col;
      const existing = nlFilters[col];
      modeEl.value  = existing?.mode  || 'contains';
      inputEl.value = existing?.value || '';
      // position near icon
      const rect = icon.getBoundingClientRect();
      popup.style.top  = (rect.bottom + 4 + window.scrollY) + 'px';
      popup.style.left = Math.min(rect.left, window.innerWidth - 240) + 'px';
      popup.classList.remove('hidden');
      inputEl.focus();
    });
  });

  function applyFilter() {
    if (!nlActiveFilterCol) return;
    const val = inputEl.value.trim();
    if (val) {
      nlFilters[nlActiveFilterCol] = { mode: modeEl.value, value: val };
    } else {
      delete nlFilters[nlActiveFilterCol];
    }
    nlRender();
    popup.classList.add('hidden');
  }

  document.getElementById('notif-log-search-apply').addEventListener('click', applyFilter);
  inputEl.addEventListener('keydown', e => { if (e.key === 'Enter') applyFilter(); });

  document.getElementById('notif-log-search-clear').addEventListener('click', () => {
    if (nlActiveFilterCol) delete nlFilters[nlActiveFilterCol];
    inputEl.value = '';
    nlRender();
    popup.classList.add('hidden');
  });

  document.getElementById('notif-log-search-close').addEventListener('click', () => {
    popup.classList.add('hidden');
  });

  document.addEventListener('click', e => {
    if (!popup.classList.contains('hidden') &&
        !popup.contains(e.target) &&
        !e.target.classList.contains('log-search-icon')) {
      popup.classList.add('hidden');
    }
  });
}

// ─── Load from API ────────────────────────────────────────────────────────────

function nlSetLoading(loading) {
  const el = document.getElementById('data-fetching-notif');
  if (el) el.classList.toggle('is-visible', loading);
}

async function loadNotifLog() {
  if (!nlMode) return;
  loadVulnWatchStatus();
  loadNotifMutes();
  loadHubAccess();
  nlSetLoading(true);
  try {
    const params = appendDisplayScope(new URLSearchParams());
    const res = await apiFetch(`${_BASE}/api/notification-log${params.size ? `?${params}` : ''}`);
    if (!res.ok) {
      const msg = res.status === 502 || res.status === 503
        ? t('err.serverUnavailable')
        : `HTTP ${res.status}`;
      throw new Error(msg);
    }
    const data = await res.json();
    nlAllRows = (data.logs || []).map(nlRelabel);
    nlRender();
  } catch (err) {
    const tbody = document.getElementById('notif-log-tbody');
    if (tbody) tbody.replaceChildren(nlMessageRow(String(err), 'notif-log-error-cell'));
  } finally {
    nlSetLoading(false);
  }
}

// ─── Init (called once on page load) ─────────────────────────────────────────

function initNotifLog() {
  if (initNotifLog._done) return;
  initNotifLog._done = true;
  nlInitSort();
  nlInitFilterPopup();
  nlInitDetailPopup();
  document.getElementById('notif-log-refresh-btn')
    ?.addEventListener('click', loadNotifLog);
}

initNotifLog();

export { loadNotifLog, initNotifLog, nlRender };
