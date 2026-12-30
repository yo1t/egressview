'use strict';

// What each device did on one day that its own records had not shown before,
// for the "different from usual" list above the AI analysis (P3-216).
//
// Two sources, never mixed:
//   - devices only a router sees: `connections` rows with no Agent fields.
//     A router gives no app names and no byte counts, so the list says which
//     countries, ports and sites were new.
//   - Agents: `agent_app_bytes_hourly`, which apps were new and which sent far
//     more than on any earlier day.
//
// The same pass also feeds shared-destinations.js: what several devices started
// using on the same day (P3-195).
//
// A device is its MAC address, not its LAN address. On the production Hub
// (2026-12-27) 78 of the 99 router-only addresses had been held by more than
// one MAC: compared by address, a device would be judged against whatever
// held the address before it.
//
// "New" is when a value first appears for the device: the earliest firstSeen
// over its rows. One pass over the table gives that for every value at once,
// so any day can then be answered from memory. It runs on the read thread, a few
// thousand rows at a time in the order of the table's own key, so a page
// waiting for that thread gets its turn between them.
//
// The pass took 9.5 s there at the lowest priority (2026-12-31, 1,050,000
// rows), and the person who looked first waited 11 to 21 s for it. In an hour
// 0.8% of the rows had changed, so what was found is kept and only those are
// added. The whole table is read again now and then: rows that were deleted,
// or whose device or names were filled in later, are only seen that way.

const { isPrivateDestination, HOUR_MS } = require('./agent-app-bytes');
const { isSpecialUseAddress } = require('./special-use-address');
const { createSharedDestinations } = require('./shared-destinations');

const DAY_MS = 24 * HOUR_MS;
// How far back the screen may ask.
const LOOKBACK_MS = 15 * DAY_MS;
const MIN_HISTORY_MS = 7 * DAY_MS;
// Same ports as quiet-device-detector.js: the everyday ones, and the range
// peer-to-peer and media traffic picks from at random.
const COMMON_PORTS = new Set([80, 443, 53, 123, 853]);
const DYNAMIC_PORT_FLOOR = 49152;
// This many new sites in a day is worth a card without a new country or port.
const MANY_NEW_SITES = 20;
// One MAC seen at more addresses than this in a day is a repeater or a router
// speaking for the devices behind it, not one device.
const MAX_ADDRESSES_PER_DEVICE = 4;
// An app is judged against the 6 days before. The table is kept 35 days
// (APP_BYTES_RETENTION_MS) for whole days to be compared, and judging against
// all of it would list fewer apps: the busiest of 35 days is a higher bar.
const APP_LOOKBACK_MS = 6 * DAY_MS;
const MIN_APP_HISTORY_MS = 5 * DAY_MS;
const NEW_APP_MIN_BYTES = 1024 * 1024;
const ABOVE_USUAL_MIN_BYTES = 100 * 1024 * 1024;
const ABOVE_USUAL_FACTOR = 3;
const KNOWN_LISTED = 4;
const MAX_VALUES = 5;
const MAX_SMALL_APPS = 20;
const CACHE_MS = HOUR_MS;
// What was found is brought up to date for this long, then read afresh. In
// between, prepareDailyChanges() has normally done so already.
const RENEW_MS = 12 * HOUR_MS;
const MAX_KEPT_MS = 24 * HOUR_MS;
// A row can be written this long after the time it was last seen.
const LATE_MS = 15 * 60 * 1000;
const STEP_MS = 100;
const PAGE_ROWS = 2000;

const PRIVATE_SRC = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/;
const SECOND_LEVEL = new Set(['ac', 'co', 'com', 'ed', 'edu', 'go', 'gov', 'gr', 'lg', 'ne', 'net', 'or', 'org']);

/** "cdn.example.co.jp" -> "example.co.jp". Null for an address or a bare name. */
function siteOf(host) {
  const labels = String(host || '').toLowerCase().replace(/\.$/, '').split('.');
  if (labels.length < 2 || /^\d+$/.test(labels[labels.length - 1]) || host.includes(':')) return null;
  const last = labels.length - 1;
  const three = labels.length > 2 && labels[last].length === 2 && SECOND_LEVEL.has(labels[last - 1]);
  return labels.slice(three ? -3 : -2).join('.');
}

function usableMac(mac) {
  const value = String(mac || '').toLowerCase();
  return /[1-9a-f]/.test(value) && value !== 'ff:ff:ff:ff:ff:ff' ? value : null;
}

// Known since before any day that can be asked about, so never "new".
const LONG_KNOWN = Object.freeze({ at: -Infinity, target: null });

/** Keeps, per value, when it was first seen and where that connection went. */
function noteFirst(map, value, at, target) {
  const known = map.get(value);
  if (known && known.at <= at) return;
  map.set(value, { at, target });
}

/**
 * One pass over the router-only rows: per MAC, the first time of everything.
 * `shared` is given every row, the Agents' too.
 * Returns { step, catchUp, firsts }; `step(ms)` reads for about that long and
 * says whether anything is left. `catchUp(from)` starts over with the rows
 * that arrived since the last reading, however old, or were seen after `from`.
 */
function createFirstsPass(db, { since }) {
  const devices = new Map();
  const noMac = new Map();
  const shared = createSharedDestinations({ since });
  const local = new Map();
  const isLocal = dst => {
    let known = local.get(dst);
    if (known === undefined) {
      known = isPrivateDestination(dst) || isSpecialUseAddress(dst);
      local.set(dst, known);
    }
    return known;
  };
  // An address an Agent reports from is that computer, listed from its Agent.
  const agentLast = new Map();
  const columns = `rowid AS id, src, dst, dport, proto, country, org, dstHost, srcMac, agentHost, process,
    COALESCE(srcMdnsName, srcDnsName) AS name, firstSeen, lastSeen, (agentHost IS NOT NULL OR process IS NOT NULL) AS fromAgent`;
  const everyRow = {
    page: db.prepare(`SELECT ${columns} FROM connections WHERE (src, dst, dport, proto) > (?, ?, ?, ?)
      ORDER BY src, dst, dport, proto LIMIT ${PAGE_ROWS}`),
    next: row => [row.src, row.dst, row.dport, row.proto],
  };
  const arrived = {
    page: db.prepare(`SELECT ${columns} FROM connections WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE_ROWS}`),
    next: row => [row.id],
  };
  const seenAfter = {
    page: db.prepare(`SELECT ${columns} FROM connections WHERE (lastSeen, rowid) > (?, ?) ORDER BY lastSeen, rowid LIMIT ${PAGE_ROWS}`),
    next: row => [row.lastSeen, row.id],
  };
  const newestRow = db.prepare('SELECT MAX(rowid) AS id FROM connections');
  const add = row => {
    shared.add(row);
    if (!PRIVATE_SRC.test(row.src)) return;
    if (row.fromAgent) {
      agentLast.set(row.src, Math.max(agentLast.get(row.src) || 0, row.lastSeen));
      return;
    }
    if (row.firstSeen == null || isLocal(row.dst)) return;
    const mac = usableMac(row.srcMac);
    if (!mac) {
      const span = noMac.get(row.src) || { first: row.firstSeen, last: row.lastSeen };
      span.first = Math.min(span.first, row.firstSeen);
      span.last = Math.max(span.last, row.lastSeen);
      noMac.set(row.src, span);
      return;
    }
    let device = devices.get(mac);
    if (!device) {
      device = {
        mac: row.srcMac, first: row.firstSeen, last: 0, name: null, nameAt: 0,
        addresses: new Map(), countries: new Map(), ports: new Map(), sites: new Map(),
      };
      devices.set(mac, device);
    }
    device.first = Math.min(device.first, row.firstSeen);
    if (row.lastSeen > device.last) { device.last = row.lastSeen; device.mac = row.srcMac; }
    if (row.name && row.lastSeen >= device.nameAt) { device.name = row.name; device.nameAt = row.lastSeen; }
    const span = device.addresses.get(row.src);
    if (!span) device.addresses.set(row.src, { first: row.firstSeen, last: row.lastSeen });
    else { span.first = Math.min(span.first, row.firstSeen); span.last = Math.max(span.last, row.lastSeen); }
    const host = row.dstHost && row.dstHost !== row.dst ? row.dstHost : null;
    const target = host || row.dst;
    if (row.country) noteFirst(device.countries, row.country, row.firstSeen, target);
    if (row.dport < DYNAMIC_PORT_FLOOR) noteFirst(device.ports, row.dport, row.firstSeen, target);
    const site = host && siteOf(host);
    if (site && row.firstSeen < since) device.sites.set(site, LONG_KNOWN);
    else if (site) noteFirst(device.sites, site, row.firstSeen, target);
  };
  // Taken before the reading starts: what is written meanwhile is read next time.
  let newest = newestRow.get().id ?? 0;
  let sources = [{ ...everyRow, after: ['', '', -1, ''] }];
  let settled = false;
  const step = (ms = Infinity) => {
    const started = Date.now();
    while (sources.length) {
      const [source] = sources;
      const rows = source.page.all(...source.after);
      for (const row of rows) add(row);
      if (rows.length < PAGE_ROWS) sources.shift();
      else source.after = source.next(rows[rows.length - 1]);
      if (Date.now() - started >= ms) return true;
    }
    // Settling the shared list takes a step of its own.
    if (!settled) { settled = true; shared.finish(); if (Date.now() - started >= ms) return true; }
    return false;
  };
  const catchUp = from => {
    sources = [{ ...arrived, after: [newest] }, { ...seenAfter, after: [from, 0] }];
    newest = newestRow.get().id ?? 0;
    settled = false;
  };
  return { step, catchUp, firsts: { devices, noMac, agentLast, shared } };
}

function splitAt(map, from, to) {
  const fresh = [];
  const known = [];
  // Earliest first, not in the order in which the rows were read.
  for (const [value, seen] of [...map].sort(([, a], [, b]) => (a.at === b.at ? 0 : a.at - b.at))) {
    if (seen.at < from) known.push(value);
    else if (seen.at < to) fresh.push({ value, target: seen.target });
  }
  return { fresh, known };
}

/** The router-only devices of one day, from what a pass found. */
function deviceChanges({ devices, noMac, agentLast }, { from, to }) {
  const inDay = span => span.first < to && span.last >= from;
  const result = [];
  const notCompared = { shortHistory: 0, noMac: 0, sharedMac: 0 };
  let compared = 0;
  for (const [src, span] of noMac) {
    if (inDay(span) && !(agentLast.get(src) >= from)) notCompared.noMac += 1;
  }
  for (const device of devices.values()) {
    if (!inDay(device)) continue;
    const addresses = [...device.addresses].filter(([, span]) => inDay(span));
    if (!addresses.length || addresses.some(([src]) => agentLast.get(src) >= from)) continue;
    if (addresses.length > MAX_ADDRESSES_PER_DEVICE) { notCompared.sharedMac += 1; continue; }
    if (from - device.first < MIN_HISTORY_MS) { notCompared.shortHistory += 1; continue; }
    compared += 1;
    const countries = splitAt(device.countries, from, to);
    const ports = splitAt(device.ports, from, to);
    const newPorts = ports.fresh.filter(port => !COMMON_PORTS.has(port.value));
    const sites = splitAt(device.sites, from, to).fresh;
    if (!countries.fresh.length && !newPorts.length && !sites.length) continue;
    const newest = addresses.sort((a, b) => b[1].last - a[1].last)[0][0];
    result.push({
      mac: device.mac,
      ip: newest,
      name: device.name ? device.name.replace(/\.local$/, '') : null,
      notable: Boolean(countries.fresh.length || newPorts.length || sites.length >= MANY_NEW_SITES),
      newCountries: countries.fresh.slice(0, MAX_VALUES),
      newCountryCount: countries.fresh.length,
      knownCountries: countries.known.slice(0, KNOWN_LISTED),
      knownCountryCount: countries.known.length,
      newPorts: newPorts.slice(0, MAX_VALUES),
      newPortCount: newPorts.length,
      knownPorts: ports.known.sort((a, b) => a - b).slice(0, KNOWN_LISTED),
      knownPortCount: ports.known.length,
      newSites: sites.slice(0, MAX_VALUES).map(site => site.value),
      newSiteCount: sites.length,
    });
  }
  const weight = device => device.newCountryCount * 1000 + device.newPortCount * 100 + device.newSiteCount;
  result.sort((a, b) => Number(b.notable) - Number(a.notable) || weight(b) - weight(a) || a.ip.localeCompare(b.ip));
  return { compared, notCompared, devices: result };
}

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

/** When each Agent last delivered anything; asked before the rows are read. */
function readDeliveries(db) {
  if (!hasTable(db, 'agent_ingest_batches')) return [];
  return db.prepare('SELECT agentId, MAX(receivedAt) AS deliveredAt FROM agent_ingest_batches GROUP BY agentId').all();
}

/**
 * Agents whose records of the day may still be on their way: nothing came from
 * them after it ended, or in the last hour of a day still under way.
 */
function agentsBehind(deliveries, { to, readAt }) {
  const until = Math.min(to, readAt - HOUR_MS);
  return deliveries.filter(({ deliveredAt }) => deliveredAt < until);
}

/**
 * Per Agent: apps that sent something that day and in no earlier hour on
 * record, and apps that sent far more than on their busiest earlier day.
 * Days are counted back from `from`, so they are the reader's own days.
 */
function agentChanges(db, { from, to }) {
  if (!hasTable(db, 'agent_app_bytes_hourly')) return [];
  const starts = db.prepare('SELECT agentId, MIN(hourStart) AS first FROM agent_app_bytes_hourly GROUP BY agentId').all();
  const rows = db.prepare(`
    SELECT agentId, appIdentity, MAX(processName) AS processName,
      CASE WHEN hourStart >= @from THEN 0 ELSE (@from - hourStart + ${DAY_MS - 1}) / ${DAY_MS} END AS daysBefore,
      SUM(bytesOut) AS bytesOut
    FROM agent_app_bytes_hourly
    WHERE hourStart >= @since AND hourStart < @to AND privateDestination = 0 AND processName NOT IN ('unknown', 'macOS (file sharing)')
    GROUP BY agentId, appIdentity, daysBefore
  `).all({ from, to, since: from - APP_LOOKBACK_MS });
  const apps = new Map();
  for (const row of rows) {
    const key = `${row.agentId}\n${row.appIdentity}`;
    const app = apps.get(key) || { ...row, today: null, busiest: null };
    if (row.daysBefore === 0) { app.today = row.bytesOut; app.processName = row.processName; }
    else app.busiest = Math.max(app.busiest ?? 0, row.bytesOut);
    apps.set(key, app);
  }
  return starts.filter(start => start.first < to).map(({ agentId, first: recordedFrom }) => {
    const first = Math.max(recordedFrom, from - APP_LOOKBACK_MS);
    const comparable = from - first >= MIN_APP_HISTORY_MS;
    const entry = {
      agentId, comparable, historyDays: Math.max(0, Math.floor((from - first) / DAY_MS)),
      newApps: [], newAppCount: 0, smallNewApps: [], smallNewAppCount: 0, aboveUsual: [], aboveUsualCount: 0,
    };
    if (!comparable) return entry;
    const mine = [...apps.values()]
      .filter(app => app.agentId === agentId && app.today !== null)
      .sort((a, b) => b.today - a.today);
    const shape = app => ({ appIdentity: app.appIdentity, processName: app.processName, bytesOut: app.today });
    const fresh = mine.filter(app => app.busiest === null);
    const large = fresh.filter(app => app.today >= NEW_APP_MIN_BYTES);
    const small = fresh.filter(app => app.today < NEW_APP_MIN_BYTES);
    const above = mine.filter(app => app.busiest !== null
      && app.today >= ABOVE_USUAL_MIN_BYTES && app.today >= app.busiest * ABOVE_USUAL_FACTOR);
    return Object.assign(entry, {
      newApps: large.slice(0, MAX_VALUES).map(shape), newAppCount: large.length,
      smallNewApps: small.slice(0, MAX_SMALL_APPS).map(shape), smallNewAppCount: small.length,
      aboveUsual: above.slice(0, MAX_VALUES).map(app => ({ ...shape(app), usualBytesOut: app.busiest })),
      aboveUsualCount: above.length,
    });
  });
}

/**
 * Answers one day at a time from what a pass found. While something is still
 * to be read it returns { pending: true } after each step; the caller asks
 * again. A day that had ended when the rows were read does not change, so for
 * it they are good for much longer, unless an Agent's records of it were still
 * to come.
 *
 * With no day it only makes the next look quick: it reads the table if nothing
 * is kept or that is old, and brings what is kept up to date otherwise. A look
 * meanwhile is answered from what is kept.
 */
function createDailyChanges({ getDb, clock = Date.now, stepMs = STEP_MS } = {}) {
  let kept = null;
  let pass = null;

  /** One step of reading the whole table; true when it is done. */
  function readAll() {
    if (!pass) {
      const now = clock();
      const since = now - LOOKBACK_MS;
      pass = { at: now, readAllAt: now, since, deliveries: readDeliveries(getDb()), ...createFirstsPass(getDb(), { since }) };
    }
    try { if (pass.step(stepMs)) return false; } catch (error) { pass = null; throw error; }
    kept = pass;
    pass = null;
    return true;
  }

  /** One step of adding what changed since the last reading; true when done. */
  function bringUpToDate() {
    const known = kept;
    try {
      if (!known.update) {
        known.update = { at: clock(), deliveries: readDeliveries(getDb()) };
        // An Agent that was away sends what it kept from then on.
        const before = new Map(known.deliveries.map(({ agentId, deliveredAt }) => [agentId, deliveredAt]));
        const returned = known.update.deliveries
          .filter(({ agentId, deliveredAt }) => before.has(agentId) && deliveredAt > before.get(agentId))
          .map(({ agentId }) => before.get(agentId));
        known.catchUp(Math.min(known.at, ...returned) - LATE_MS);
      }
      if (known.step(stepMs)) return false;
    } catch (error) { kept = null; throw error; }
    Object.assign(known, known.update, { update: null });
    return true;
  }

  return function findDailyChanges({ from, to } = {}) {
    const now = clock();
    if (from === undefined) {
      const whole = pass || !kept || now - kept.readAllAt >= RENEW_MS;
      return { pending: !(whole ? readAll() : bringUpToDate()) };
    }
    const age = kept ? now - kept.at : Infinity;
    const usable = kept && from >= kept.since
      && (age < CACHE_MS || (kept.at >= to + 10 * 60 * 1000 && age < 12 * HOUR_MS
        && !agentsBehind(kept.deliveries, { to, readAt: kept.at }).length));
    if (!usable) {
      const renew = !kept || from < kept.since || now - kept.readAllAt >= MAX_KEPT_MS;
      if (!(renew ? readAll() : bringUpToDate())) return { pending: true };
    }
    return {
      from, to, readAt: kept.at,
      ...deviceChanges(kept.firsts, { from, to }),
      shared: { ...kept.firsts.shared.find({ from, to }), agentsBehind: agentsBehind(kept.deliveries, { to, readAt: kept.at }) },
      agents: agentChanges(getDb(), { from, to }),
    };
  };
}

/** Asks the read thread until the answer is whole. */
async function readDailyChanges(run, range, { maxSteps = 2000 } = {}) {
  for (let step = 0; step < maxSteps; step += 1) {
    const result = await run('dailyChanges.find', range);
    if (!result.pending) return result;
  }
  throw new Error('Reading the daily changes did not finish');
}

/**
 * Has the answer ready before anyone looks. It rests between the steps, so
 * that a page waiting for the read thread, or a small computer, is not held up.
 */
async function prepareDailyChanges(run, { maxSteps = 5000, restMs = 100 } = {}) {
  for (let step = 0; step < maxSteps; step += 1) {
    if (!(await run('dailyChanges.prepare')).pending) return;
    await new Promise(resolve => { setTimeout(resolve, restMs).unref?.(); });
  }
  throw new Error('Preparing the daily changes did not finish');
}

module.exports = {
  LOOKBACK_MS, MIN_HISTORY_MS, MAX_SMALL_APPS, MAX_VALUES,
  siteOf, createDailyChanges, readDailyChanges, prepareDailyChanges,
};
