'use strict';

// Which apps on Agents' computers carried most traffic in the last half hour,
// for the list above the connection log (P3-216).
//
// Counted from `agent_observations`, on the read thread: the hourly app table
// has no half hours and no received bytes. On the production Hub (2026-12-27)
// the last 30 minutes of one Agent took 3 to 5 ms, about 18,000 rows over four.
//
// What a reader must be told, and the screen does: the Mac Agent reports a
// connection's bytes when it ends. A download still under way is missing, and
// one that ended now counts whole, however long ago it began. Routers give no
// bytes at all, so only computers with an Agent can appear.

const { isPrivateDestination } = require('./agent-app-bytes');

const WINDOW_MS = 30 * 60 * 1000;
const LIST_MAX = 10;

/**
 * @param {{ agentIds: string[], now: number }} args
 * @returns {{ from: number, to: number, totalApps: number, apps: object[] }}
 */
function findRecentAppTraffic(db, { agentIds, now }) {
  const from = now - WINDOW_MS;
  // TOTAL, not SUM: counts are decimal text up to 2^64, and SUM would fail on
  // integers that large. By destination, so LAN traffic can be told apart.
  const read = db.prepare(`
    SELECT processName, remoteAddress, COUNT(*) AS flows,
      COUNT(COALESCE(bytesIn, bytesOut)) AS flowsWithBytes,
      TOTAL(bytesIn) AS bytesIn, TOTAL(bytesOut) AS bytesOut
    FROM agent_observations INDEXED BY idx_agent_observations_time
    WHERE agentId = ? AND lastObservedAt >= ? AND lastObservedAt <= ?
    GROUP BY processName, remoteAddress
  `);
  const apps = [];
  for (const agentId of agentIds) {
    const byName = new Map();
    for (const row of read.iterate(agentId, from, now)) {
      let app = byName.get(row.processName);
      if (!app) {
        app = { agentId, processName: row.processName, flows: 0, flowsWithBytes: 0, bytesIn: 0, bytesOut: 0, privateBytes: 0 };
        byName.set(row.processName, app);
      }
      app.flows += row.flows;
      app.flowsWithBytes += row.flowsWithBytes;
      app.bytesIn += row.bytesIn;
      app.bytesOut += row.bytesOut;
      if (isPrivateDestination(row.remoteAddress)) app.privateBytes += row.bytesIn + row.bytesOut;
    }
    for (const app of byName.values()) if (app.bytesIn + app.bytesOut > 0) apps.push(app);
  }
  apps.sort((a, b) => (b.bytesIn + b.bytesOut) - (a.bytesIn + a.bytesOut)
    || a.processName.localeCompare(b.processName) || a.agentId.localeCompare(b.agentId));
  return { from, to: now, totalApps: apps.length, apps: apps.slice(0, LIST_MAX) };
}

module.exports = { WINDOW_MS, LIST_MAX, findRecentAppTraffic };
