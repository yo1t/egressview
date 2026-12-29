'use strict';

// How much one day's traffic differs from another day's (P3-216).
//
// `daily-changes.js` says what was new; this says what grew or shrank. Four
// records are compared, each only where it covers both days:
//   - all routers together, from `connection_buckets` (kept 14 days);
//   - who the traffic went to, the same rows by organisation;
//   - each device only a router sees, from `router_device_hourly` (35 days,
//     from the release that added it);
//   - each Agent's sent bytes, from `agent_app_bytes_hourly` (35 days).
//
// A day with a hole in its record looks like a quiet day, and the day after it
// like a surge. So the share of five-minute windows in which every router
// answered is worked out for both days, and below COMPARABLE_COVERAGE nothing
// is compared: the counts are returned, the difference is not claimed.
//
// Router flows are counted once per five-minute window they were seen in, so
// a connection open for an hour counts twelve times. The screen says so.

const { hourStartFor, HOUR_MS } = require('./agent-app-bytes');
const { BUCKET_MS } = require('./connection-buckets');
const { isLocalDestination } = require('./router-device-volume');

const COMPARABLE_COVERAGE = 0.95;
// Small counts double by chance. On one Hub (2026-12-22..28) this rule listed
// 2 to 4 organisations a day against the day before, 8 to 27 against the same
// weekday a week earlier.
const MIN_DIFFERENCE = 100;
const MIN_FACTOR = 2;
const MAX_LISTED = 12;
const ORG_CACHE_MS = HOUR_MS;

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function changedMuch(now, before) {
  const high = Math.max(now, before);
  const low = Math.min(now, before);
  return high - low >= MIN_DIFFERENCE && high >= low * MIN_FACTOR;
}

/** Splits what changed much into grown and shrunk, largest difference first. */
function splitChanged(entries) {
  const changed = entries.filter(entry => changedMuch(entry.flows, entry.before))
    .sort((a, b) => Math.abs(b.flows - b.before) - Math.abs(a.flows - a.before));
  const grown = changed.filter(entry => entry.flows > entry.before);
  const shrunk = changed.filter(entry => entry.flows < entry.before);
  return {
    grown: grown.slice(0, MAX_LISTED), grownCount: grown.length,
    shrunk: shrunk.slice(0, MAX_LISTED), shrunkCount: shrunk.length,
  };
}

/**
 * The share of the range's windows in which the router that answered least
 * did answer. A router that stopped for the afternoon takes its devices'
 * traffic with it, however well the others did.
 */
function coverageOf(db, routerIds, from, to, recordedFrom) {
  if (!routerIds.length || recordedFrom == null) return 0;
  const windows = Math.max(1, Math.round((to - from) / BUCKET_MS));
  const count = db.prepare(`SELECT COUNT(*) AS n FROM router_poll_windows
    WHERE routerId = ? AND bucketStart >= ? AND bucketStart < ? AND polls > 0`);
  const answered = routerIds.map(id => count.get(id, Math.max(from, recordedFrom), to).n);
  return Math.min(1, Math.min(...answered) / windows);
}

function createVolumeChanges({ getDb, clock = Date.now } = {}) {
  let orgs = { at: 0, map: new Map() };

  function orgOf(db, address, statement) {
    let org = orgs.map.get(address);
    if (org === undefined) {
      org = statement.get(address)?.org || null;
      orgs.map.set(address, org);
    }
    return org;
  }

  function destinations(db, from, to) {
    const lookup = db.prepare('SELECT org FROM connections WHERE dst = ? AND org IS NOT NULL LIMIT 1');
    const byOrg = new Map();
    let flows = 0;
    let count = 0;
    let unknownFlows = 0;
    for (const row of db.prepare(`SELECT dst, SUM(flows) AS flows FROM connection_buckets
      WHERE bucketStart >= ? AND bucketStart < ? AND source = 'router' GROUP BY dst`).all(from, to)) {
      if (isLocalDestination(row.dst)) continue;
      flows += row.flows;
      count += 1;
      const org = orgOf(db, row.dst, lookup);
      if (org) byOrg.set(org, (byOrg.get(org) || 0) + row.flows);
      else unknownFlows += row.flows;
    }
    return { flows, destinations: count, unknownFlows, byOrg };
  }

  function routerPart(db, now, before, routerIds) {
    if (!hasTable(db, 'connection_buckets')) return null;
    const oldest = db.prepare("SELECT MIN(bucketStart) AS at FROM connection_buckets WHERE source = 'router'").get().at;
    if (oldest == null) return null;
    const coverage = coverageOf(db, routerIds, now.from, now.to, oldest);
    const beforeCoverage = coverageOf(db, routerIds, before.from, before.to, oldest);
    const comparable = coverage >= COMPARABLE_COVERAGE && beforeCoverage >= COMPARABLE_COVERAGE;
    const a = destinations(db, now.from, now.to);
    const b = destinations(db, before.from, before.to);
    const entries = [...new Set([...a.byOrg.keys(), ...b.byOrg.keys()])]
      .map(org => ({ org, flows: a.byOrg.get(org) || 0, before: b.byOrg.get(org) || 0 }));
    const part = ({ flows, destinations: n, unknownFlows }) => ({ flows, destinations: n, unknownFlows });
    return {
      comparable, coverage, beforeCoverage, now: part(a), before: part(b),
      orgs: comparable ? splitChanged(entries) : splitChanged([]),
    };
  }

  function devicePart(db, now, before, routerIds) {
    if (!hasTable(db, 'router_device_hourly')) return null;
    const startedAt = db.prepare("SELECT value FROM router_device_meta WHERE key = 'startedAt'").get()?.value ?? null;
    const oldest = startedAt == null ? null : hourStartFor(startedAt) + HOUR_MS;
    const comparable = [now, before]
      .every(range => coverageOf(db, routerIds, range.from, range.to, oldest) >= COMPARABLE_COVERAGE);
    const empty = { startedAt, comparable, compared: 0, sharedMac: 0, ...splitChanged([]) };
    if (!comparable) return empty;
    const read = db.prepare(`SELECT mac, org, SUM(flows) AS flows FROM router_device_hourly
      WHERE hourStart >= ? AND hourStart < ? GROUP BY mac, org`);
    const devices = new Map();
    const add = (range, field) => {
      for (const row of read.all(range.from, range.to)) {
        let device = devices.get(row.mac);
        if (!device) { device = { mac: row.mac, flows: 0, before: 0, orgs: new Map() }; devices.set(row.mac, device); }
        device[field] += row.flows;
        const org = device.orgs.get(row.org) || { org: row.org || null, flows: 0, before: 0 };
        org[field] += row.flows;
        device.orgs.set(row.org, org);
      }
    };
    add(now, 'flows');
    add(before, 'before');
    const labels = new Map(db.prepare('SELECT * FROM router_device_labels').all().map(row => [row.mac, row]));
    const since = Math.min(now.from, before.from);
    let sharedMac = 0;
    const entries = [];
    for (const { orgs: byOrg, ...device } of devices.values()) {
      const label = labels.get(device.mac);
      if (!label || label.agentAt >= since) continue;
      if (label.sharedAt >= since) { sharedMac += 1; continue; }
      // The organisation that moved the total most, in the total's direction.
      const sign = Math.sign(device.flows - device.before);
      const mover = [...byOrg.values()].filter(entry => entry.org && Math.sign(entry.flows - entry.before) === sign)
        .sort((x, y) => Math.abs(y.flows - y.before) - Math.abs(x.flows - x.before))[0] || null;
      entries.push({ ...device, ip: label.ip, name: label.name ? label.name.replace(/\.local$/, '') : null, mover });
    }
    return { ...empty, compared: entries.length, sharedMac, ...splitChanged(entries) };
  }

  function agentPart(db, now, before) {
    if (!hasTable(db, 'agent_app_bytes_hourly')) return [];
    const total = db.prepare(`SELECT COALESCE(SUM(bytesOut), 0) AS bytes FROM agent_app_bytes_hourly
      WHERE agentId = ? AND hourStart >= ? AND hourStart < ? AND privateDestination = 0`);
    return db.prepare('SELECT agentId, MIN(hourStart) AS first FROM agent_app_bytes_hourly GROUP BY agentId').all()
      .filter(({ first }) => first < now.to)
      .map(({ agentId, first }) => ({
        agentId,
        comparable: first <= before.from,
        bytesOut: total.get(agentId, now.from, now.to).bytes,
        beforeBytesOut: total.get(agentId, before.from, before.to).bytes,
      }));
  }

  /** The applications that sent most, of the Agents whose two days are on record. */
  function appPart(db, now, before, agents) {
    const read = db.prepare(`SELECT processName, SUM(CASE WHEN hourStart >= @from THEN bytesOut ELSE 0 END) AS bytesOut,
        SUM(CASE WHEN hourStart < @beforeTo THEN bytesOut ELSE 0 END) AS beforeBytesOut
      FROM agent_app_bytes_hourly
      WHERE agentId = @agentId AND privateDestination = 0
        AND ((hourStart >= @from AND hourStart < @to) OR (hourStart >= @beforeFrom AND hourStart < @beforeTo))
      GROUP BY processName`);
    return agents.filter(agent => agent.comparable).flatMap(({ agentId }) => read
      .all({ agentId, from: now.from, to: now.to, beforeFrom: before.from, beforeTo: before.to })
      .filter(app => app.bytesOut > 0).map(app => ({ agentId, ...app })))
      .sort((a, b) => b.bytesOut - a.bytesOut).slice(0, MAX_LISTED);
  }

  /**
   * `from`..`to` against the same length starting at `against`. A day still
   * under way is cut at the last whole hour, and so is the day beside it.
   */
  return function findVolumeChanges({ from, to, against }) {
    const db = getDb();
    const at = clock();
    if (at - orgs.at >= ORG_CACHE_MS) orgs = { at, map: new Map() };
    // A window is counted a few seconds after it closes.
    const through = Math.min(to, hourStartFor(at - 60 * 1000));
    const length = Math.max(0, through - from);
    const now = { from, to: from + length };
    const before = { from: against, to: against + length };
    const base = { from, to: now.to, beforeFrom: before.from, beforeTo: before.to };
    if (!length) return { ...base, router: null, devices: null, agents: [], apps: [] };
    // Routers polled on either day; one removed before both does not count.
    const routerIds = hasTable(db, 'router_poll_windows')
      ? db.prepare(`SELECT DISTINCT routerId FROM router_poll_windows
          WHERE (bucketStart >= ? AND bucketStart < ?) OR (bucketStart >= ? AND bucketStart < ?)`)
        .all(now.from, now.to, before.from, before.to).map(row => row.routerId)
      : [];
    const agents = agentPart(db, now, before);
    return {
      ...base,
      router: routerPart(db, now, before, routerIds),
      devices: devicePart(db, now, before, routerIds),
      agents,
      apps: appPart(db, now, before, agents),
    };
  };
}

module.exports = { MAX_LISTED, COMPARABLE_COVERAGE, coverageOf, createVolumeChanges };
