'use strict';

// Connections to public services that relay traffic or collect callbacks
// (P3-206): tunnels such as ngrok and trycloudflare, which expose a computer
// behind the router to the internet, and receivers such as webhook.site and
// interact.sh, which attack tools use to learn that a command ran.
//
// Reports on the AI-driven ARTEX framework (2026-11, 2026-12) name several of
// these. Developers use them too, so a finding is "check whether this is
// yours", never "this is an attack", and a service can be ignored in settings.
//
// On production (2026-12-19) none of these names appeared in 12 days of Agent
// observations or in 973,000 stored connections, so a match is rare there.
//
// Only a known host name can match. An Agent reports one for most of a Mac's
// connections but for about a third of a Windows computer's TCP 443, and a
// router knows one only through its DNS log or reverse DNS.

const CALLBACK = 'callback';
const TUNNEL = 'tunnel';

// A host matches an entry when it is that name or under it. Product sites
// people merely read (ngrok.com, localtunnel.me) are left out; the names a
// tunnel or a callback actually uses are in.
const SERVICES = [
  { name: 'webhook.site', kind: CALLBACK, domains: ['webhook.site'] },
  { name: 'interact.sh', kind: CALLBACK, domains: ['interact.sh', 'oast.pro', 'oast.live', 'oast.site', 'oast.online', 'oast.fun', 'oast.me'] },
  { name: 'Burp Collaborator', kind: CALLBACK, domains: ['burpcollaborator.net', 'oastify.com'] },
  { name: 'dnslog.cn', kind: CALLBACK, domains: ['dnslog.cn'] },
  { name: 'ceye.io', kind: CALLBACK, domains: ['ceye.io'] },
  { name: 'requestrepo.com', kind: CALLBACK, domains: ['requestrepo.com'] },
  { name: 'ngrok', kind: TUNNEL, domains: ['ngrok-agent.com', 'tunnel.ngrok.com', 'ngrok.io', 'ngrok.app', 'ngrok.dev', 'ngrok-free.app', 'ngrok-free.dev'] },
  { name: 'Cloudflare Tunnel', kind: TUNNEL, domains: ['argotunnel.com', 'trycloudflare.com'] },
  { name: 'localtunnel', kind: TUNNEL, domains: ['loca.lt'] },
  { name: 'serveo', kind: TUNNEL, domains: ['serveo.net'] },
  { name: 'localhost.run', kind: TUNNEL, domains: ['localhost.run', 'lhr.life'] },
  { name: 'bore', kind: TUNNEL, domains: ['bore.pub'] },
  { name: 'Pinggy', kind: TUNNEL, domains: ['a.pinggy.io', 'pinggy.link'] },
  { name: 'playit.gg', kind: TUNNEL, domains: ['playit.gg'] },
  { name: 'Dev Tunnels', kind: TUNNEL, domains: ['devtunnels.ms'] },
];

const BY_DOMAIN = new Map(SERVICES.flatMap(service => service.domains.map(domain => [domain, service])));

const WINDOW_MS = 5 * 60 * 1000;
// lastSeen of a pair already known reaches the table on the periodic save,
// not at once, so each check looks back over an hour of stored connections.
// The cooldown keeps the overlap from being announced twice.
const CONNECTION_LOOKBACK_MS = 60 * 60 * 1000;
/** One notification per device and service a week: a tunnel can be permanent. */
const RELAY_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

function normalizeHost(host) {
  return String(host || '').trim().toLowerCase().replace(/\.$/, '');
}

/** The service a host name belongs to, or null. */
function matchRelayService(host) {
  const parts = normalizeHost(host).split('.');
  for (let i = 0; i < parts.length - 1; i++) {
    const service = BY_DOMAIN.get(parts.slice(i).join('.'));
    if (service) return service;
  }
  return null;
}

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

/**
 * Connections to the services above, one finding per device and service, for
 * the window [from, from + windowMs). Runs on the read thread. Agent
 * observations come first because they name the program.
 *
 * @returns {Array<{ service, kind, host, src, dst, dport, proto, agentId,
 *   hostName, processName, detectedAt }>}
 */
function findRelayServices(db, { from, windowMs = WINDOW_MS, lookbackMs = CONNECTION_LOOKBACK_MS } = {}) {
  const to = from + windowMs;
  const findings = new Map();
  const add = (service, row) => {
    const key = `${row.agentId || row.src}|${service.name}`;
    if (!findings.has(key)) findings.set(key, { service: service.name, kind: service.kind, ...row });
  };

  if (tableExists(db, 'agent_observations')) {
    const hosts = db.prepare(`
      SELECT DISTINCT remoteHostname AS host FROM agent_observations
      WHERE firstObservedAt >= ? AND firstObservedAt < ? AND remoteHostname IS NOT NULL
    `).all(from, to);
    const rows = db.prepare(`
      SELECT o.agentId, a.hostName, o.processName,
             CASE WHEN o.localAddress IN ('', '0.0.0.0', '::') THEN NULL ELSE o.localAddress END AS src, o.remoteAddress AS dst,
             o.remotePort AS dport, o.networkProtocol AS proto, o.remoteHostname AS host,
             o.firstObservedAt AS detectedAt
      FROM agent_observations o JOIN agents a ON a.agentId = o.agentId
      WHERE o.firstObservedAt >= ? AND o.firstObservedAt < ? AND o.remoteHostname = ?
      ORDER BY o.firstObservedAt
    `);
    for (const { host } of hosts) {
      const service = matchRelayService(host);
      if (service) for (const row of rows.all(from, to, host)) add(service, row);
    }
  }

  if (tableExists(db, 'connections')) {
    const since = from - lookbackMs;
    const hosts = db.prepare(`
      SELECT DISTINCT dstHost AS host FROM connections
      WHERE lastSeen >= ? AND lastSeen < ? AND dstHost IS NOT NULL AND dstHost <> dst
    `).all(since, to);
    const rows = db.prepare(`
      SELECT NULL AS agentId, agentHost AS hostName, process AS processName, src, dst, dport, proto,
             dstHost AS host, lastSeen AS detectedAt
      FROM connections WHERE lastSeen >= ? AND lastSeen < ? AND dstHost = ?
      ORDER BY lastSeen
    `);
    // The same computer, already found above through its Agent.
    const seen = new Set([...findings.values()].map(f => `${f.hostName}|${f.service}`));
    for (const { host } of hosts) {
      const service = matchRelayService(host);
      if (!service) continue;
      for (const row of rows.all(since, to, host)) {
        if (row.hostName && seen.has(`${row.hostName}|${service.name}`)) continue;
        if ([...findings.values()].some(f => f.src === row.src && f.service === service.name)) continue;
        add(service, row);
      }
    }
  }
  return [...findings.values()];
}

/**
 * Which (device, service) pairs were announced. A device is known by its
 * computer name and by its address: the same computer can show up through its
 * Agent in one check and through a router in the next.
 */
function createRelayCooldown({ cooldownMs = RELAY_COOLDOWN_MS } = {}) {
  const last = new Map();
  const keysOf = ({ src, hostName, service }) =>
    [src && `ip:${src}|${service}`, hostName && `host:${hostName}|${service}`].filter(Boolean);
  return {
    seed(finding, at) {
      for (const key of keysOf(finding)) if (at > (last.get(key) ?? -Infinity)) last.set(key, at);
    },
    admit(finding, now = Date.now()) {
      for (const [key, at] of last) if (now - at >= cooldownMs) last.delete(key);
      const keys = keysOf(finding);
      const known = keys.some(key => last.has(key));
      if (!known) for (const key of keys) last.set(key, now);
      return !known;
    },
  };
}

/** Cooldown entries from the detection log's relay_service rows. */
function relaySeedsFromLog(rows) {
  const seeds = [];
  for (const row of rows || []) {
    let tag;
    try { tag = JSON.parse(row.threatTag || ''); } catch { continue; }
    if (tag?.kind !== 'relay-service' || !tag.service) continue;
    seeds.push({ src: row.src || null, hostName: tag.host || null, service: tag.service, at: row.detectedAt });
  }
  return seeds;
}

module.exports = {
  SERVICES, SERVICE_NAMES: SERVICES.map(service => service.name),
  matchRelayService, findRelayServices, createRelayCooldown, relaySeedsFromLog,
  WINDOW_MS, RELAY_COOLDOWN_MS,
};
