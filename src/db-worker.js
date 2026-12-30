'use strict';

// A database thread. It opens its own connection to the Hub's database and
// does work that used to hold the main thread (P3-184). It has one of two
// roles, fixed when it starts:
//
//   - maintenance: the retention delete of agent observations (P3-182).
//   - read: the connection log's heavy reads, on a read-only connection, so a
//     slow query stops the person who asked for it and no one else.
//
// They are separate threads so a long delete never queues a page behind it.
//
// Requests come in as { id, op, args } and each gets exactly one reply,
// { id, ok, result } or { id, ok: false, error }. Requests run one at a time,
// in the order they arrive, because they share one connection.

const { parentPort, workerData } = require('node:worker_threads');
const Database = require('better-sqlite3');
const agentIngest = require('./agent-ingest-store');
const { ensureHistoryIndexes } = require('./history-indexes');
const { buildGeoCacheFromDb } = require('./agent-geo-cache');
const { findLanScans, findAdminFanouts, WINDOW_MS: LAN_SCAN_WINDOW_MS } = require('./lan-scan-detector');
const { findRelayServices } = require('./relay-service-detector');
const { findQuietDeviceChanges } = require('./quiet-device-detector');
const { findSilentAgents } = require('./agent-silence-detector');
const { createDailyChanges } = require('./daily-changes');
const { createVolumeChanges } = require('./volume-changes');
const { findRecentAppTraffic } = require('./recent-app-traffic');
const { readAppDestinations, aboutAppRecords, findDeviceDestinations } = require('./app-destinations');
const { createHistoryQueries } = require('./history-queries');
const { createNotificationLogQuery } = require('./notification-log-query');
const { createAgentAttribution } = require('./agent-attribution');
const { summarizeAppGroups } = require('./app-classifier');
const { routerKindForId } = require('./router-id');
const {
  connectionReadColumns, normalizeObservedBy, createRowHydration,
} = require('./connection-rows');

// Between passes of a long delete. The main thread writes to the same file,
// and SQLite lets one connection write at a time: without a gap a delete
// that has work left would take the lock again at once, and an upload waiting
// in its busy handler could keep missing it.
const PASS_GAP_MS = 250;
// Enough passes to clear one ordinary run (about 20 today) and the backlog
// after a day away, without holding the thread for hours if something is
// wrong. The caller comes back later for the rest.
const MAX_PASSES_PER_RUN = 2000;
// One delete transaction here holds the write lock while the main thread's
// uploads wait for it, synchronously. With the defaults a busy evening grew
// batches to the thousands and single transactions to 1.0-1.5 s, and the
// Hub stalled 2-4 s twice (2026-10-01 21:05 and 21:35). Smaller and slower
// is the right trade on this thread.
const PRUNE_MAX_BATCH = 500;
const PRUNE_TARGET_MS = 50;
// A write-back longer than this gets the same time again before the next
// pass, up to the cap, so the main thread's next commit does not land on it.
const SLOW_WRITE_BACK_MS = 100;
const WRITE_BACK_PAUSE_CAP_MS = 2000;

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// The reads the read role answers. Named here so a message cannot call any
// other function on the query object.
const HISTORY_READS = new Set([
  'queryByTimeRangePaged',
  'countByTimeRange',
  'groupDstByTimeRange',
  'groupLocationsForDsts',
  'summarizeByTimeRange',
  'countFactsByTimeRange',
  'recordsReachBackTo',
  // The AI context and the AI notifications (P3-190).
  'groupServiceByTimeRange',
  'groupSrcForDstsByTimeRange',
  'groupSrcByTimeRange',
  'groupAgentOnlyDstByTimeRange',
  // The MCP's new-nodes list, which groups the whole connection table.
  'queryNewNodes',
  'listSourceDeviceKeys',
  'attachAgentAttributions',
  'queryNotificationLog',
]);

let role = 'maintenance';
let reader = null;

function openReader(dbPath, sourceRouterMap = {}) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  // Read per request: a router added while the Hub runs is in the table, not
  // in this thread's memory.
  let kinds = new Map();
  const rows = createRowHydration({
    routerKind: id => kinds.get(id) || routerKindForId(id, sourceRouterMap),
  });
  const queries = createHistoryQueries({
    getDb: () => db,
    getDbPath: () => dbPath,
    Database,
    connectionReadColumns,
    hydrateConnectionRows: rows.hydrateConnectionRows,
    normalizeObservedBy,
    compatibilitySource: rows.compatibilitySource,
    summarizeAppGroups,
  });
  // Which application each row of a log page belongs to. On a Mac-scoped
  // seven-day log this took 3.4-4.4 s for the second and third pages of 200
  // rows (2026-10-01), on the main thread.
  const attribution = createAgentAttribution({ getDb: () => db });
  const reads = {
    ...queries,
    attachAgentAttributions: (rows, options) => attribution.attach(rows, options),
    queryNotificationLog: createNotificationLogQuery({ getDb: () => db }),
  };
  const refreshKinds = () => {
    kinds = new Map(db.prepare('SELECT id, kind FROM routers').all().map(row => [row.id, row.kind]));
  };
  return { db, queries: reads, refreshKinds, dailyChanges: createDailyChanges({ getDb: () => db }),
    volumeChanges: createVolumeChanges({ getDb: () => db }) };
}

function open(dbPath, options = {}) {
  role = options.role === 'read' ? 'read' : 'maintenance';
  if (role === 'read') {
    reader?.db.close();
    reader = openReader(dbPath, options.sourceRouterMap);
  } else {
    agentIngest.reopen(dbPath);
  }
}

function close() {
  if (role === 'read') {
    reader?.db.close();
    reader = null;
  } else {
    agentIngest.closeDb();
  }
}

function readHistory({ fn, args = [] }) {
  if (!HISTORY_READS.has(fn)) throw new Error(`Not a history read: ${fn}`);
  if (!reader) throw new Error('The read thread has no database open');
  reader.refreshKinds();
  return reader.queries[fn](...args);
}

function pruneAgentObservations({ before }) {
  const totals = {
    observations: 0, correlations: 0, hourly: 0, batches: 0, passes: 0, more: false,
    observationsMs: 0, hourlyMs: 0, receiptsMs: 0, slowestTransactionMs: 0,
    checkpointMs: 0, slowestCheckpointMs: 0, logFramesAtEnd: null,
  };
  for (;;) {
    const pass = agentIngest.pruneObservations({
      before, maxBatch: PRUNE_MAX_BATCH, targetMs: PRUNE_TARGET_MS,
    });
    totals.passes += 1;
    for (const key of ['observations', 'correlations', 'hourly', 'batches']) totals[key] += pass[key];
    for (const key of ['observationsMs', 'hourlyMs', 'receiptsMs']) totals[key] += pass.timings[key];
    totals.slowestTransactionMs = Math.max(totals.slowestTransactionMs, pass.timings.slowestTransactionMs);
    // Written back here, after each pass: a delete fills the log quickly, and
    // left to the automatic checkpoint the main thread's next upload could be
    // the commit that pays for it.
    const written = agentIngest.checkpointLog();
    totals.checkpointMs += written.ms;
    totals.slowestCheckpointMs = Math.max(totals.slowestCheckpointMs, written.ms);
    totals.logFramesAtEnd = written.logFrames;
    if (!pass.more) break;
    if (totals.passes >= MAX_PASSES_PER_RUN) { totals.more = true; break; }
    sleep(PASS_GAP_MS + (written.ms > SLOW_WRITE_BACK_MS ? Math.min(written.ms, WRITE_BACK_PAUSE_CAP_MS) : 0));
  }
  return totals;
}

const operations = {
  close: () => { close(); return { closed: true }; },
  'agentIngest.prune': pruneAgentObservations,
  // The write-back the main thread's connections no longer do themselves
  // (sqlite-wal.js, checkpoint-owner.js). PASSIVE: it never waits for a
  // reader or a writer, and copies what it can.
  'wal.checkpoint': () => agentIngest.checkpointLog(),
  'history.read': readHistory,
  // The agents' location cache, read and serialised off the request thread.
  // Programs on an Agent's computer probing the LAN (P3-191).
  'lanScan.find': ({ from }) => {
    if (!reader) throw new Error('The read thread has no database open');
    // Sweeps first, so that a fan-out which is part of one is not announced.
    return [...findLanScans(reader.db, { from }), ...findAdminFanouts(reader.db, { to: from + LAN_SCAN_WINDOW_MS })];
  },
  // Connections to tunnel and callback services (P3-206).
  'relayServices.find': ({ from }) => {
    if (!reader) throw new Error('The read thread has no database open');
    return findRelayServices(reader.db, { from });
  },
  // Agents quiet while a router still sees their computer (P3-103).
  'agentSilence.find': ({ now }) => {
    if (!reader) throw new Error('The read thread has no database open');
    return findSilentAgents(reader.db, { now });
  },
  // The apps that carried most traffic in the last half hour (P3-216).
  'recentAppTraffic.find': ({ agentIds, now }) => {
    if (!reader) throw new Error('The read thread has no database open');
    return findRecentAppTraffic(reader.db, { agentIds, now });
  },
  // Where one application's traffic, or one device's, went (P3-216).
  'appDestinations.read': args => {
    if (!reader) throw new Error('The read thread has no database open');
    return readAppDestinations(reader.db, args);
  },
  'appDestinations.about': args => {
    if (!reader) throw new Error('The read thread has no database open');
    return aboutAppRecords(reader.db, args);
  },
  'deviceDestinations.find': args => {
    if (!reader) throw new Error('The read thread has no database open');
    return findDeviceDestinations(reader.db, args);
  },
  // Normally quiet LAN devices reaching somewhere new (P3-203).
  'quietDevices.find': ({ from }) => {
    if (!reader) throw new Error('The read thread has no database open');
    return findQuietDeviceChanges(reader.db, { from });
  },
  // What each device did on one day that it had not done before (P3-216). A
  // step at a time: { pending: true } means ask again.
  'dailyChanges.find': ({ from, to }) => {
    if (!reader) throw new Error('The read thread has no database open');
    return reader.dailyChanges({ from, to });
  },
  // The same reading, ahead of anyone asking for a day.
  'dailyChanges.prepare': () => {
    if (!reader) throw new Error('The read thread has no database open');
    return reader.dailyChanges();
  },
  // How much one day's traffic differs from another day's (P3-216).
  'volumeChanges.find': ({ from, to, against }) => {
    if (!reader) throw new Error('The read thread has no database open');
    return reader.volumeChanges({ from, to, against });
  },
  'agentGeoCache.build': () => {
    if (!reader) throw new Error('The read thread has no database open');
    return buildGeoCacheFromDb(reader.db);
  },
  // Read-only accelerators, built here so the main thread never waits on them.
  'history.ensureIndexes': () => ensureHistoryIndexes(agentIngest.currentDb()),
};

function handle({ id, op, args }) {
  const operation = operations[op];
  if (!operation) return { id, ok: false, error: `Unknown database operation: ${op}` };
  try {
    return { id, ok: true, result: operation(args || {}) };
  } catch (error) {
    return { id, ok: false, error: error?.message || String(error), code: error?.code };
  }
}

if (parentPort) {
  if (workerData?.dbPath) open(workerData.dbPath, workerData);
  parentPort.on('message', message => parentPort.postMessage(handle(message)));
}

module.exports = {
  handle, open, close, pruneAgentObservations, HISTORY_READS, PASS_GAP_MS, MAX_PASSES_PER_RUN,
};
