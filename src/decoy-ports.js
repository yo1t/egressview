'use strict';

// A LAN device trying a port that nobody should need on a computer with an
// Agent (P3-208): Telnet, Remote Desktop, Windows remote management. One
// attempt is enough to be worth recording, because in ordinary use there are
// none; a probe of many ports is reported separately (agent-inbound-probes).
//
// No port is opened. The Windows Agent sees what the system turned away from
// a closed port, and the Mac Agent the connection request in the packet
// headers (only while its packet counting is on). The same list is in both
// Agents: InboundProbeCounter.decoyPorts and DecoyPorts.

const { PROBE_NOTIFY_MIN_PORTS } = require('./agent-inbound-probes');
const { normalizeSubject } = require('./notification-mutes');

const DECOY_PORTS = [23, 2323, 3389, 5985, 5986];
// How ordinary LANs behave here has not been measured, so one device trying
// one computer is reported once a day, not once an hour.
const DECOY_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** The decoy ports a stored summary reached, or [] when it is not one to report here. */
function decoyPortsReached(probe) {
  if (probe.networkProtocol !== 'tcp' || probe.distinctPorts >= PROBE_NOTIFY_MIN_PORTS) return [];
  return (probe.samplePorts || []).filter(port => DECOY_PORTS.includes(port));
}

/** Who tried a decoy port of which Agent's computer between two times. */
function listDecoyAttempts(db, { from, to }) {
  const attempts = new Map();
  for (const row of db.prepare(`
    SELECT agentId, sourceAddress, networkProtocol, distinctPorts, samplePorts, windowStart
    FROM agent_inbound_probes
    WHERE windowStart >= ? AND windowStart <= ? AND networkProtocol = 'tcp' AND distinctPorts < ?
    ORDER BY windowStart DESC
  `).all(from, to, PROBE_NOTIFY_MIN_PORTS)) {
    let samplePorts;
    try { samplePorts = JSON.parse(row.samplePorts || '[]'); } catch { continue; }
    if (!Array.isArray(samplePorts)) continue;
    const ports = decoyPortsReached({ ...row, samplePorts });
    if (!ports.length) continue;
    const key = `${row.agentId}|${row.sourceAddress}`;
    const seen = attempts.get(key) || { agentId: row.agentId, sourceAddress: row.sourceAddress, ports: [], lastAt: row.windowStart };
    seen.ports = [...new Set([...seen.ports, ...ports])].sort((a, b) => a - b);
    attempts.set(key, seen);
  }
  return [...attempts.values()];
}

/**
 * Turns an upload's new summaries into notifications, at most one a day per
 * computer and sender, including across a restart.
 */
function createDecoyWatch({ notifier, history, logger, mutes = null, now = () => Date.now() }) {
  const last = new Map();
  // The same, told apart by ports: used instead while the device is muted for
  // some ports, so that the first of them does not hide the next until tomorrow.
  const announced = new Map();
  let restored = false;
  const keyOf = (agentId, sourceAddress) => `${agentId}|${sourceAddress}`;
  const portsKey = (agentId, sourceAddress, ports) => `${keyOf(agentId, sourceAddress)}|${[...ports].sort((a, b) => a - b)}`;

  function restore() {
    if (restored) return true;
    const rows = history.getRecentNotifications('decoy_port', now() - DECOY_COOLDOWN_MS);
    if (rows == null) return false;
    restored = true;
    for (const row of rows) {
      try {
        const tag = JSON.parse(row.threatTag || '');
        if (tag?.kind === 'decoy-port' && row.src) {
          last.set(keyOf(tag.agentId, row.src), row.detectedAt);
          if (Array.isArray(tag.ports)) announced.set(portsKey(tag.agentId, row.src, tag.ports), row.detectedAt);
        }
      } catch { /* a row this build did not write */ }
    }
    return true;
  }

  async function report({ agentId, hostName, probes }) {
    const reached = probes.map(probe => ({ probe, ports: decoyPortsReached(probe) })).filter(item => item.ports.length);
    if (!reached.length || !restore()) return;
    const at = now();
    for (const seen of [last, announced]) {
      for (const [key, time] of seen) if (at - time >= DECOY_COOLDOWN_MS) seen.delete(key);
    }
    for (const { probe, ports } of reached) {
      const key = keyOf(agentId, probe.sourceAddress);
      const fineKey = portsKey(agentId, probe.sourceAddress, ports);
      const besideMute = mutes?.isNewsBesideMute(normalizeSubject({
        kind: 'decoy_port', address: probe.sourceAddress, agentId, ports,
      }));
      if (besideMute ? announced.has(fineKey) : last.has(key)) continue;
      last.set(key, at);
      announced.set(fineKey, at);
      logger.warn(`[decoy-port] ${probe.sourceAddress} tried ${hostName || agentId}: tcp ${ports.join(', ')}`);
      await notifier.notifyDecoyPort({
        agentId, hostName, sourceAddress: probe.sourceAddress, localAddress: probe.localAddress, ports,
        detectedAt: probe.windowStartMs ?? at,
      });
    }
  }

  return { report };
}

module.exports = { DECOY_PORTS, DECOY_COOLDOWN_MS, decoyPortsReached, listDecoyAttempts, createDecoyWatch };
