'use strict';

// How much each computer with an Agent sent, and which applications sent it,
// for the AI to answer from (P3-216 D1).
//
// Only Agents record amounts of data. A router lists connections without their
// size, so a NAS or a phone has no entry here, and the prompt tells the model
// to say so rather than guess (ai-provider.js). Received bytes are left out:
// they are kept only with the raw observations, which take seconds to add up.
//
// Amounts are given as the screens write them ("855.3 MB"). A model that is
// handed 855312907 has to convert it, and small ones get that wrong; and the
// answer can then be held against the very words it was given.

const { HOUR_MS, hourStartFor, listAppBytesBetween, firstAppBytesHours } = require('./agent-app-bytes');

const MAX_AGENTS = 10;
const MAX_APPS = 5;
const DAY_MS = 24 * HOUR_MS;

/** As formatBytes in public/js/agent-view.js. */
function amount(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1000) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let scaled = bytes;
  let unit = -1;
  do { scaled /= 1000; unit += 1; } while (scaled >= 1000 && unit < units.length - 1);
  return `${scaled.toFixed(scaled >= 10 ? 1 : 2)} ${units[unit]}`;
}

/**
 * The applications to name: those that sent most to the internet, and the one
 * that sent most inside the network when it is not among them. Copying files
 * to a NAS can be 50 times everything else a computer sends, and "what was
 * that?" should have an answer.
 */
function appsToName(apps) {
  const outside = [...apps].sort((a, b) => b.internet - a.internet).filter(app => app.internet > 0);
  const [inside] = [...apps].sort((a, b) => b.private - a.private).filter(app => app.private > 0);
  const named = outside.slice(0, MAX_APPS);
  if (inside && !named.includes(inside)) named.splice(MAX_APPS - 1, 1, inside);
  return named;
}

function byAgent(rows) {
  const agents = new Map();
  for (const row of rows) {
    let agent = agents.get(row.agentId);
    if (!agent) agents.set(row.agentId, agent = { internet: 0, private: 0, unsized: 0, apps: new Map() });
    const side = row.privateDestination ? 'private' : 'internet';
    agent[side] += row.bytesOut;
    agent.unsized += row.flows - row.flowsWithBytes;
    let app = agent.apps.get(row.appIdentity);
    if (!app) agent.apps.set(row.appIdentity, app = { name: row.processName, internet: 0, private: 0 });
    app[side] += row.bytesOut;
  }
  return agents;
}

/**
 * @param {object} db
 * @param {{ from: number, to: number, agents: { agentId: string, hostName: string }[] }} options
 *   `agents` are the ones whose records may be used
 * @returns {object|null} null when none of them recorded anything
 */
function readAppTraffic(db, { from, to, agents }) {
  const hostNames = new Map(agents.map(agent => [agent.agentId, agent.hostName || 'unnamed computer']));
  // The record is by the hour, so the period is rounded out to whole hours.
  const start = hourStartFor(from);
  const current = byAgent(listAppBytesBetween(db, { from: start, to }).filter(row => hostNames.has(row.agentId)));
  if (!current.size) return null;
  // The hours under way at both ends weigh too much in a shorter comparison.
  const hours = Math.ceil((to - start) / HOUR_MS);
  const before = start - hours * HOUR_MS;
  const comparable = to - from >= DAY_MS;
  const firsts = firstAppBytesHours(db);
  const previous = comparable ? byAgent(listAppBytesBetween(db, { from: before, to: start })) : new Map();

  const entries = [...current].sort(([, a], [, b]) => (b.internet + b.private) - (a.internet + a.private));
  return {
    omittedComputers: Math.max(0, entries.length - MAX_AGENTS),
    computers: entries.slice(0, MAX_AGENTS).map(([agentId, agent]) => {
      const first = firsts.get(agentId);
      // A period kept only in part would read as a sudden rise.
      const past = first <= before ? previous.get(agentId) : null;
      return {
        name: hostNames.get(agentId).slice(0, 253),
        recordedFrom: Math.max(start, first),
        sentToInternet: amount(agent.internet),
        sentToPrivateNetwork: amount(agent.private),
        previousSentToInternet: past ? amount(past.internet) : null,
        previousSentToPrivateNetwork: past ? amount(past.private) : null,
        connectionsWithoutSize: agent.unsized,
        topApps: appsToName([...agent.apps].map(([identity, app]) => ({ identity, ...app }))).map(app => ({
          name: String(app.name || 'unknown').slice(0, 120),
          sentToInternet: amount(app.internet),
          sentToPrivateNetwork: amount(app.private),
          previousSentToInternet: past ? amount(past.apps.get(app.identity)?.internet) : null,
        })),
      };
    }),
  };
}

module.exports = { MAX_AGENTS, MAX_APPS, amount, readAppTraffic };
