// Yamaha RTX SSH poller: connect, execute commands, parse NAT sessions
//
// P2-30 PR 1: all mutable state (SSH connection, shell buffer, caches,
// config, timers) lives inside createYamahaPoller() so multiple router
// instances can coexist. The module still exports a default instance plus
// the pure parsers, so existing require('./yamaha') callers are unchanged.
'use strict';
const logger = require('../logger');
const { t } = require('../i18n-server');
const runtimeProfiler = require('../runtime-profiler');

const crypto = require('crypto');
const { Client: SshClient } = require('ssh2');
const { abortError, attachAbortHandler } = require('./abort-signal');
const { isPrivateIpv4 } = require('./conntrack');
const { extractYamahaConsolePrompt } = require('./router-prompt');

const YAMAHA_INITIAL_PROMPT_TIMEOUT_MS = 8_000;

// ── Parsers (pure, shared by all instances) ───────────────────────────────────

function parseNatDetail(text) {
  const sessions = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(TCP|UDP|ICMP|GRE)\s+(\S+)\s+(\S+)\s+\S+\s+(\d+)/);
    if (!m) continue;
    const [, proto, srcRaw, dstRaw, ttl] = m;
    if (dstRaw.includes('*')) continue;
    const splitAddr = s => { const p = s.lastIndexOf('.'); return [s.slice(0, p), parseInt(s.slice(p + 1), 10)]; };
    const [src, sport] = splitAddr(srcRaw);
    const [dst, dport] = splitAddr(dstRaw);
    // All three private ranges. Checking only 192.168/16 and 10/8 dropped every
    // session of a 172.16/12 LAN, which looked like a router with no traffic.
    if (!isPrivateIpv4(src)) continue;
    sessions.push({ proto, src, sport, dst, dport, ttl: parseInt(ttl, 10) });
  }
  return sessions;
}

function parseNatDescriptorCandidates(text) {
  const candidates = [];
  const seen = new Set();
  const add = value => {
    const descriptor = String(value || '').trim();
    if (!/^\d{1,6}$/.test(descriptor) || seen.has(descriptor)) return;
    seen.add(descriptor);
    candidates.push(descriptor);
  };

  for (const line of String(text || '').split('\n')) {
    const descriptorLine = line.match(/\bnat\s+descriptor\b/i);
    if (!descriptorLine) continue;
    const explicit = line.match(/\bnat\s+descriptor\b[^\n]*?\b(\d{1,6})\b/i);
    if (explicit) add(explicit[1]);
  }

  return candidates;
}

function parseLanIp(text) {
  const privateIp = /\b(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/g;
  const skip = new Set(['0.0.0.0', '255.255.255.255']);
  for (const line of String(text || '').split('\n')) {
    if (!/\b(lan\d*|vlan\d*|br\d*|ip)\b/i.test(line)) continue;
    let match;
    while ((match = privateIp.exec(line)) !== null) {
      if (match[1].endsWith('.0')) continue;
      if (!skip.has(match[1])) return match[1];
    }
  }
  return '';
}

function commandLooksOk(text) {
  return !/(invalid command|command not found|error|エラー|入力エラー|該当する|not exist|not found)/i.test(String(text || ''));
}

function looksLikePagerPrompt(text) {
  return /---|--\s*more\s*--|more\?|続け|次へ/i.test(String(text || ''));
}

function looksLikeShellPrompt(text) {
  return /[>#]\s*$/.test(String(text || ''));
}

function classifyConnError(err) {
  const msg = String(err?.message || '');
  if (/host key/i.test(msg) || /fingerprint/i.test(msg)) return 'hostKeyMismatch';
  if (/ECONNREFUSED/.test(msg))                            return 'connRefused';
  if (/ETIMEDOUT|ECONNRESET|EHOSTUNREACH|ENETUNREACH/.test(msg)) return 'connTimeout';
  if (/Authentication failed|All configured/i.test(msg))  return 'authFailed';
  if (/SSH timeout/i.test(msg))                           return 'shellTimeout';
  if (/SSH shell closed/i.test(msg))                      return 'shellClosed';
  return 'unknown';
}

// ── Detection helpers (stateless) ─────────────────────────────────────────────

function createTempYamahaShell({ ip, user, pass, expectedHostFp }) {
  return new Promise((resolve, reject) => {
    const conn = new SshClient();
    let shell = null;
    let buf = '';
    let waiter = null;
    let hostFp = '';
    let settled = false;

    const cleanup = () => {
      if (waiter?.timer) clearTimeout(waiter.timer);
      waiter = null;
      try { if (shell) shell.removeAllListeners(); } catch {}
      try { conn.removeAllListeners(); conn.end(); } catch {}
    };
    const fail = err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const waitForPromptLocal = (timeoutMs = 15000) => new Promise((res, rej) => {
      if (/[>#]\s*$/.test(buf)) { res(buf); return; }
      const timer = setTimeout(() => {
        waiter = null;
        rej(new Error('SSH timeout'));
      }, timeoutMs);
      waiter = { res, rej, timer };
    });
    const exec = async cmd => {
      buf = '';
      shell.write(cmd + '\n');
      return waitForPromptLocal();
    };

    conn.on('ready', () => {
      conn.shell({ term: 'vt100', cols: 220, rows: 500 }, async (err, stream) => {
        if (err) return fail(err);
        shell = stream;
        stream.on('data', chunk => {
          const text = chunk.toString('utf8').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
          buf += text;
          if (looksLikePagerPrompt(text)) stream.write('\n');
          if (/[>#]\s*$/.test(buf) && waiter) {
            const current = waiter;
            waiter = null;
            clearTimeout(current.timer);
            current.res(buf);
          }
        });
        stream.on('error', fail);
        stream.on('close', () => {
          if (!settled) fail(new Error('SSH shell closed'));
        });
        try {
          await waitForPromptLocal(YAMAHA_INITIAL_PROMPT_TIMEOUT_MS);
          const initialHostName = extractYamahaConsolePrompt(buf);
          const consoleRaw = await exec('console lines 0');
          settled = true;
          resolve({
            exec,
            close: cleanup,
            hostFp,
            hostName: extractYamahaConsolePrompt(consoleRaw) || initialHostName,
          });
        } catch (e) {
          fail(e);
        }
      });
    });
    conn.on('error', fail);

    const hostVerifier = hashedKey => {
      hostFp = Buffer.isBuffer(hashedKey)
        ? hashedKey.toString('hex')
        : crypto.createHash('sha256').update(hashedKey).digest('hex');
      if (expectedHostFp && hostFp !== expectedHostFp) return false;
      return true;
    };

    conn.connect({
      host: ip, port: 22,
      username: user, password: pass,
      readyTimeout: 15000,
      keepaliveInterval: 10000,
      keepaliveCountMax: 2,
      hostHash: 'sha256',
      hostVerifier,
      algorithms: { kex: ['curve25519-sha256@libssh.org','ecdh-sha2-nistp256',
                           'diffie-hellman-group14-sha256','diffie-hellman-group14-sha1'] },
    });
  });
}

async function collectYamahaDetection(exec, { ip, user, natCandidates } = {}) {
  const routeRaw = await exec('show ip route');
  const interfaceRaw = await exec('show ip interface brief');
  const lanStatusRaw = await exec('show status lan1');
  const natRaw = await exec('show nat descriptor');
  const candidates = [
    ...parseNatDescriptorCandidates(natRaw),
    ...((natCandidates || []).map(String)),
    '100', '1', '200', '1000',
  ].filter((v, idx, arr) => /^\d{1,6}$/.test(v) && arr.indexOf(v) === idx);

  let natDescriptorFound = '';
  let natSessions = 0;
  let natSessionsOk = false;
  const natCandidateResults = [];
  for (const candidate of candidates) {
    const detailRaw = await exec(`show nat descriptor address ${candidate} detail`);
    const sessions = parseNatDetail(detailRaw);
    const ok = commandLooksOk(detailRaw);
    natCandidateResults.push({ candidate, ok, sessions: sessions.length });
    if (!natDescriptorFound && ok) natDescriptorFound = candidate;
    if (ok && sessions.length > 0) {
      natDescriptorFound = candidate;
      natSessions = sessions.length;
      natSessionsOk = true;
      break;
    }
    if (ok) natSessionsOk = true;
  }

  const lanIp = parseLanIp(interfaceRaw) || parseLanIp(lanStatusRaw) || parseLanIp(routeRaw) || '';
  return {
    ssh: { ok: true },
    nat: {
      ok: !!natDescriptorFound,
      descriptor: natDescriptorFound,
      sessionsOk: natSessionsOk,
      sessions: natSessions,
      candidates,
    },
    lan: { ip: lanIp },
    suggested: {
      yamahaIp: ip,
      yamahaUser: user,
      yamahaNat: natDescriptorFound || '100',
    },
    diag: {
      ssh: { ok: true },
      natCandidates: natCandidateResults,
      fromConfig: parseNatDescriptorCandidates(natRaw),
      lanIp,
    },
  };
}

// Detection against explicit credentials needs no instance state.
async function detectYamaha({ ip, user, pass, expectedHostFp, natCandidates } = {}) {
  if (!ip || !user || !pass) throw new Error('Yamaha IP, username, and password are required');

  let shell;
  try {
    shell = await createTempYamahaShell({ ip, user, pass, expectedHostFp });
  } catch (sshErr) {
    const err = new Error(sshErr.message);
    err.diag = { ssh: { ok: false, code: classifyConnError(sshErr) } };
    throw err;
  }

  try {
    const result = await collectYamahaDetection(shell.exec, { ip, user, natCandidates });
    return { ...result, hostFp: shell.hostFp, hostName: shell.hostName || '' };
  } finally {
    shell.close();
  }
}

/**
 * Leases from `show status dhcp` on a Yamaha RTX.
 *
 * This is the DHCP server's own ledger, which makes it better evidence than
 * ARP for who holds an address. ARP says which machine answered for an IP a
 * moment ago, and on this network that alternated between two machines every
 * poll: a device kept answering at an address whose lease belongs to something
 * else, and the device list followed it (P3-138). The lease table never did --
 * measured 2026-09-20, 69 leases, no MAC holding two of them.
 *
 * It also carries the hostname the client asked for, which nothing else here
 * has: 41 of those 69 leases named themselves.
 *
 * The output is a block per lease and the pager splits lines mid-label, so the
 * parse runs over a whitespace-normalised stream rather than line by line.
 */
function parseDhcpStatus(raw) {
  const text = String(raw || '')
    .replace(/\r/g, '')
    .replace(/---つづく---/g, ' ')
    .replace(/[ \t]+/g, ' ');
  const leases = [];
  const blocks = text.split(/割り当て中アドレス:\s*/).slice(1);
  for (const block of blocks) {
    const ip = (block.match(/^(\d{1,3}(?:\.\d{1,3}){3})/) || [])[1];
    if (!ip) continue;
    const mac = (block.match(/イーサネットアドレス:\s*([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5})/) || [])[1];
    if (!mac) continue;
    const host = (block.match(/ホスト名:\s*(\S+)/) || [])[1] || null;
    leases.push({ ip, mac: mac.toLowerCase(), host });
  }
  return leases;
}

/**
 * `show ipv6 neighbor cache`, keyed by MAC: the global addresses each LAN1
 * neighbour holds. Rows look like
 *   "2001:db8:0:ed00:5de6:a5c8:44fb:a1e5    aa:bb:cc:dd:ee:ff LAN1  REACHABLE"
 *
 * Also counts what it did not keep. With the router passing IPv6 through, every
 * read gave 0 entries (P3-200), and "0 entries" alone cannot say whether the
 * cache was empty or held rows on another interface that this skips. The
 * counts say which.
 */
function parseNdpCache(raw) {
  const text = String(raw || '');
  const byMac = new Map();
  const otherInterfaces = {};
  let linkLocal = 0;
  let rows = 0;
  const re = /([0-9a-fA-F:]{6,45})\s+([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5})\s+(\S+)\s+\w+/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    rows += 1;
    const [, ipv6, macRaw, iface] = m;
    if (iface !== 'LAN1') {
      otherInterfaces[iface] = (otherInterfaces[iface] || 0) + 1;
      continue;
    }
    if (ipv6.toLowerCase().startsWith('fe80:')) { linkLocal += 1; continue; }
    const mac = macRaw.toLowerCase();
    if (!byMac.has(mac)) byMac.set(mac, []);
    byMac.get(mac).push(ipv6);
  }
  const lines = text.split(/\r?\n/).filter(line => line.trim()).length;
  return { byMac, rows, lines, linkLocal, otherInterfaces };
}

/** Why an NDP read kept nothing, in the words the log line uses. */
function describeEmptyNdp({ rows, lines, linkLocal, otherInterfaces }) {
  if (!rows) return `no neighbour rows in ${lines} line(s) of output`;
  const other = Object.entries(otherInterfaces).map(([name, count]) => `${name} ${count}`).join(', ');
  return `${rows} neighbour row(s): link-local on LAN1 ${linkLocal}`
    + (other ? `, on other interfaces ${other}` : '');
}

// ── Poller factory ────────────────────────────────────────────────────────────

const YAMAHA_ARP_REFRESH_MS = 60 * 1000;
const YAMAHA_NDP_REFRESH_MS = 120 * 1000; // every 2 min
// Ten minutes, because nothing is lost by waiting.
//
// Leases here last about three days and the table only changes when a device
// joins, leaves, or moves address. Asking costs a round trip to the router
// that measured 1,736 ms on production -- the command prints every lease --
// and at two minutes that was 1.4% of the router session, for a table that
// had not changed in three consecutive reads.
//
// What waiting delays is the hostname for a device that just joined. The
// device itself is still found within the minute by ARP; only its name is
// late. The first poll after a connect always fetches, because the timestamp
// starts at zero.
const YAMAHA_DHCP_REFRESH_MS = 10 * 60 * 1000;

/**
 * Create an isolated Yamaha RTX poller instance. Every piece of mutable
 * state (SSH connection, shell buffer, caches, config, timers) belongs to
 * the instance, so several routers can be polled from one process.
 *
 * @param {{ id?: string }} [opts]  routerId for log prefixes ('' → '[yamaha]')
 */
function createYamahaPoller({ id = '', profiler = runtimeProfiler } = {}) {
  const TAG     = id ? `[yamaha:${id}]`     : '[yamaha]';
  const TAG_ARP = id ? `[yamaha-arp:${id}]` : '[yamaha-arp]';
  const TAG_NDP = id ? `[yamaha-ndp:${id}]` : '[yamaha-ndp]';
  const TAG_DHCP = id ? `[yamaha-dhcp:${id}]` : '[yamaha-dhcp]';

  let yamahaShell   = null;
  let yamahaConn    = null;
  let yamahaReady   = false;
  let shellBuf      = '';
  let yamahaReconnectTimer = null;
  let yamahaConnecting = false;
  let shellWaiter   = null;
  let execChain     = Promise.resolve();

  // Yamaha ARP table cache (IP -> MAC)
  const yamahaArpCache = new Map();
  let yamahaArpLastRefresh = 0;
  // ip -> { mac, host } straight from the DHCP server's lease table.
  const yamahaDhcpCache = new Map();
  let yamahaDhcpLastRefresh = 0;

  // IPv6 NDP cache: MAC → IPv6 address(es)
  const yamahaNdpCache = new Map(); // mac → [ipv6, ...]
  let yamahaNdpLastRefresh = 0;

  // Config (set externally via configure())
  let yamahaIp = '';
  let yamahaUser = '';
  let yamahaPass = '';
  let yamahaEnabled = true;
  let yamahaHostFp = '';
  let yamahaHostName = '';
  let natDescriptor = '100';

  // Callbacks (set externally)
  let onStatus = () => {};
  let onSaveConfig = () => {};

  function configure(cfg) {
    if (cfg.ip !== undefined && cfg.ip !== yamahaIp) yamahaHostName = '';
    if (cfg.ip !== undefined) yamahaIp = cfg.ip;
    if (cfg.user !== undefined) yamahaUser = cfg.user;
    if (cfg.pass !== undefined) yamahaPass = cfg.pass;
    if (cfg.enabled !== undefined) yamahaEnabled = cfg.enabled;
    if (cfg.hostFp !== undefined) yamahaHostFp = cfg.hostFp;
    if (cfg.natDescriptor !== undefined) natDescriptor = cfg.natDescriptor;
    if (cfg.onStatus) onStatus = cfg.onStatus;
    if (cfg.onSaveConfig) onSaveConfig = cfg.onSaveConfig;
  }

  async function detectCurrentYamaha({ natCandidates } = {}) {
    if (!yamahaReady || !yamahaShell) throw new Error('Yamaha not connected');
    return collectYamahaDetection(yamahaExec, {
      ip: yamahaIp,
      user: yamahaUser,
      natCandidates: [natDescriptor, ...(natCandidates || [])],
    });
  }

  function clearShellWaiter() {
    if (shellWaiter?.timer) clearTimeout(shellWaiter.timer);
    shellWaiter?.removeAbort?.();
    shellWaiter = null;
  }

  function rejectShellWaiter(err) {
    const waiter = shellWaiter;
    clearShellWaiter();
    if (waiter) waiter.reject(err);
  }

  function waitForPrompt(timeoutMs = 45000, { signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(abortError(signal, 'Yamaha command aborted')); return; }
      if (looksLikeShellPrompt(shellBuf)) { resolve(shellBuf); return; }
      clearShellWaiter();
      const timer = setTimeout(() => rejectShellWaiter(new Error('SSH timeout')), timeoutMs);
      shellWaiter = { resolve, reject, timer, removeAbort: () => {} };
      const removeAbort = attachAbortHandler(signal, rejectShellWaiter, 'Yamaha command aborted');
      if (shellWaiter) shellWaiter.removeAbort = removeAbort;
    });
  }

  async function yamahaExec(cmd, timeoutMs = 45000, { signal } = {}) {
    const run = async () => {
      if (signal?.aborted) throw abortError(signal, 'Yamaha command aborted');
      if (!yamahaReady || !yamahaShell) throw new Error('Yamaha not connected');
      shellBuf = '';
      yamahaShell.write(cmd + '\n');
      await waitForPrompt(timeoutMs, { signal });
      return shellBuf;
    };
    const result = execChain.then(run, run);
    execChain = result.catch(() => {});
    return result;
  }

  function scheduleYamahaReconnect(ms) {
    if (yamahaReconnectTimer) { clearTimeout(yamahaReconnectTimer); }
    if (!yamahaEnabled) return;
    onStatus({ ready: false, state: 'reconnecting', message: t('yamaha.reconnecting') });
    yamahaReconnectTimer = setTimeout(() => {
      yamahaReconnectTimer = null;
      connectYamaha();
    }, ms);
  }

  function connectYamaha(onReady) {
    if (!yamahaEnabled) return;
    if (!yamahaIp || !yamahaUser || !yamahaPass) {
      logger.info(`${TAG} credentials not configured yet — skip connect`);
      onStatus({ ready: false, state: 'failed', message: t('yamaha.no-config') });
      return;
    }
    if (yamahaConnecting) {
      logger.info(`${TAG} Connect already in progress, skip`);
      return;
    }
    if (yamahaReconnectTimer) { clearTimeout(yamahaReconnectTimer); yamahaReconnectTimer = null; }
    if (yamahaConn) { try { yamahaConn.removeAllListeners(); yamahaConn.on('error', () => {}); yamahaConn.end(); } catch {} yamahaConn = null; }
    yamahaReady = false;
    yamahaShell = null;
    yamahaConnecting = true;
    onStatus({ ready: false, state: 'connecting', message: t('yamaha.connecting') });

    const conn = new SshClient();
    yamahaConn = conn;

    conn.on('ready', () => {
      conn.shell({ term: 'vt100', cols: 220, rows: 500 }, (err, stream) => {
        if (err) {
          logger.error(`${TAG} shell error:`, err.message);
          yamahaConnecting = false;
          onStatus({ ready: false, state: 'failed', message: t('yamaha.shell-failed') + err.message });
          scheduleYamahaReconnect(5000);
          return;
        }
        yamahaShell = stream;

        stream.on('data', chunk => {
          const text = profiler.measureSync('router.yamaha.ssh.decode', () =>
            chunk.toString('utf8').replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''));
          profiler.measureSync('router.yamaha.ssh.bufferAppend', () => { shellBuf += text; });
          if (looksLikePagerPrompt(text)) stream.write('\n');
          const promptReady = profiler.measureSync('router.yamaha.ssh.promptCheck', () =>
            looksLikeShellPrompt(shellBuf));
          if (promptReady && shellWaiter) {
            const { resolve } = shellWaiter;
            clearShellWaiter();
            resolve(shellBuf);
          }
        });

        stream.on('error', err => {
          rejectShellWaiter(err);
        });

        stream.on('close', () => {
          rejectShellWaiter(new Error('SSH shell closed'));
          yamahaReady = false;
          yamahaConnecting = false;
          logger.info(`${TAG} Shell closed, reconnecting in 3s…`);
          scheduleYamahaReconnect(3000);
        });

        setTimeout(async () => {
          try {
            await waitForPrompt(YAMAHA_INITIAL_PROMPT_TIMEOUT_MS);
            yamahaHostName = extractYamahaConsolePrompt(shellBuf) || yamahaHostName;
            shellBuf = '';
            stream.write('console lines 0\n');
            await waitForPrompt(5000);
            yamahaHostName = extractYamahaConsolePrompt(shellBuf) || yamahaHostName;
            yamahaReady = true;
            yamahaConnecting = false;
            logger.info(`${TAG} Connected to RTX — ready`);
            onStatus({ ready: true, message: t('yamaha.connected'), hostName: yamahaHostName || undefined });
            if (onReady) onReady();
          } catch (e) {
            yamahaConnecting = false;
            logger.error(`${TAG} init error:`, e.message);
            onStatus({ ready: false, state: 'failed', message: t('yamaha.init-failed') + e.message });
            scheduleYamahaReconnect(5000);
          }
        }, 500);
      });
    });

    conn.on('error', err => {
      logger.error(`${TAG} SSH error:`, err.message);
      yamahaReady = false;
      yamahaConnecting = false;
      onStatus({ ready: false, state: 'failed', message: t('yamaha.ssh-failed') + err.message });
      scheduleYamahaReconnect(5000);
    });

    const hostVerifier = (hashedKey) => {
      const fp = Buffer.isBuffer(hashedKey)
        ? hashedKey.toString('hex')
        : crypto.createHash('sha256').update(hashedKey).digest('hex');
      if (!yamahaHostFp) {
        const previousFp = yamahaHostFp;
        yamahaHostFp = fp;
        try { onSaveConfig(); }
        catch (err) {
          yamahaHostFp = previousFp;
          logger.error(`${TAG} Host key persistence failed:`, err.message);
          return false;
        }
        logger.info(`${TAG} Host key recorded (TOFU):`, fp.substring(0, 16) + '...');
        return true;
      }
      if (fp !== yamahaHostFp) {
        logger.error(`${TAG} ⚠️ HOST KEY MISMATCH! Possible MITM attack.`);
        logger.error(`  Expected: ${yamahaHostFp.substring(0, 16)}...`);
        logger.error(`  Got:      ${fp.substring(0, 16)}...`);
        logger.error('  鍵を更新する場合は .egressview.json の yamaha.hostFp を削除してください');
        return false;
      }
      return true;
    };

    conn.connect({
      host: yamahaIp, port: 22,
      username: yamahaUser, password: yamahaPass,
      readyTimeout: 15000,
      keepaliveInterval: 10000,
      keepaliveCountMax: 3,
      hostHash: 'sha256',
      hostVerifier,
      algorithms: { kex: ['curve25519-sha256@libssh.org','ecdh-sha2-nistp256',
                           'diffie-hellman-group14-sha256','diffie-hellman-group14-sha1'] },
    });
  }

  async function refreshYamahaArp({ signal } = {}) {
    if (!yamahaEnabled || !yamahaReady) return;
    try {
      const raw = await profiler.measureAsync('router.yamaha.arp.ssh', () =>
        yamahaExec('show arp', 45000, { signal }));
      const newMap = profiler.measureSync('router.yamaha.arp.parse', () => {
        const parsed = new Map();
        const re = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\s+([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5})/g;
        let m;
        while ((m = re.exec(raw)) !== null) parsed.set(m[1], m[2].toLowerCase());
        return parsed;
      });
      profiler.measureSync('router.yamaha.arp.cache', () => {
        yamahaArpCache.clear();
        for (const [k, v] of newMap) yamahaArpCache.set(k, v);
      });
      yamahaArpLastRefresh = Date.now();
      logger.info(`${TAG_ARP} cache refreshed: ${newMap.size} entries`);
    } catch (e) {
      logger.error(`${TAG_ARP} refresh failed:`, e.message);
      if (signal?.aborted) throw e;
    }
  }

  async function fetchNatSessions({ signal } = {}) {
    const raw = await profiler.measureAsync('router.yamaha.nat.ssh', () =>
      yamahaExec(`show nat descriptor address ${natDescriptor} detail`, 90000, { signal }));
    return profiler.measureSync('router.yamaha.nat.parse', () => parseNatDetail(raw));
  }


  async function refreshYamahaDhcp({ signal } = {}) {
    if (!yamahaEnabled || !yamahaReady) return;
    try {
      const raw = await profiler.measureAsync('router.yamaha.dhcp.ssh', () =>
        yamahaExec('show status dhcp', 60000, { signal }));
      const leases = profiler.measureSync('router.yamaha.dhcp.parse', () => parseDhcpStatus(raw));
      // A parse that suddenly returns nothing is a parse that broke, not a
      // network where every lease expired at once. Keep what we had.
      if (!leases.length && yamahaDhcpCache.size) {
        logger.warn(`${TAG_DHCP} no leases parsed; keeping ${yamahaDhcpCache.size} from before`);
        return;
      }
      profiler.measureSync('router.yamaha.dhcp.cache', () => {
        yamahaDhcpCache.clear();
        for (const lease of leases) yamahaDhcpCache.set(lease.ip, { mac: lease.mac, host: lease.host });
      });
      yamahaDhcpLastRefresh = Date.now();
      const named = leases.filter(lease => lease.host).length;
      logger.info(`${TAG_DHCP} leases refreshed: ${leases.length} (${named} named)`);
    } catch (e) {
      logger.error(`${TAG_DHCP} refresh failed:`, e.message);
      if (signal?.aborted) throw e;
    }
  }

  async function refreshYamahaNdp({ signal } = {}) {
    if (!yamahaEnabled || !yamahaReady) return;
    try {
      const raw = await profiler.measureAsync('router.yamaha.ndp.ssh', () =>
        yamahaExec('show ipv6 neighbor cache', 45000, { signal }));
      const ndp = profiler.measureSync('router.yamaha.ndp.parse', () => parseNdpCache(raw));
      const newMap = ndp.byMac;
      profiler.measureSync('router.yamaha.ndp.cache', () => {
        yamahaNdpCache.clear();
        for (const [k, v] of newMap) yamahaNdpCache.set(k, v);
      });
      yamahaNdpLastRefresh = Date.now();
      logger.info(`${TAG_NDP} cache refreshed: ${newMap.size} entries${newMap.size ? '' : ` (${describeEmptyNdp(ndp)})`}`);
    } catch (e) {
      logger.error(`${TAG_NDP} refresh failed:`, e.message);
      if (signal?.aborted) throw e;
    }
  }

  function disconnect() {
    yamahaEnabled = false;
    yamahaReady = false;
    yamahaConnecting = false;
    rejectShellWaiter(new Error('Yamaha disconnected'));
    if (yamahaReconnectTimer) { clearTimeout(yamahaReconnectTimer); yamahaReconnectTimer = null; }
    if (yamahaConn) { try { yamahaConn.removeAllListeners(); yamahaConn.on('error', () => {}); yamahaConn.end(); } catch {} yamahaConn = null; }
  }

  function reconnect() {
    yamahaReady = false;
    yamahaConnecting = false;
    rejectShellWaiter(new Error('Yamaha reconnecting'));
    if (yamahaConn) { try { yamahaConn.removeAllListeners(); yamahaConn.on('error', () => {}); yamahaConn.end(); } catch {} yamahaConn = null; }
    scheduleYamahaReconnect(500);
  }

  return {
    getId: () => id,
    configure,
    connectYamaha,
    disconnect,
    reconnect,
    yamahaExec,
    detectYamaha,          // stateless, exposed on the instance for API parity
    detectCurrentYamaha,
    refreshYamahaArp,
    refreshYamahaNdp,
    refreshYamahaDhcp,
    fetchNatSessions,
    getArpCache:    () => yamahaArpCache,
    getDhcpCache:   () => yamahaDhcpCache,
    getDhcpLease:   ip => yamahaDhcpCache.get(ip) || null,
    getDhcpMac:     ip => yamahaDhcpCache.get(ip)?.mac || null,
    getArpMac:      ip => yamahaArpCache.get(ip) || null,
    getNdpByMac:    mac => mac ? (yamahaNdpCache.get(mac.toLowerCase()) || null) : null,
    isReady:        () => yamahaReady,
    isEnabled:      () => yamahaEnabled,
    getIp:          () => yamahaIp,
    getUser:        () => yamahaUser,
    hasPass:        () => !!yamahaPass,
    getNat:         () => natDescriptor,
    getHostFp:      () => yamahaHostFp,
    getHostName:    () => yamahaHostName,
    needsArpRefresh: () => Date.now() - yamahaArpLastRefresh > YAMAHA_ARP_REFRESH_MS,
    needsNdpRefresh: () => Date.now() - yamahaNdpLastRefresh > YAMAHA_NDP_REFRESH_MS,
    needsDhcpRefresh: () => Date.now() - yamahaDhcpLastRefresh > YAMAHA_DHCP_REFRESH_MS,
  };
}

// Default instance: preserves the single-router API used across the codebase.
const defaultPoller = createYamahaPoller();

module.exports = {
  ...defaultPoller,
  createYamahaPoller,
  // Pure parsers (shared, stateless)
  parseDhcpStatus,
  parseNdpCache,
  describeEmptyNdp,
  parseNatDetail,
  parseNatDescriptorCandidates,
  parseLanIp,
  extractYamahaConsolePrompt,
};
