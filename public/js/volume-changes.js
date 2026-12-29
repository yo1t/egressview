// ─── How much more or less than another day (P3-216) ─────────────────────────
//
// Below "different from usual", for the day chosen there. That list says what
// was new; this one says what grew or shrank, beside the day before or the
// same weekday a week earlier. Where a day's record has a hole, the amount is
// shown and the difference is not claimed.
import { t, tVars, currentLang } from './i18n.js?v=__ASSET_VERSION__';
import { _BASE } from './utils.js?v=__ASSET_VERSION__';
import { apiFetch } from './auth-socket.js?v=__ASSET_VERSION__';
import { formatBytes } from './agent-view.js?v=__ASSET_VERSION__';
import { openLog } from './daily-changes.js?v=__ASSET_VERSION__';

const FRESH_MS = 10 * 60 * 1000;
const ROWS_SHOWN = 4;

let daysBefore = 1;
let day = null;                // the range chosen in the list above
let loaded = null;             // { key, at, changes }
let failed = false;
let requestGeneration = 0;
const opened = new Set();      // lists shown in full

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** The same calendar day `count` days earlier, so clock changes do not shift it. */
function dayBefore(from, count) {
  const start = new Date(from);
  return new Date(start.getFullYear(), start.getMonth(), start.getDate() - count).getTime();
}

const dayLabel = at => new Date(at).toLocaleDateString(currentLang, { month: 'numeric', day: 'numeric', weekday: 'short' });
const number = value => Number(value).toLocaleString(currentLang);
const flowCount = value => tVars('volume.count', { count: number(value) });

/** "5.8 times", "33% less": how the later amount reads beside the earlier. */
function difference(now, before, zeroText) {
  if (!before) return now ? zeroText : t('volume.same');
  const ratio = now / before;
  if (ratio >= 2) return tVars('volume.times', { times: number(Math.round(ratio * 10) / 10) });
  const percent = Math.round(Math.abs(ratio - 1) * 100);
  if (!percent) return t('volume.same');
  return tVars(ratio > 1 ? 'volume.more' : 'volume.less', { percent });
}

function totalBox(title, value, change, notes) {
  const box = element('div', '', 'volume-changes-box');
  const line = element('div', '', 'volume-changes-number');
  line.append(element('strong', value), element('span', change));
  box.append(element('h4', title), line);
  for (const note of notes.filter(Boolean)) box.appendChild(element('small', note));
  return box;
}

function changeRow({ name, now, before, format, zeroText, note, onClick }) {
  const row = element('button', '', 'volume-changes-row');
  row.type = 'button';
  row.title = tVars('volume.open', { name });
  const line = element('span', '', 'volume-changes-line');
  line.append(element('span', name), element('strong', difference(now, before, zeroText)));
  row.appendChild(line);
  const most = Math.max(now, before, 1);
  for (const [value, className] of [[now, ''], [before, ' is-before']]) {
    const bar = element('span', '', `volume-changes-bar${className}`);
    bar.style.width = `${Math.max(value / most * 100, 0.8)}%`;
    row.appendChild(bar);
  }
  row.appendChild(element('small', tVars('volume.moved', { before: format(before), after: format(now) })));
  if (note) row.appendChild(element('small', note));
  row.addEventListener('click', onClick);
  return row;
}

function listBox(key, title, rows, changes) {
  const box = element('div', '', 'volume-changes-box volume-changes-list');
  const legend = element('div', '', 'volume-changes-key');
  for (const [at, className] of [[changes.from, ''], [changes.beforeFrom, 'is-before']]) {
    const entry = element('span');
    entry.append(element('i', '', className), dayLabel(at));
    legend.appendChild(entry);
  }
  const grid = element('div', '', 'volume-changes-rows');
  grid.append(...(opened.has(key) ? rows : rows.slice(0, ROWS_SHOWN)));
  box.append(element('h4', title), legend, grid);
  if (rows.length > ROWS_SHOWN && !opened.has(key)) {
    const more = element('button', tVars('volume.showAll', { count: rows.length - ROWS_SHOWN }), 'volume-changes-all');
    more.type = 'button';
    more.addEventListener('click', () => { opened.add(key); render(); });
    box.appendChild(more);
  }
  return box;
}

/** Why router records of the two days cannot be compared. */
function routerReason({ coverage, beforeCoverage }, changes) {
  const [share, at] = coverage < beforeCoverage ? [coverage, changes.from] : [beforeCoverage, changes.beforeFrom];
  const percent = Math.floor(share * 100);
  return percent < 1 ? tVars('volume.notKept', { day: dayLabel(at) })
    : tVars('volume.partial', { day: dayLabel(at), percent });
}

function totals(changes) {
  const boxes = [];
  const before = dayLabel(changes.beforeFrom);
  const { router } = changes;
  if (router) {
    const reason = router.comparable ? '' : routerReason(router, changes);
    const box = (title, key, format, zeroText) => totalBox(t(title), format(router.now[key]),
      router.comparable ? difference(router.now[key], router.before[key], zeroText) : t('volume.cannot'),
      [reason || tVars('volume.was', { day: before, value: format(router.before[key]) })]);
    const zero = tVars('volume.fromZero', { day: before });
    boxes.push(box('volume.flows', 'flows', flowCount, zero));
    boxes.push(box('volume.destinations', 'destinations', value => tVars('volume.places', { count: number(value) }), zero));
  }
  if (changes.agents.length) {
    const compared = changes.agents.filter(agent => agent.comparable);
    const counted = compared.length ? compared : changes.agents;
    const sum = key => counted.reduce((total, agent) => total + agent[key], 0);
    const left = changes.agents.length - compared.length;
    boxes.push(totalBox(tVars('volume.agentsSent', { count: counted.length }), formatBytes(sum('bytesOut')),
      compared.length ? difference(sum('bytesOut'), sum('beforeBytesOut'), tVars('volume.noneSent', { day: before })) : t('volume.cannot'),
      compared.length
        ? [tVars('volume.was', { day: before, value: formatBytes(sum('beforeBytesOut')) }),
          left ? tVars('volume.agentsSome', { day: before, count: left }) : '']
        : [tVars('volume.notKept', { day: before })]));
  }
  return boxes;
}

function orgLists(changes) {
  const zeroText = tVars('volume.fromZero', { day: dayLabel(changes.beforeFrom) });
  const row = entry => changeRow({
    name: entry.org, now: entry.flows, before: entry.before, format: flowCount, zeroText,
    onClick: () => openLog(day, { filters: { org: { mode: 'contains', value: entry.org } } }),
  });
  const { orgs } = changes.router;
  return [
    orgs.grownCount && listBox('grownOrgs', tVars('volume.grownOrgs', { count: orgs.grownCount }), orgs.grown.map(row), changes),
    orgs.shrunkCount && listBox('shrunkOrgs', tVars('volume.shrunkOrgs', { count: orgs.shrunkCount }), orgs.shrunk.map(row), changes),
  ].filter(Boolean);
}

function deviceLists(changes) {
  const zeroText = tVars('volume.fromZero', { day: dayLabel(changes.beforeFrom) });
  const row = device => {
    const name = device.name || (device.vendor ? `${device.vendor} (${device.ip})` : tVars('changes.unnamed', { ip: device.ip }));
    return changeRow({
      name, now: device.flows, before: device.before, format: flowCount, zeroText,
      note: device.mover ? tVars('volume.mover', { org: device.mover.org }) : '',
      onClick: () => openLog(day, { mac: device.mac, ip: device.ip }),
    });
  };
  const { devices } = changes;
  return [
    devices.grownCount && listBox('grownDevices', tVars('volume.grownDevices', { count: devices.grownCount }), devices.grown.map(row), changes),
    devices.shrunkCount && listBox('shrunkDevices', tVars('volume.shrunkDevices', { count: devices.shrunkCount }), devices.shrunk.map(row), changes),
  ].filter(Boolean);
}

function agentList(changes) {
  const before = dayLabel(changes.beforeFrom);
  const agents = changes.agents.filter(agent => agent.comparable).sort((a, b) => b.bytesOut - a.bytesOut);
  if (!agents.length) return [];
  return [listBox('perAgent', t('volume.perAgent'), agents.map(agent => changeRow({
    name: agent.hostName || agent.agentId.slice(0, 8), now: agent.bytesOut, before: agent.beforeBytesOut,
    format: formatBytes, zeroText: tVars('volume.noneSent', { day: before }),
    onClick: () => openLog(day, {}, { sourceKind: 'agent', sourceId: agent.agentId }),
  })), changes)];
}

/** Which applications sent it; a row leads to where it went. */
function appList(changes) {
  if (!changes.apps.length) return [];
  const zeroText = tVars('volume.noneSent', { day: dayLabel(changes.beforeFrom) });
  // The records with destinations are kept seven days, the amounts longer.
  const kept = changes.from >= Date.now() - 7 * 24 * 60 * 60 * 1000;
  return [listBox('perApp', t('volume.perApp'), changes.apps.map(app => changeRow({
    name: app.processName, now: app.bytesOut, before: app.beforeBytesOut, format: formatBytes, zeroText,
    note: app.hostName || app.agentId.slice(0, 8),
    onClick: () => {
      if (kept) {
        window.dispatchEvent(new CustomEvent('egressview:destinations', { detail: {
          agentId: app.agentId, hostName: app.hostName, app: app.processName, from: changes.from, to: changes.to,
        } }));
      } else {
        openLog(day, { filters: { app: { mode: 'startsWith', value: app.processName } } }, { sourceKind: 'agent', sourceId: app.agentId });
      }
    },
  })), changes)];
}

function footLines(changes) {
  const lines = [];
  if (changes.to < day.to) {
    lines.push(tVars('volume.through', {
      time: new Date(changes.to).toLocaleTimeString(currentLang, { hour: 'numeric', minute: '2-digit' }),
      day: dayLabel(changes.beforeFrom),
    }));
  }
  const { devices, router } = changes;
  if (router?.comparable && devices && !devices.comparable) {
    lines.push(devices.startedAt != null && devices.startedAt > changes.beforeFrom
      ? tVars('volume.devicesSince', { day: dayLabel(devices.startedAt) }) : t('volume.devicesPartial'));
  }
  if (devices?.sharedMac) lines.push(tVars('volume.sharedMac', { count: devices.sharedMac }));
  if (router) lines.push(t('volume.foot'));
  if (router?.now.unknownFlows) lines.push(tVars('volume.unknown', { count: number(router.now.unknownFlows) }));
  return lines;
}

function render() {
  const title = document.getElementById('volume-changes-title');
  const body = document.getElementById('volume-changes-body');
  title.textContent = day ? tVars('volume.titleDay', { day: dayLabel(day.from) }) : t('volume.title');
  document.getElementById('volume-changes-against').setAttribute('aria-label', t('volume.against'));
  for (const button of document.querySelectorAll('[data-volume-against]')) {
    button.setAttribute('aria-pressed', String(Number(button.dataset.volumeAgainst) === daysBefore));
  }
  if (!day || !loaded || loaded.key !== `${day.from}/${daysBefore}`) {
    body.replaceChildren(element('p', t(failed ? 'volume.failed' : 'volume.loading'), 'daily-changes-note'));
    return;
  }
  const { changes } = loaded;
  if (changes.to <= changes.from) {
    body.replaceChildren(element('p', t('volume.tooEarly'), 'daily-changes-note'));
    return;
  }
  const parts = [];
  const boxes = element('div', '', 'volume-changes-totals');
  boxes.append(...totals(changes));
  parts.push(boxes);
  if (changes.router?.comparable) {
    const withDevices = Boolean(changes.devices?.comparable);
    const lists = [...orgLists(changes), ...(withDevices ? deviceLists(changes) : [])];
    parts.push(...(lists.length ? lists
      : [element('p', t(withDevices ? 'volume.none' : 'volume.noneOrgs'), 'daily-changes-note')]));
  }
  parts.push(...agentList(changes), ...appList(changes));
  const foot = element('p', '', 'daily-changes-foot');
  footLines(changes).forEach((line, index) => { if (index) foot.appendChild(element('br')); foot.append(line); });
  parts.push(foot);
  body.replaceChildren(...parts);
}

async function load({ force = false } = {}) {
  if (!day) return;
  const key = `${day.from}/${daysBefore}`;
  if (!force && loaded?.key === key && Date.now() - loaded.at < FRESH_MS) { render(); return; }
  const generation = ++requestGeneration;
  if (loaded?.key !== key) opened.clear();
  failed = false;
  render();
  try {
    const query = new URLSearchParams({
      from: String(day.from), to: String(day.to), against: String(dayBefore(day.from, daysBefore)),
    });
    const response = await apiFetch(`${_BASE}/api/volume-changes?${query}`);
    if (!response.ok) throw new Error(String(response.status));
    const changes = await response.json();
    if (generation !== requestGeneration) return;
    loaded = { key, at: Date.now(), changes };
  } catch {
    if (generation !== requestGeneration) return;
    failed = true;
    loaded = null;
  }
  render();
}

function initVolumeChanges() {
  window.addEventListener('egressview:changes-day', event => {
    day = event.detail.range;
    load({ force: event.detail.force });
  });
  for (const button of document.querySelectorAll('[data-volume-against]')) {
    button.addEventListener('click', () => { daysBefore = Number(button.dataset.volumeAgainst); load(); });
  }
  window.addEventListener('egressview:language-change', render);
  render();
}

initVolumeChanges();

export { difference };
