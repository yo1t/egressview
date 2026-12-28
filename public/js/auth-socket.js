// ─── Socket.IO ────────────────────────────────────────────────────────────────
import { t, tVars, currentLang, applyI18n, setCurrentLang } from './i18n.js?v=__ASSET_VERSION__';
import { _BASE, aggregateRouterHealth, setButtonLoading } from './utils.js?v=__ASSET_VERSION__';
import { proxyErrorAsJson } from './api-response.js?v=__ASSET_VERSION__';
import { setHomeCountry, worldGeo } from './map-common.js?v=__ASSET_VERSION__';
import { statsMode, currentView, refreshAiView } from './view-tabs.js?v=__ASSET_VERSION__';
import { updateStats, initStatsMaps, resetStatsMaps } from './stats.js?v=__ASSET_VERSION__';
import { updateLogView } from './log.js?v=__ASSET_VERSION__';
import { renderDevicesTable } from './devices.js?v=__ASSET_VERSION__';
import { renderBeaconBanner } from './beacon.js?v=__ASSET_VERSION__';
import { updateFilterTabs, lastMeshNodes, lastMainMac, lastClients, setGraphDevicesDataRef } from './graph.js?v=__ASSET_VERSION__';
import { toggleSection, settingsBtn, showStatus } from './settings.js?v=__ASSET_VERSION__';
import { getDisplayScope, getRouterSource, updateRouterSources } from './display-scope.js?v=__ASSET_VERSION__';

// ─── Browser authentication ───────────────────────────────────────────
const TOKEN_KEY = 'egressview_admin_token';
const legacyStoredToken = localStorage.getItem(TOKEN_KEY) || '';
// Production browsers use an HttpOnly session cookie. Remove credentials left
// by pre-cookie releases before any request is made. The non-production demo
// keeps its fixed token path for browser smoke tests only; server.js refuses
// DEMO_MODE under NODE_ENV=production.
localStorage.removeItem(TOKEN_KEY);
let adminToken = typeof _DEMO_MODE !== 'undefined' && _DEMO_MODE ? legacyStoredToken : '';

// devicesData reference — injected from devices.js via setDevicesDataRef()
let _devicesDataRef = [];
export function setDevicesDataRef(v) { _devicesDataRef = v; }

// Short device label sent at login so the sessions list in settings is readable
function describeThisDevice() {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? 'Edge'
                : /Chrome\//.test(ua) ? 'Chrome'
                : /Firefox\//.test(ua) ? 'Firefox'
                : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /iPhone|iPad/.test(ua) ? 'iOS'
           : /Android/.test(ua) ? 'Android'
           : /Mac/.test(ua) ? 'macOS'
           : /Windows/.test(ua) ? 'Windows'
           : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

function refreshSavedPlaceholders() {
  ['s-asus-pass', 's-yamaha-pass', 's-cisco-pass', 's-slack-token'].forEach(id => {
    const el = document.getElementById(id);
    if (el && el.dataset.saved === 'true') el.placeholder = t('settings.pass.saved');
  });
}

// Header tokens remain an API/automation credential, not a production browser
// credential. Browser logins use an HttpOnly session cookie and a separate
// CSRF cookie.

// In-flight dedup: if multiple concurrent requests all hit 401 simultaneously,
// they share a single prompt session instead of stacking multiple dialogs.
let _promptInFlight = null;

function promptAdminToken(reason = '') {
  if (_promptInFlight) return _promptInFlight;
  _promptInFlight = _runPromptLoop(reason).finally(() => { _promptInFlight = null; });
  return _promptInFlight;
}

async function _runPromptLoop(reason = '') {
  const english = currentLang === 'en';
  const overlay = document.createElement('div');
  overlay.className = 'login-overlay';
  const card = document.createElement('form');
  card.className = 'login-card';
  const eyebrow = document.createElement('div');
  eyebrow.className = 'login-eyebrow';
  eyebrow.textContent = 'EGRESSVIEW / SECURE ACCESS';
  const title = document.createElement('h1');
  title.textContent = english ? 'Emergency local administrator' : '緊急用ローカル管理者';
  const copy = document.createElement('p');
  copy.textContent = reason || (english
    ? 'Local login remains available even when the identity provider is offline.'
    : '認証基盤やインターネットが停止していても、ローカルログインは利用できます。');
  const password = document.createElement('input');
  password.type = 'password';
  password.autocomplete = 'current-password';
  password.placeholder = english ? 'Login password' : 'ログインパスワード';
  password.required = true;
  const error = document.createElement('div');
  error.className = 'login-error';
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.className = 'login-primary';
  submit.textContent = english ? 'Sign in locally' : 'ローカルでログイン';
  const google = document.createElement('a');
  google.className = 'login-google is-hidden';
  google.href = _BASE + '/api/auth/oidc/start';
  google.textContent = english ? 'Continue with Google' : 'Googleでログイン';
  // Beside the field it is about, so a phone's keyboard does not hide it.
  error.setAttribute('role', 'alert');
  card.append(eyebrow, title, copy, password, error, submit, google);
  overlay.appendChild(card);
  document.body.appendChild(overlay);

  // Null while the password is asked for, then 'app' or 'backup'. The password
  // field stays in the form, hidden: both go to the server together, so a
  // password alone never leaves anything half signed in behind.
  let step = null;
  const code = document.createElement('input');
  code.type = 'text';
  code.maxLength = 20;
  code.className = 'login-code is-hidden';
  code.autocomplete = 'one-time-code';
  const links = document.createElement('div');
  links.className = 'login-links is-hidden';
  const link = onClick => {
    const node = document.createElement('button');
    node.type = 'button';
    node.addEventListener('click', onClick);
    links.append(node);
    return node;
  };
  const other = link(() => showStep(step === 'app' ? 'backup' : 'app'));
  const back = link(() => showStep(null));
  password.after(code);
  submit.after(links);
  const passwordTexts = [title.textContent, copy.textContent, submit.textContent];
  let googleOffered = false;

  function showStep(next) {
    step = next;
    error.textContent = '';
    code.value = '';
    if (!step) password.value = '';
    password.classList.toggle('is-hidden', Boolean(step));
    code.classList.toggle('is-hidden', !step);
    links.classList.toggle('is-hidden', !step);
    google.classList.toggle('is-hidden', Boolean(step) || !googleOffered);
    code.required = Boolean(step);
    const words = step === 'backup' ? 'login.backup' : 'login.twoStep';
    title.textContent = step ? t(`${words}.title`) : passwordTexts[0];
    copy.textContent = step ? t(`${words}.copy`) : passwordTexts[1];
    submit.textContent = step ? t('login.twoStep.submit') : passwordTexts[2];
    code.inputMode = step === 'backup' ? 'text' : 'numeric';
    code.setAttribute('aria-label', t(`${words}.label`));
    other.textContent = t(step === 'backup' ? 'login.backup.useApp' : 'login.twoStep.useBackup');
    back.textContent = t('login.twoStep.back');
    (step ? code : password).focus();
  }

  try {
    const methods = await fetch(_BASE + '/api/auth/methods', { credentials: 'same-origin' });
    const body = await methods.json();
    googleOffered = body.google?.enabled === true;
    google.classList.toggle('is-hidden', !googleOffered);
  } catch {}

  return new Promise(resolve => {
    card.addEventListener('submit', async event => {
      event.preventDefault();
      submit.disabled = true;
      error.textContent = '';
      try {
        const response = await fetch(_BASE + '/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({
            password: password.value,
            deviceLabel: describeThisDevice(),
            ...(step ? { code: code.value } : {}),
          }),
        });
        const body = await response.json().catch(() => ({}));
        if (body.twoStepRequired && !step) return showStep('app');
        if (!response.ok) throw new Error(body.error || t('err.passwordInvalid'));
        adminToken = '';
        localStorage.removeItem(TOKEN_KEY);
        overlay.remove();
        resolve();
      } catch (loginError) {
        error.textContent = loginError.message;
        (step ? code : password).select();
      } finally {
        submit.disabled = false;
      }
    });
    setTimeout(() => password.focus(), 0);
  });
}
// Apply i18n once on startup (default 'ja' before config arrives) as a safeguard
applyI18n();

function readCsrfCookie() {
  const part = document.cookie.split('; ')
    .find(item => item.startsWith('egressview_csrf='));
  if (!part) return '';
  try { return decodeURIComponent(part.slice(part.indexOf('=') + 1)); } catch { return ''; }
}

// Wrapper that sends the legacy header only when present. Cookie-authenticated
// mutations include the double-submit CSRF token.
async function apiFetch(url, opts = {}) {
  const tokenUsed = adminToken; // snapshot at call time
  const headers = { ...(opts.headers || {}) };
  if (tokenUsed) headers['X-Admin-Token'] = tokenUsed;
  const method = String(opts.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const csrf = readCsrfCookie();
    if (csrf) headers['X-CSRF-Token'] = csrf;
  }
  const res = await fetch(url, { ...opts, headers, credentials: 'same-origin' });
  if (res.status === 401) {
    // If a concurrent login already refreshed adminToken, retry with the new token
    if (adminToken !== tokenUsed) return apiFetch(url, opts);
    localStorage.removeItem(TOKEN_KEY);
    adminToken = '';
    await promptAdminToken(t('err.sessionExpired'));
    return apiFetch(url, opts); // retry with new token
  }
  return proxyErrorAsJson(res, url, tVars);
}

const socket = io({
  path: _BASE+'/socket.io/',
  auth: { token: adminToken },
  autoConnect: false,
});

async function startAuthenticatedClient() {
  try {
    const headers = adminToken ? { 'X-Admin-Token': adminToken } : {};
    const response = await fetch(_BASE+'/api/auth/status', {
      headers,
      credentials: 'same-origin',
    });
    const status = await response.json().catch(() => ({}));
    if (!status.authenticated) await promptAdminToken();
  } catch {
    await promptAdminToken();
  }
}

const authReady = startAuthenticatedClient();

function connectAuthenticatedSocket() {
  return authReady.then(() => {
    if (socket.connected || socket.active) return;
    socket.auth = { token: adminToken };
    socket.connect();
  });
}

let pageSuspended = false;
window.addEventListener('pagehide', () => {
  pageSuspended = true;
  if (socket.connected || socket.active) socket.disconnect();
});
window.addEventListener('pageshow', event => {
  if (!event.persisted || !pageSuspended) return;
  pageSuspended = false;
  connectAuthenticatedSocket();
});

socket.on('connect_error', err => {
  if (String(err.message).toLowerCase().includes('unauth')) {
    // Skip if reload is in progress or a login prompt is already showing
    if (_promptInFlight) return;
    localStorage.removeItem(TOKEN_KEY);
    adminToken = '';
    promptAdminToken(t('err.sessionExpired')).then(() => {
      socket.auth = { token: adminToken };
      socket.connect();
    });
  }
});
const dot = document.getElementById('status-dot');
const errorBanner = document.getElementById('error-banner');

socket.on('connect', () => { dot.className = 'status-dot online'; errorBanner.classList.remove('is-visible'); });
socket.on('disconnect', () => { dot.className = 'status-dot error'; });

let asusActive      = false; // becomes true upon receiving network-update
let yamahaConfigured = true; // mirrors the server-side yamahaEnabled state

// Per-router ready state — graph uses this to decide single vs multi-router topology
export const routerState = {
  yamaha: { enabled: false, ready: false, ip: '' },
  cisco:  { enabled: false, ready: false, ip: '' },
  routers: [],
};
export function setRouterList(routers) {
  routerState.routers = Array.isArray(routers) ? routers : [];
  updateRouterSources(routerState.routers);
  const health = aggregateRouterHealth(routerState);
  connState.l3l4.enabled = health.enabledCount > 0;
  connState.l3l4.ready = health.readyCount > 0;
  connState.l3l4.err = health.enabledCount && !health.readyCount ? 'failed' : '';
  updateConnBadge('l3l4');
}
let notesMap = {}; // { "ip|mac" or "ip" or "mac": "note" }

// Re-render the note display of every device card (after note save / notes-update)
function refreshAllNotes() {
  document.querySelectorAll('.device-card').forEach(card => {
    const mac = card.dataset.mac;
    const c = (lastClients || []).find(c => c.mac === mac);
    if (!c) return;
    const dev = _devicesDataRef.find(d => d.mac === mac || d.ip === c.ip);
    const noteText = lookupNote(c.ip, c.mac, dev?.deviceId);
    const noteEl = card.querySelector('.device-note');
    if (!noteEl) return;
    if (noteText) {
      noteEl.textContent = noteText;
      noteEl.className = 'device-note';
    } else {
      noteEl.textContent = '';
      noteEl.className = 'device-note empty';
    }
  });
}

// Look up a note using deviceId (preferred), IP, or MAC.
// Pass deviceId when available so UUID-keyed notes (set by POST /api/notes) are found correctly.
function lookupNote(ip, mac, deviceId) {
  if (deviceId && notesMap[deviceId] != null) return notesMap[deviceId];
  if (ip && mac && notesMap[`${ip}|${mac}`]) return notesMap[`${ip}|${mac}`];
  // Search entries that match by only one of ip/mac
  for (const k of Object.keys(notesMap)) {
    const [kip, kmac] = k.split('|');
    if (ip && kip === ip)  return notesMap[k];
    if (mac && (kmac === mac || (!kmac && kip === mac))) return notesMap[k];
  }
  return '';
}

// ── Note modal ─────────────────────────────────────────────────
let noteEditIp = null;
let noteEditMac = null;
const noteOverlay = document.getElementById('note-overlay');
function openNoteModal(ip, mac, displayName) {
  noteEditIp = ip;
  noteEditMac = mac;
  const idLabel = [ip, mac].filter(Boolean).join(' / ');
  document.getElementById('note-target').textContent = `${displayName || ''} (${idLabel})`;
  const ta = document.getElementById('note-textarea');
  const _modalDev = _devicesDataRef.find(d => d.ip === ip || (mac && d.mac === mac));
  ta.value = lookupNote(ip, mac, _modalDev?.deviceId);
  ta.placeholder = t('note.placeholder');
  noteOverlay.classList.remove('hidden');
  setTimeout(() => ta.focus(), 50);
}
function closeNoteModal() {
  noteOverlay.classList.add('hidden');
  noteEditIp = null;
  noteEditMac = null;
}
noteOverlay.addEventListener('click', e => { if (e.target === noteOverlay) closeNoteModal(); });
document.getElementById('note-cancel').addEventListener('click', closeNoteModal);
document.getElementById('note-save').addEventListener('click', async () => {
  if (!noteEditIp && !noteEditMac) return;
  const note = document.getElementById('note-textarea').value;
  try {
    await apiFetch(_BASE+'/api/notes', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip: noteEditIp, mac: noteEditMac, note }),
    });
    // Update local state too (server also broadcasts)
    const key = (noteEditIp && noteEditMac) ? `${noteEditIp}|${noteEditMac}`
              : noteEditIp || noteEditMac;
    // Clean up related existing entries before writing
    for (const k of Object.keys(notesMap)) {
      const [kip, kmac] = k.split('|');
      if ((noteEditIp && kip === noteEditIp) || (noteEditMac && (kmac === noteEditMac || kip === noteEditMac))) {
        delete notesMap[k];
      }
    }
    if (note.trim()) notesMap[key] = note.trim();
    refreshAllNotes();
    closeNoteModal();
  } catch (e) {
    alert(t('err.serverGeneric') + e.message);
  }
});
document.getElementById('note-investigate-btn').addEventListener('click', async () => {
  if (!noteEditIp) {
    alert(t('note.investigate.noIp'));
    return;
  }
  const btn = document.getElementById('note-investigate-btn');
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = t('note.investigating');
  try {
    const r = await apiFetch(_BASE+'/api/notes/draft', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip: noteEditIp }),
    });
    const data = await r.json();
    const ta = document.getElementById('note-textarea');
    const sep = ta.value ? '\n---\n' : '';
    ta.value = ta.value + sep + (data.draft || '(no info)');
  } catch (e) {
    alert(t('note.investigate.fail') + ': ' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

// ── Connection badge management ────────────────────────────
const connState = {
  l3l4: { enabled: false, ready: false, ip: '', err: '' },
  l2:   { enabled: false, ready: false, ip: '', err: '' },
};
function updateConnBadge(key) {
  const s = connState[key];
  const badge = document.getElementById('badge-' + key);
  if (!badge) return;
  const ipEl  = document.getElementById('badge-' + key + '-ip');
  // L3/L4 is router-agnostic (Yamaha / Cisco / both)
  const prefix = (key === 'l3l4' ? 'L3/L4 Router' : 'L2 ASUS');
  badge.classList.remove('on', 'off', 'err', 'wait');
  if (key === 'l3l4') {
    const scope = getDisplayScope();
    const selectedRouter = scope?.sourceKind === 'router' ? getRouterSource(scope.sourceId) : null;
    const health = selectedRouter
      ? { state: selectedRouter.ready ? 'on' : selectedRouter.state === 'connecting' ? 'wait' : 'err', enabledCount: 1, readyCount: selectedRouter.ready ? 1 : 0 }
      : aggregateRouterHealth(routerState);
    badge.classList.add(health.state);
    badge.title = health.enabledCount === 0
      ? prefix + ' — ' + t('badge.unused')
      : `${prefix} — ${health.readyCount}/${health.enabledCount} ready`;
    return;
  }
  if (!s.enabled) {
    badge.classList.add('off');
    if (ipEl) ipEl.textContent = t('badge.unused');
    badge.title = prefix + ' — ' + t('badge.unused');
  } else if (s.ready) {
    badge.classList.add('on');
    if (ipEl) ipEl.textContent = s.ip || t('badge.ready');
    badge.title = prefix + ' — ' + t('badge.ready') + ' ' + (s.ip || '');
  } else {
    const isWaiting = !s.err || s.err === 'connecting' || s.err === 'reconnecting';
    badge.classList.add(isWaiting ? 'wait' : 'err');
    // s.err is an internal state string; translate for display
    const errLabel = s.err === 'session-expired' ? t('badge.timeout')
                   : s.err === 'failed'          ? t('badge.error')
                   : s.err === 'connecting'      ? t('badge.waiting')
                   : s.err === 'reconnecting'    ? t('badge.waiting')
                   : s.err || t('badge.waiting');
    if (ipEl) ipEl.textContent = errLabel;
    badge.title = prefix + ' — ' + errLabel;
  }
}

// The version this page's scripts were served with; the server substitutes it.
const PAGE_ASSET_VERSION = '__ASSET_VERSION__';

// A page left open across a Hub update keeps running the old scripts while the
// socket reconnects to the new server, so new kinds of data show up wrongly.
// Offer a reload rather than reloading: a half-filled form would be lost.
function checkAssetVersion(serverVersion) {
  if (!serverVersion || PAGE_ASSET_VERSION.startsWith('__')) return;
  if (serverVersion === PAGE_ASSET_VERSION) return;
  document.getElementById('update-banner')?.classList.add('is-visible');
}

document.getElementById('update-banner-reload')?.addEventListener('click', () => window.location.reload());

socket.on('config', cfg => {
  checkAssetVersion(cfg.assetVersion);
  if (Array.isArray(cfg.routers)) setRouterList(cfg.routers);
  if (cfg.routerIp)   document.getElementById('s-asus-ip').value       = cfg.routerIp;
  if (cfg.asusUser)   document.getElementById('s-asus-user').value     = cfg.asusUser;
  if (cfg.yamahaIp)   document.getElementById('s-yamaha-ip').value     = cfg.yamahaIp;
  if (cfg.yamahaUser) document.getElementById('s-yamaha-user').value   = cfg.yamahaUser;
  if (cfg.yamahaNat)  document.getElementById('s-yamaha-nat').value    = cfg.yamahaNat;
  // Passwords are not sent in plaintext for security; show "saved" placeholder instead
  const asusPwEl = document.getElementById('s-asus-pass');
  asusPwEl.placeholder = cfg.asusPassSet ? t('settings.pass.saved') : t('settings.pass.empty');
  asusPwEl.dataset.saved = cfg.asusPassSet ? 'true' : 'false';
  const yamahaPwEl = document.getElementById('s-yamaha-pass');
  yamahaPwEl.placeholder = cfg.yamahaPassSet ? t('settings.pass.saved') : t('settings.pass.empty');
  yamahaPwEl.dataset.saved = cfg.yamahaPassSet ? 'true' : 'false';
  if (cfg.yamahaEnabled !== undefined) {
    yamahaConfigured = cfg.yamahaEnabled;
    routerState.yamaha.enabled = cfg.yamahaEnabled;
    routerState.yamaha.ready   = !!cfg.yamahaReady;
    routerState.yamaha.ip      = cfg.yamahaIp || '';
    document.getElementById('enable-yamaha').checked = yamahaConfigured;
    toggleSection('yamaha-inputs', 'enable-yamaha', 'yamaha-connect-btn');
    if (cfg.yamahaIp)   document.getElementById('s-yamaha-ip').value   = cfg.yamahaIp;
    if (cfg.yamahaUser) document.getElementById('s-yamaha-user').value = cfg.yamahaUser;
    if (cfg.yamahaNat)  document.getElementById('s-yamaha-nat').value  = cfg.yamahaNat;
    connState.l3l4.enabled = cfg.yamahaEnabled || cfg.ciscoEnabled;
    connState.l3l4.ready   = !!(cfg.yamahaReady || cfg.ciscoReady);
    connState.l3l4.err     = (cfg.yamahaEnabled || cfg.ciscoEnabled) && !(cfg.yamahaReady || cfg.ciscoReady) ? 'connecting' : '';
    updateConnBadge('l3l4');
  }
  if (cfg.ciscoEnabled !== undefined) {
    routerState.cisco.enabled = cfg.ciscoEnabled;
    routerState.cisco.ready   = !!cfg.ciscoReady;
    routerState.cisco.ip      = cfg.ciscoIp || '';
    document.getElementById('enable-cisco').checked = cfg.ciscoEnabled;
    toggleSection('cisco-inputs', 'enable-cisco', 'cisco-connect-btn');
    if (cfg.ciscoIp)   document.getElementById('s-cisco-ip').value   = cfg.ciscoIp;
    if (cfg.ciscoUser) document.getElementById('s-cisco-user').value = cfg.ciscoUser;
    const ciscoPwEl = document.getElementById('s-cisco-pass');
    ciscoPwEl.placeholder = cfg.ciscoPassSet ? t('settings.pass.saved') : t('settings.pass.empty');
    ciscoPwEl.dataset.saved = cfg.ciscoPassSet ? 'true' : 'false';
    connState.l3l4.enabled = routerState.yamaha.enabled || routerState.cisco.enabled;
    connState.l3l4.ready = routerState.yamaha.ready || routerState.cisco.ready;
    updateConnBadge('l3l4');
  }
  if (cfg.asusEnabled !== undefined) {
    document.getElementById('enable-asus').checked = cfg.asusEnabled;
    toggleSection('asus-inputs', 'enable-asus', 'asus-connect-btn');
    connState.l2.enabled = cfg.asusEnabled;
    connState.l2.ready   = !!cfg.authenticated;
    connState.l2.ip      = cfg.routerIp || '';
    updateConnBadge('l2');
  }
  if (cfg.homeCountry) {
    setHomeCountry(cfg.homeCountry);
    document.getElementById('s-home-country').value = cfg.homeCountry;
  }
  if (cfg.notes) {
    notesMap = cfg.notes;
    // Pre-load _devicesDataRef so deviceId-keyed notes (set via MCP/API) are resolvable
    // before the user visits the Devices tab.
    apiFetch(_BASE + '/api/devices').then(r => r.ok ? r.json() : null).then(json => {
      if (json?.devices) { _devicesDataRef = json.devices; setGraphDevicesDataRef(json.devices); }
      refreshAllNotes();
    }).catch(() => refreshAllNotes());
  }
  if (typeof cfg.autoInvestigate === 'boolean') {
    document.getElementById('s-auto-investigate').checked = cfg.autoInvestigate;
  }
  if (cfg.timelineSource) {
    document.getElementById('s-timeline-source').value = cfg.timelineSource;
  }
  if (cfg.retentionDays) {
    document.getElementById('s-retention').value = String(cfg.retentionDays);
    document.getElementById('s-retention').dataset.saved = String(cfg.retentionDays);
  }
  if (cfg.language && cfg.language !== currentLang) {
    setCurrentLang(cfg.language);
    document.getElementById('s-language').value = cfg.language;
    applyI18n();
    refreshSavedPlaceholders();
    // Re-render dynamic UI (existing badges/statuses) too
    Object.keys(connState).forEach(updateConnBadge);
  } else if (cfg.language) {
    document.getElementById('s-language').value = cfg.language;
  }
  if (cfg.asusEnabled && !cfg.authenticated) {
    document.getElementById('disconnected-banner').classList.add('is-visible');
    settingsBtn.classList.add('alert');
  }
  // Data sources
  if (cfg.dnsmasqLogFile) {
    document.getElementById('s-dnsmasq-logfile').value = cfg.dnsmasqLogFile;
  }
  if (typeof cfg.dnsmasqEnabled === 'boolean') {
    document.getElementById('enable-dnsmasq').checked = cfg.dnsmasqEnabled;
    toggleSection('dnsmasq-inputs', 'enable-dnsmasq', null);
  }
  if (cfg.inspectLogFile) {
    document.getElementById('s-inspect-logfile').value = cfg.inspectLogFile;
  }
  if (typeof cfg.inspectEnabled === 'boolean') {
    document.getElementById('enable-inspect').checked = cfg.inspectEnabled;
    toggleSection('inspect-inputs', 'enable-inspect', null);
  }
  if (cfg.dhcpdLogFile) {
    document.getElementById('s-dhcpd-logfile').value = cfg.dhcpdLogFile;
  }
  if (typeof cfg.dhcpdEnabled === 'boolean') {
    document.getElementById('enable-dhcpd').checked = cfg.dhcpdEnabled;
    toggleSection('dhcpd-inputs', 'enable-dhcpd', null);
  }
});

socket.on('routers-status', routers => setRouterList(routers));

// Save general settings
document.getElementById('general-save-btn').addEventListener('click', async () => {
  const btn = document.getElementById('general-save-btn');
  const newCountry = document.getElementById('s-home-country').value;
  const newLang    = document.getElementById('s-language').value;
  const newAuto    = document.getElementById('s-auto-investigate').checked;
  const newRetention = parseInt(document.getElementById('s-retention').value);
  const newTimelineSource = document.getElementById('s-timeline-source').value;
  // Confirm if retention is being shortened
  const currentRetention = parseInt(document.getElementById('s-retention').dataset.saved || '730');
  if (newRetention < currentRetention) {
    const msg = tVars('settings.confirm.retention', { current: currentRetention, next: newRetention });
    if (!confirm(msg)) { btn.disabled = false; btn.textContent = t('settings.btn.save'); return; }
  }
  btn.disabled = true; setButtonLoading(btn, t('settings.btn.saving'));
  try {
    const res = await apiFetch(_BASE+'/api/config/general', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        homeCountry: newCountry, language: newLang, autoInvestigate: newAuto,
        retentionDays: newRetention, timelineSource: newTimelineSource,
      }),
    });
    if (res.ok) {
      setHomeCountry(newCountry);
      if (newLang !== currentLang) {
        setCurrentLang(newLang);
        applyI18n();
        refreshSavedPlaceholders();
        Object.keys(connState).forEach(updateConnBadge);
        renderBeaconBanner();
        if (currentView === 'log') updateLogView();
        if (currentView === 'devices') renderDevicesTable();
        if (lastMeshNodes && lastClients) updateFilterTabs(lastMeshNodes, lastMainMac || '', lastClients);
        // Re-render stats if shown (to update legend labels)
        if (statsMode) updateStats();
        if (currentView === 'ai') refreshAiView();
      }
      showStatus('general-status', t('settings.status.saved'), true);
      document.getElementById('s-retention').dataset.saved = String(newRetention);
      // Reset stats maps so they rebuild with new rotation on next visit
      resetStatsMaps();
      if (statsMode && worldGeo) initStatsMaps(true);
    } else {
      showStatus('general-status', t('settings.status.saveFailed'), false);
    }
  } catch (e) {
    showStatus('general-status', tVars('settings.error.withMessage', { message: e.message }), false);
  } finally {
    btn.disabled = false; btn.textContent = t('settings.btn.save');
  }
});

// Save threat settings (client-side only for now — stored in localStorage)
document.getElementById('threat-save-btn').addEventListener('click', () => {
  const config = {
    feeds: {
      feodo: document.getElementById('s-feed-feodo').checked,
      threatfox: document.getElementById('s-feed-threatfox').checked,
      urlhaus: document.getElementById('s-feed-urlhaus').checked,
      spamhaus: document.getElementById('s-feed-spamhaus').checked,
    },
    intervalMin: parseInt(document.getElementById('s-threat-interval').value),
  };
  localStorage.setItem('egressview_threat_config', JSON.stringify(config));
  showStatus('threat-status', t('settings.status.saved'), true);
});

export { socket, authReady, connectAuthenticatedSocket, connState, asusActive, yamahaConfigured, notesMap, adminToken, openNoteModal, refreshAllNotes, updateConnBadge, lookupNote, apiFetch, errorBanner };
export function setAsusActive(v) { asusActive = v; }
export function setNotesMap(v) { notesMap = v; }
export function setYamahaConfigured(v) { yamahaConfigured = v; }
