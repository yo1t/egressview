// ─── Connection Log View ──────────────────────────────────────────────────────
import { t, tVars, currentLang } from './i18n.js?v=__ASSET_VERSION__';
import { _BASE, guessApp } from './utils.js?v=__ASSET_VERSION__';
import { getTimeRange, setFetching, setServerTimeOffset } from './connections-panel.js?v=__ASSET_VERSION__';
import { logMode, switchView } from './view-tabs.js?v=__ASSET_VERSION__';
import { selectedMac, selectedIp, updateSideHighlight, clearSelection, setSelection, showToast } from './graph.js?v=__ASSET_VERSION__';
import { apiFetch } from './auth-socket.js?v=__ASSET_VERSION__';
import { threatTagText } from './threat-tag.js?v=__ASSET_VERSION__';
import { showThreatDetail } from './threat-popup.js?v=__ASSET_VERSION__';
import { appendDisplayScope } from './display-scope.js?v=__ASSET_VERSION__';

/**
 * The application behind a connection.
 *
 * `guessApp` infers one from the port and destination, which is all a router
 * can support. When an endpoint agent reported the actual process for this
 * flow, that is not a guess and it wins — showing "HTTPS" next to a value that
 * says "Google Chrome Helper" would be discarding the better answer.
 */
function appLabel(connection) {
  const applications = connection.applications || [];
  if (applications.length) {
    const extra = Math.max(0, (connection.applicationCount || applications.length) - 1);
    return `${applications[0].processName}${extra ? ` +${extra}` : ''}`;
  }
  return connection.process || guessApp(connection.dport, connection.proto, connection.dstHost || connection.dst);
}

function appAttributionTitle(connection) {
  if (!connection.applications?.length) {
    return connection.process
      ? `${connection.process}${connection.pid ? ` (pid ${connection.pid})` : ''}${connection.agentHost ? ` — ${connection.agentHost}` : ''}`
      : '';
  }
  const lines = connection.applications.map(application => {
    const identity = application.bundleId
      ? `${application.processName} (${application.bundleId})`
      : application.processName;
    const confidence = application.matchKind === 'exact-5tuple'
      ? t('log.app.confirmed')
      : application.matchKind === 'unique-4tuple-time'
        ? t('log.app.inferred')
        : t('log.app.agentOnly');
    return `${identity} — ${application.agentHost} [${confidence}]\n${appTrafficTitle(application)}`;
  });
  if (connection.omittedApplicationCount) {
    lines.push(tVars('log.app.more', { count: connection.omittedApplicationCount }));
  }
  return lines.join('\n');
}

function formatAppBytes(value) {
  if (value == null || !/^\d+$/.test(String(value))) return null;
  const bytes = BigInt(value);
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];
  let divisor = 1n;
  let unit = 0;
  while (unit < units.length - 1 && bytes >= divisor * 1024n) {
    divisor *= 1024n;
    unit++;
  }
  if (unit === 0) return `${bytes} ${units[unit]}`;
  const tenths = (bytes * 10n + divisor / 2n) / divisor;
  const whole = tenths / 10n;
  const fraction = tenths % 10n;
  return `${whole}${whole < 10n && fraction ? `.${fraction}` : ''} ${units[unit]}`;
}

function appTrafficTitle(application) {
  const received = formatAppBytes(application.bytesIn) || t('log.appTraffic.unavailable');
  const sent = formatAppBytes(application.bytesOut) || t('log.appTraffic.unavailable');
  const completeness = application.byteCompleteness === 'partial'
    ? ` [${t('log.appTraffic.partial')}]`
    : '';
  return `${t('log.appTraffic.agentPerspective')}: `
    + `${t('log.appTraffic.received')} ${received} / ${t('log.appTraffic.sent')} ${sent}${completeness}`;
}

function createAppTrafficCell(connection) {
  const applications = connection.applications || [];
  const primary = applications[0];
  if (!primary || primary.byteCompleteness === 'unavailable') {
    return createTextElement('td', '—', { className: 'log-app-traffic-cell' });
  }
  const received = formatAppBytes(primary.bytesIn) || '—';
  const sent = formatAppBytes(primary.bytesOut) || '—';
  const partial = primary.byteCompleteness === 'partial' ? '*' : '';
  const extra = Math.max(0, (connection.applicationCount || applications.length) - 1);
  const title = applications.map(application => (
    `${application.processName} — ${appTrafficTitle(application)}`
  ));
  if (connection.omittedApplicationCount) {
    title.push(tVars('log.app.more', { count: connection.omittedApplicationCount }));
  }
  return createTextElement(
    'td',
    `↓ ${received}  ↑ ${sent}${partial}${extra ? `  +${extra}` : ''}`,
    { className: 'log-app-traffic-cell', title: title.join('\n') }
  );
}

function createAppCell(connection) {
  const cell = createTextElement('td', appLabel(connection), {
    className: 'log-app-cell',
    title: appAttributionTitle(connection),
  });
  const primary = connection.applications?.[0];
  if (!primary) return cell;
  const badgeKey = primary.matchKind === 'exact-5tuple'
    ? 'confirmed'
    : primary.matchKind === 'unique-4tuple-time' ? 'inferred' : 'agentOnly';
  cell.appendChild(createTextElement('span', t(`log.app.badge.${badgeKey}`), {
    className: `log-app-attribution log-app-attribution-${badgeKey}`,
  }));
  return cell;
}

const logSortState = { col: 'lastSeen', dir: 'desc' };
const logFilters = {}; // col → { mode, value }
let logThreatFilter = null; // null | 'safe' | 'warn' | 'danger'

function buildConnectionExportUrl(format) {
  const { from, to } = getTimeRange();
  if (from == null) throw new Error(t('log.export.period-required'));
  const params = new URLSearchParams({ format });
  params.set('from', from);
  if (to != null) params.set('to', to);
  appendDisplayScope(params);
  return `${_BASE}/api/connections/export?${params}`;
}

function exportFilename(response, format) {
  const disposition = response.headers?.get?.('content-disposition') || '';
  const match = disposition.match(/filename="([A-Za-z0-9._-]+)"/);
  return match?.[1] || `egressview-connections.${format}`;
}

async function downloadConnectionExport() {
  const button = document.getElementById('log-export-btn');
  const format = document.getElementById('log-export-format').value;
  const originalLabel = button.textContent;
  button.disabled = true;
  button.textContent = t('log.export.preparing');
  setFetching(+1);
  try {
    const response = await apiFetch(buildConnectionExportUrl(format));
    if (!response.ok) {
      const detail = await response.json().catch(() => ({}));
      throw new Error(detail.error || t('log.export.failed'));
    }
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = exportFilename(response, format);
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(objectUrl);

    const count = response.headers?.get?.('x-export-count') || '0';
    const truncated = response.headers?.get?.('x-export-truncated') === 'true';
    showToast(tVars(truncated ? 'log.export.truncated' : 'log.export.complete', { count }));
  } catch (err) {
    console.error('[log] export failed:', err);
    showToast(err.message || t('log.export.failed'));
  } finally {
    setFetching(-1);
    button.disabled = false;
    button.textContent = originalLabel;
  }
}

// ── Infinite-scroll state ─────────────────────────────────────────────────────
let logPage = 0;
const LOG_PAGE_SIZE = 200;
let logTotal = 0;
let logAllData = [];         // rows accumulated across all pages loaded so far
let logFetchGeneration = 0;
let logFetchingPage = false; // lock: prevents duplicate scroll-triggered fetches
let logScrollObserver = null;

// ── Threat count state (server-side aggregate) ────────────────────────────────
let logThreatCounts = null; // null = loading; { safe, warn, danger } when ready

// Columns handled server-side (DB columns). Everything else is client-side only.
const LOG_SERVER_SORT_COLS   = new Set(['lastSeen', 'src', 'dst', 'dport', 'proto', 'country', 'org']);
const LOG_SERVER_FILTER_COLS = new Set(['src', 'dst', 'dport', 'proto', 'country', 'org']);
// Mapping: log column name → URL param names for value and mode
const LOG_FILTER_PARAM = { src: 'fSrc', dst: 'fDst', dport: 'fDport', proto: 'fProto', country: 'fCountry', org: 'fOrg' };
const LOG_FILTER_MODE_PARAM = { src: 'fSrcMode', dst: 'fDstMode', dport: 'fDportMode', proto: 'fProtoMode', country: 'fCountryMode', org: 'fOrgMode' };

function createTextElement(tagName, text, { className = '', id = '', title = '' } = {}) {
  const el = document.createElement(tagName);
  if (className) el.className = className;
  if (id) el.id = id;
  if (title) el.title = title;
  el.textContent = text == null ? '' : String(text);
  return el;
}

function appendLogCell(row, text, options = {}) {
  const cell = createTextElement('td', text, options);
  row.appendChild(cell);
  return cell;
}

function getLogCellValue(c, col) {
  switch (col) {
    case 'threatTag': return c.threat ? threatTagText(c.threat.tag) : '';
    case 'src': {
      const dns  = c.srcDnsName  ? c.srcDnsName.split('.')[0]             : null;
      const mdns = c.srcMdnsName ? c.srcMdnsName.replace(/\.local$/, '') : null;
      return mdns || dns || c.src;
    }
    case 'dst':     return c.dstHost && c.dstHost !== c.dst ? c.dstHost : c.dst;
    case 'dport':   return String(c.dport);
    case 'app':     return appLabel(c);
    case 'proto':   return c.proto;
    case 'country': return c.network || c.country || '';
    case 'org':     return c.org || '';
    case 'lastSeen': return String(c.lastSeen || 0);
    default: return '';
  }
}

function logMatchFilter(value, filter) {
  if (!filter) return true;
  if (filter.mode === 'dateRange') {
    const ts = parseInt(value) || 0;
    if (filter.from) { const fromTs = new Date(filter.from).getTime(); if (ts < fromTs) return false; }
    if (filter.to)   { const toTs   = new Date(filter.to).getTime();   if (ts > toTs)   return false; }
    return true;
  }
  if (!filter.value) return true;
  const v = value.toLowerCase();
  const f = filter.value.toLowerCase();
  switch (filter.mode) {
    case 'contains':   return v.includes(f);
    case 'startsWith': return v.startsWith(f);
    case 'endsWith':   return v.endsWith(f);
    case 'regex':
      try { return new RegExp(filter.value, 'i').test(value); }
      catch { return true; }
    default: return true;
  }
}

// Returns true when active filters/sort cannot be applied server-side
// (app, threatTag, regex mode).
// selectedMac is passed as fSrcMac to the server, so it no longer forces
// a full client-side fetch.
function hasClientSideOnlyFilter() {
  if (!LOG_SERVER_SORT_COLS.has(logSortState.col)) return true;
  for (const [col, filter] of Object.entries(logFilters)) {
    if (!filter) continue;
    if ((col === 'app' || col === 'threatTag') && filter.value) return true;
    if (filter.value && filter.mode === 'regex') return true;
  }
  return false;
}

let logFetchAllMode = false; // true while a client-side-only filter is active

// ── Server fetch ──────────────────────────────────────────────────────────────
function buildLogQueryParams({ page = logPage, allMode = logFetchAllMode } = {}) {
  const { from, to } = getTimeRange();
  const params = new URLSearchParams();
  appendDisplayScope(params);
  // Paginate only when no client-side-only filters are active
  if (!allMode) {
    params.set('limit',  LOG_PAGE_SIZE);
    params.set('offset', page * LOG_PAGE_SIZE);
  }

  // Time range — narrow further if lastSeen column has a dateRange filter
  let serverFrom = from;
  let serverTo   = to;
  const lastSeenFilter = logFilters['lastSeen'];
  if (lastSeenFilter?.mode === 'dateRange') {
    if (lastSeenFilter.from) {
      const f = new Date(lastSeenFilter.from).getTime();
      serverFrom = serverFrom != null ? Math.max(serverFrom, f) : f;
    }
    if (lastSeenFilter.to) {
      const tVal = new Date(lastSeenFilter.to).getTime();
      serverTo = serverTo != null ? Math.min(serverTo, tVal) : tVal;
    }
  }
  if (serverFrom != null) params.set('from', serverFrom);
  if (serverTo   != null) params.set('to',   serverTo);

  // Server-side sort (DB columns only)
  if (LOG_SERVER_SORT_COLS.has(logSortState.col)) {
    params.set('sort',    logSortState.col);
    params.set('sortDir', logSortState.dir);
  }

  // Threat filter — handled server-side; removes the need to send all rows to the client
  if (logThreatFilter) params.set('fThreat', logThreatFilter);

  // Device filter: MAC → server-side exact match on srcMac column (covers roaming/DHCP).
  // IP-only (no MAC known) → server-side exact match on src column.
  if (selectedMac) {
    params.set('fSrcMac', selectedMac);
  } else if (selectedIp) {
    params.set('fSrc',     selectedIp);
    params.set('fSrcMode', 'exact');
  }

  // Server-side column filters (DB columns, non-regex; src skipped when device filter active)
  for (const [col, filter] of Object.entries(logFilters)) {
    if (col === 'src' && (selectedMac || selectedIp)) continue;
    if (LOG_SERVER_FILTER_COLS.has(col) && filter?.value && filter.mode !== 'regex') {
      params.set(LOG_FILTER_PARAM[col],      filter.value);
      params.set(LOG_FILTER_MODE_PARAM[col], filter.mode || 'contains');
    }
  }

  return params;
}

async function fetchLogPage() {
  if (!logMode) return;
  if (logFetchingPage) return;
  logFetchingPage = true;
  const gen = logFetchGeneration;
  logFetchAllMode = hasClientSideOnlyFilter();
  const params = buildLogQueryParams();

  setFetching(+1);
  try {
    const res = await apiFetch(`${_BASE}/api/connections?${params}`);
    if (!res.ok) return;
    const data = await res.json();
    if (gen !== logFetchGeneration) return;

    const incoming = data.connections || [];
    const isAppend = logPage > 0 && !logFetchAllMode;
    if (!isAppend) {
      logAllData = incoming;
    } else {
      logAllData = logAllData.concat(incoming);
    }
    logTotal = typeof data.total === 'number' ? data.total : logAllData.length;
    if (data.serverTime) setServerTimeOffset(data.serverTime - Date.now());

    renderLogView(isAppend ? incoming : null);
    if (!logFetchAllMode) setupScrollObserver();
  } catch (e) {
    console.error('[log] fetch failed:', e);
  } finally {
    setFetching(-1);
    logFetchingPage = false;
  }
}

// ── Infinite-scroll observer ──────────────────────────────────────────────────
function setupScrollObserver() {
  if (logScrollObserver) { logScrollObserver.disconnect(); logScrollObserver = null; }
  // Remove old sentinel
  document.getElementById('log-scroll-sentinel')?.remove();
  if (logAllData.length >= logTotal) {
    updateScrollStatus();
    return;
  }
  if (typeof IntersectionObserver === 'undefined') return;

  // Insert sentinel row at end of tbody
  const tbody = document.getElementById('log-tbody');
  if (!tbody) return;
  const sentinel = document.createElement('tr');
  sentinel.id = 'log-scroll-sentinel';
  const sentinelCell = document.createElement('td');
  sentinelCell.colSpan = 10;
  sentinelCell.className = 'log-scroll-sentinel-cell';
  sentinel.appendChild(sentinelCell);
  tbody.appendChild(sentinel);

  logScrollObserver = new IntersectionObserver(entries => {
    if (entries[0].isIntersecting) {
      logPage++;
      fetchLogPage();
    }
  }, { rootMargin: '200px' });
  logScrollObserver.observe(sentinel);
  updateScrollStatus();
}

function updateScrollStatus() {
  const el = document.getElementById('log-pagination');
  if (!el) return;
  if (logFetchAllMode || logAllData.length >= logTotal) {
    el.classList.remove('is-visible');
    return;
  }
  el.classList.add('is-visible');
  el.replaceChildren(createTextElement(
    'span',
    `${logAllData.length} / ${logTotal} ${t('log.sessions')}`,
    { className: 'log-status-text' }
  ));
}

// ── Server-side threat counts ─────────────────────────────────────────────────
async function fetchThreatCounts() {
  const gen = logFetchGeneration; // captured — discard if a newer query started
  const { from, to } = getTimeRange();
  const params = new URLSearchParams();
  appendDisplayScope(params);

  // Apply the same time range and filter params as fetchLogPage (no sort/pagination)
  let serverFrom = from;
  let serverTo   = to;
  const lastSeenFilter = logFilters['lastSeen'];
  if (lastSeenFilter?.mode === 'dateRange') {
    if (lastSeenFilter.from) {
      const f = new Date(lastSeenFilter.from).getTime();
      serverFrom = serverFrom != null ? Math.max(serverFrom, f) : f;
    }
    if (lastSeenFilter.to) {
      const tVal = new Date(lastSeenFilter.to).getTime();
      serverTo = serverTo != null ? Math.min(serverTo, tVal) : tVal;
    }
  }
  if (serverFrom != null) params.set('from', serverFrom);
  if (serverTo   != null) params.set('to',   serverTo);

  if (selectedMac) {
    params.set('fSrcMac', selectedMac);
  } else if (selectedIp) {
    params.set('fSrc',     selectedIp);
    params.set('fSrcMode', 'exact');
  }
  for (const [col, filter] of Object.entries(logFilters)) {
    if (col === 'src' && (selectedMac || selectedIp)) continue;
    if (LOG_SERVER_FILTER_COLS.has(col) && filter?.value && filter.mode !== 'regex') {
      params.set(LOG_FILTER_PARAM[col],      filter.value);
      params.set(LOG_FILTER_MODE_PARAM[col], filter.mode || 'contains');
    }
  }

  try {
    const res = await apiFetch(`${_BASE}/api/connections/threat-counts?${params}`);
    if (!res.ok) return;
    const data = await res.json();
    if (gen !== logFetchGeneration) return; // stale
    logThreatCounts = { safe: data.safe || 0, warn: data.warn || 0, danger: data.danger || 0 };
    renderThreatBadges();
  } catch (e) {
    console.error('[log] threat counts fetch failed:', e);
  }
}

function renderThreatBadges() {
  const threatCountEl = document.getElementById('log-threat-count');
  if (!threatCountEl) return;
  if (!logThreatCounts) {
    threatCountEl.replaceChildren(createTextElement('span', '...', { className: 'log-status-text' }));
    return;
  }
  const { safe, warn, danger } = logThreatCounts;
  const badges = [
    { kind: 'safe', count: safe, className: 'log-badge-safe' },
    { kind: 'warn', count: warn, className: 'log-badge-warn' },
    { kind: 'danger', count: danger, className: 'log-badge-danger' },
  ].map(({ kind, count, className }) => {
    const badge = createTextElement(
      'span',
      `${t(`log.badge.${kind}`)}: ${count}`,
      { className: `${className} log-badge-clickable`, id: `log-filter-${kind}` }
    );
    if (logThreatFilter === kind) badge.classList.add('log-filter-active');
    badge.addEventListener('click', () => {
      logThreatFilter = logThreatFilter === kind ? null : kind;
      resetAndFetch();
    });
    return badge;
  });
  threatCountEl.replaceChildren(...badges);
}

function setLogThreatFilter(kind) {
  logThreatFilter = ['safe', 'warn', 'danger'].includes(kind) ? kind : null;
  renderThreatBadges();
}

function createThreatCell(connection, isLowConfidence) {
  const cell = document.createElement('td');
  if (!connection.threat) {
    cell.appendChild(createTextElement('span', t('log.badge.safe'), { className: 'log-badge-safe' }));
    return cell;
  }

  const threat = connection.threat;
  const badgeClass = isLowConfidence ? 'log-badge-warn' : 'log-badge-danger';
  const badgeKey = isLowConfidence ? 'warn' : 'danger';
  cell.appendChild(createTextElement('span', t(`log.badge.${badgeKey}`), { className: badgeClass }));

  const tagText = threatTagText(threat.tag);
  const title = isLowConfidence
    ? tagText + (threat.url ? `\nURL: ${threat.url}` : '')
    : `${tagText} [${threat.matchType}: ${threat.matchValue}]${threat.url ? `\nURL: ${threat.url}` : ''}`;
  cell.appendChild(createTextElement('span', tagText, {
    className: `log-threat-tag${isLowConfidence ? ' log-threat-low' : ''}`,
    title,
  }));
  return cell;
}

function createLogRow(connection) {
  const isThreat = !!connection.threat;
  const isLowConfidence = isThreat && connection.threat.confidence === 'low';
  const srcShortDns = connection.srcDnsName ? connection.srcDnsName.split('.')[0] : null;
  const srcShortMdns = connection.srcMdnsName ? connection.srcMdnsName.replace(/\.local$/, '') : null;
  const srcLabel = srcShortMdns || srcShortDns || connection.src;
  const dstLabel = connection.dstHost && connection.dstHost !== connection.dst
    ? connection.dstHost
    : connection.dst;
  const flag = (connection.country && connection.country.length === 2)
    ? String.fromCodePoint(
      0x1F1E6 + connection.country.charCodeAt(0) - 65,
      0x1F1E6 + connection.country.charCodeAt(1) - 65
    )
    : '';
  const timeText = connection.lastSeen
    ? new Date(connection.lastSeen).toLocaleString(currentLang === 'ja' ? 'ja-JP' : 'en-US', {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    })
    : '';

  const row = document.createElement('tr');
  // Identity and content fingerprint, so a live refresh can leave an unchanged
  // row's DOM node alone instead of rebuilding the whole table every two
  // seconds and throwing away the user's text selection.
  row.dataset.key = connectionKey(connection);
  row.dataset.sig = connectionSignature(connection);
  if (isThreat) {
    row.classList.add(isLowConfidence ? 'warn-row' : 'threat-row', 'threat-clickable');
    row.dataset.threat = JSON.stringify({
      src: connection.src,
      srcLabel,
      dst: connection.dst,
      dstLabel,
      dport: connection.dport,
      proto: connection.proto,
      country: connection.country || '',
      org: connection.org || '',
      city: connection.city || '',
      dstHost: connection.dstHost || '',
      srcMac: connection.srcMac || '',
      srcVendor: connection.srcVendor || '',
      firstSeen: connection.firstSeen || 0,
      lastSeen: connection.lastSeen || 0,
      ttl: connection.ttl || 0,
      threat: connection.threat,
    });
    row.dataset.lset = '1';
    row.addEventListener('click', () => showThreatDetail(row));
  }

  appendLogCell(row, srcLabel, { title: connection.src });
  appendLogCell(row, dstLabel, { title: connection.dst });
  row.appendChild(createThreatCell(connection, isLowConfidence));
  appendLogCell(row, connection.dport);
  row.appendChild(createAppCell(connection));
  row.appendChild(createAppTrafficCell(connection));
  appendLogCell(row, connection.proto);
  // LAN, loopback or CGNAT in place of a country the address cannot have
  // (P3-174), and without a flag.
  appendLogCell(row, connection.network || `${flag} ${connection.country || ''}`);
  appendLogCell(row, connection.org || '', { className: 'log-org-cell', title: connection.org || '' });
  appendLogCell(row, timeText);
  return row;
}

// ── Render (client-side-only filters applied on top of server data) ───────────
// appendRows: array of new rows to append (null = full re-render)
function renderLogView(appendRows) {
  if (!logMode) return;
  const tbody     = document.getElementById('log-tbody');
  const countEl   = document.getElementById('log-count');

  // Device filter badge + safety guard (only update in full-render mode)
  if (appendRows === null) {
    const deviceFilterEl = document.getElementById('log-device-filter');
    if (selectedIp || selectedMac) {
      if (deviceFilterEl) {
        deviceFilterEl.classList.add('is-visible');
        const label = selectedIp || selectedMac;
        const clearFilter = createTextElement(
          'span',
          tVars('log.deviceFilter.only', { value: label }),
          {
            className: 'log-device-filter-chip',
            id: 'log-device-filter-clear',
            title: t('log.deviceFilter.clear'),
          }
        );
        clearFilter.addEventListener('click', () => {
          clearSelection();
          updateSideHighlight();
          resetAndFetch();
        });
        deviceFilterEl.replaceChildren(clearFilter);
      }
    } else {
      if (deviceFilterEl) deviceFilterEl.classList.remove('is-visible');
    }
  }

  // Build the list of rows to render
  let conns;
  if (appendRows !== null) {
    // Append mode: server-side filters are active, no client-side filtering needed.
    // Safety guard: ensure no stale rows slip through.
    conns = appendRows.filter(c =>
      !selectedMac && !selectedIp ? true :
      (selectedMac && c.srcMac === selectedMac) ||
      (!selectedMac && selectedIp && c.src === selectedIp)
    );
  } else {
    conns = logAllData.slice();

    // Client-side safety guard for device filter
    if (selectedMac || selectedIp) {
      conns = conns.filter(c =>
        (selectedMac && c.srcMac === selectedMac) ||
        (!selectedMac && selectedIp && c.src === selectedIp)
      );
    }

    // Client-side-only column filters (app, threatTag, regex mode)
    for (const [col, filter] of Object.entries(logFilters)) {
      if (!filter) continue;
      if (col === 'lastSeen' && filter.mode === 'dateRange') continue;
      if (LOG_SERVER_FILTER_COLS.has(col) && filter.value && filter.mode !== 'regex') continue;
      if (!filter.value && filter.mode !== 'dateRange') continue;
      conns = conns.filter(c => logMatchFilter(getLogCellValue(c, col), filter));
    }

    // Client-side-only sort (app, threatTag columns)
    if (!LOG_SERVER_SORT_COLS.has(logSortState.col)) {
      const { col, dir } = logSortState;
      conns.sort((a, b) => {
        const av = getLogCellValue(a, col);
        const bv = getLogCellValue(b, col);
        return dir === 'asc' ? av.localeCompare(bv) : bv.localeCompare(av);
      });
    }
  }

  if (appendRows === null) {
    if (logThreatFilter === 'danger') {
      conns = conns.filter(c => c.threat && c.threat.confidence !== 'low');
    } else if (logThreatFilter === 'warn') {
      conns = conns.filter(c => c.threat && c.threat.confidence === 'low');
    } else if (logThreatFilter === 'safe') {
      conns = conns.filter(c => !c.threat);
    }
  }

  // Count display
  if (logFetchAllMode) {
    countEl.textContent = `${conns.length} / ${logAllData.length} ${t('log.sessions')}`;
  } else {
    countEl.textContent = `${logTotal} ${t('log.sessions')}`;
  }

  // Threat badges are rendered separately by renderThreatBadges() (called from
  // fetchThreatCounts). On the first full render, show loading state until the
  // server-side count arrives.
  if (appendRows === null) renderThreatBadges();

  // Sort icon state (full render only)
  if (appendRows === null) {
    document.querySelectorAll('#log-table th').forEach(th => {
      const icon = th.querySelector('.log-sort-icon');
      if (!icon) return;
      icon.className = 'log-sort-icon' + (th.dataset.col === logSortState.col ? ` ${logSortState.dir}` : '');
    });
  }

  const rows = document.createDocumentFragment();
  conns.forEach(connection => rows.appendChild(createLogRow(connection)));

  if (appendRows !== null) {
    // Append: remove old sentinel (if any), add new rows, observer will re-add sentinel
    document.getElementById('log-scroll-sentinel')?.remove();
    tbody.appendChild(rows);
  } else {
    tbody.replaceChildren(rows);
  }
}

// ── Live follow ───────────────────────────────────────────────────────────────
//
// The log used to update only on tab switch, filter change, sort and scroll,
// because re-fetching on every connections-update reset pagination and broke
// the scroll position. So it follows only while following is safe -- first
// page, default newest-first order, scrolled to the top -- and otherwise holds
// the new rows behind a badge the user can click. Nothing moves under the
// cursor of someone who is reading.
//
// It refreshes page 0 from the API rather than inserting the socket payload
// directly: only the API applies the server-side filters this view was built
// with and attaches the Agent's application attribution, so an inserted raw
// row would ignore an active filter and show a guessed app name next to rows
// that carry the real one.

const LIVE_REFRESH_MS = 2000;       // floor between live refreshes
const LIVE_THREAT_REFRESH_MS = 10000; // threat badges are an aggregate; slower is fine
const LIVE_TOP_SLACK_PX = 8;        // "at the top" tolerance

let liveRefreshTimer = null;
let liveLastRefreshAt = 0;
let liveRefreshInFlight = false;
let liveLastThreatRefreshAt = 0;
let livePendingKeys = new Set();    // new keys seen while not following

function connectionKey(c) {
  return `${c.src}|${c.dst}|${c.dport}|${c.proto}`;
}

function connectionSignature(c) {
  return [
    c.lastSeen || 0,
    c.count || 0,
    c.bytes || 0,
    c.threat?.tag || '',
    appLabel(c),
    c.network || c.country || '',
    c.org || '',
    c.dstHost || '',
  ].join('|');
}

function logScrollElement() {
  return document.querySelector('#log-container .log-table-wrap');
}

/**
 * How far the user has scrolled past the top of the log, in pixels.
 *
 * On a wide window the table wrapper scrolls. On a narrow one it grows to its
 * full height and the document scrolls instead, so the wrapper's own scrollTop
 * stays 0 -- reading only that would report "at the top" while someone is
 * halfway down the page, and rows would move under them.
 */
function liveScrollOffset() {
  const scroller = logScrollElement();
  if (!scroller) return 0;
  if (scroller.scrollHeight > scroller.clientHeight + 1) return scroller.scrollTop;
  return Math.max(0, -scroller.getBoundingClientRect().top);
}

/** True while inserting rows at the top cannot disturb what the user is doing. */
function isFollowingLive() {
  if (!logMode) return false;
  if (logPage !== 0) return false;        // later pages loaded: offsets would shift
  if (logFetchAllMode) return false;      // client-side-only filter: no server paging
  if (logSortState.col !== 'lastSeen' || logSortState.dir !== 'desc') return false;
  return liveScrollOffset() <= LIVE_TOP_SLACK_PX;
}

/**
 * Cheap gate on the socket payload: would this row be visible here at all?
 * Only the columns the payload actually carries are checked, so it can say yes
 * to a row the server would filter out. That costs one extra refresh, never a
 * wrong row on screen -- the refresh itself re-asks the API.
 */
function couldAffectCurrentView(c) {
  if (selectedMac) { if (c.srcMac !== selectedMac) return false; }
  else if (selectedIp && c.src !== selectedIp) return false;

  const { from, to } = getTimeRange();
  const seen = c.lastSeen || 0;
  if (from != null && seen < from) return false;
  if (to != null && seen > to) return false;

  for (const [col, filter] of Object.entries(logFilters)) {
    if (!filter || !LOG_SERVER_FILTER_COLS.has(col)) continue;
    if (col === 'src' && (selectedMac || selectedIp)) continue;
    if (!logMatchFilter(getLogCellValue(c, col), filter)) return false;
  }
  return true;
}

function renderLiveBadge() {
  const el = document.getElementById('log-live-new');
  if (!el) return;
  const count = livePendingKeys.size;
  if (!count || !logMode) { el.hidden = true; return; }
  el.hidden = false;
  el.textContent = tVars('log.live.new', { count });
  el.title = t('log.live.new.title');
}

function clearLiveBadge() {
  livePendingKeys.clear();
  renderLiveBadge();
}

/** Replace only the rows whose content actually changed, keyed by connection. */
function reconcileLogRows(conns) {
  const tbody = document.getElementById('log-tbody');
  if (!tbody) return;
  const sentinel = document.getElementById('log-scroll-sentinel');
  const existing = new Map();
  for (const row of tbody.querySelectorAll('tr[data-key]')) existing.set(row.dataset.key, row);

  let anchor = tbody.firstChild;
  for (const connection of conns) {
    const key = connectionKey(connection);
    const current = existing.get(key);
    let row;
    if (current && current.dataset.sig === connectionSignature(connection)) {
      row = current;                       // unchanged: keep the node as it is
    } else {
      row = createLogRow(connection);
      current?.remove();
    }
    existing.delete(key);
    if (anchor === row) { anchor = row.nextSibling; continue; }
    tbody.insertBefore(row, anchor);
  }
  for (const stale of existing.values()) stale.remove();
  if (sentinel) tbody.appendChild(sentinel);
}

async function refreshTopPageLive() {
  // logFetchingPage belongs to the paginated fetch and is never set here, so
  // without a flag of its own a slow response let the next tick start another
  // query on top of it. Measured on one Hub 2026-09-19: /api/connections was
  // answering in 6.4 to 7.7 seconds while this fired every two, which put three
  // copies of the server's slowest query on one another.
  if (!isFollowingLive() || logFetchingPage || liveRefreshInFlight) return;
  liveRefreshInFlight = true;
  const gen = logFetchGeneration;
  const params = buildLogQueryParams({ page: 0, allMode: false });
  try {
    const res = await apiFetch(`${_BASE}/api/connections?${params}`);
    if (!res.ok) return;
    const data = await res.json();
    if (gen !== logFetchGeneration || !isFollowingLive()) return;

    logAllData = data.connections || [];
    logTotal = typeof data.total === 'number' ? data.total : logAllData.length;
    if (data.serverTime) setServerTimeOffset(data.serverTime - Date.now());

    reconcileLogRows(logAllData);
    const countEl = document.getElementById('log-count');
    if (countEl) countEl.textContent = `${logTotal} ${t('log.sessions')}`;
    updateScrollStatus();

    if (Date.now() - liveLastThreatRefreshAt >= LIVE_THREAT_REFRESH_MS) {
      liveLastThreatRefreshAt = Date.now();
      fetchThreatCounts();
    }
  } catch (e) {
    console.warn('[log] live refresh failed:', e);
  } finally {
    liveRefreshInFlight = false;
    // Measured from when the answer arrived, not from when it was asked for.
    // Pacing from the request start means a slow Hub is asked again the moment
    // it finishes, which is the wrong way round.
    liveLastRefreshAt = Date.now();
  }
}

function scheduleLiveRefresh() {
  if (liveRefreshTimer) return;
  const wait = Math.max(0, LIVE_REFRESH_MS - (Date.now() - liveLastRefreshAt));
  liveRefreshTimer = setTimeout(() => {
    liveRefreshTimer = null;
    liveLastRefreshAt = Date.now();
    refreshTopPageLive();
  }, wait);
}

/**
 * Feed a connections-update payload into the log view.
 * Called for every socket update; decides on its own whether to follow.
 */
export function applyLiveConnections(incoming) {
  if (!logMode || !Array.isArray(incoming) || !incoming.length) return;
  const relevant = incoming.filter(couldAffectCurrentView);
  if (!relevant.length) return;

  if (isFollowingLive()) {
    clearLiveBadge();
    scheduleLiveRefresh();
    return;
  }
  const shown = new Set(logAllData.map(connectionKey));
  for (const c of relevant) {
    const key = connectionKey(c);
    if (!shown.has(key)) livePendingKeys.add(key);
  }
  renderLiveBadge();
}

/** Jump back to the newest rows and take everything that piled up. */
function returnToLive() {
  clearLiveBadge();
  const scroller = logScrollElement();
  if (scroller) {
    scroller.scrollTo({ top: 0 });
    // Narrow layouts scroll the document, so bring the table's top into view too.
    scroller.scrollIntoView({ block: 'start' });
  }
  resetAndFetch();
}

// ── Public entry point: reset to page 0 and re-fetch ─────────────────────────
function resetAndFetch() {
  if (!logMode) return;
  if (logScrollObserver) { logScrollObserver.disconnect(); logScrollObserver = null; }
  document.getElementById('log-scroll-sentinel')?.remove();
  logPage = 0;
  logAllData = [];
  logThreatCounts = null;
  logFetchGeneration++;
  logFetchingPage = false; // cancel any in-flight scroll fetch
  if (liveRefreshTimer) { clearTimeout(liveRefreshTimer); liveRefreshTimer = null; }
  clearLiveBadge();
  fetchLogPage();          // rows (paginated / full-fetch)
  fetchThreatCounts();     // threat aggregate (runs in parallel)
}

function updateLogView() {
  resetAndFetch();
}

function initLog() {
  if (initLog._done) return;
  initLog._done = true;
  document.getElementById('log-export-btn').addEventListener('click', downloadConnectionExport);
  document.getElementById('log-live-new')?.addEventListener('click', returnToLive);
  // Scrolling back to the top is itself a request to see the newest rows.
  // Both targets are needed: the wrapper scrolls on a wide window, the document
  // on a narrow one.
  const backToTop = () => { if (livePendingKeys.size && isFollowingLive()) returnToLive(); };
  logScrollElement()?.addEventListener('scroll', backToTop, { passive: true });
  document.addEventListener('scroll', backToTop, { passive: true });

// ── Sort: click on column header ──────────────────────────────────────────────
document.querySelectorAll('#log-table th[data-col]').forEach(th => {
  th.addEventListener('click', (e) => {
    if (e.target.classList.contains('log-search-icon')) return;
    const col = th.dataset.col;
    if (logSortState.col === col) {
      logSortState.dir = logSortState.dir === 'asc' ? 'desc' : 'asc';
    } else {
      logSortState.col = col;
      logSortState.dir = 'desc';
    }
    // Always re-fetch: server-side cols change ORDER BY, client-only cols (app,
    // threatTag) need full-fetch mode so sorting covers the entire result set
    resetAndFetch();
  });
});

// ── Search popup logic ────────────────────────────────────────────────────────
let logSearchTargetCol = null;
const logSearchPopup = document.getElementById('log-search-popup');
const logSearchInput = document.getElementById('log-search-input');
const logSearchMode  = document.getElementById('log-search-mode');

document.querySelectorAll('.log-search-icon').forEach(icon => {
  icon.addEventListener('click', (e) => {
    e.stopPropagation();
    const col = icon.dataset.col;
    logSearchTargetCol = col;
    document.getElementById('log-search-popup-title').textContent = `${t('log.filter.title')}: ${t('log.col.' + col)}`;

    const isDateCol = (col === 'lastSeen');
    const textMode  = document.getElementById('log-search-mode');
    const textInput = document.getElementById('log-search-input');
    const dateRange = document.getElementById('log-search-date-range');

    if (isDateCol) {
      textMode.classList.add('is-hidden');
      textInput.classList.add('is-hidden');
      dateRange.classList.add('is-visible');
      const existing = logFilters[col];
      document.getElementById('log-search-from').value = existing?.from || '';
      document.getElementById('log-search-to').value   = existing?.to   || '';
    } else {
      textMode.classList.remove('is-hidden');
      textInput.classList.remove('is-hidden');
      dateRange.classList.remove('is-visible');
      const existing = logFilters[col];
      logSearchMode.value  = existing?.mode  || 'contains';
      logSearchInput.value = existing?.value || '';
    }

    const rect = icon.getBoundingClientRect();
    logSearchPopup.style.top  = (rect.bottom + 4) + 'px';
    logSearchPopup.style.left = Math.min(rect.left, window.innerWidth - 240) + 'px';
    logSearchPopup.classList.remove('hidden');
    if (!isDateCol) logSearchInput.focus();
  });
});

document.getElementById('log-search-apply').addEventListener('click', () => {
  if (!logSearchTargetCol) return;
  const col = logSearchTargetCol;

  if (col === 'lastSeen') {
    const from = document.getElementById('log-search-from').value;
    const to   = document.getElementById('log-search-to').value;
    if (from || to) {
      logFilters[col] = { mode: 'dateRange', from, to };
      document.querySelector(`.log-search-icon[data-col="${col}"]`)?.classList.add('active');
    } else {
      delete logFilters[col];
      document.querySelector(`.log-search-icon[data-col="${col}"]`)?.classList.remove('active');
    }
  } else {
    const val = logSearchInput.value.trim();
    if (val) {
      logFilters[col] = { mode: logSearchMode.value, value: val };
      document.querySelector(`.log-search-icon[data-col="${col}"]`)?.classList.add('active');
    } else {
      delete logFilters[col];
      document.querySelector(`.log-search-icon[data-col="${col}"]`)?.classList.remove('active');
    }
  }
  logSearchPopup.classList.add('hidden');

  // Always re-fetch: server-side filters change the query, client-side filters
  // may switch to full-fetch mode (logFetchAllMode) via hasClientSideOnlyFilter()
  resetAndFetch();
});

document.getElementById('log-search-clear').addEventListener('click', () => {
  if (!logSearchTargetCol) return;
  const col = logSearchTargetCol;
  delete logFilters[col];
  document.querySelector(`.log-search-icon[data-col="${col}"]`)?.classList.remove('active');
  logSearchInput.value = '';
  document.getElementById('log-search-from').value = '';
  document.getElementById('log-search-to').value   = '';
  logSearchPopup.classList.add('hidden');
  resetAndFetch();
});

document.getElementById('log-search-close').addEventListener('click', () => {
  logSearchPopup.classList.add('hidden');
});

document.addEventListener('click', (e) => {
  if (!logSearchPopup.contains(e.target) && !e.target.classList.contains('log-search-icon')) {
    logSearchPopup.classList.add('hidden');
  }
});

logSearchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') document.getElementById('log-search-apply').click();
  if (e.key === 'Escape') logSearchPopup.classList.add('hidden');
});
}

initLog();

/**
 * Opens the log on one device, or on none, with only these column filters and
 * this threat level.
 * Filters left from earlier would hide the very rows the reader asked for.
 */
function openLogFor({ mac = null, ip = null, filters = {}, threat = null } = {}) {
  for (const col of Object.keys(logFilters)) delete logFilters[col];
  Object.assign(logFilters, filters);
  document.querySelectorAll('.log-search-icon[data-col]:not([data-table])').forEach(icon => {
    icon.classList.toggle('active', Boolean(logFilters[icon.dataset.col]));
  });
  logThreatFilter = threat;
  if (mac || ip) setSelection(mac, ip); else clearSelection();
  updateSideHighlight();
  switchView('log');
  // The button that led here is on a view now hidden.
  document.getElementById('log-title')?.focus({ preventScroll: true });
}

/** The application the log is narrowed to, whoever narrowed it. */
function getLogAppFilter() {
  return logFilters.app?.value || null;
}

/** Shows only one application's connections, or all again with null. */
function setLogAppFilter(name) {
  if (name) logFilters.app = { mode: 'startsWith', value: name };
  else delete logFilters.app;
  document.querySelector('.log-search-icon[data-col="app"]')?.classList.toggle('active', Boolean(name));
  resetAndFetch();
}

export { buildConnectionExportUrl, downloadConnectionExport, updateLogView, initLog, resetAndFetch, setLogThreatFilter, openLogFor, setLogAppFilter, getLogAppFilter };
