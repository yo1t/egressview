// ─── Slack messages asked not to come for a while (P3-216) ────────────────────
// Above the detection log: what is muted now, and the sheet that mutes the
// detection of one row. The Hub says what a mute would cover; this only shows it.
import { t, tVars, currentLang } from './i18n.js?v=__ASSET_VERSION__';
import { _BASE } from './utils.js?v=__ASSET_VERSION__';
import { apiFetch } from './auth-socket.js?v=__ASSET_VERSION__';

const DAY_MS = 24 * 60 * 60 * 1000;
const KIND_LABELS = {
  threat: 'notif-log.type.threat',
  cloud_metadata: 'notif-log.type.cloud_metadata',
  decoy_port: 'notif-log.type.decoy_port',
  lan_scan: 'notif-log.type.lan_scan',
};
const SCAN_LABELS = {
  sweep: 'notif-mute.scan.sweep',
  'port-probe': 'notif-mute.scan.portProbe',
  'admin-fanout': 'notif-mute.scan.fanout',
};

let openedOnce = false;
let sheet = null; // { row, days, choices, returnTo }

function element(tag, text, className = '') {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

const locale = () => (currentLang === 'ja' ? 'ja-JP' : 'en-US');
const dateTime = at => new Date(at).toLocaleString(locale(), {
  year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit',
});

function remaining(expiresAt) {
  const left = expiresAt - Date.now();
  if (left >= 2 * DAY_MS) return tVars('notif-mute.daysLeft', { n: Math.ceil(left / DAY_MS) });
  return tVars('notif-mute.until', { time: dateTime(expiresAt) });
}

const deviceName = subject => (subject.label || subject.address || subject.mac || '?').replace(/\.local$/, '');

/** `destinationSeenAs`: the name on the screen of the computer it is about. */
function placeText({ subject, destinationSeenAs }) {
  const destination = subject.destinationLabel || subject.destination;
  const target = destination && destinationSeenAs
    ? tVars('notif-mute.destinationNamed', { destination, name: destinationSeenAs }) : destination;
  return target ? `${deviceName(subject)} → ${target}` : deviceName(subject);
}

function whatText(subject) {
  if (subject.kind === 'decoy_port') return tVars('notif-mute.ports', { list: subject.ports.join(currentLang === 'ja' ? '・' : ', ') });
  if (subject.kind === 'lan_scan' && subject.scan.startsWith('probed')) {
    return tVars('notif-mute.scan.probed', { protocol: subject.scan.slice('probed-'.length).toUpperCase() });
  }
  const program = subject.program ? tVars('notif-mute.program', { name: subject.program }) : t('notif-mute.noProgram');
  const scan = SCAN_LABELS[subject.scan];
  return scan ? `${program} · ${t(scan)}` : program;
}

const computerName = computer => (computer.name || t('notif-mute.computer')).replace(/\.local$/, '');

/** What becomes of the notices on the Agent's computer, when it shares its mutes. */
function computerText({ madeOn, computer }) {
  if (!computer) return '';
  const name = computerName(computer);
  if (madeOn === 'agent') return tVars('notif-mute.madeThere', { name });
  return tVars(computer.stops ? 'notif-mute.alsoThere' : 'notif-mute.notThere', { name });
}

/** When a message still comes, in the order a reader would ask. */
function stillSent(subject) {
  if (subject.kind === 'decoy_port') return [t('notif-mute.still.decoyDevice'), t('notif-mute.still.decoyPort')];
  if (subject.kind === 'lan_scan') {
    return subject.scan.startsWith('probed')
      ? [t('notif-mute.still.probeDevice'), t('notif-mute.still.probeComputer')]
      : [t('notif-mute.still.scanComputer'), t('notif-mute.still.scanProgram')];
  }
  return [
    t('notif-mute.still.device'),
    subject.program ? tVars('notif-mute.still.program', { name: subject.program }) : t('notif-mute.still.named'),
    t('notif-mute.still.destination'),
  ];
}

// ─── The list ─────────────────────────────────────────────────────────────────

async function removeMute(id, button) {
  button.disabled = true;
  const failed = document.getElementById('notif-mutes-error');
  try {
    const response = await apiFetch(`${_BASE}/api/notification-mutes/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    renderMutes(await response.json());
    document.querySelector('#notif-mutes summary')?.focus();
  } catch {
    button.disabled = false;
    if (failed) failed.textContent = t('notif-mute.removeFailed');
  }
}

function muteCard(mute) {
  const card = element('div', '', 'notif-mute-card');
  const head = element('div', '', 'notif-mute-head');
  head.append(element('span', t(KIND_LABELS[mute.subject.kind]), 'notif-mute-kind'), element('span', remaining(mute.expiresAt)));
  card.append(head, element('strong', placeText(mute), 'notif-mute-place'), element('span', whatText(mute.subject), 'notif-mute-note'));
  const computer = computerText(mute);
  if (computer) card.append(element('span', computer, 'notif-mute-computer'));
  if (mute.note) card.append(element('span', tVars('notif-mute.memo', { note: mute.note }), 'notif-mute-note'));
  const foot = element('div', '', 'notif-mute-foot');
  const again = element('button', t('notif-mute.again'), 'notif-mute-btn');
  again.type = 'button';
  again.setAttribute('aria-label', `${t('notif-mute.again')}: ${placeText(mute)}`);
  again.addEventListener('click', () => removeMute(mute.id, again));
  foot.append(element('span', mute.held ? tVars('notif-mute.held', { n: mute.held }) : t('notif-mute.heldNone'), 'notif-mute-note'), again);
  card.append(foot);
  return card;
}

function endedList(ended) {
  const details = element('details', '', 'notif-mutes-ended');
  details.append(element('summary', tVars('notif-mute.ended', { n: ended.length })));
  const list = element('ul');
  for (const mute of ended) {
    list.append(element('li', tVars('notif-mute.endedItem', {
      kind: t(KIND_LABELS[mute.subject.kind]), place: placeText(mute), what: whatText(mute.subject),
      time: dateTime(mute.endedAt), n: mute.held,
    })));
  }
  details.append(list);
  return details;
}

function renderMutes({ active, ended }) {
  const panel = document.getElementById('notif-mutes');
  const body = document.getElementById('notif-mutes-body');
  if (!panel || !body) return;
  panel.hidden = !active.length && !ended.length;
  document.getElementById('notif-mutes-count').textContent = tVars('notif-mute.title', { n: active.length });
  document.getElementById('notif-mutes-lead').textContent = active.length
    ? t(active.some(mute => mute.computer?.stops) ? 'notif-mute.leadShared' : 'notif-mute.lead') : '';
  // Open where there is room for both the cards and the log; after that, as
  // the person left it.
  if (!openedOnce && active.length) {
    openedOnce = true;
    panel.open = window.matchMedia('(min-width: 1001px) and (min-height: 600px)').matches;
  }
  const error = element('p', '', 'notif-mute-error');
  error.id = 'notif-mutes-error';
  error.setAttribute('role', 'status');
  const cards = element('div', '', 'notif-mutes-cards');
  cards.append(...active.map(muteCard));
  body.replaceChildren(error, ...(active.length ? [cards] : []), ...(ended.length ? [endedList(ended)] : []));
}

async function loadNotifMutes() {
  try {
    const response = await apiFetch(`${_BASE}/api/notification-mutes`);
    if (response.ok) renderMutes(await response.json());
  } catch { /* the log below reports that the Hub cannot be reached */ }
}

// ─── The sheet ────────────────────────────────────────────────────────────────

const sheetElement = id => document.getElementById(`notif-mute-${id}`);

function chooseDays(days) {
  sheet.days = days;
  for (const button of sheetElement('days').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(Number(button.dataset.days) === days));
  }
  sheetElement('until').textContent = tVars('notif-mute.until', { time: dateTime(Date.now() + days * DAY_MS) });
}

function closeSheet() {
  if (!sheet) return;
  const { returnTo } = sheet;
  sheet = null;
  sheetElement('overlay').classList.add('hidden');
  if (returnTo?.isConnected) returnTo.focus();
}

async function openSheet(row, returnTo) {
  const opened = { row, returnTo, days: 7 };
  sheet = opened;
  sheetElement('error').textContent = '';
  sheetElement('note').value = '';
  sheetElement('place').textContent = t('data.loading');
  sheetElement('what').textContent = '';
  sheetElement('also').textContent = '';
  sheetElement('computer').textContent = '';
  sheetElement('about').hidden = false;
  sheetElement('still').replaceChildren();
  sheetElement('save').disabled = true;
  chooseDays(row.type === 'decoy_port' ? 1 : 7);
  sheetElement('overlay').classList.remove('hidden');
  sheetElement('close').focus();
  try {
    const response = await apiFetch(`${_BASE}/api/notification-mutes/candidate?${new URLSearchParams({ notificationId: row.id })}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { subject, mutedUntil, computer, destinationSeenAs } = await response.json();
    if (sheet !== opened) return;
    sheetElement('place').textContent = placeText({ subject, destinationSeenAs });
    sheetElement('what').textContent = `${t(KIND_LABELS[subject.kind])} · ${whatText(subject)}`;
    sheetElement('still').replaceChildren(...stillSent(subject).map(line => element('li', line)));
    sheetElement('also').textContent = [
      mutedUntil ? tVars('notif-mute.already', { time: dateTime(mutedUntil) }) : '',
      subject.program && ['threat', 'cloud_metadata'].includes(subject.kind) ? t('notif-mute.alsoUnnamed') : '',
    ].filter(Boolean).join(' ');
    // The usual line says that Agents are muted on their own computers.
    sheetElement('about').hidden = !!computer;
    sheetElement('computer').textContent = computer
      ? tVars(computer.stops ? 'notif-mute.sheet.alsoThere' : 'notif-mute.sheet.notThere', { name: computerName(computer) }) : '';
    sheetElement('save').disabled = false;
  } catch {
    if (sheet !== opened) return;
    sheetElement('place').textContent = '—';
    sheetElement('error').textContent = t('notif-mute.loadFailed');
  }
}

async function saveMute() {
  const saving = sheet;
  if (!saving) return;
  const save = sheetElement('save');
  save.disabled = true;
  sheetElement('error').textContent = '';
  try {
    const response = await apiFetch(`${_BASE}/api/notification-mutes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notificationId: saving.row.id, days: saving.days, note: sheetElement('note').value }),
    });
    if (!response.ok) {
      const key = response.status === 409 ? 'notif-mute.full' : response.status === 403 ? 'notif-mute.forbidden' : 'notif-mute.saveFailed';
      throw new Error(t(key));
    }
    renderMutes(await response.json());
    if (sheet === saving) closeSheet();
  } catch (error) {
    if (sheet !== saving) return;
    sheetElement('error').textContent = error instanceof TypeError ? t('notif-mute.saveFailed') : error.message;
    save.disabled = false;
  }
}

/** The button of one row, or null when its Slack message cannot be muted. */
function muteButton(row, place) {
  if (row.slackSent !== 1 || row.relabelled || !KIND_LABELS[row.type]) return null;
  const button = element('button', t('notif-mute.button'), `notif-mute-btn notif-mute-row-${place}`);
  button.type = 'button';
  button.addEventListener('click', event => {
    event.stopPropagation();
    openSheet(row, button);
  });
  return button;
}

function initNotifMutes() {
  const overlay = sheetElement('overlay');
  if (!overlay) return;
  sheetElement('close').addEventListener('click', closeSheet);
  sheetElement('cancel').addEventListener('click', closeSheet);
  sheetElement('save').addEventListener('click', saveMute);
  sheetElement('days').addEventListener('click', event => {
    const days = Number(event.target.closest('button')?.dataset.days);
    if (days) chooseDays(days);
  });
  overlay.addEventListener('click', event => { if (event.target === overlay) closeSheet(); });
  overlay.addEventListener('keydown', event => {
    if (event.key === 'Escape') closeSheet();
    if (event.key !== 'Tab') return;
    const stops = [...overlay.querySelectorAll('button:not(:disabled), input')];
    const edge = event.shiftKey ? stops[0] : stops[stops.length - 1];
    if (document.activeElement !== edge) return;
    event.preventDefault();
    stops[event.shiftKey ? stops.length - 1 : 0].focus();
  });
}

initNotifMutes();

export { loadNotifMutes, muteButton };
