'use strict';

// A program on a computer with an Agent that starts looking around the LAN:
// many addresses, or many ports on one address, in a short time (P3-191).
//
// The case this is for is a browser extension (or any other program on that
// computer) probing for routers, NAS boxes, cameras and printers to attack.
// The Agent already reports every connection with the process that made it,
// so this needs nothing new from the Agents.
//
// Thresholds from seven days of production data (2026-10-14, 1,381,814
// observations to LAN addresses, counted per process per two minutes):
//   - distinct LAN addresses: p99.9 = 8, maximum 17 (Windows svchost device
//     discovery). A sweep of one /24 is 254.
//   - distinct ports on one LAN address, ignoring the far side's ephemeral
//     ports: p99.9 = 2, maximum 7 (netcat run by hand).
// Neither threshold below was reached once in those seven days.

const WINDOW_MS = 2 * 60 * 1000;
const SWEEP_MIN_ADDRESSES = 30;
const PORT_PROBE_MIN_PORTS = 10;
// Ports at or above this on the far side are its own ephemeral ports (an
// incoming Zabbix check reaches 513 of them on one address in two minutes),
// not ports being probed.
const EPHEMERAL_PORT_FLOOR = 32768;
const SAMPLE_SIZE = 5;
// One program reaching the remote-administration ports of several LAN devices
// (P3-206): what moving from one computer to the next looks like, and far
// below the sweep threshold. From twelve days of production data (2026-12-19,
// 5,092,870 observations): at most 2 such addresses per process in 10 minutes
// (file sharing), and usually 1.
const ADMIN_WINDOW_MS = 10 * 60 * 1000;
const ADMIN_MIN_ADDRESSES = 4;
// SSH, Telnet, RPC, NetBIOS and SMB file sharing, Remote Desktop, VNC, WinRM.
const ADMIN_PORTS = [22, 23, 135, 139, 445, 3389, 5900, 5985, 5986];

// The Agent records a connection that failed before it had a source address
// with an unspecified one (Mac #829), and a sweep is mostly such attempts.
const KNOWN_LOCAL_SQL = "o.localAddress IS NOT NULL AND o.localAddress NOT IN ('', '0.0.0.0', '::')";
// The source is named in the same family as the addresses scanned: a sweep of
// 192.168.x.x named by the computer's global IPv6 address (2026-10-21) is
// correct but useless for finding the device on the LAN.
const KNOWN_LOCAL_V4_SQL = `${KNOWN_LOCAL_SQL} AND instr(o.localAddress, ':') = 0`;
const KNOWN_LOCAL_V6_SQL = `${KNOWN_LOCAL_SQL} AND instr(o.localAddress, ':') > 0`;
// How far back to look for the computer's address when the window has none.
const LOCAL_ADDRESS_LOOKBACK_MS = 24 * 60 * 60 * 1000;

// LAN destinations only: RFC 1918, IPv6 link-local and unique local. Multicast
// and broadcast are discovery by design (mDNS, SSDP) and are left out.
const LAN_DESTINATION_SQL = `(
  (o.remoteAddress LIKE '192.168.%' OR o.remoteAddress LIKE '10.%'
    OR o.remoteAddress GLOB '172.1[6-9].*' OR o.remoteAddress GLOB '172.2[0-9].*'
    OR o.remoteAddress GLOB '172.3[01].*'
    OR lower(o.remoteAddress) LIKE 'fe80:%' OR lower(o.remoteAddress) LIKE 'fd%'
    OR lower(o.remoteAddress) LIKE 'fc%')
  AND o.remoteAddress NOT LIKE '%.255'
  AND lower(o.remoteAddress) NOT LIKE 'ff%'
)`;

const LOCAL_COLUMNS_SQL = `
           MAX(CASE WHEN ${KNOWN_LOCAL_V4_SQL} THEN o.localAddress END) AS localV4,
           MAX(CASE WHEN ${KNOWN_LOCAL_V6_SQL} THEN o.localAddress END) AS localV6`;

function windowStartFor(at, windowMs = WINDOW_MS) {
  return Math.floor(at / windowMs) * windowMs;
}

/** Names the computer's own address for a finding, in the target's family. */
function localAddressResolver(db, to) {
  // When every attempt in the window failed before getting a source address,
  // the computer's address comes from its latest connection that had one, so
  // the detection log names an address rather than 0.0.0.0.
  const latestKnownLocal = family => db.prepare(`
    SELECT o.localAddress FROM agent_observations o
    WHERE o.agentId = ? AND o.lastObservedAt <= ? AND o.lastObservedAt >= ?
      AND ${family === 6 ? KNOWN_LOCAL_V6_SQL : KNOWN_LOCAL_V4_SQL}
    ORDER BY o.lastObservedAt DESC LIMIT 1
  `);
  const latest = { 4: latestKnownLocal(4), 6: latestKnownLocal(6) };
  const latestFor = (agentId, family) =>
    latest[family].get(agentId, to, to - LOCAL_ADDRESS_LOOKBACK_MS)?.localAddress ?? null;
  // Same family from the window, then from the computer's recent connections;
  // only then the other family, and nothing rather than a placeholder.
  return (row, family) => {
    const other = family === 6 ? 4 : 6;
    const inWindow = { 4: row.localV4, 6: row.localV6 };
    return inWindow[family] ?? latestFor(row.agentId, family)
      ?? inWindow[other] ?? latestFor(row.agentId, other) ?? null;
  };
}

/**
 * Programs that crossed either threshold in one window [from, from + windowMs).
 * Reads `agent_observations`; runs on the read thread.
 *
 * @returns {Array<{ kind: 'sweep'|'port-probe', agentId, hostName, processName,
 *   localAddress, windowStart, windowMs, addresses, ports, target, sample }>}
 */
function findLanScans(db, {
  from, windowMs = WINDOW_MS,
  sweepMinAddresses = SWEEP_MIN_ADDRESSES, portProbeMinPorts = PORT_PROBE_MIN_PORTS,
} = {}) {
  const to = from + windowMs;
  const hasAgents = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_observations'"
  ).get();
  if (!hasAgents) return [];
  const findings = [];
  const localAddressFor = localAddressResolver(db, to);
  const familyOf = address => (String(address || '').includes(':') ? 6 : 4);

  const sweeps = db.prepare(`
    SELECT o.agentId, a.hostName, o.processName,
           COUNT(DISTINCT o.remoteAddress) AS addresses,
           COUNT(DISTINCT o.remotePort) AS ports,
           SUM(instr(o.remoteAddress, ':') > 0) * 2 > COUNT(*) AS mostlyV6,${LOCAL_COLUMNS_SQL}
    FROM agent_observations o JOIN agents a ON a.agentId = o.agentId
    WHERE o.firstObservedAt >= ? AND o.firstObservedAt < ? AND ${LAN_DESTINATION_SQL}
    GROUP BY o.agentId, o.processName
    HAVING COUNT(DISTINCT o.remoteAddress) >= ?
  `).all(from, to, sweepMinAddresses);
  const sampleAddresses = db.prepare(`
    SELECT DISTINCT o.remoteAddress AS address FROM agent_observations o
    WHERE o.agentId = ? AND o.processName IS ? AND o.firstObservedAt >= ? AND o.firstObservedAt < ?
      AND ${LAN_DESTINATION_SQL}
    ORDER BY o.remoteAddress LIMIT ${SAMPLE_SIZE}
  `);
  for (const row of sweeps) {
    findings.push({
      kind: 'sweep',
      agentId: row.agentId,
      hostName: row.hostName,
      processName: row.processName,
      localAddress: localAddressFor(row, row.mostlyV6 ? 6 : 4),
      windowStart: from,
      windowMs,
      addresses: row.addresses,
      ports: row.ports,
      target: null,
      sample: sampleAddresses.all(row.agentId, row.processName, from, to).map(r => r.address),
    });
  }

  const probes = db.prepare(`
    SELECT o.agentId, a.hostName, o.processName, o.remoteAddress AS target,
           COUNT(DISTINCT o.remotePort) AS ports,${LOCAL_COLUMNS_SQL}
    FROM agent_observations o JOIN agents a ON a.agentId = o.agentId
    WHERE o.firstObservedAt >= ? AND o.firstObservedAt < ? AND o.remotePort < ?
      AND ${LAN_DESTINATION_SQL}
    GROUP BY o.agentId, o.processName, o.remoteAddress
    HAVING COUNT(DISTINCT o.remotePort) >= ?
  `).all(from, to, EPHEMERAL_PORT_FLOOR, portProbeMinPorts);
  const samplePorts = db.prepare(`
    SELECT DISTINCT o.remotePort AS port FROM agent_observations o
    WHERE o.agentId = ? AND o.processName IS ? AND o.remoteAddress = ?
      AND o.firstObservedAt >= ? AND o.firstObservedAt < ? AND o.remotePort < ?
    ORDER BY o.remotePort LIMIT ${SAMPLE_SIZE}
  `);
  for (const row of probes) {
    findings.push({
      kind: 'port-probe',
      agentId: row.agentId,
      hostName: row.hostName,
      processName: row.processName,
      localAddress: localAddressFor(row, familyOf(row.target)),
      windowStart: from,
      windowMs,
      addresses: 1,
      ports: row.ports,
      target: row.target,
      sample: samplePorts.all(row.agentId, row.processName, row.target, from, to, EPHEMERAL_PORT_FLOOR)
        .map(r => r.port),
    });
  }
  return findings;
}

/**
 * Programs that reached the administration ports of several LAN devices in the
 * ten minutes before `to`. Called after every two-minute window, so a burst is
 * not missed for straddling a boundary; the cooldown drops the repeats.
 * Addresses are counted per family, so one device's IPv4 and IPv6 addresses
 * are not two devices.
 */
function findAdminFanouts(db, { to, windowMs = ADMIN_WINDOW_MS, minAddresses = ADMIN_MIN_ADDRESSES } = {}) {
  const from = to - windowMs;
  const hasAgents = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_observations'"
  ).get();
  if (!hasAgents) return [];
  const localAddressFor = localAddressResolver(db, to);
  const where = `o.firstObservedAt >= ? AND o.firstObservedAt < ?
      AND o.remotePort IN (${ADMIN_PORTS.join(', ')}) AND ${LAN_DESTINATION_SQL}`;
  const v4 = "COUNT(DISTINCT CASE WHEN instr(o.remoteAddress, ':') = 0 THEN o.remoteAddress END)";
  const v6 = "COUNT(DISTINCT CASE WHEN instr(o.remoteAddress, ':') > 0 THEN o.remoteAddress END)";
  const rows = db.prepare(`
    SELECT o.agentId, a.hostName, o.processName, ${v4} AS v4, ${v6} AS v6,${LOCAL_COLUMNS_SQL}
    FROM agent_observations o JOIN agents a ON a.agentId = o.agentId
    WHERE ${where}
    GROUP BY o.agentId, o.processName
    HAVING MAX(${v4}, ${v6}) >= ?
  `).all(from, to, minAddresses);
  const targets = db.prepare(`
    SELECT DISTINCT o.remoteAddress AS address, o.remotePort AS port FROM agent_observations o
    WHERE o.agentId = ? AND o.processName IS ? AND ${where}
    ORDER BY o.remoteAddress, o.remotePort
  `);
  return rows.map(row => {
    const family = row.v6 > row.v4 ? 6 : 4;
    const reached = targets.all(row.agentId, row.processName, from, to)
      .filter(target => target.address.includes(':') === (family === 6));
    const adminPorts = [...new Set(reached.map(target => target.port))].sort((x, y) => x - y);
    return {
      kind: 'admin-fanout',
      agentId: row.agentId,
      hostName: row.hostName,
      processName: row.processName,
      localAddress: localAddressFor(row, family),
      windowStart: from,
      windowMs,
      addresses: Math.max(row.v4, row.v6),
      ports: adminPorts.length,
      adminPorts,
      target: null,
      sample: [...new Set(reached.map(target => target.address))].slice(0, SAMPLE_SIZE),
    };
  });
}

/**
 * Which finished windows to look at now. A window is looked at once it ended
 * `settleMs` ago, so uploads from the Agents (seconds, normally) have landed.
 */
function windowsToCheck({ now, lastChecked, windowMs = WINDOW_MS, settleMs = 60 * 1000, maxWindows = 5 }) {
  const newestDone = windowStartFor(now - settleMs, windowMs) - windowMs;
  let next = lastChecked == null ? newestDone : lastChecked + windowMs;
  next = Math.max(next, newestDone - (maxWindows - 1) * windowMs);
  const windows = [];
  for (let start = next; start <= newestDone; start += windowMs) windows.push(start);
  return windows;
}

/** One notification per program and kind within `cooldownMs`. */
const LAN_SCAN_COOLDOWN_MS = 60 * 60 * 1000;

function lanScanCooldownKey(finding) {
  return `${finding.agentId}|${finding.processName}|${finding.kind}|${finding.target || ''}`;
}

/** A LAN sender probing an Agent's computer: one notification per this key an hour. */
function inboundProbeCooldownKey({ agentId, sourceAddress, networkProtocol }) {
  return `${agentId}|${sourceAddress}|${networkProtocol}`;
}

/**
 * The hourly limits are kept in memory, so a restart -- every deploy -- used
 * to forget them and send the same notification again. The detection log
 * keeps each notification; this turns its recent lan_scan rows back into
 * cooldown entries. Rows written before the log carried agentId are skipped.
 *
 * @returns {{ programs: Array<{key, at}>, probed: Array<{key, at}> }}
 */
function cooldownSeedsFromLog(rows) {
  const programs = [];
  const probed = [];
  for (const row of rows || []) {
    let tag;
    try { tag = JSON.parse(row.threatTag || ''); } catch { continue; }
    if (!tag || typeof tag !== 'object' || !tag.agentId) continue;
    if (tag.kind === 'probed') {
      if (!row.src || !tag.protocol) continue;
      probed.push({
        key: inboundProbeCooldownKey({ agentId: tag.agentId, sourceAddress: row.src, networkProtocol: tag.protocol }),
        at: row.detectedAt,
      });
    } else if (['sweep', 'port-probe', 'admin-fanout'].includes(tag.kind)) {
      programs.push({
        key: lanScanCooldownKey({
          agentId: tag.agentId, processName: row.threatSource, kind: tag.kind, target: tag.target,
        }),
        at: row.detectedAt,
      });
    }
  }
  return { programs, probed };
}

function createLanScanCooldown({ cooldownMs = LAN_SCAN_COOLDOWN_MS } = {}) {
  const last = new Map();
  return {
    /** Restores an entry from the detection log; never moves one back in time. */
    seed(key, at) {
      if (!(at > (last.get(key) ?? -Infinity))) return;
      last.set(key, at);
    },
    admit(finding, now = Date.now()) {
      const recent = key => last.has(key) && now - last.get(key) < cooldownMs;
      const key = lanScanCooldownKey(finding);
      if (recent(key)) return false;
      // A sweep of these ports already said everything the fan-out would.
      if (finding.kind === 'admin-fanout' && recent(lanScanCooldownKey({ ...finding, kind: 'sweep' }))) return false;
      last.set(key, now);
      for (const [k, at] of last) if (now - at >= cooldownMs) last.delete(k);
      return true;
    },
  };
}

module.exports = {
  findLanScans, findAdminFanouts, ADMIN_WINDOW_MS, ADMIN_MIN_ADDRESSES, ADMIN_PORTS, windowsToCheck, windowStartFor, createLanScanCooldown,
  lanScanCooldownKey, inboundProbeCooldownKey, cooldownSeedsFromLog, LAN_SCAN_COOLDOWN_MS,
  WINDOW_MS, SWEEP_MIN_ADDRESSES, PORT_PROBE_MIN_PORTS, EPHEMERAL_PORT_FLOOR,
};
