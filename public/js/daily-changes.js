// ─── What was different from usual that day (P3-216) ─────────────────────────
//
// One card per device, above the AI analysis; no AI is involved. Devices only
// a router sees are compared by country, port and site. Agents' computers are
// listed from what their Agent put forward and from their apps' sent bytes.
// Above the cards: what several devices started using on the same day (P3-195).
import { t, tVars, currentLang } from './i18n.js?v=__ASSET_VERSION__';
import { _BASE } from './utils.js?v=__ASSET_VERSION__';
import { apiFetch } from './auth-socket.js?v=__ASSET_VERSION__';
import { switchView } from './view-tabs.js?v=__ASSET_VERSION__';
import { selectCustomRange } from './time-filter.js?v=__ASSET_VERSION__';
import { openLogFor } from './log.js?v=__ASSET_VERSION__';
import { setDisplayScope } from './display-scope.js?v=__ASSET_VERSION__';
import { formatBytes } from './agent-view.js?v=__ASSET_VERSION__';

const DAYS_BACK = 13;          // the API answers for 14 days
const ROWS_PER_CARD = 4;
// The tab is reopened often; the day before does not change in ten minutes.
const FRESH_MS = 10 * 60 * 1000;

let daysAgo = 1;               // yesterday is the newest day that has ended
let loaded = null;             // { key, at, changes, candidates }
let failed = false;
let requestGeneration = 0;

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** The reader's own calendar day, `ago` days back. */
function dayRange(ago, now = new Date()) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ago);
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ago + 1);
  return {
    from: start.getTime(), to: end.getTime(),
    // Agents name a candidate's day by its UTC date.
    utcDate: Date.UTC(start.getFullYear(), start.getMonth(), start.getDate()),
  };
}

function countryName(code) {
  try {
    return new Intl.DisplayNames([currentLang], { type: 'region' }).of(code) || code;
  } catch {
    return code;
  }
}

function listed(values, total) {
  const list = values.join(t('changes.separator'));
  return total > values.length ? tVars('changes.andMore', { list, count: total - values.length }) : list;
}

/** "Only Japan and the US before", or a count when there are many. */
function knownText(known, count, manyKey) {
  if (!count) return '';
  return count > known.length
    ? tVars(manyKey, { count }) : tVars('changes.knownOnly', { list: known.join(t('changes.separator')) });
}

function whyRow(chipKey, text, details = [], { info = false } = {}) {
  const row = element('div', '', 'daily-changes-why');
  const body = element('div', text);
  for (const detail of details.filter(Boolean)) body.appendChild(element('small', detail));
  row.append(element('span', t(chipKey), `daily-changes-chip${info ? ' is-info' : ''}`), body);
  return row;
}

function cardShell(name, sourceKey) {
  const card = element('article', '', 'daily-changes-card');
  const head = element('div', '', 'daily-changes-name');
  head.append(element('strong', name), element('span', t(sourceKey)));
  card.appendChild(head);
  return card;
}

function actionButton(textKey, onClick) {
  const button = element('button', t(textKey), 'daily-changes-open');
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

function deviceName(device) {
  return device.name || tVars('changes.unnamed', { ip: device.ip });
}

/**
 * The log keeps a connection under its latest time, so one that was new that
 * day and is still in use sits at now: the period runs from that day to now,
 * unless the caller names its end.
 */
function openLog(range, options, scope = null) {
  setDisplayScope(scope, { emit: false });
  selectCustomRange(range.from, range.until ?? Date.now());
  openLogFor(options);
}

/** With one new country or one new port, show exactly those rows. */
function filtersFor(device) {
  if (device.newCountryCount === 1 && !device.newPortCount) {
    return { country: { mode: 'contains', value: device.newCountries[0].value } };
  }
  if (device.newPortCount === 1 && !device.newCountryCount) {
    return { dport: { mode: 'contains', value: String(device.newPorts[0].value) } };
  }
  return {};
}

function deviceCard(device, range) {
  const card = cardShell(deviceName(device), 'changes.fromRouter');
  const target = (values, count) => (count === 1 ? tVars('changes.target', { target: values[0].target }) : '');
  if (device.newCountryCount) {
    card.appendChild(whyRow('changes.newCountry',
      listed(device.newCountries.map(entry => countryName(entry.value)), device.newCountryCount),
      [target(device.newCountries, device.newCountryCount),
        knownText(device.knownCountries.map(countryName), device.knownCountryCount, 'changes.knownCountries')]));
  }
  if (device.newPortCount) {
    card.appendChild(whyRow('changes.newPort',
      listed(device.newPorts.map(entry => String(entry.value)), device.newPortCount),
      [target(device.newPorts, device.newPortCount),
        knownText(device.knownPorts, device.knownPortCount, 'changes.knownPorts')]));
  }
  if (device.newSiteCount) {
    card.appendChild(whyRow('changes.newSite', listed(device.newSites.slice(0, 1), device.newSiteCount), [], { info: true }));
  }
  const actions = element('div', '', 'daily-changes-actions');
  actions.appendChild(actionButton('changes.open',
    () => openLog(range, { mac: device.mac, ip: device.ip, filters: filtersFor(device) })));
  card.appendChild(actions);
  return card;
}

async function saveAnswer(agentId, entry, answer, status) {
  try {
    const response = await apiFetch(
      `${_BASE}/api/agents/outbound-candidates/${encodeURIComponent(agentId)}/${encodeURIComponent(entry.candidateId)}/answer`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        // The note goes back with the answer: leaving it out would erase it.
        body: JSON.stringify(entry.note ? { answer, note: entry.note } : { answer }),
      }
    );
    if (!response.ok) throw new Error(String(response.status));
    entry.answer = answer;
    entry.answeredHere = true;
    render();
  } catch {
    status.textContent = t('changes.saveFailed');
  }
}

function candidateRow(agentId, entry) {
  const machine = entry.kind === 'machine';
  const bytes = formatBytes(entry.bytesOut);
  const row = whyRow(entry.kind === 'newPair' ? 'changes.newSite' : 'changes.aboveUsual',
    machine ? tVars('changes.computerSent', { bytes })
      : tVars('changes.sent', { app: entry.application || '?', bytes }),
    [entry.destination ? tVars('changes.target', { target: entry.destination }) : '',
      entry.usualBytesOut != null ? tVars('changes.usualCandidate', { bytes: formatBytes(entry.usualBytesOut) }) : '']);
  const answers = element('div', '', 'daily-changes-answers');
  const status = element('small');
  status.setAttribute('role', 'status');
  for (const answer of ['expected', 'investigate']) {
    const button = element('button', t(`agents.candidates.${answer}`));
    button.type = 'button';
    button.setAttribute('aria-pressed', String(entry.answer === answer));
    // Pressing the chosen one again takes the answer back.
    button.addEventListener('click', () => saveAnswer(agentId, entry, entry.answer === answer ? null : answer, status));
    answers.appendChild(button);
  }
  row.lastChild.append(answers, status);
  return row;
}

/** What to show for one Agent: its own candidates first, then what the bytes add. */
function agentRows(agent, candidates) {
  const open = candidates.filter(entry => entry.answer !== 'expected' || entry.answeredHere);
  const named = new Set(candidates.map(entry => String(entry.application || '').toLowerCase()));
  const already = app => named.has(app.appIdentity.toLowerCase()) || named.has(app.processName.toLowerCase());
  const above = agent.aboveUsual.filter(app => !already(app));
  const fresh = agent.newApps.filter(app => !already(app));
  const days = agent.historyDays;
  const rows = [
    ...open.map(entry => candidateRow(agent.agentId, entry)),
    ...above.map(app => whyRow('changes.aboveUsual',
      tVars('changes.sent', { app: app.processName, bytes: formatBytes(app.bytesOut) }),
      [tVars('changes.usualDay', { days, bytes: formatBytes(app.usualBytesOut) })])),
    ...fresh.map(app => whyRow('changes.newApp',
      tVars('changes.sent', { app: app.processName, bytes: formatBytes(app.bytesOut) }),
      [tVars('changes.appHistory', { days })])),
  ];
  // The lists name up to five of each; the counts say how many there were.
  const unlisted = (agent.aboveUsualCount - agent.aboveUsual.length) + (agent.newAppCount - agent.newApps.length);
  return { rows, total: rows.length + unlisted, open };
}

function agentCard(agent, { rows, total, open }, range) {
  const card = cardShell(agent.hostName || agent.agentId.slice(0, 8), 'changes.fromAgent');
  card.append(...rows.slice(0, ROWS_PER_CARD));
  if (total > ROWS_PER_CARD) {
    card.appendChild(element('div', tVars('changes.moreOnAgents', { count: total - ROWS_PER_CARD }), 'daily-changes-sub'));
  }
  const actions = element('div', '', 'daily-changes-actions');
  const destinations = [...new Set(open.map(entry => entry.destination).filter(Boolean))];
  actions.appendChild(actionButton('changes.open', () => openLog(range, {
    filters: destinations.length === 1 && total === 1 ? { dst: { mode: 'contains', value: destinations[0] } } : {},
  }, { sourceKind: 'agent', sourceId: agent.agentId })));
  if (total > ROWS_PER_CARD) actions.appendChild(actionButton('changes.openAgents', () => switchView('agents')));
  card.appendChild(actions);
  return card;
}

function foldedList(title, lines) {
  const details = element('details');
  const list = element('ul');
  for (const line of lines) list.appendChild(element('li', line));
  details.append(element('summary', title), list);
  return details;
}

const clock = at => new Date(at).toLocaleTimeString(currentLang, { hour: 'numeric', minute: '2-digit' });

/** One device's part in a shared destination; opens its connections there. */
function sharedDeviceButton(device, range) {
  const button = element('button', '', 'shared-device');
  button.type = 'button';
  const name = deviceName(device);
  button.title = tVars('changes.sharedOpen', { name });
  const line = element('span', '', 'shared-device-line');
  line.append(element('strong', name), element('span', clock(device.at)));
  const source = t(device.source === 'agent' ? 'changes.fromAgent' : 'changes.fromRouter');
  button.append(line, element('small', device.process ? `${source} · ${device.process}` : source));
  button.addEventListener('click', () => openLog(range, {
    mac: device.mac, ip: device.ip, filters: { dst: { mode: 'contains', value: device.target } },
  }));
  return button;
}

function sharedCard(entry, range) {
  const card = element('article', '', 'daily-changes-card shared-card');
  const [target] = entry.targets;
  const name = target.host || target.address;
  const ports = listed(entry.ports, entry.portCount);
  const head = element('div', '', 'daily-changes-name');
  head.append(element('strong', entry.targetCount > 1
    ? tVars('changes.sharedMoreTargets', { name, count: entry.targetCount - 1 }) : name));
  const [from, to] = [clock(entry.firstAt), clock(entry.lastAt)];
  const started = tVars(from === to ? 'changes.sharedAt' : 'changes.sharedWithin', { count: entry.deviceCount, from, to });
  let owner = t('changes.sharedOwnerUnknown');
  if (entry.kind === 'port') {
    owner = tVars('changes.sharedPortNew', { ports, org: entry.org });
  } else if (entry.org) {
    owner = tVars(entry.ownerUsers ? 'changes.sharedOwner' : 'changes.sharedOwnerNew', { org: entry.org, count: entry.ownerUsers });
  }
  const where = [target.host ? target.address : '', entry.kind !== 'port' && ports ? tVars('changes.sharedPorts', { ports }) : ''].filter(Boolean).join(' · ');
  const devices = element('div', '', 'shared-devices');
  devices.append(...entry.devices.map(device => sharedDeviceButton(device, range)));
  card.append(head, whyRow(entry.kind === 'port' ? 'changes.sharedPort' : 'changes.sharedDestination',
    started, [owner, where], { info: entry.kind === 'port' }), devices);
  if (entry.deviceCount > entry.devices.length) {
    card.appendChild(element('div', tVars('changes.sharedMoreDevices', { count: entry.deviceCount - entry.devices.length }), 'daily-changes-sub'));
  }
  return card;
}

/** The list of shared destinations, or nothing on a day without one. */
function sharedParts(shared, range) {
  if (!shared.count) return [];
  const grid = element('div', '', 'daily-changes-grid shared-grid');
  grid.append(...shared.entries.map(entry => sharedCard(entry, range)));
  const parts = [
    element('h4', tVars('changes.sharedTitle', { count: shared.count }), 'daily-changes-group'),
    element('p', t('changes.sharedAbout'), 'daily-changes-sub'), grid,
  ];
  if (shared.count > shared.entries.length) {
    parts.push(element('p', tVars('changes.sharedMore', { count: shared.count - shared.entries.length }), 'daily-changes-sub'));
  }
  return parts;
}

function sharedFootLines(shared) {
  const lines = [];
  if (!shared.count) lines.push(t(shared.agentsBehind.length ? 'changes.sharedNoneBehind' : 'changes.sharedNone'));
  for (const agent of shared.agentsBehind) {
    lines.push(tVars('changes.sharedBehind', {
      host: agent.hostName || '?',
      time: new Date(agent.deliveredAt).toLocaleString(currentLang, { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }),
    }));
  }
  if (shared.joined.length) {
    const pairs = shared.joined.map(([a, b]) => tVars('changes.sharedPair', { a: deviceName(a), b: deviceName(b) }));
    lines.push(tVars('changes.sharedJoined', { pairs: pairs.join(t('changes.separator')) }));
  }
  return [...lines, t('changes.sharedLimits')];
}

function footLines(changes, shortAgents, hasCandidates) {
  const lines = [tVars('changes.compared', { count: changes.compared })];
  for (const reason of ['shortHistory', 'noMac', 'sharedMac']) {
    if (changes.notCompared[reason]) lines.push(tVars(`changes.${reason}`, { count: changes.notCompared[reason] }));
  }
  if (shortAgents.length) lines.push(tVars('changes.agentShort', { hosts: shortAgents.map(agent => agent.hostName || '?').join(', ') }));
  if (hasCandidates && new Date().getTimezoneOffset() !== 0) {
    const midnight = new Date(Date.UTC(2026, 0, 1));
    lines.push(tVars('changes.candidateDay', {
      time: midnight.toLocaleTimeString(currentLang, { hour: 'numeric', minute: '2-digit' }),
    }));
  }
  lines.push(...sharedFootLines(changes.shared), t('changes.limits'));
  return lines;
}

function renderDay(range) {
  const label = new Date(range.from).toLocaleDateString(currentLang, { month: 'long', day: 'numeric', weekday: 'short' });
  document.getElementById('daily-changes-date').textContent = daysAgo === 0
    ? tVars('changes.today', { time: new Date(loaded?.changes?.readAt || Date.now()).toLocaleTimeString(currentLang, { hour: 'numeric', minute: '2-digit' }) })
    : label;
  document.getElementById('daily-changes-prev').disabled = daysAgo >= DAYS_BACK;
  document.getElementById('daily-changes-next').disabled = daysAgo <= 0;
}

function render() {
  const range = dayRange(daysAgo);
  const title = document.getElementById('daily-changes-title');
  const body = document.getElementById('daily-changes-body');
  renderDay(range);
  if (!loaded || loaded.from !== range.from) {
    title.textContent = t('changes.titleLoading');
    body.replaceChildren(element('p', t(failed ? 'changes.failed' : 'changes.loading'), 'daily-changes-note'));
    return;
  }
  const { changes, candidates } = loaded;
  const notable = changes.devices.filter(device => device.notable);
  const sitesOnly = changes.devices.filter(device => !device.notable);
  const agents = changes.agents.map(agent => ({ agent, shown: agentRows(agent, candidates.get(agent.agentId) || []) }));
  const cards = [
    ...agents.filter(({ shown }) => shown.total).map(({ agent, shown }) => agentCard(agent, shown, range)),
    ...notable.map(device => deviceCard(device, range)),
  ];
  title.textContent = tVars(changes.shared.count ? 'changes.titleShared' : 'changes.title',
    { count: cards.length, shared: changes.shared.count });

  const parts = sharedParts(changes.shared, range);
  if (cards.length) {
    if (parts.length) parts.push(element('h4', tVars('changes.perDevice', { count: cards.length }), 'daily-changes-group'));
    const grid = element('div', '', 'daily-changes-grid');
    grid.append(...cards);
    parts.push(grid);
  } else {
    parts.push(element('p', t('changes.none'), 'daily-changes-note'));
  }
  const more = element('div', '', 'daily-changes-more');
  if (sitesOnly.length) {
    more.appendChild(foldedList(tVars('changes.sitesOnly', { count: sitesOnly.length }),
      sitesOnly.map(device => `${deviceName(device)}: ${listed(device.newSites, device.newSiteCount)}`)));
  }
  const smallCount = changes.agents.reduce((sum, agent) => sum + agent.smallNewAppCount, 0);
  if (smallCount) {
    more.appendChild(foldedList(tVars('changes.smallApps', { count: smallCount }),
      changes.agents.filter(agent => agent.smallNewAppCount).map(agent => `${agent.hostName || '?'}: ${
        listed(agent.smallNewApps.map(app => app.processName), agent.smallNewAppCount)}`)));
  }
  const answered = changes.agents.flatMap(agent => (candidates.get(agent.agentId) || [])
    .filter(entry => entry.answer === 'expected' && !entry.answeredHere)
    .map(entry => `${agent.hostName || '?'}: ${[entry.application, entry.destination].filter(Boolean).join(' → ')}`));
  if (answered.length) more.appendChild(foldedList(tVars('changes.answered', { count: answered.length }), answered));
  const foot = element('p', '', 'daily-changes-foot');
  footLines(changes, changes.agents.filter(agent => !agent.comparable), [...candidates.values()].some(list => list.length))
    .forEach((line, index) => { if (index) foot.appendChild(element('br')); foot.append(line); });
  more.appendChild(foot);
  parts.push(more);
  body.replaceChildren(...parts);
}

async function readJson(path) {
  const response = await apiFetch(`${_BASE}${path}`);
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

/** The amounts below the list are for the same day (volume-changes.js). */
function announceDay(range, force) {
  window.dispatchEvent(new CustomEvent('egressview:changes-day', { detail: { range, force } }));
}

async function loadDailyChanges({ force = false } = {}) {
  const range = dayRange(daysAgo);
  if (!force && loaded?.from === range.from && Date.now() - loaded.at < FRESH_MS) {
    announceDay(range, false);
    render();
    return;
  }
  const generation = ++requestGeneration;
  announceDay(range, force);
  failed = false;
  render();
  try {
    const [changes, shared] = await Promise.all([
      readJson(`/api/daily-changes?${new URLSearchParams({ from: String(range.from), to: String(range.to) })}`),
      // Without the Agents' own lists the rest is still worth showing.
      readJson('/api/agents/outbound-candidates').catch(() => ({ agents: [] })),
    ]);
    if (generation !== requestGeneration) return;
    const candidates = new Map((shared.agents || []).map(report => [
      report.agentId, (report.entries || []).filter(entry => entry.day === range.utcDate),
    ]));
    loaded = { from: range.from, at: Date.now(), changes, candidates };
  } catch {
    if (generation !== requestGeneration) return;
    failed = true;
    loaded = null;
  }
  render();
}

function initDailyChanges() {
  const move = by => {
    daysAgo = Math.min(DAYS_BACK, Math.max(0, daysAgo + by));
    loadDailyChanges();
  };
  document.getElementById('daily-changes-prev').addEventListener('click', () => move(1));
  document.getElementById('daily-changes-next').addEventListener('click', () => move(-1));
  document.getElementById('ai-refresh-btn').addEventListener('click', () => loadDailyChanges({ force: true }));
  window.addEventListener('egressview:language-change', render);
}

initDailyChanges();

export { dayRange, loadDailyChanges, openLog, countryName };
