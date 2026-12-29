// ─── Where an app's traffic went, and how much (P3-216 A2) ───────────────────
//
// Opened from wherever an application is named with an amount: the checked
// numbers of an AI answer, the changes in volume, the Agent tab, the top 10
// above the log. A device only a router sees opens the same screen from its
// details, with counts instead of amounts: a router records none, and an
// amount of 0 would be wrong.
//
// It has no tab. The openers send an event, so none of them has to import it.
import { t, tVars, currentLang } from './i18n.js?v=__ASSET_VERSION__';
import { _BASE } from './utils.js?v=__ASSET_VERSION__';
import { apiFetch } from './auth-socket.js?v=__ASSET_VERSION__';
import { currentView, switchView } from './view-tabs.js?v=__ASSET_VERSION__';
import { formatBytes } from './agent-view.js?v=__ASSET_VERSION__';
import { formatStamp } from './ai-format.js?v=__ASSET_VERSION__';
import { openLog, countryName } from './daily-changes.js?v=__ASSET_VERSION__';
import { difference } from './volume-changes.js?v=__ASSET_VERSION__';
import { showThreatDetail } from './threat-popup.js?v=__ASSET_VERSION__';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const PRESETS = { '1h': HOUR, '24h': 24 * HOUR, '7d': 7 * 24 * HOUR };
const CARDS_SHOWN = 12;

let subject = null;            // { agentId, app, hostName } or { mac, name }
let period = null;             // { from, to, preset }
let result = null;
let loadedAt = 0;               // when `result` arrived
let failed = false;
let order = 'bytesOut';
let showAll = false;
let returnTo = null;           // the view to go back to, and where it stood
let requestGeneration = 0;
const opened = new Set();      // cards with their breakdown open

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(text, onClick, className = '') {
  const node = element('button', text, className);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

const number = value => Number(value).toLocaleString(currentLang);
const flowCount = value => tVars('dest.count', { count: number(value) });

/** With the date once the period is longer than a day. */
function timeText(at) {
  const long = result.to - result.from > 25 * HOUR;
  return new Date(at).toLocaleString(currentLang, {
    ...(long ? { month: 'numeric', day: 'numeric' } : {}), hour: 'numeric', minute: '2-digit',
  });
}

function spanText(from, to) {
  const [a, b] = [timeText(from), timeText(to)];
  // The same time a day apart is not one moment.
  return a === b && to - from < HOUR ? a : tVars('dest.between', { from: a, to: b });
}

function periodBefore() {
  const hours = Math.round((result.to - result.from) / HOUR);
  return t(hours === 24 ? 'dest.beforeDay' : hours === 168 ? 'dest.beforeWeek' : 'dest.beforeSame');
}

/** "256 MB in the 24 hours before (2 times)". */
function beside(now, before, format) {
  const was = { period: periodBefore(), value: format(before) };
  return before ? tVars('dest.was', { ...was, change: difference(now, before, '') }) : tVars('dest.wasNone', was);
}

function chart(values, label, className) {
  const most = Math.max(...values, 1);
  const wrap = element('div');
  const bars = element('div', '', 'app-dest-chart');
  bars.setAttribute('role', 'img');
  const top = values.indexOf(Math.max(...values));
  const startOf = index => result.from + index * result.bucketMs;
  bars.setAttribute('aria-label', tVars('dest.chart', { what: label, time: timeText(startOf(top)), bytes: formatBytes(values[top]) }));
  values.forEach((value, index) => {
    const bar = element('i', '', value ? className : 'is-none');
    bar.style.height = `${Math.max(value / most * 100, 2)}%`;
    bar.title = `${spanText(startOf(index), Math.min(result.to, startOf(index + 1)))}  ${formatBytes(value)}`;
    bars.appendChild(bar);
  });
  const axis = element('div', '', 'app-dest-axis');
  axis.append(...[0, 0.5, 1].map(share => element('span', timeText(result.from + (result.to - result.from) * share))));
  wrap.append(bars, axis);
  return wrap;
}

function totalBox(title, value, notes, extra = null) {
  const box = element('div', '', 'app-dest-box');
  box.append(element('h4', title), element('strong', value));
  for (const note of notes.filter(Boolean)) box.appendChild(element('small', note));
  if (extra) box.appendChild(extra);
  return box;
}

function appTotals() {
  const { total, previous } = result;
  const boxes = element('div', '', 'app-dest-totals');
  const amount = (key, field, privateField, values, className) => totalBox(t(key), formatBytes(total[field]), [
    previous[field] == null ? '' : beside(total[field], previous[field], formatBytes),
    total[privateField] ? tVars('dest.private', { bytes: formatBytes(total[privateField]) }) : '',
  ], chart(values, t(key), className));
  boxes.append(
    amount('dest.sent', 'bytesOut', 'privateBytesOut', result.sent, 'is-sent'),
    amount('dest.received', 'bytesIn', 'privateBytesIn', result.received, 'is-received'),
    totalBox(t('dest.flows'), flowCount(total.flows), [
      previous.flows == null ? '' : beside(total.flows, previous.flows, flowCount),
      total.unsized ? tVars('dest.unsized', { count: number(total.unsized) }) : '',
      tVars('dest.places', { owners: number(total.owners), addresses: number(total.addresses) }),
      total.newOwners ? tVars('dest.newOwners', { period: periodBefore(), count: number(total.newOwners) }) : '',
    ])
  );
  return boxes;
}

function entryName(entry) {
  if (entry.kind === 'review') return t('dest.review');
  if (entry.kind === 'private') return entry.deviceName ? `${entry.deviceName} (${entry.address})` : entry.address;
  return entry.name || t(entry.kind === 'special' ? 'dest.special' : 'dest.unknown');
}

function entryPlace(entry) {
  const [first] = entry.countries;
  const country = !first ? '' : entry.countryCount > 1
    ? tVars('dest.countries', { country: countryName(first), count: entry.countryCount - 1 }) : countryName(first);
  const badge = entry.kind === 'review' ? t('log.badge.warn') : entry.threat ? t(entry.threat.confidence === 'low' ? 'log.badge.warn' : 'log.badge.danger') : '';
  return [badge, entry.network || '', country].filter(Boolean).join(' · ');
}

const escaped = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The log narrowed to this card; null when no filter can say it. */
function filtersFor(entry) {
  if (entry.address) return { dst: { mode: 'contains', value: entry.name === entry.address || entry.kind === 'private' ? entry.address : entry.name } };
  if (entry.kind === 'unknown') return { org: { mode: 'regex', value: '^$' } };
  if (entry.kind !== 'owner') return null;
  return { org: entry.orgs.length > 1
    ? { mode: 'regex', value: `^(${entry.orgs.map(escaped).join('|')})$` } : { mode: 'contains', value: entry.orgs[0] || entry.name } };
}

/**
 * The log lists a connection under the time it was last seen, and one still
 * open has moved on since this was read (a device's period even ends at the
 * last full hour). So a period that ended just now goes up to now there.
 */
function logRange() {
  return { from: result.from, until: loadedAt - result.to <= HOUR + 2 * MINUTE ? Date.now() : result.to };
}

function showLog(filters = {}, threat = null) {
  const range = logRange();
  if (subject.mac) openLog(range, { mac: subject.mac, ip: result.ip, filters, threat });
  else {
    openLog(range, { threat, filters: { app: { mode: 'startsWith', value: subject.app }, ...filters } },
      { sourceKind: 'agent', sourceId: subject.agentId });
  }
}

function showEvidence(entry, target = entry.targets[0]) {
  showThreatDetail({ dataset: { threat: JSON.stringify({
    threat: entry.threat, src: entry.source || '', srcLabel: subjectName(), srcMac: subject.mac || '',
    dst: entry.address, dstHost: target?.host || '', dport: target?.ports.join(', ') ?? '', proto: '',
    country: entry.countries[0] || '', org: entry.orgs[0] || '', firstSeen: entry.firstAt || 0, lastSeen: entry.lastAt || 0,
  }) } });
}

function barLine(label, value, most, text, className) {
  const bar = element('u', '', className);
  bar.style.width = value ? `${Math.max(value / most * 100, 1)}%` : '0';
  return [element('span', label), bar, element('b', text)];
}

function whenText(entry) {
  if (entry.firstAt == null) return entry.lastAt ? tVars('dest.lastSeen', { time: timeText(entry.lastAt) }) : '';
  if (entry.busy) return tVars('dest.busy', { span: spanText(entry.busy.from, entry.busy.to) });
  return entry.mostOfPeriod ? t('dest.mostOfPeriod') : spanText(entry.firstAt, entry.lastAt);
}

function noteLine(entry) {
  const note = element('p', '', 'app-dest-note');
  const parts = [];
  if (entry.threat) parts.push(element('em', tVars('dest.threat', { source: entry.threat.source })));
  if (entry.kind === 'review') parts.push(t('dest.reviewWhy'));
  // A device's bar carries its count already.
  const isApp = !subject.mac;
  const fresh = isApp ? entry.before && !entry.before.flows : entry.before === 0;
  if (fresh && ['owner', 'private', 'threat'].includes(entry.kind)) {
    parts.push(element('em', tVars('dest.newOwner', { period: periodBefore() })));
  }
  parts.push(whenText(entry));
  if (isApp) parts.push(flowCount(entry.flows));
  if (isApp && entry.unsized) parts.push(tVars('dest.unsized', { count: number(entry.unsized) }));
  if (!fresh && entry.before != null) {
    parts.push(tVars('dest.wasNone', { period: periodBefore(), 
      value: isApp ? `${t(order === 'bytesOut' ? 'dest.sent' : 'dest.received')} ${formatBytes(entry.before[order])}` : flowCount(entry.before) }));
  }
  parts.filter(Boolean).forEach((part, index) => {
    if (index) note.append(' · ');
    note.append(part);
  });
  return note;
}

function portText({ ports, portCount }) {
  const port = ports.join(', ');
  return portCount > ports.length ? tVars('dest.ports', { port, count: number(portCount - ports.length) }) : tVars('dest.port', { port });
}

function targetRow(target) {
  const row = element('div');
  const name = element('span', target.host || target.address);
  const address = target.addresses > 1
    ? tVars('dest.addresses', { address: target.address, count: target.addresses - 1 }) : target.address;
  name.appendChild(element('small', [target.host ? address : t('dest.noName'), portText(target)].join(' · ')));
  const amounts = element('b');
  if (subject.mac) amounts.textContent = tVars('dest.lastSeen', { time: timeText(target.lastAt) });
  else if (target.unsized === target.flows) amounts.textContent = t('dest.noAmount');
  else amounts.append(tVars('dest.out', { bytes: formatBytes(target.bytesOut) }), element('br'), tVars('dest.in', { bytes: formatBytes(target.bytesIn) }));
  const { evidence } = target;
  if (evidence) {
    const why = button(t('dest.evidence'), () => showEvidence({
      ...evidence, address: target.address, countries: [evidence.country], orgs: [evidence.org],
    }, target));
    why.setAttribute('aria-label', `${t('dest.evidence')}: ${target.host || target.address}`);
    amounts.append(element('br'), why);
  }
  row.append(name, amounts);
  return row;
}

function destinationCard(entry, most) {
  const key = `${entry.kind} ${entry.address || entry.name} ${entry.name}`;
  const isOpen = opened.has(key);
  const card = element('article', '', `app-dest-card${entry.threat ? ' is-threat' : ''}${isOpen ? ' is-open' : ''}`);
  const head = element('div', '', 'app-dest-name');
  head.append(element('strong', entryName(entry)), element('span', entryPlace(entry)));
  card.appendChild(head);
  if (subject.mac) {
    // The log knows a listed address was reached, but not how often.
    if (entry.flows != null) {
      const bars = element('div', '', 'app-dest-bars');
      bars.append(...barLine(t('dest.flows'), entry.flows, most, flowCount(entry.flows), 'is-sent'));
      card.appendChild(bars);
    }
  } else if (entry.unsized === entry.flows) {
    card.appendChild(element('p', t('dest.noAmount'), 'app-dest-note'));
  } else {
    const bars = element('div', '', 'app-dest-bars');
    bars.append(...barLine(t('dest.sent'), entry.bytesOut, most, formatBytes(entry.bytesOut), 'is-sent'),
      ...barLine(t('dest.received'), entry.bytesIn, most, formatBytes(entry.bytesIn), 'is-received'));
    card.appendChild(bars);
  }
  card.appendChild(noteLine(entry));
  if (isOpen) {
    const breakdown = element('div', '', 'app-dest-targets');
    breakdown.append(...entry.targets.map(targetRow));
    card.appendChild(breakdown);
    if (entry.targetCount > entry.targets.length) {
      card.appendChild(element('p', tVars('dest.moreTargets', { count: number(entry.targetCount - entry.targets.length) }), 'app-dest-note'));
    }
  }
  const actions = element('div', '', 'app-dest-actions');
  if (entry.threat) actions.appendChild(button(t('dest.evidence'), () => showEvidence(entry)));
  if (entry.targetCount) {
    const toggle = button(isOpen ? t('dest.close') : tVars('dest.breakdown', { count: number(entry.targetCount) }), () => {
      if (isOpen) opened.delete(key); else opened.add(key);
      render();
      document.querySelector(`#app-destinations-content [data-card="${CSS.escape(key)}"]`)?.focus();
    });
    toggle.dataset.card = key;
    toggle.setAttribute('aria-expanded', String(isOpen));
    actions.appendChild(toggle);
  }
  const weak = entry.kind === 'review';
  const filters = weak ? {} : filtersFor(entry);
  if (filters) actions.appendChild(button(t('ai.verdict.openLog'), () => showLog(filters, weak ? 'warn' : null), 'daily-changes-open'));
  card.appendChild(actions);
  return card;
}

function destinationList() {
  const byAmount = subject.mac ? 'flows' : order;
  const rank = entry => (entry.kind === 'threat' ? 1 : 0);
  const entries = [...result.entries].sort((a, b) => rank(b) - rank(a) || b[byAmount] - a[byAmount]);
  // Weak matches do not lead the list, but are never behind "show the others".
  const weak = entries.findIndex(entry => entry.kind === 'review');
  if (weak >= CARDS_SHOWN) entries.splice(CARDS_SHOWN - 1, 0, ...entries.splice(weak, 1));
  const most = subject.mac ? Math.max(1, ...entries.map(entry => entry.flows || 0))
    : Math.max(1, ...entries.map(entry => Math.max(entry.bytesOut, entry.bytesIn)));
  const head = element('div', '', 'app-dest-list-head');
  head.appendChild(element('h4', tVars('dest.list', { count: number(entries.length + result.rest.count) })));
  if (!subject.mac) {
    const sorts = element('div', '', 'app-dest-sort');
    sorts.setAttribute('role', 'group');
    sorts.setAttribute('aria-label', t('dest.order'));
    for (const [field, key] of [['bytesOut', 'dest.bySent'], ['bytesIn', 'dest.byReceived']]) {
      const sort = button(t(key), () => { order = field; render(); document.querySelector(`[data-dest-order="${field}"]`)?.focus(); });
      sort.dataset.destOrder = field;
      sort.setAttribute('aria-pressed', String(order === field));
      sorts.appendChild(sort);
    }
    head.appendChild(sorts);
  }
  const grid = element('div', '', 'app-dest-grid');
  grid.append(...(showAll ? entries : entries.slice(0, CARDS_SHOWN)).map(entry => destinationCard(entry, most)));
  const parts = [head, grid];
  if (!showAll && entries.length > CARDS_SHOWN) {
    parts.push(button(tVars('volume.showAll', { count: number(entries.length - CARDS_SHOWN) }), () => {
      showAll = true;
      render();
      // The button is gone; go on from the first card it brought.
      document.querySelectorAll('#app-destinations-content .app-dest-card')[CARDS_SHOWN]?.querySelector('button')?.focus();
    }, 'app-dest-all'));
  }
  return parts;
}

function footLines() {
  const lines = [];
  if (result.recordedFrom) lines.push(tVars('dest.recordedFrom', { time: new Date(result.recordedFrom).toLocaleString(currentLang) }));
  if (subject.mac && loadedAt - result.to > 2 * MINUTE && loadedAt - result.to <= HOUR + 2 * MINUTE) {
    lines.push(tVars('dest.toHour', { time: timeText(result.to) }));
  }
  const { rest } = result;
  if (rest.count) {
    lines.push(subject.mac ? tVars('dest.restCount', { count: number(rest.count), flows: number(rest.flows) })
      : tVars('dest.rest', { count: number(rest.count), sent: formatBytes(rest.bytesOut), received: formatBytes(rest.bytesIn) }));
  }
  const state = subject.mac ? result.previous : result.previous.state;
  if (state === 'short') lines.push(t('dest.short'));
  if (state === 'notKept') lines.push(t('dest.notKept'));
  if (state === 'silent') lines.push(t('dest.notComparedSilent'));
  if (state === 'sent') lines.push(t('dest.sentOnly'));
  if (subject.mac) {
    lines.push(t('dest.footDevice'), t('dest.footCount'));
    if (result.sharedMac) lines.push(t('dest.sharedMac'));
  } else {
    lines.push(t('dest.footAgent'));
  }
  return [...lines, t('dest.footOwner')];
}

const subjectName = () => (subject.mac ? result?.name || subject.name || subject.mac : subject.app);

function renderHead() {
  const title = document.getElementById('app-destinations-title');
  const from = subject.mac ? t('changes.fromRouter') : subject.hostName || subject.agentId.slice(0, 8);
  const shown = result || period;
  title.replaceChildren(subjectName(), element('small', `${from} · ${tVars('dest.between', { from: formatStamp(shown.from), to: formatStamp(shown.to) })}`));
  for (const preset of document.querySelectorAll('[data-dest-period]')) {
    preset.setAttribute('aria-pressed', String(preset.dataset.destPeriod === period.preset));
  }
}

function render() {
  if (!subject) return;
  renderHead();
  const content = document.getElementById('app-destinations-content');
  if (!result) {
    content.replaceChildren(element('p', t(failed ? 'dest.failed' : 'dest.loading'), 'daily-changes-note'));
    return;
  }
  const silent = result.silentSince == null ? []
    : [element('p', tVars('dest.silent', { time: formatStamp(result.silentSince) }), 'app-dest-silent')];
  if (!result.entries.length) {
    const why = subject.mac ? (result.hasAgent ? 'dest.hasAgent' : 'dest.noneDevice')
      : result.silentSince != null && result.silentSince <= result.from ? 'dest.noneSilent' : 'dest.none';
    content.replaceChildren(...silent, element('p', t(why), 'daily-changes-note'));
    return;
  }
  const more = element('div', '', 'daily-changes-more');
  const foot = element('p', '', 'daily-changes-foot');
  footLines().forEach((line, index) => { if (index) foot.appendChild(element('br')); foot.append(line); });
  more.appendChild(foot);
  content.replaceChildren(...silent, ...(subject.mac ? [] : [appTotals()]), ...destinationList(), more);
}

async function load() {
  const generation = ++requestGeneration;
  result = null;
  failed = false;
  render();
  const range = { from: String(Math.floor(period.from)), to: String(Math.floor(period.to)) };
  const path = subject.mac ? `/api/device-destinations?${new URLSearchParams({ mac: subject.mac, ...range })}`
    : `/api/agents/app-destinations?${new URLSearchParams({ agentId: subject.agentId, app: subject.app, ...range })}`;
  try {
    const response = await apiFetch(`${_BASE}${path}`);
    if (!response.ok) throw new Error(String(response.status));
    const body = await response.json();
    if (generation !== requestGeneration) return;
    loadedAt = Date.now();
    result = !subject.mac ? body : body.recorded || { ...period, entries: [], hasAgent: false };
  } catch {
    if (generation !== requestGeneration) return;
    failed = true;
  }
  render();
}

function choosePeriod(preset) {
  const to = Date.now();
  period = { from: to - PRESETS[preset], to, preset };
  showAll = false;
  opened.clear();
  load();
}

/** Where the reader stood, so that going back does not lose the place. */
function placeIn(view) {
  const container = document.querySelector('.view-active');
  const scrolled = container ? [container, ...container.querySelectorAll('*')]
    .filter(node => node.scrollTop > 0).map(node => [node, node.scrollTop]) : [];
  return { view, scrolled, page: window.scrollY, focus: document.activeElement, focusKey: document.activeElement?.dataset?.place };
}

function goBack() {
  const place = returnTo || { view: 'ai', scrolled: [], page: 0, focus: null };
  returnTo = null;
  requestGeneration += 1;
  switchView(place.view);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    for (const [node, top] of place.scrolled) node.scrollTop = top;
    window.scrollTo(0, place.page);
    // The list may have been drawn again meanwhile: then the same button in it.
    const target = place.focus?.isConnected && place.focus !== document.body ? place.focus
      : place.focusKey && document.querySelector(`[data-place="${CSS.escape(place.focusKey)}"]`);
    (target || document.getElementById(`btn-${place.view}`))?.focus({ preventScroll: true });
  }));
}

function open({ from, to, preset = '24h', ...about }) {
  if (currentView !== 'destinations') returnTo = placeIn(currentView);
  subject = about;
  order = 'bytesOut';
  switchView('destinations');
  window.scrollTo(0, 0);
  document.getElementById('app-destinations-scroll').scrollTop = 0;
  if (from != null) {
    period = { from, to, preset: null };
    showAll = false;
    opened.clear();
    load();
  } else {
    choosePeriod(preset);
  }
  document.getElementById('app-destinations-title').focus({ preventScroll: true });
}

function initAppDestinations() {
  window.addEventListener('egressview:destinations', event => open(event.detail));
  document.getElementById('app-destinations-back').addEventListener('click', goBack);
  for (const preset of document.querySelectorAll('[data-dest-period]')) {
    preset.addEventListener('click', () => choosePeriod(preset.dataset.destPeriod));
  }
  window.addEventListener('egressview:language-change', render);
}

initAppDestinations();
