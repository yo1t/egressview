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
// so any day can then be answered from memory. The pass took 5.5 s there at the
// lowest priority (about 500,000 rows). It runs on the read thread, a few
// thousand rows at a time in the order of the table's own key, so a page
// waiting for that thread gets its turn between them; the result is kept, not
// read again for every look.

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

/** Keeps, per value, when it was first seen and where that connection went. */
function noteFirst(map, value, at, target) {
  const known = map.get(value);
  if (known && known.at <= at) return;
  map.set(value, { at, target });
}

/**
 * One pass over the router-only rows: per MAC, the first time of everything.
 * `shared` is given every row, the Agents' too.
 * Returns { step, firsts }; `step(ms)` reads for about that long and says
 * whether anything is left.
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
  const nextPage = db.prepare(`
    SELECT src, dst, dport, proto, country, org, dstHost, srcMac, agentHost, process, COALESCE(srcMdnsName, srcDnsName) AS name,
      firstSeen, lastSeen, (agentHost IS NOT NULL OR process IS NOT NULL) AS fromAgent
    FROM connections WHERE (src, dst, dport, proto) > (?, ?, ?, ?)
    ORDER BY src, dst, dport, proto LIMIT ${PAGE_ROWS}
  `);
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
    if (site) noteFirst(device.sites, site, row.firstSeen, target);
  };
  let after = ['', '', -1, ''];
  let settled = false;
  const step = (ms = Infinity) => {
    const started = Date.now();
    for (;;) {
      const rows = nextPage.all(...after);
      for (const row of rows) add(row);
      if (rows.length < PAGE_ROWS) break;
      const last = rows[rows.length - 1];
      after = [last.src, last.dst, last.dport, last.proto];
      if (Date.now() - started >= ms) return true;
    }
    // Settling the shared list takes a step of its own.
    if (!settled) { settled = true; shared.finish(); if (Date.now() - started >= ms) return true; }
    // Sites known since before any day that can be asked about are never "new".
    for (const device of devices.values()) {
      for (const [site, seen] of device.sites) if (seen.at < since) device.sites.delete(site);
    }
    return false;
  };
  return { step, firsts: { devices, noMac, agentLast, shared } };
}

function splitAt(map, from, to) {
  const fresh = [];
  const known = [];
  for (const [value, seen] of map) {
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
 * Answers one day at a time from a kept pass. While a pass is under way it
 * returns { pending: true } after each step; the caller asks again. A day that
 * had ended when the pass was made does not change, so for it the pass is good
 * for much longer, unless an Agent's records of it were still to come.
 */
function createDailyChanges({ getDb, clock = Date.now, stepMs = STEP_MS } = {}) {
  let kept = null;
  let pass = null;
  return function findDailyChanges({ from, to }) {
    const now = clock();
    const age = kept ? now - kept.at : Infinity;
    const usable = kept && from >= kept.since
      && (age < CACHE_MS || (kept.at >= to + 10 * 60 * 1000 && age < 12 * HOUR_MS
        && !agentsBehind(kept.deliveries, { to, readAt: kept.at }).length));
    if (!usable) {
      if (!pass) {
        const since = now - LOOKBACK_MS;
        pass = { at: now, since, deliveries: readDeliveries(getDb()), ...createFirstsPass(getDb(), { since }) };
      }
      let more;
      try { more = pass.step(stepMs); } catch (error) { pass = null; throw error; }
      if (more) return { pending: true };
      kept = { at: pass.at, since: pass.since, deliveries: pass.deliveries, firsts: pass.firsts };
      pass = null;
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

module.exports = {
  LOOKBACK_MS, MIN_HISTORY_MS, MAX_SMALL_APPS, MAX_VALUES,
  siteOf, createDailyChanges, readDailyChanges,
};
