// ─── Who tried this Hub without being signed in ──────────────────────────────
//
// Beside the detection log, in the same tab: the log is about the network, this
// is about the Hub itself. Shown only to those who may read the audit log.
// Everything a visitor sent is written with textContent.
import { t, tVars, currentLang } from './i18n.js?v=__ASSET_VERSION__';
import { _BASE } from './utils.js?v=__ASSET_VERSION__';
import { apiFetch } from './auth-socket.js?v=__ASSET_VERSION__';
import { countryName } from './daily-changes.js?v=__ASSET_VERSION__';

const DAY = 24 * 60 * 60 * 1000;
const PERIODS = [1, 7, 30, 90];
const KINDS = ['passwordOk', 'signIn', 'credential', 'missing', 'read', 'limited', 'other'];
const SERIOUS = new Set(['passwordOk', 'signIn', 'credential']);
// The rest are named in one line, so that a busy scan does not fill the screen.
const AIMS_SHOWN = 4;
// The names and countries of new visitors arrive a few seconds later.
const LOOKUP_WAITS = [3000, 6000, 12000];

let days = 7;
let result = null;
let failed = false;
let requestGeneration = 0;
let lookupTimer = null;
const opened = new Set();

const $ = id => document.getElementById(id);
const number = value => Number(value).toLocaleString(currentLang);
const timeText = at => new Date(at).toLocaleString(currentLang, { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(text, onClick) {
  const node = element('button', text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function showPart(part) {
  const access = part === 'access';
  $('notif-log-container').classList.toggle('is-access', access);
  $('hub-access').hidden = !access;
  $('notif-log-part-log').setAttribute('aria-pressed', String(!access));
  $('notif-log-part-access').setAttribute('aria-pressed', String(access));
}

function whoRows(visitor) {
  const list = element('dl', '', 'hub-access-who');
  const unknown = t(result.lookingUp ? 'access.lookingUp' : 'access.unknown');
  const row = (key, value) => list.append(element('dt', t(key)), element('dd', value));
  if (visitor.network) {
    row('access.org', tVars('access.private', { network: visitor.network }));
  } else {
    const country = visitor.country ? countryName(visitor.country) : '';
    row('access.country', [country, visitor.city].filter(Boolean).join(' / ') || unknown);
    row('access.org', visitor.org || unknown);
    row('access.host', visitor.host || unknown);
  }
  row('access.client', visitor.clients.join(' / ') || t('access.noClient'));
  return list;
}

function aimParts(visitor) {
  if (!visitor.aims.length && !visitor.vulnerabilities.length) return [];
  const list = element('ul', '', 'hub-access-aims');
  for (const { product, entrance, count, kev, cves, cveCount } of visitor.vulnerabilities.slice(0, AIMS_SHOWN)) {
    const item = element('li', '', entrance ? '' : 'is-attack');
    const head = element('div');
    const name = element('strong', product);
    if (kev && !entrance) name.append(element('span', t('access.vuln.kev'), 'daily-changes-chip is-serious'));
    head.append(name, element('small', tVars('access.path.count', { n: number(count) })));
    const numbers = element('small', '', 'hub-access-cves');
    for (const cve of cves) {
      const link = element('a', cve);
      link.href = `https://nvd.nist.gov/vuln/detail/${encodeURIComponent(cve)}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      numbers.append(link);
    }
    if (cveCount > cves.length) numbers.append(tVars('access.vuln.more', { n: number(cveCount - cves.length) }));
    item.append(head, element('small', t(entrance ? 'access.vuln.entrance' : 'access.vuln.attack')), numbers);
    list.append(item);
  }
  for (const { id, count } of visitor.aims.slice(0, AIMS_SHOWN)) {
    const item = element('li');
    const head = element('div');
    head.append(element('strong', t(`access.aim.${id}`)), element('small', tVars('access.path.count', { n: number(count) })));
    item.append(head, element('small', t(`access.aim.${id}.note`)));
    list.append(item);
  }
  const rest = [
    ...visitor.vulnerabilities.slice(AIMS_SHOWN).map(({ product }) => product),
    ...visitor.aims.slice(AIMS_SHOWN).map(({ id }) => t(`access.aim.${id}`)),
  ];
  return [
    element('h4', t('access.aims'), 'hub-access-aims-title'), list,
    ...(rest.length ? [element('small', tVars('access.aims.rest', { names: rest.join(t('access.aims.join')) }), 'hub-access-aims-rest')] : []),
    ...(visitor.aimsPartial ? [element('small', t('access.aims.partial'), 'hub-access-aims-rest')] : []),
  ];
}

function pathList(visitor) {
  const details = element('details');
  details.open = opened.has(visitor.address);
  details.addEventListener('toggle', () => {
    if (details.open) opened.add(visitor.address);
    else opened.delete(visitor.address);
  });
  details.append(element('summary', tVars('access.paths', { n: number(visitor.paths.length) })));
  const list = element('ul');
  for (const { method, path, status, count, aim, product } of visitor.paths) {
    const item = element('li');
    item.append(element('code', `${method} ${path}`), element('span', ` → ${status}  ${tVars('access.path.count', { n: number(count) })}`));
    if (product || aim) item.append(element('span', product || t(`access.aim.${aim}`), 'hub-access-aim-tag'));
    list.append(item);
  }
  if (visitor.otherRequests) list.append(element('li', tVars('access.path.rest', { n: number(visitor.otherRequests) })));
  details.append(list);
  return details;
}

function visitorCard(visitor) {
  const alarming = !visitor.knownBefore && (visitor.signedInAt || visitor.kind === 'passwordOk');
  const card = element('article', '', `daily-changes-card hub-access-card${alarming ? ' is-alarming' : ''}`);
  const head = element('div', '', 'hub-access-head');
  head.append(element('span', t(`access.kind.${visitor.kind}`), `daily-changes-chip${SERIOUS.has(visitor.kind) ? ' is-serious' : visitor.kind === 'missing' ? '' : ' is-info'}`));
  const span = visitor.lastAt - visitor.firstAt < 60_000
    ? tVars('access.when.once', { time: timeText(visitor.lastAt) })
    : tVars('access.when.span', { from: timeText(visitor.firstAt), to: timeText(visitor.lastAt) });
  head.append(element('small', visitor.visits > 1 ? `${span} · ${tVars('access.visits', { n: number(visitor.visits) })}` : span));
  card.append(head, element('strong', visitor.address, 'hub-access-address'));
  if (visitor.threat) card.append(element('span', tVars('access.threat', { source: visitor.threat.source }), 'hub-access-threat'));
  card.append(whoRows(visitor), ...aimParts(visitor));
  const did = element('ul', '', 'hub-access-did');
  for (const kind of KINDS) {
    if (visitor.counts[kind]) did.append(element('li', tVars(`access.did.${kind}`, { n: number(visitor.counts[kind]) })));
  }
  card.append(did);
  if (visitor.signedInAt && !visitor.knownBefore) {
    card.append(element('p', tVars('access.signedIn', { time: timeText(visitor.signedInAt) }), 'hub-access-alarm'));
  }
  card.append(pathList(visitor));
  return card;
}

function box(title, value, note, alarming = false) {
  const node = element('div', '', `volume-changes-box${alarming ? ' is-alarming' : ''}`);
  const line = element('div', '', 'volume-changes-number');
  line.append(element('strong', value));
  node.append(element('h4', title), line, element('small', note));
  return node;
}

function grid(visitors) {
  const cards = element('div', '', 'daily-changes-grid hub-access-grid');
  cards.append(...visitors.map(visitorCard));
  return cards;
}

function resultParts() {
  const strangers = result.visitors.filter(visitor => !visitor.knownBefore);
  const known = result.visitors.filter(visitor => visitor.knownBefore);
  const entered = strangers.filter(visitor => visitor.signedInAt).length;
  const guessed = strangers.filter(visitor => SERIOUS.has(visitor.kind)).length;
  const attacked = strangers.filter(visitor => visitor.vulnerabilities.some(entry => entry.kev && !entry.entrance)).length;
  const parts = [];
  if (result.behindUnknownProxy) parts.push(element('p', t('access.proxy'), 'hub-access-alarm'));
  const totals = element('div', '', 'volume-changes-totals');
  totals.append(
    box(t('access.total'), tVars('access.total.value', { n: number(result.total) }), tVars('access.total.note', { n: number(result.requests) })),
    box(t('access.entered'), entered ? tVars('access.total.value', { n: number(entered) }) : t('access.entered.none'),
      t(entered ? 'access.entered.some' : 'access.entered.noneNote'), entered > 0),
    box(t('access.guess'), guessed ? tVars('access.total.value', { n: number(guessed) }) : t('access.entered.none'),
      t(guessed ? 'access.guess.note' : 'access.guess.noteNone')),
    box(t('access.exploited'), attacked ? tVars('access.total.value', { n: number(attacked) }) : t('access.entered.none'),
      t(attacked ? 'access.exploited.note' : strangers.some(visitor => visitor.aimsPartial) ? 'access.exploited.notePartial' : 'access.exploited.noteNone')),
  );
  parts.push(totals);
  parts.push(strangers.length ? grid(strangers) : element('p', t('access.empty'), 'daily-changes-note'));
  const notes = [
    result.total > strangers.length ? tVars('access.more', { n: number(strangers.length) }) : '',
    result.cut ? t('access.cut') : '',
    result.notRecorded ? tVars('access.notRecorded', { n: number(result.notRecorded) }) : '',
  ].filter(Boolean).join(' ');
  if (notes) parts.push(element('p', notes, 'daily-changes-note'));
  if (known.length) {
    const more = element('div', '', 'daily-changes-more');
    const details = element('details');
    details.open = opened.has('known');
    details.addEventListener('toggle', event => {
      if (event.target !== details) return;
      if (details.open) opened.add('known');
      else opened.delete('known');
    });
    details.append(element('summary', tVars('access.known', { n: number(result.known) })), element('p', t('access.known.note'), 'daily-changes-foot'), grid(known));
    more.append(details);
    parts.push(more);
  }
  parts.push(element('p', tVars('access.foot', { days: result.retentionDays }), 'daily-changes-foot'));
  return parts;
}

function render() {
  $('notif-log-parts').setAttribute('aria-label', t('access.parts'));
  const inner = element('div', '', 'daily-changes hub-access-panel');
  const head = element('div', '', 'daily-changes-head');
  const words = element('div');
  const title = element('h3', t('access.title'));
  title.id = 'hub-access-title';
  words.append(title, element('p', t('access.lead'), 'daily-changes-sub'));
  const periods = element('div', '', 'volume-changes-against');
  periods.setAttribute('role', 'group');
  periods.setAttribute('aria-label', t('access.period'));
  for (const value of PERIODS) {
    const choice = button(t(`access.period.${value}`), () => { days = value; load(); });
    choice.dataset.days = value;
    choice.setAttribute('aria-pressed', String(value === days));
    periods.append(choice);
  }
  periods.append(button(t('access.refresh'), () => load()));
  head.append(words, periods);
  inner.append(head);
  if (failed) {
    const error = element('p', t('access.failed'), 'hub-access-alarm');
    error.setAttribute('role', 'alert');
    inner.append(error);
  } else if (!result) inner.append(element('p', t('access.loading'), 'daily-changes-note'));
  else inner.append(...resultParts());
  const panel = $('hub-access');
  // Drawn again: the keyboard stays on the button it was on, and the list where it was.
  const focused = panel.contains(document.activeElement) ? [...panel.querySelectorAll('button, summary')].indexOf(document.activeElement) : -1;
  const { scrollTop } = panel;
  panel.replaceChildren(inner);
  panel.scrollTop = scrollTop;
  if (focused >= 0) panel.querySelectorAll('button, summary')[focused]?.focus({ preventScroll: true });
}

function badge() {
  const node = $('hub-access-badge');
  if (days !== 7 || !result) return;
  node.hidden = !result.total;
  node.textContent = number(result.total);
  node.setAttribute('aria-label', tVars('access.badge', { n: number(result.total) }));
  node.title = tVars('access.badge', { n: number(result.total) });
}

async function load(attempt = 0) {
  const generation = ++requestGeneration;
  clearTimeout(lookupTimer);
  const to = Date.now();
  if (!attempt) render();
  try {
    const response = await apiFetch(`${_BASE}/api/hub-access?from=${to - days * DAY}&to=${to}`);
    if (generation !== requestGeneration) return;
    // Signed in, but not allowed to read who came.
    if (response.status === 403) {
      $('notif-log-parts').hidden = true;
      showPart('log');
      return;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json();
    if (generation !== requestGeneration) return;
    result = body;
    failed = false;
    $('notif-log-parts').hidden = false;
    badge();
    if (result.lookingUp && attempt < LOOKUP_WAITS.length) {
      lookupTimer = setTimeout(() => load(attempt + 1), LOOKUP_WAITS[attempt]);
    }
  } catch {
    if (generation !== requestGeneration) return;
    failed = true;
    $('notif-log-parts').hidden = false;
  }
  render();
}

$('notif-log-part-log').addEventListener('click', () => showPart('log'));
$('notif-log-part-access').addEventListener('click', () => { showPart('access'); load(); });
window.addEventListener('egressview:language-change', render);

export function loadHubAccess() { return load(); }
