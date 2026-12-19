// ASUS router poller: authentication, client list, netdev, mesh nodes
'use strict';
const logger = require('../logger');
const { t } = require('../i18n-server');
const { isStableMac } = require('../mac');

const axios = require('axios');
const crypto = require('crypto');

let authToken = null;
let tokenExpiry = 0;
let routerIp = '192.168.1.1';
let asusEnabled = false;
let lastAsusUser = '';
let lastAsusPass = '';
let pollTimer = null;
let pollInFlight = null;
let prevNetdev = {};
let prevPollTime = Date.now();
let latestAsusClients = [];
let latestMeshNodes = [];
let asusRenewFailures = 0;
const ASUS_RENEW_MAX_FAILURES = 3;
// Transient errors (EPIPE, ECONNRESET, etc.) are common on home routers.
// Only surface to the UI after this many consecutive failures to avoid noise.
let consecutivePollErrors = 0;
const POLL_ERROR_THRESHOLD = 3;
const ASUS_API_TIMEOUT_MS = 12000;
const ASUS_API_RETRY_DELAY_MS = 350;
const ASUS_AUTH_REQUEST_TIMEOUT_MS = 8_000;

// Callbacks
let onAuthRequired = () => {};
let onPollError = () => {};
let onNetworkUpdate = () => {};
let lookupVendorFn = () => '';
let getNodeMetaFn = () => ({ vendor: null, dnsName: null, mdnsName: null });

function configure(cfg) {
  if (cfg.routerIp !== undefined) routerIp = cfg.routerIp;
  if (cfg.enabled !== undefined) asusEnabled = cfg.enabled;
  if (cfg.user !== undefined) lastAsusUser = cfg.user;
  if (cfg.pass !== undefined) lastAsusPass = cfg.pass;
  if (cfg.onAuthRequired) onAuthRequired = cfg.onAuthRequired;
  if (cfg.onPollError) onPollError = cfg.onPollError;
  if (cfg.onNetworkUpdate) onNetworkUpdate = cfg.onNetworkUpdate;
  if (cfg.lookupVendor) lookupVendorFn = cfg.lookupVendor;
  if (cfg.getNodeMeta) getNodeMetaFn = cfg.getNodeMeta;
}

// SHA256 login with the ASUS router
async function loginToRouter(ip, username, password) {
  const base = `http://${ip}`;

  const id = crypto.randomBytes(5).toString('hex');
  const nonceRes = await axios.post(`${base}/get_Nonce.cgi`, JSON.stringify({ id }), {
    headers: { 'Content-Type': 'application/json' },
    timeout: ASUS_AUTH_REQUEST_TIMEOUT_MS,
  });
  const nonce = nonceRes.data?.nonce;
  if (!nonce) throw new Error(t('asus.nonce-failed'));

  const cnonce = crypto.randomBytes(16).toString('hex');
  const loginAuth = crypto
    .createHash('sha256')
    .update(`${username}:${nonce}:${password}:${cnonce}`)
    .digest('hex');

  const params = new URLSearchParams({
    login_authorization: loginAuth,
    id,
    cnonce,
    login_captcha: '',
    action_mode: '',
    action_script: '',
    action_wait: '5',
    current_page: 'Main_Login.asp',
    next_page: '',
  });

  const res = await axios.post(`${base}/login_v2.cgi`, params.toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: ASUS_AUTH_REQUEST_TIMEOUT_MS,
    maxRedirects: 0,
    validateStatus: () => true,
  });

  const cookies = res.headers['set-cookie'] || [];
  for (const c of cookies) {
    const m = c.match(/asus_token=([^;]+)/);
    if (m && m[1] !== 'deleted') return m[1];
  }

  const body = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
  if (body.includes('index.asp')) return null;
  throw new Error(t('asus.wrong-credentials'));
}

async function apiGet(hook) {
  const base = `http://${routerIp}`;
  const res = await axios.get(`${base}/appGet.cgi`, {
    params: { hook },
    headers: {
      Cookie: `asus_token=${authToken}`,
      Referer: `http://${routerIp}/index.asp`,
    },
    timeout: ASUS_API_TIMEOUT_MS,
  });
  const data = typeof res.data === 'string' ? (() => {
    try { return JSON.parse(res.data); } catch { return res.data; }
  })() : res.data;

  if (typeof data === 'string' && data.includes('Main_Login')) {
    throw new Error('TOKEN_EXPIRED');
  }
  return data;
}

function isTransientAsusError(err) {
  const code = err?.code || '';
  const msg = err?.message || '';
  return ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED'].includes(code)
    || /socket hang up|timeout/i.test(msg);
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function apiGetWithRetry(hook) {
  try {
    return await apiGet(hook);
  } catch (err) {
    if (err.message === 'TOKEN_EXPIRED' || !isTransientAsusError(err)) throw err;
    await delay(ASUS_API_RETRY_DELAY_MS);
    return apiGet(hook);
  }
}

function warnOptionalPollFailure(name, err) {
  if (err.message === 'TOKEN_EXPIRED') throw err;
  logger.warn(`[asus] optional ${name} poll failed:`, err.message);
  return null;
}

function parseClientList(raw) {
  const src = raw?.get_clientlist || raw;
  if (!src || typeof src !== 'object') return [];
  return Object.entries(src)
    .filter(([mac, info]) => mac !== 'maclist' && mac !== 'ClientAPILevel' && typeof info === 'object')
    .map(([mac, info]) => {
      const isWL = info.isWL;
      const connType = (isWL !== undefined && isWL !== null && isWL !== '')
        ? String(isWL) : String(info.type || '0');
      return {
        mac,
        ip: info.ip || '',
        name: info.nickName || info.name || mac,
        type: connType,
        isOnline: info.isOnline === '1' || info.isOnline === 1,
        rssi: parseInt(info.rssi || '0', 10),
        curRx: parseFloat(info.curRx || '0'),
        curTx: parseFloat(info.curTx || '0'),
        totalRx: parseInt(info.totalRx || '0', 10),
        totalTx: parseInt(info.totalTx || '0', 10),
        ipMethod: info.ipMethod || 'dhcp',
        internetMode: info.internetMode || 'allow',
        amesh_papMac: info.amesh_papMac || '',
        // The router names a maker for a randomised MAC too, and on the
        // production Hub 2026-12-20 it was the maker of the device that had
        // the address before. Such a MAC says nothing about a maker.
        vendor: isStableMac(mac) ? (info.vendor || lookupVendorFn(mac)) : null,
      };
    })
    .filter(c => c.isOnline);
}

function computeRates(clients) {
  return clients.map(c => ({
    ...c,
    rxRate: (parseFloat(c.curRx) || 0) * 1024,
    txRate: (parseFloat(c.curTx) || 0) * 1024,
  }));
}

function parseNetdev(raw) {
  const nd = raw?.netdev || {};
  const dt = Math.max((Date.now() - prevPollTime) / 1000, 0.1);
  const result = {};
  for (const [key, val] of Object.entries(nd)) {
    const bytes = parseInt(val || '0', 16);
    const prev = prevNetdev[key] ?? bytes;
    result[key] = { bytes, rate: Math.max(0, bytes - prev) / dt };
    prevNetdev[key] = bytes;
  }
  return result;
}

function parseMeshNodes(raw) {
  return (raw?.get_cfg_clientlist || []).map(n => ({
    mac: n.mac,
    ip: n.ip,
    model: n.ui_model_name || n.model_name || 'AiMesh Node',
    alias: n.alias || n.mac,
    online: n.online === '1',
  }));
}

async function ensureAsusAuth() {
  if (authToken && Date.now() < tokenExpiry) return true;
  if (!asusEnabled || !lastAsusUser || !lastAsusPass) return false;
  try {
    const token = await loginToRouter(routerIp, lastAsusUser, lastAsusPass);
    authToken = token;
    tokenExpiry = Date.now() + 25 * 60 * 1000;
    asusRenewFailures = 0;
    logger.info('[auth] ASUS token auto-renewed');
    return true;
  } catch (e) {
    asusRenewFailures++;
    logger.error(`[auth] ASUS auto-renew failed (${asusRenewFailures}/${ASUS_RENEW_MAX_FAILURES}):`, e.message);
    if (asusRenewFailures >= ASUS_RENEW_MAX_FAILURES) {
      onAuthRequired(t('asus.renew-failed'));
      stopPolling();
    }
    return false;
  }
}

async function runPoll() {
  if (!await ensureAsusAuth()) return;
  try {
    const now = Date.now();
    const [clientRaw, netdevRaw, meshRaw] = await Promise.all([
      apiGetWithRetry('get_clientlist()'),
      apiGetWithRetry('netdev()').catch(err => warnOptionalPollFailure('netdev', err)),
      apiGetWithRetry('get_cfg_clientlist()').catch(err => warnOptionalPollFailure('mesh', err)),
    ]);
    const clients = parseClientList(clientRaw);
    const withRates = computeRates(clients);
    latestAsusClients = withRates;
    for (const c of withRates) {
      const meta = getNodeMetaFn(c.ip, c.mac);
      c.vendor   = c.vendor || meta.vendor;
      c.dnsName  = meta.dnsName;
      c.mdnsName = meta.mdnsName;
    }
    const netdev = netdevRaw ? parseNetdev(netdevRaw) : {};
    const meshNodes = meshRaw ? parseMeshNodes(meshRaw) : [];
    latestMeshNodes = meshNodes;
    prevPollTime = now;

    onNetworkUpdate({
      timestamp: now,
      routerIp,
      clients: withRates,
      netdev,
      meshNodes,
      wanRx: netdev['WIRED_rx']?.rate ?? 0,
      wanTx: netdev['WIRED_tx']?.rate ?? 0,
    });
    consecutivePollErrors = 0;
  } catch (err) {
    if (err.message === 'TOKEN_EXPIRED') {
      logger.info('[poll] Token expired, requiring re-login');
      authToken = null;
      consecutivePollErrors = 0;
      onAuthRequired(t('asus.session-expired'));
      stopPolling();
    } else {
      consecutivePollErrors++;
      logger.warn(`[asus] poll error (${consecutivePollErrors}/${POLL_ERROR_THRESHOLD}):`, err.message);
      if (consecutivePollErrors >= POLL_ERROR_THRESHOLD) {
        onPollError(err.message);
      }
    }
  }
}

function poll() {
  // setInterval does not wait for the previous callback. Keep one ASUS request
  // batch in flight so a slow router cannot trigger overlapping token renewals
  // or duplicate appGet.cgi requests.
  if (pollInFlight) return pollInFlight;
  pollInFlight = runPoll().finally(() => { pollInFlight = null; });
  return pollInFlight;
}

function startPolling(intervalMs) {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(poll, intervalMs);
  return poll();
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

// Login action (called from API route)
async function login(ip, username, password) {
  const token = await loginToRouter(ip, username, password);
  authToken = token;
  tokenExpiry = Date.now() + 25 * 60 * 1000;
  routerIp = ip;
  asusEnabled = true;
  lastAsusUser = username;
  lastAsusPass = password;
  prevNetdev = {};
  prevPollTime = Date.now();
  return token;
}

function disable() {
  authToken = null;
  asusEnabled = false;
  stopPolling();
}

function getClients() { return latestAsusClients; }
function getMeshNodes() { return latestMeshNodes; }
function getClientMac(ip) {
  const c = latestAsusClients.find(cl => cl.ip === ip);
  return c?.mac || null;
}
function isEnabled() { return asusEnabled; }
function isAuthenticated() { return !!authToken && Date.now() < tokenExpiry; }
function getRouterIp() { return routerIp; }
function getUser() { return lastAsusUser; }
function hasPass() { return !!lastAsusPass; }

module.exports = {
  configure,
  loginToRouter,
  login,
  disable,
  startPolling,
  stopPolling,
  poll,
  parseClientList,
  computeRates,
  parseNetdev,
  parseMeshNodes,
  apiGet,
  getClients,
  getMeshNodes,
  getClientMac,
  isEnabled,
  isAuthenticated,
  getRouterIp,
  getUser,
  hasPass,
};
