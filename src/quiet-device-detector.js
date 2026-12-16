'use strict';

// A normally quiet device on the LAN reaching somewhere it never has
// (P3-203).
//
// Patches now lose the race against exploitation more often, so the useful
// question after the fact is whether anything on the network started
// behaving differently. NAS boxes, printers, cameras and appliances talk to
// a handful of destinations; a compromised one reaches new countries, new
// ports or many new hosts. Computers with an Agent are covered per program
// by P3-193 and are left out here.
//
// Only what a router sees is used: `connections` rows with no Agent fields.
// Their `firstSeen` is when this pair (device, destination, port) first
// appeared, which is what "new" means below.
//
// Thresholds from production (2026-12-17, 14 days, ~60 quiet devices):
//   - "quiet": at most 50 distinct destinations active in the 7 days before
//     the hour. The 88 devices split cleanly: the quiet ones reached 1-50,
//     the next device 62, then 70, 83, 88 and up into the thousands.
//   - at least 7 days of history, so a new device is not judged on nothing.
//   - the three signals below fired 4 times in those 14 days (2 new
//     countries, 2 new ports, no burst).
// Ports 80, 443, 53, 123 and 853 never count as new, nor do ports from 49152
// up: those are peer-to-peer and STUN media ports chosen at random, and four
// of the 13 port findings before this rule were exactly that.

const WINDOW_MS = 60 * 60 * 1000;
const BASELINE_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_HISTORY_MS = 7 * 24 * 60 * 60 * 1000;
const QUIET_MAX_DESTINATIONS = 50;
const BURST_MIN_NEW_DESTINATIONS = 20;
const COMMON_PORTS = new Set([80, 443, 53, 123, 853]);
const DYNAMIC_PORT_FLOOR = 49152;
const SAMPLE_SIZE = 5;

const ROUTER_ROW_SQL = 'agentHost IS NULL AND process IS NULL';
const PRIVATE_SRC_SQL = `(src LIKE '192.168.%' OR src LIKE '10.%'
  OR src GLOB '172.1[6-9].*' OR src GLOB '172.2[0-9].*' OR src GLOB '172.3[01].*')`;

/**
 * Devices that crossed a signal in the hour [from, from + windowMs).
 * Reads `connections`; runs on the read thread.
 */
function findQuietDeviceChanges(db, {
  from, windowMs = WINDOW_MS, quietMax = QUIET_MAX_DESTINATIONS,
  burstMin = BURST_MIN_NEW_DESTINATIONS,
} = {}) {
  const to = from + windowMs;
  // `lastSeen >= from` lets the lastSeen index find the hour's rows: a pair
  // first seen in the hour was last seen in it or later. firstSeen has none.
  const candidates = db.prepare(`
    SELECT DISTINCT src FROM connections
    WHERE lastSeen >= ? AND firstSeen >= ? AND firstSeen < ? AND ${ROUTER_ROW_SQL} AND ${PRIVATE_SRC_SQL}
  `).all(from, from, to).map(row => row.src);
  if (!candidates.length) return [];

  const hasAgentRows = db.prepare(`
    SELECT 1 FROM connections WHERE src = ? AND (agentHost IS NOT NULL OR process IS NOT NULL) LIMIT 1
  `);
  const firstEver = db.prepare(`SELECT MIN(firstSeen) AS t FROM connections WHERE src = ? AND ${ROUTER_ROW_SQL}`);
  const activeBefore = db.prepare(`
    SELECT COUNT(DISTINCT dst) AS n FROM connections
    WHERE src = ? AND ${ROUTER_ROW_SQL} AND firstSeen < ? AND lastSeen >= ?
  `);
  const priorCountries = db.prepare(`
    SELECT DISTINCT country FROM connections
    WHERE src = ? AND ${ROUTER_ROW_SQL} AND firstSeen < ? AND country IS NOT NULL AND country != ''
  `);
  const priorPorts = db.prepare(`
    SELECT DISTINCT dport FROM connections WHERE src = ? AND ${ROUTER_ROW_SQL} AND firstSeen < ?
  `);
  // The newest name a router row gave this address, not only this hour's.
  const knownName = db.prepare(`
    SELECT COALESCE(srcMdnsName, srcDnsName) AS name FROM connections
    WHERE src = ? AND ${ROUTER_ROW_SQL} AND COALESCE(srcMdnsName, srcDnsName) IS NOT NULL
    ORDER BY lastSeen DESC LIMIT 1
  `);
  const windowRows = db.prepare(`
    SELECT dst, dport, proto, country, dstHost, srcMac, srcVendor, srcDnsName, srcMdnsName,
      NOT EXISTS (
        SELECT 1 FROM connections p
        WHERE p.src = w.src AND p.dst = w.dst AND p.firstSeen < ? AND p.agentHost IS NULL AND p.process IS NULL
      ) AS newDestination
    FROM connections w
    WHERE w.src = ? AND w.firstSeen >= ? AND w.firstSeen < ? AND w.agentHost IS NULL AND w.process IS NULL
    ORDER BY w.firstSeen
  `);

  const findings = [];
  for (const src of candidates) {
    if (hasAgentRows.get(src)) continue;
    const first = firstEver.get(src)?.t;
    if (first == null || from - first < MIN_HISTORY_MS) continue;
    const baseline = activeBefore.get(src, from, from - BASELINE_MS).n;
    if (baseline > quietMax) continue;

    const countries = new Set(priorCountries.all(src, from).map(row => row.country));
    const ports = new Set(priorPorts.all(src, from).map(row => row.dport));
    const rows = windowRows.all(from, src, from, to);
    const newCountries = [...new Set(rows.map(r => r.country).filter(c => c && !countries.has(c)))];
    const newPorts = [...new Set(rows.map(r => r.dport)
      .filter(p => !ports.has(p) && !COMMON_PORTS.has(p) && p < DYNAMIC_PORT_FLOOR))];
    const newDestinations = new Set(rows.filter(r => r.newDestination).map(r => r.dst)).size;
    const burst = newDestinations >= burstMin;
    if (!newCountries.length && !newPorts.length && !burst) continue;

    // The rows that explain the finding come first in the sample.
    const telling = rows.filter(r => (r.country && newCountries.includes(r.country)) || newPorts.includes(r.dport));
    const sample = [...telling, ...rows.filter(r => !telling.includes(r) && r.newDestination)]
      .slice(0, SAMPLE_SIZE)
      .map(r => ({ dst: r.dst, host: r.dstHost && r.dstHost !== r.dst ? r.dstHost : null, dport: r.dport, proto: r.proto || null, country: r.country || null }));
    const identity = rows.find(r => r.srcMac || r.srcVendor || r.srcDnsName || r.srcMdnsName) || {};
    findings.push({
      src,
      mac: identity.srcMac || null,
      vendor: identity.srcVendor || null,
      label: (identity.srcMdnsName || identity.srcDnsName || knownName.get(src)?.name || src).replace(/\.local$/, ''),
      newCountries,
      newPorts,
      burst,
      newDestinations,
      baselineDestinations: baseline,
      windowStart: from,
      windowMs,
      detectedAt: to,
      sample,
    });
  }
  return findings;
}

/** One notification per device and signal a day. */
const OUTBOUND_CHANGE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function signalsOf(finding) {
  const out = [];
  if (finding.newCountries?.length) out.push('country');
  if (finding.newPorts?.length) out.push('port');
  if (finding.burst) out.push('burst');
  return out;
}

/**
 * Remembers which (device, signal) pairs were announced. Seeded from the
 * detection log at startup so a deploy does not repeat a notification.
 */
function createOutboundChangeCooldown({ cooldownMs = OUTBOUND_CHANGE_COOLDOWN_MS } = {}) {
  const last = new Map();
  const keyOf = (src, signal) => `${src}|${signal}`;
  return {
    seed(src, signal, at) {
      const key = keyOf(src, signal);
      if (!(at > (last.get(key) ?? -Infinity))) return;
      last.set(key, at);
    },
    /** Returns the finding with only the signals not announced recently, or null. */
    admit(finding, now = Date.now()) {
      for (const [k, at] of last) if (now - at >= cooldownMs) last.delete(k);
      const fresh = signalsOf(finding).filter(signal => !last.has(keyOf(finding.src, signal)));
      if (!fresh.length) return null;
      for (const signal of fresh) last.set(keyOf(finding.src, signal), now);
      return {
        ...finding,
        newCountries: fresh.includes('country') ? finding.newCountries : [],
        newPorts: fresh.includes('port') ? finding.newPorts : [],
        burst: fresh.includes('burst') ? finding.burst : false,
      };
    },
  };
}

/** Cooldown entries from the detection log's outbound_change rows. */
function cooldownSeedsFromLog(rows) {
  const seeds = [];
  for (const row of rows || []) {
    let tag;
    try { tag = JSON.parse(row.threatTag || ''); } catch { continue; }
    if (!tag || tag.kind !== 'outbound-change' || !row.src) continue;
    if (tag.countries?.length) seeds.push({ src: row.src, signal: 'country', at: row.detectedAt });
    if (tag.ports?.length) seeds.push({ src: row.src, signal: 'port', at: row.detectedAt });
    if (tag.burst) seeds.push({ src: row.src, signal: 'burst', at: row.detectedAt });
  }
  return seeds;
}

module.exports = {
  findQuietDeviceChanges,
  createOutboundChangeCooldown,
  cooldownSeedsFromLog,
  signalsOf,
  WINDOW_MS,
  OUTBOUND_CHANGE_COOLDOWN_MS,
  QUIET_MAX_DESTINATIONS,
  BURST_MIN_NEW_DESTINATIONS,
};
