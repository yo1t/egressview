'use strict';

// Where one application's traffic went, how much, and when (P3-216 A2); and,
// for a device only a router sees, whom it contacted and how often.
//
// "This app sent 512 MB" leads to one question: where to? The amounts are read
// from `agent_observations` when somebody asks, not kept in a table of their
// own. On the production Hub (2026-12-29) the busiest applications took 0.7 to
// 1.6 s for 24 hours and 2.3 to 5.4 s for seven days, on the read thread and
// in jobs of under a second each.
//
// What a reader must be told, and the screen does:
//   - the Agent counts a connection when it ends, so one still open is
//     missing, and one that began before the period counts whole;
//   - an owner is whoever holds the IP address, often a cloud and not the
//     service itself;
//   - a router records no amounts at all. For a device without an Agent only
//     counts are returned, never an amount of 0.
//
// Reading and adding up by address happen on the read thread. Grouping by owner
// happens in the request (`summarize…`), because the threat lists are held there.

const {
  HOUR_MS, hourStartFor, isPrivateDestination, firstAppBytesHours,
} = require('./agent-app-bytes');
const { isSpecialUseAddress } = require('./special-use-address');
const { ownerFamily } = require('./owner-families');
const { COMPARABLE_COVERAGE, coverageOf } = require('./volume-changes');

const DAY_MS = 24 * HOUR_MS;
const MIN_RANGE_MS = 60 * 1000;
// Seven days, and the hour a clock change can add.
const MAX_RANGE_MS = 7 * DAY_MS + HOUR_MS;
// Shorter periods differ too much by chance to be set side by side.
const MIN_COMPARED_MS = 20 * HOUR_MS;
// Up to here the period before is read from the raw records as well. Those are
// kept seven days, so for a longer one only the hourly sent total is left.
const MAX_RAW_COMPARED_MS = 36 * HOUR_MS;
// Kept of each order the screen offers; the rest is given as one total.
const LIST_MAX = 40;
const THREATS_MAX = 20;
const TARGETS_MAX = 10;
const PORTS_MAX = 3;
// The Agent tab's own limit for "nothing is arriving".
const SILENT_AFTER_MS = 15 * 60 * 1000;

/** How wide one bar of the chart is. */
function bucketFor(length) {
  if (length <= 2 * HOUR_MS) return 5 * 60 * 1000;
  return length <= MAX_RAW_COMPARED_MS ? HOUR_MS : 6 * HOUR_MS;
}

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

/** Adds the owner, country and recorded name of each address. */
function describer(db) {
  const known = new Map();
  const owner = db.prepare('SELECT org, country FROM connections WHERE dst = ? AND org IS NOT NULL LIMIT 1');
  const name = db.prepare('SELECT dstHost FROM connections WHERE dst = ? AND dstHost IS NOT NULL AND dstHost <> dst LIMIT 1');
  return address => {
    let entry = known.get(address);
    if (!entry) {
      const found = owner.get(address);
      entry = { org: found?.org || null, country: found?.country || null, host: name.get(address)?.dstHost || null };
      known.set(address, entry);
    }
    return entry;
  };
}

/** The ports a destination was reached on, the most used first. */
function portList(ports) {
  return { ports: [...ports].sort((a, b) => b[1] - a[1]).slice(0, PORTS_MAX).map(([port]) => port), portCount: ports.size };
}

/**
 * One application on one Agent's computer in [from, to), added up by address
 * and name. An application is its process name, which is what every screen
 * calls it. `chart` gives the bars the amounts fall into; none, no bars.
 *
 * Added up here and not in SQL: on the production Hub the busiest application
 * has 140,000 rows a day, nearly each with a port of its own, and grouping
 * those needs a sorted copy of them. What leaves this thread is small.
 */
function readAppDestinations(db, { agentId, app, from, to, chart = null }) {
  const found = new Map();
  for (const row of db.prepare(`
    SELECT remoteAddress AS address, remotePort AS port, remoteHostname AS host, localAddress AS source,
      bytesIn, bytesOut, lastObservedAt AS at
    FROM agent_observations INDEXED BY idx_agent_observations_time
    WHERE agentId = ? AND lastObservedAt >= ? AND lastObservedAt < ? AND processName = ?
  `).iterate(agentId, from, to, app)) {
    const key = `${row.address} ${row.host || ''}`;
    let sum = found.get(key);
    if (!sum) {
      sum = {
        address: row.address, host: row.host, source: row.source, flows: 0, unsized: 0, bytesIn: 0, bytesOut: 0,
        firstAt: row.at, lastAt: row.at, bars: {}, ports: new Map(),
      };
      found.set(key, sum);
    }
    // Counts are decimal text up to 2^64.
    const [bytesIn, bytesOut] = [Number(row.bytesIn) || 0, Number(row.bytesOut) || 0];
    sum.flows += 1;
    if (row.bytesIn == null && row.bytesOut == null) sum.unsized += 1;
    sum.bytesIn += bytesIn;
    sum.bytesOut += bytesOut;
    sum.firstAt = Math.min(sum.firstAt, row.at);
    sum.lastAt = Math.max(sum.lastAt, row.at);
    sum.ports.set(row.port, (sum.ports.get(row.port) || 0) + 1);
    if (chart) {
      const index = Math.floor((row.at - chart.from) / chart.bucketMs);
      const bar = sum.bars[index] ||= [0, 0];
      bar[0] += bytesOut;
      bar[1] += bytesIn;
    }
  }
  const describe = describer(db);
  return [...found.values()].map(({ ports, ...sum }) => {
    const about = describe(sum.address);
    return { ...sum, host: sum.host || about.host, org: about.org, country: about.country, ...portList(ports) };
  });
}

/** What the period before can be held against, and from when there are records. */
function aboutAppRecords(db, { agentId, app, from, to }) {
  const length = to - from;
  const first = db.prepare('SELECT MIN(lastObservedAt) AS at FROM agent_observations WHERE agentId = ?').get(agentId).at;
  // Older records have been deleted, or the Agent was not enrolled yet.
  const recordedFrom = first != null && first > from ? first : null;
  if (length < MIN_COMPARED_MS) return { recordedFrom, state: 'short' };
  if (length <= MAX_RAW_COMPARED_MS && first != null && first <= from - length) return { recordedFrom, state: 'full' };
  // By whole hours, so the same number of them on both sides.
  const start = hourStartFor(from);
  const firstHour = firstAppBytesHours(db).get(agentId);
  if (firstHour == null || firstHour > start - length) return { recordedFrom, state: 'notKept' };
  const { bytes } = db.prepare(`SELECT COALESCE(SUM(bytesOut), 0) AS bytes FROM agent_app_bytes_hourly
    WHERE agentId = ? AND hourStart >= ? AND hourStart < ? AND processName = ?`).get(agentId, start - length, start, app);
  return { recordedFrom, state: 'sent', bytesOut: bytes };
}

/**
 * When the Agent last delivered, if the end of the period is missing because
 * of it. A closed computer, one switched off and a stopped Agent look the same.
 */
function silentSinceFor(lastSeenAt, to) {
  return lastSeenAt != null && to - lastSeenAt > SILENT_AFTER_MS ? lastSeenAt : null;
}

/**
 * Reads the period, and the one before it, a day at a time: seven days of the
 * busiest application take seconds, and other screens wait for the same thread.
 *
 * @param {(op: string, args: object) => Promise<any>} run  the read thread
 */
async function findAppDestinations(run, { agentId, app, from, to, lastSeenAt = null }) {
  const bucketMs = bucketFor(to - from);
  const read = async (start, end, chart) => {
    const rows = [];
    for (let at = start; at < end; at += DAY_MS) {
      rows.push(...await run('appDestinations.read', { agentId, app, from: at, to: Math.min(end, at + DAY_MS), chart }));
    }
    return rows;
  };
  const { recordedFrom, ...previous } = await run('appDestinations.about', { agentId, app, from, to });
  const silentSince = silentSinceFor(lastSeenAt, to);
  // Half a day of records beside a whole one would read as "half as much".
  if (previous.state !== 'short' && silentSince != null && to - silentSince > (to - from) * (1 - COMPARABLE_COVERAGE)) {
    previous.state = 'silent';
  }
  const rows = await read(from, to, { from, bucketMs });
  if (previous.state === 'full') previous.rows = await read(from - (to - from), from, null);
  return { from, to, bucketMs, buckets: Math.ceil((to - from) / bucketMs), recordedFrom, silentSince, rows, previous };
}

/**
 * A weak match: a site many people use, listed for something once found on it.
 * Those share one card. GitHub alone has twenty addresses in a day of an
 * ordinary browser, and one card each pushed the destination that took a
 * gigabyte off the screen.
 */
const isWeak = threat => threat?.confidence === 'low';
const siteOf = row => row.host || row.address;
const REVIEW = { key: 'review', kind: 'review', name: null };

/** What a destination is listed under. `families` keeps names already looked up. */
function groupOf({ address, org }, families) {
  if (isPrivateDestination(address)) return { key: `lan ${address}`, kind: 'private', name: address };
  if (org) {
    if (!families.has(org)) families.set(org, ownerFamily(org));
    const name = families.get(org);
    return { key: `org ${name}`, kind: 'owner', name };
  }
  // Multicast, broadcast and the like: nobody owns them, so nobody is missing.
  if (isSpecialUseAddress(address)) return { key: 'special', kind: 'special', name: null };
  return { key: 'unknown', kind: 'unknown', name: null };
}

/**
 * The shortest run of bars that holds four fifths of the bytes, when it is at
 * most a quarter of the chart: "it was all sent around two at night".
 */
function busiestRun(series, { from, to, bucketMs }) {
  const total = series.reduce((sum, value) => sum + value, 0);
  const most = Math.floor(series.length / 4);
  if (!total || most < 1) return null;
  for (let length = 1; length <= most; length += 1) {
    let sum = 0;
    let best = null;
    for (let index = 0; index < series.length; index += 1) {
      sum += series[index] - (index >= length ? series[index - length] : 0);
      if (index >= length - 1 && sum >= total * 0.8 && (!best || sum > best.sum)) best = { sum, start: index - length + 1 };
    }
    if (best) {
      return { from: from + best.start * bucketMs, to: Math.min(to, from + (best.start + length) * bucketMs) };
    }
  }
  return null;
}

const list = map => [...map].sort((a, b) => b[1] - a[1]).map(([value]) => value);

/**
 * @param {object} found  what findAppDestinations returned
 * @param {(address: string, host: string|null) => object|null} matchThreat
 */
function summarizeAppDestinations(found, matchThreat) {
  const { from, to, bucketMs, buckets, previous } = found;
  const families = new Map();
  const groups = new Map();
  const addresses = new Set();
  const reviewed = new Set();
  const total = { bytesOut: 0, bytesIn: 0, flows: 0, unsized: 0, privateBytesOut: 0, privateBytesIn: 0 };
  const sent = new Array(buckets).fill(0);
  const received = new Array(buckets).fill(0);
  for (const row of found.rows) {
    const threat = matchThreat(row.address, row.host);
    if (isWeak(threat)) reviewed.add(siteOf(row));
    // A destination on a threat list stands by itself, never inside the total
    // of the cloud it happens to be rented from.
    const under = isWeak(threat) ? REVIEW : threat
      ? { key: `threat ${row.address} ${row.host || ''}`, kind: 'threat', name: row.host || row.address }
      : groupOf(row, families);
    let group = groups.get(under.key);
    if (!group) {
      group = {
        ...under, address: ['threat', 'private'].includes(under.kind) ? row.address : null,
        threat: under.kind === 'threat' ? threat : null, source: under.kind === 'threat' ? row.source : null,
        bytesOut: 0, bytesIn: 0, flows: 0, unsized: 0, firstAt: Infinity, lastAt: 0,
        series: new Array(buckets).fill(0), active: new Set(), countries: new Map(), orgs: new Map(), targets: new Map(),
      };
      groups.set(under.key, group);
    }
    const bytes = row.bytesOut + row.bytesIn;
    for (const sum of [total, group]) {
      sum.bytesOut += row.bytesOut;
      sum.bytesIn += row.bytesIn;
      sum.flows += row.flows;
      sum.unsized += row.unsized;
    }
    if (under.kind === 'private') { total.privateBytesOut += row.bytesOut; total.privateBytesIn += row.bytesIn; }
    addresses.add(row.address);
    for (const [index, [out, into]] of Object.entries(row.bars)) {
      sent[index] += out;
      received[index] += into;
      group.series[index] += out + into;
      group.active.add(index);
    }
    group.firstAt = Math.min(group.firstAt, row.firstAt);
    group.lastAt = Math.max(group.lastAt, row.lastAt);
    if (row.country) group.countries.set(row.country, (group.countries.get(row.country) || 0) + bytes);
    if (row.org) group.orgs.set(row.org, (group.orgs.get(row.org) || 0) + bytes);
    addTarget(group.targets, row, isWeak(threat) ? threat : null);
  }

  // Without its records the period before says nothing about who is new.
  const compared = previous.state === 'full';
  const before = new Map();
  const totalBefore = { bytesOut: 0, bytesIn: 0, flows: 0 };
  for (const row of compared ? previous.rows : []) {
    // Held against the same card: today's threat list judges both periods.
    const threatKey = `threat ${row.address} ${row.host || ''}`;
    const key = groups.has(threatKey) ? threatKey
      : reviewed.has(siteOf(row)) ? REVIEW.key : groupOf(row, families).key;
    const sum = before.get(key) || { bytesOut: 0, bytesIn: 0, flows: 0 };
    for (const field of ['bytesOut', 'bytesIn', 'flows']) { sum[field] += row[field]; totalBefore[field] += row[field]; }
    before.set(key, sum);
  }

  const entries = [...groups.values()].map(({ key, series, active, countries, orgs, targets, ...group }) => ({
    ...group,
    countries: list(countries).slice(0, 3), countryCount: countries.size,
    orgs: list(orgs).slice(0, 12),
    busy: busiestRun(series, found), mostOfPeriod: active.size >= buckets * 0.75,
    before: compared ? before.get(key) || { bytesOut: 0, bytesIn: 0, flows: 0 } : null,
    ...targetList(targets),
  }));
  const { listed, rest } = shortened(entries);
  const owners = entries.filter(entry => entry.kind === 'owner');
  return {
    from, to, bucketMs, recordedFrom: found.recordedFrom, silentSince: found.silentSince,
    total: {
      ...total, owners: owners.length, addresses: addresses.size,
      newOwners: compared ? owners.filter(entry => !entry.before.flows).length : null,
    },
    previous: previous.state === 'sent' ? { state: 'sent', bytesOut: previous.bytesOut, bytesIn: null, flows: null }
      : { state: previous.state, ...(compared ? totalBefore : { bytesOut: null, bytesIn: null, flows: null }) },
    sent, received, entries: listed, rest,
  };
}

/** One line of the breakdown: a name, or a bare address, and its ports. */
function addTarget(targets, row, threat) {
  const key = siteOf(row);
  let target = targets.get(key);
  if (!target) {
    target = {
      host: row.host, address: row.address, addresses: new Set(), ports: [], portCount: 0,
      bytesOut: 0, bytesIn: 0, flows: 0, unsized: 0,
    };
    if (threat) target.evidence = evidenceOf(row, threat);
    targets.set(key, target);
  }
  target.addresses.add(row.address);
  addPorts(target, row);
  for (const field of ['bytesOut', 'bytesIn', 'flows', 'unsized']) target[field] += row[field];
}

/** On a card of several listed destinations, each one says why it is there. */
function evidenceOf(row, threat) {
  return {
    threat, source: row.source, org: row.org || null, country: row.country || null,
    firstAt: row.firstAt ?? null, lastAt: row.lastAt,
  };
}

/** The same port on several addresses is one port; past the named ones, the largest count is known. */
function addPorts(target, { ports, portCount }) {
  const named = [...new Set([...target.ports, ...ports])];
  target.portCount = Math.max(target.portCount, portCount, named.length);
  target.ports = named.slice(0, PORTS_MAX);
}

function targetList(targets) {
  return {
    targets: [...targets.values()].sort((a, b) => (b.bytesOut + b.bytesIn) - (a.bytesOut + a.bytesIn) || b.flows - a.flows)
      .slice(0, TARGETS_MAX).map(target => ({ ...target, addresses: target.addresses.size })),
    targetCount: targets.size,
  };
}

/** Threats first and always, weak matches always; then what either order of the screen puts first. */
function shortened(entries) {
  const most = field => (a, b) => b[field] - a[field] || b.flows - a.flows;
  const threats = entries.filter(entry => entry.kind === 'threat').sort(most('bytesOut')).slice(0, THREATS_MAX);
  const others = entries.filter(entry => !['threat', 'review'].includes(entry.kind));
  const kept = new Set([
    ...entries.filter(entry => entry.kind === 'review'),
    ...['bytesOut', 'bytesIn'].flatMap(field => [...others].sort(most(field)).slice(0, LIST_MAX)),
  ]);
  const listed = [...threats, ...[...kept].sort(most('bytesOut'))];
  const inList = new Set(listed);
  const rest = { count: 0, bytesOut: 0, bytesIn: 0, flows: 0 };
  for (const entry of entries) {
    if (inList.has(entry)) continue;
    rest.count += 1;
    for (const field of ['bytesOut', 'bytesIn', 'flows']) rest[field] += entry[field];
  }
  return { listed, rest };
}

/**
 * A device only a router sees, by its MAC address. How often it contacted whom
 * comes from the hourly record; which names and addresses those were, from the
 * connections, which keep only the last time of each and so give no count.
 */
function findDeviceDestinations(db, { mac, from, to, now }) {
  const start = hourStartFor(from);
  // A window is counted a few seconds after it closes.
  const end = Math.min(hourStartFor(to), hourStartFor(now - MIN_RANGE_MS));
  const label = hasTable(db, 'router_device_labels')
    ? db.prepare('SELECT ip, name, agentAt, sharedAt FROM router_device_labels WHERE mac = ?').get(mac) : null;
  if (!label || end <= start) return null;
  const read = db.prepare(`SELECT org, SUM(flows) AS flows FROM router_device_hourly
    WHERE hourStart >= ? AND hourStart < ? AND mac = ? GROUP BY org`);
  const length = end - start;
  const startedAt = db.prepare("SELECT value FROM router_device_meta WHERE key = 'startedAt'").get()?.value ?? null;
  const oldest = startedAt == null ? null : hourStartFor(startedAt) + HOUR_MS;
  const compare = () => {
    if (length < MIN_COMPARED_MS) return { state: 'short', rows: [] };
    const before = start - length;
    if (!hasTable(db, 'router_poll_windows')) return { state: 'notKept', rows: [] };
    const routers = db.prepare('SELECT DISTINCT routerId FROM router_poll_windows WHERE bucketStart >= ? AND bucketStart < ?')
      .all(before, end).map(row => row.routerId);
    const whole = [[start, end], [before, start]]
      .every(([a, b]) => coverageOf(db, routers, a, b, oldest) >= COMPARABLE_COVERAGE);
    return whole ? { state: 'full', rows: read.all(before, start, mac) } : { state: 'notKept', rows: [] };
  };
  return {
    from: start, to: end, ip: label.ip, name: label.name,
    recordedFrom: oldest != null && oldest > start ? oldest : null,
    // Its own Agent describes a computer better; several devices behind one
    // address are not one device.
    hasAgent: label.agentAt != null && label.agentAt >= start, sharedMac: label.sharedAt != null && label.sharedAt >= start,
    rows: read.all(start, end, mac),
    previous: compare(),
    connections: readDeviceConnections(db, { ip: label.ip, mac, from: start }),
  };
}

function readDeviceConnections(db, { ip, mac, from }) {
  const found = new Map();
  for (const row of db.prepare(`SELECT dst AS address, dport AS port, dstHost AS host, org, country, lastSeen AS lastAt
    FROM connections WHERE src = ? AND lastSeen >= ? AND lower(srcMac) = ?`).iterate(ip, from, mac)) {
    if (isPrivateDestination(row.address) || isSpecialUseAddress(row.address)) continue;
    const host = row.host && row.host !== row.address ? row.host : null;
    const key = `${row.address} ${host || ''}`;
    let entry = found.get(key);
    if (!entry) found.set(key, entry = { address: row.address, host, org: row.org, country: row.country, lastAt: 0, ports: new Map() });
    entry.lastAt = Math.max(entry.lastAt, row.lastAt);
    entry.ports.set(row.port, (entry.ports.get(row.port) || 0) + 1);
  }
  return [...found.values()].sort((a, b) => b.lastAt - a.lastAt)
    .map(({ ports, ...entry }) => ({ source: ip, ...entry, ...portList(ports) }));
}

function summarizeDeviceDestinations(found, matchThreat) {
  const groups = new Map();
  const empty = (kind, name) => ({
    kind, name, address: null, threat: null, source: null, flows: null, before: null, lastAt: null,
    countries: new Map(), orgs: new Set(), targets: new Map(),
  });
  const compared = found.previous.state === 'full';
  const under = org => (org ? { key: `org ${ownerFamily(org)}`, kind: 'owner', name: ownerFamily(org) }
    : { key: 'unknown', kind: 'unknown', name: null });
  const total = { flows: 0, before: compared ? 0 : null };
  for (const row of found.rows) {
    const { key, kind, name } = under(row.org);
    const group = groups.get(key) || empty(kind, name);
    group.flows += row.flows;
    if (compared) group.before = 0;
    if (row.org) group.orgs.add(row.org);
    total.flows += row.flows;
    groups.set(key, group);
  }
  for (const row of found.previous.rows) {
    const group = groups.get(under(row.org).key);
    if (group) group.before += row.flows;
    total.before += row.flows;
  }
  for (const row of found.connections) {
    const threat = matchThreat(row.address, row.host);
    if (isWeak(threat)) {
      const group = groups.get(REVIEW.key) || empty(REVIEW.kind, null);
      groups.set(REVIEW.key, group);
      addDeviceTarget(group, row, threat);
    } else if (threat) {
      const group = { ...empty('threat', row.host || row.address), address: row.address, threat, source: row.source };
      groups.set(`threat ${row.address} ${row.host || ''}`, group);
      addDeviceTarget(group, row);
    }
    // Its owner's count includes it, so it stays listed there as well.
    const group = groups.get(under(row.org).key);
    if (group) addDeviceTarget(group, row);
  }
  const all = [...groups.values()].map(({ countries, orgs, targets, ...group }) => ({
    ...group, countries: list(countries).slice(0, 3), countryCount: countries.size, orgs: [...orgs].slice(0, 12),
    targets: [...targets.values()].slice(0, TARGETS_MAX).map(target => ({ ...target, addresses: target.addresses.size })),
    targetCount: targets.size,
  }));
  const threats = all.filter(entry => entry.kind === 'threat').slice(0, THREATS_MAX);
  const review = all.filter(entry => entry.kind === 'review');
  const others = all.filter(entry => !['threat', 'review'].includes(entry.kind)).sort((a, b) => b.flows - a.flows);
  const left = others.slice(LIST_MAX);
  return {
    from: found.from, to: found.to, ip: found.ip, recordedFrom: found.recordedFrom,
    hasAgent: found.hasAgent, sharedMac: found.sharedMac,
    total: { ...total, owners: others.filter(entry => entry.kind === 'owner').length }, previous: found.previous.state,
    entries: [...threats, ...review, ...others.slice(0, LIST_MAX)],
    rest: { count: left.length, flows: left.reduce((sum, entry) => sum + entry.flows, 0) },
  };
}

function addDeviceTarget(group, row, threat = null) {
  if (row.country) group.countries.set(row.country, (group.countries.get(row.country) || 0) + 1);
  if (row.org) group.orgs.add(row.org);
  group.lastAt = Math.max(group.lastAt || 0, row.lastAt);
  const key = siteOf(row);
  const target = group.targets.get(key)
    || { host: row.host, address: row.address, addresses: new Set(), ports: [], portCount: 0, lastAt: row.lastAt };
  if (threat && !target.evidence) target.evidence = evidenceOf(row, threat);
  target.addresses.add(row.address);
  addPorts(target, row);
  group.targets.set(key, target);
}

module.exports = {
  MIN_RANGE_MS, MAX_RANGE_MS, LIST_MAX, THREATS_MAX, TARGETS_MAX,
  readAppDestinations, aboutAppRecords, findAppDestinations, summarizeAppDestinations,
  findDeviceDestinations, summarizeDeviceDestinations,
};
