// Connection history: SQLite-backed storage (better-sqlite3 — native, WAL mode)
'use strict';
const logger = require('./logger');
const { summarizeAppGroups } = require('./app-classifier');

const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');
const { runMigrations, SCHEMA_VERSION } = require('./db-migrate');
const {
  checkLiveDatabase, isCorruptionError, restoreFromCandidates, DbRestoreFailClosedError,
} = require('./db-restore');
const { followCheck } = require('./startup-progress');
const {
  takeCleanShutdownMarker, chooseStartupCheck, writeCleanShutdownMarker, openHandlesTo,
} = require('./db-startup-check');
const { MIGRATED_IDS, expandSourceToRouterIds, routerKindForId } = require('./router-id');
const { checkObservationConsistency: checkConsistency } = require('./observation-consistency');
const { createHistoryCache, DEFAULT_HOT_MAX_ENTRIES } = require('./history-cache');
const { createHistoryQueries } = require('./history-queries');
const { createNotificationLogQuery } = require('./notification-log-query');
const {
  connectionReadColumns, normalizeObservedBy, createRowHydration,
} = require('./connection-rows');
const { createAgentAttribution } = require('./agent-attribution');
const { createAiConversationStore } = require('./ai-conversation-store');
const { createAiUsageStore } = require('./ai-usage-store');
const { createAiNotificationStore } = require('./ai-notification-store');
const { CONNECTIONS_SQL, OBSERVATIONS_SQL, EVENTS_SQL } = require('./history-schema');
const { reportSchemaCompleteness } = require('./schema-completeness');
const { applyWalPragmas } = require('./sqlite-wal');
const { createConnectionBuckets } = require('./connection-buckets');
const routerPollWindows = require('./router-poll-windows');
const routerDeviceVolume = require('./router-device-volume');
const { createAgentAppDaily } = require('./agent-app-daily');

const DEFAULT_DB_PATH = process.env.EGRESSVIEW_DB_PATH || process.env.EGRESSVIEW_DB
  ? path.resolve(process.env.EGRESSVIEW_DB_PATH || process.env.EGRESSVIEW_DB)
  : path.join(__dirname, '..', '.egressview.db');
const JSONL_PATH = path.join(__dirname, '..', '.egressview.connections.jsonl');
const HISTORY_TTL_MS = 2 * 365 * 24 * 60 * 60 * 1000; // 2 years (default)
let historyTtlMs = HISTORY_TTL_MS;

let db = null;
let stmtUpsert = null;
let stmtSelectAll = null;
let stmtSelectByKey = null;
let stmtDeleteOld = null;
let stmtInsertNotifLog = null;
let stmtObsUpsert = null;
let stmtEnsureRouter = null;
let upsertTxn = null;
let upsertManyTxn = null;
let currentDbPath = DEFAULT_DB_PATH;

// Legacy source values from pollers are normalized into persistent routerIds.
// server.js overrides this at bootstrap via loadConnectionHistory() options;
// the default matches a config where both router sections exist.
let sourceRouterMap = { yamaha: MIGRATED_IDS.yamaha, cisco: MIGRATED_IDS.cisco };
// routerIds already ensured in the routers table this session (write-through cache)
let ensuredRouterIds = new Set();
let routerKinds = new Map();

// Keep one stable Map instance because Socket.IO and runtime consumers retain it.
const hotCache = createHistoryCache(process.env.EGRESSVIEW_HISTORY_HOT_MAX);
const connectionHistory = hotCache.map;
const { createAgentPlaceholderRows } = require('./agent-placeholder-rows');
// Cache entries a move took off a wildcard source. The sliced snapshot picks
// its entries before it starts and yields between slices; an agent upload in
// that gap can delete the placeholder, and without this the next slice wrote
// it back (production, 2026-11-15).
const retiredEntries = new WeakSet();
const agentPlaceholderRows = createAgentPlaceholderRows({
  getDb: () => db,
  cache: connectionHistory,
  onRetire: entry => retiredEntries.add(entry),
});

// The source tag for a flow an endpoint agent reported. Kept apart from the
// router source values because an agent observation carries a process name and
// no router identity.
const AGENT_SOURCE = 'agent';

const {
  compatibilitySource,
  hydrateConnectionRow,
  hydrateConnectionRows,
} = createRowHydration({
  routerKind: id => routerKinds.get(id) || routerKindForId(id, sourceRouterMap),
});

const {
  queryByTimeRange,
  queryByTimeRangePaged,
  countByTimeRange,
  countFactsByTimeRange,
  createConnectionExportReader,
  groupAgentOnlyDstByTimeRange,
  groupDstByTimeRange,
  groupLocationsForDsts,
  groupServiceByTimeRange,
  groupSrcForDstsByTimeRange,
  groupSrcByTimeRange,
  listSourceDeviceKeys,
  queryNewNodes,
  recordsReachBackTo,
  summarizeByTimeRange,
} = createHistoryQueries({
  getDb: () => db,
  getDbPath: () => currentDbPath,
  Database,
  connectionReadColumns,
  hydrateConnectionRows,
  normalizeObservedBy,
  compatibilitySource,
  summarizeAppGroups,
  onSummaryTiming: process.env.EGRESSVIEW_SUMMARY_TIMING === '1'
    ? timings => logger.info(`[history] summary timing ${JSON.stringify(timings)}`)
    : null,
});

const queryNotificationLog = createNotificationLogQuery({ getDb: () => db });

// When traffic happened, folded once per closed five-minute window. See
// connection-buckets.js for why `connections` cannot answer this itself.
const connectionBuckets = createConnectionBuckets({
  getDb: () => db,
  logger,
  // The same window by device. Its own savepoint: should it fail, the chart's
  // count still stands.
  onRouterWindow: (database, start, end) => {
    try {
      database.transaction(() => routerDeviceVolume.recordDeviceWindow(database, start, end))();
    } catch (err) {
      logger.warn(`[router-device-volume] could not count a window: ${err.message}`);
    }
  },
});
const agentAppDaily = createAgentAppDaily({ getDb: () => db, logger });

const aiConversationStore = createAiConversationStore({ getDb: () => db });
const aiUsageStore = createAiUsageStore({ getDb: () => db });
const aiNotificationStore = createAiNotificationStore({ getDb: () => db });
const agentAttribution = createAgentAttribution({ getDb: () => db });

function attachAgentAttributions(rows, options) {
  return agentAttribution.attach(rows, options);
}

function _secureDbFiles() {
  for (const suffix of ['', '-shm', '-wal']) {
    try { fs.chmodSync(currentDbPath + suffix, 0o600); } catch {}
  }
}

function _openDb(p) {
  const d = new Database(p);
  // A damaged file opens and then fails on the first statement. Closed before
  // the error goes on, or the handle stays open behind the restore: Linux lets
  // a file that is still open be replaced, Windows does not, and the restore
  // and the tests' clean-up both failed there with EPERM.
  try {
    applyWalPragmas(d);
    d.pragma('busy_timeout = 5000');
  } catch (error) {
    try { d.close(); } catch {}
    throw error;
  }
  return d;
}

// The tables a Hub database cannot be without. A candidate lacking them is not
// a backup of this Hub, whatever `integrity_check` says -- an empty file passes
// that check with no tables at all.
const RESTORE_REQUIRED_TABLES = ['connections'];

// What the startup check did, and when the database was last checked in full.
// Carried to the clean-shutdown marker, so the next start knows how old the
// last full check is (db-startup-check.js).
let startupCheck = null;
let lastFullCheckAt = null;
let closedCleanly = false;

/** Backup files newest first, as paths. */
function _backupCandidates() {
  const backup = require('./backup');  // lazy: backup.js has no dependency on history.js
  return backup.listBackups()
    .slice()
    .reverse()
    .map(entry => backup.getBackupPath(entry.name))
    .filter(Boolean);
}

function initDb(dbPath, { sourceRouterMap: mapOverride, onProgress } = {}) {
  if (mapOverride) sourceRouterMap = mapOverride;
  ensuredRouterIds = new Set();
  const actualPath = dbPath === ':memory:' ? ':memory:' : (dbPath ? path.resolve(dbPath) : DEFAULT_DB_PATH);
  currentDbPath = actualPath;
  // Startup check, failing closed (db-restore.js says why). Only a check that
  // ran and found damage leads to a restore, and the restore never removes the
  // live file until a backup has been copied beside it and verified. Anything
  // else stops the start with the files as they were.
  closedCleanly = false;
  lastFullCheckAt = null;
  let checkPlan = { mode: 'full', reason: 'in-memory database' };
  if (actualPath !== ':memory:') {
    const marker = takeCleanShutdownMarker(actualPath);
    checkPlan = chooseStartupCheck(marker, { deferQuick: true, deferFull: true });
    lastFullCheckAt = marker.lastFullCheckAt;
  }

  let damaged = false;
  try {
    db = _openDb(actualPath);
  } catch (error) {
    if (!isCorruptionError(error)) {
      throw new DbRestoreFailClosedError(
        `The database could not be opened (${error.code || error.message}). `
        + 'It has not been touched. Stopping rather than guessing.',
        { cause: error }
      );
    }
    db = null;
    damaged = true;
  }
  _secureDbFiles();
  const checkStartedAt = Date.now();
  const deferred = checkPlan.mode === 'deferred' || checkPlan.mode === 'deferred-full';
  if (db && !deferred) {
    // Followed from outside so the startup page can say how far it has got;
    // the check itself is unchanged (P3-173).
    const outcome = followCheck(
      { dbPath: actualPath, mode: checkPlan.mode, phase: 'database', onProgress },
      () => checkLiveDatabase(db, { mode: checkPlan.mode }),
      result => result === 'ok'
    );
    if (outcome === 'corrupt') damaged = true;
  }
  startupCheck = {
    ...checkPlan,
    ms: Date.now() - checkStartedAt,
    result: damaged ? 'damaged' : (deferred ? 'deferred' : 'ok'),
  };
  if (!damaged && checkPlan.mode === 'full') lastFullCheckAt = Date.now();
  if (deferred && !damaged) {
    logger.info(`[history] Startup check: ${checkPlan.mode === 'deferred-full' ? 'integrity_check' : 'quick_check'} `
      + `deferred until after startup (${checkPlan.reason})`);
  } else {
    logger.info(`[history] Startup check: ${checkPlan.mode === 'full' ? 'integrity_check' : 'quick_check'} `
      + `(${checkPlan.reason}) -- ${startupCheck.result} in ${(startupCheck.ms / 1000).toFixed(1)} s`);
  }

  if (damaged) {
    logger.error('[history] Database integrity check failed; looking for a backup that verifies');
    if (db) { try { db.close(); } catch {} db = null; }
    if (actualPath === ':memory:') {
      throw new DbRestoreFailClosedError('An in-memory database failed its check.');
    }
    restoreFromCandidates({
      targetPath: actualPath,
      candidates: _backupCandidates(),
      Database,
      maxSchemaVersion: SCHEMA_VERSION,
      requiredTables: RESTORE_REQUIRED_TABLES,
      logger,
    });
    db = _openDb(actualPath);
    _secureDbFiles();
    // The restored copy was verified in full before it was swapped in.
    lastFullCheckAt = Date.now();
  }

  // Run versioned migrations (takes pre-migration backup if pending changes exist)
  runMigrations(db, actualPath, { sourceRouterMap, onProgress });
  onProgress?.('initializing');

  // Create tables for fresh databases (idempotent — skipped if already exist)
  db.exec(CONNECTIONS_SQL);
  db.exec(OBSERVATIONS_SQL);
  routerDeviceVolume.ensureDeviceVolumeTables(db);
  routerKinds = new Map(db.prepare('SELECT id, kind FROM routers').all().map(row => [row.id, row.kind]));

  db.exec(EVENTS_SQL);

  // Said before anything prepares a statement against a table that may not be
  // there. `integrity_check` above passes with a table missing, so without
  // this the first symptom is a query failing much later (P2-97).
  reportSchemaCompleteness({
    db,
    Database,
    runMigrations,
    sourceRouterMap,
    logger,
    version: db.pragma('user_version', { simple: true }),
  });

  stmtInsertNotifLog = db.prepare(`
    INSERT INTO notification_log
      (type, slackSent, src, srcMac, srcVendor, srcMdnsName, srcDnsName,
       dst, dstHost, dport, proto, country, city, org,
       threatSource, threatTag, threatConfidence, detectedAt)
    VALUES
      (@type, @slackSent, @src, @srcMac, @srcVendor, @srcMdnsName, @srcDnsName,
       @dst, @dstHost, @dport, @proto, @country, @city, @org,
       @threatSource, @threatTag, @threatConfidence, @detectedAt)
  `);

  stmtUpsert = db.prepare(`
    INSERT INTO connections (src, dst, dport, proto, sport, ttl, srcMac, srcVendor, srcDnsName, srcMdnsName, dstHost, country, org, lat, lon, city, firstSeen, lastSeen, agentHost, process, pid)
    VALUES (@src, @dst, @dport, @proto, @sport, @ttl, @srcMac, @srcVendor, @srcDnsName, @srcMdnsName, @dstHost, @country, @org, @lat, @lon, @city, @firstSeen, @lastSeen, @agentHost, @process, @pid)
    ON CONFLICT(src, dst, dport, proto) DO UPDATE SET
      sport = COALESCE(@sport, sport),
      ttl = COALESCE(@ttl, ttl),
      -- The row is kept by address, and the address may have gone to another
      -- device since: its maker and names are not the earlier one's.
      srcVendor = CASE WHEN lower(@srcMac) <> lower(srcMac) THEN @srcVendor ELSE COALESCE(@srcVendor, srcVendor) END,
      srcDnsName = CASE WHEN lower(@srcMac) <> lower(srcMac) THEN @srcDnsName ELSE COALESCE(@srcDnsName, srcDnsName) END,
      srcMdnsName = CASE WHEN lower(@srcMac) <> lower(srcMac) THEN @srcMdnsName ELSE COALESCE(@srcMdnsName, srcMdnsName) END,
      srcMac = COALESCE(@srcMac, srcMac),
      dstHost = COALESCE(@dstHost, dstHost),
      country = COALESCE(@country, country),
      org = COALESCE(@org, org),
      lat = COALESCE(@lat, lat),
      lon = COALESCE(@lon, lon),
      city = COALESCE(@city, city),
      firstSeen = MIN(firstSeen, @firstSeen),
      lastSeen = MAX(lastSeen, @lastSeen),
      -- Written by whichever side knows: a router poll carries no process name
      -- and must not erase the one an agent supplied for the same flow.
      agentHost = COALESCE(@agentHost, agentHost),
      process = COALESCE(@process, process),
      pid = COALESCE(@pid, pid)
  `);

  stmtSelectAll = db.prepare(`
    SELECT ${connectionReadColumns('c')} FROM connections c
    WHERE c.lastSeen >= ? ORDER BY c.lastSeen DESC LIMIT ?
  `);
  stmtSelectByKey = db.prepare(`
    SELECT ${connectionReadColumns('c')} FROM connections c
    WHERE c.src = ? AND c.dst = ? AND c.dport = ? AND c.proto = ?
  `);
  stmtDeleteOld = db.prepare(`DELETE FROM connections WHERE lastSeen < ?`);

  stmtObsUpsert = db.prepare(`
    INSERT INTO connection_observations
      (src, dst, dport, proto, routerId, firstObservedAt, lastObservedAt)
    VALUES (@src, @dst, @dport, @proto, @routerId, @firstObservedAt, @lastObservedAt)
    ON CONFLICT(src, dst, dport, proto, routerId) DO UPDATE SET
      firstObservedAt = MIN(firstObservedAt, @firstObservedAt),
      lastObservedAt  = MAX(lastObservedAt,  @lastObservedAt)
  `);
  stmtEnsureRouter = db.prepare(`
    INSERT INTO routers (id, kind, displayName, createdAt, deletedAt)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
  `);

  // Keep the connection and all router observations atomic. Pollers may still
  // submit a compatibility source value, but only routerIds are persisted.
  const writeEntry = entry => {
    // Entries reach this from several places -- pollers, snapshots, replayed
    // history -- and only agent-fed ones carry these. Defaulted here so a
    // caller that predates them is not required to know about them.
    stmtUpsert.run({
      ...entry,
      agentHost: entry.agentHost ?? null,
      process: entry.process ?? null,
      pid: entry.pid ?? null,
    });
    const observedBy = normalizeObservedBy(entry.observedBy);
    // An agent is not a router. Falling through to the source expansion here
    // would invent a placeholder router row and put a machine into the router
    // list, so a flow only an agent saw records no router observation at all.
    if (!observedBy.length && entry.source === AGENT_SOURCE) return;
    const routerIds = observedBy.length
      ? observedBy
      : expandSourceToRouterIds(entry.source, sourceRouterMap);
    for (const routerId of routerIds) {
      _ensureRouterRow(routerId);
      stmtObsUpsert.run({
        src: entry.src, dst: entry.dst, dport: entry.dport, proto: entry.proto,
        routerId,
        firstObservedAt: entry.firstSeen,
        lastObservedAt:  entry.lastSeen,
      });
    }
  };
  upsertTxn = db.transaction(writeEntry);
  upsertManyTxn = db.transaction(entries => {
    for (const entry of entries) writeEntry(entry);
  });

  logger.info('[history] SQLite database initialized (WAL mode)');
}

function _ensureRouterRow(routerId) {
  if (ensuredRouterIds.has(routerId)) return;
  const isLegacy = routerId.startsWith('legacy-');
  const kind = routerKinds.get(routerId) || routerKindForId(routerId, sourceRouterMap);
  stmtEnsureRouter.run(
    routerId,
    kind,
    routerId,
    Date.now(),
    isLegacy ? Date.now() : null,
  );
  ensuredRouterIds.add(routerId);
  routerKinds.set(routerId, kind);
}

function upsertEntry(entry) {
  const observedBy = normalizeObservedBy(entry.observedBy);
  upsertTxn(normalizeEntryForWrite(entry, observedBy));
}

function normalizeEntryForWrite(entry, observedBy = normalizeObservedBy(entry.observedBy)) {
  return {
    src: entry.src,
    dst: entry.dst,
    dport: entry.dport ?? 0,
    proto: entry.proto || 'TCP',
    sport: entry.sport ?? null,
    ttl: entry.ttl ?? null,
    srcMac: entry.srcMac || null,
    srcVendor: entry.srcVendor || null,
    srcDnsName: entry.srcDnsName || null,
    srcMdnsName: entry.srcMdnsName || null,
    dstHost: entry.dstHost || null,
    country: entry.country || null,
    org: entry.org || null,
    lat: entry.lat ?? null,
    lon: entry.lon ?? null,
    city: entry.city || null,
    firstSeen: entry.firstSeen ?? Date.now(),
    lastSeen:  entry.lastSeen  ?? Date.now(),
    source: observedBy.length ? compatibilitySource(observedBy) : (entry.source || 'yamaha'),
    observedBy,
    // Only an endpoint agent supplies these, and this function decides the
    // shape of everything that reaches SQLite. Leaving them out here silently
    // discarded the one fact a router can never provide.
    agentHost: entry.agentHost || null,
    process: entry.process || null,
    pid: Number.isInteger(entry.pid) ? entry.pid : null,
  };
}

// Migrate from JSONL to SQLite (one-time)
function migrateFromJsonl() {
  // Check both .jsonl and .jsonl.migrated (in case DB was recreated after a previous migration)
  let sourcePath = null;
  if (fs.existsSync(JSONL_PATH)) {
    sourcePath = JSONL_PATH;
  } else if (fs.existsSync(JSONL_PATH + '.migrated')) {
    sourcePath = JSONL_PATH + '.migrated';
  }
  if (!sourcePath) return;

  // Skip if DB already has data (migration was already done successfully)
  const count = db.prepare('SELECT COUNT(*) as cnt FROM connections').get();
  if (count.cnt > 0) return;

  logger.info('[history] Migrating JSONL to SQLite...');
  const data = fs.readFileSync(sourcePath, 'utf8');
  const cutoff = Date.now() - historyTtlMs;
  let imported = 0, skipped = 0;

  const insertMany = db.transaction((lines) => {
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (!e.src || !e.dst || (e.lastSeen || 0) < cutoff) { skipped++; continue; }
        upsertEntry(e);
        imported++;
      } catch { skipped++; }
    }
  });

  insertMany(data.split('\n'));

  // Rename to .migrated (if not already)
  if (sourcePath === JSONL_PATH) {
    fs.renameSync(JSONL_PATH, JSONL_PATH + '.migrated');
  }
  logger.info(`[history] Migration complete: ${imported} imported, ${skipped} skipped`);
}

// Load all active entries into memory cache
function loadIntoMemory() {
  const cutoff = Date.now() - historyTtlMs;
  const rows = hydrateConnectionRows(stmtSelectAll.all(cutoff, hotCache.limit));
  hotCache.replace(rows, row => `${row.src}|${row.dst}|${row.dport}|${row.proto}`);
  // These rows came out of SQLite, so they are already there. Without this the
  // first snapshot after startup would write the whole cache back for nothing.
  lastSnapshotAt = Date.now();
  logger.info(`[history] Loaded ${connectionHistory.size} hot sessions from SQLite (max ${hotCache.limit})`);
}

// ─── Public API ───────────────────────────────────────────────────────────────

function loadConnectionHistory(dbPath, opts = {}) {
  if (db) { try { db.close(); } catch {} db = null; }  // close stale connection before reopening
  initDb(dbPath, opts);
  migrateFromJsonl();
  loadIntoMemory();

  // A starting Hub runs this once it is up instead (server.js): nothing waits
  // for the answer, and reading for it kept the production Hub from starting
  // for four to five seconds.
  if (opts.checkObservations !== false) reportObservationConsistency(checkObservationConsistency());
}

/** Junction diagnostic: counts only, no traffic data. */
function reportObservationConsistency(consistency) {
  if (!consistency) return;
  const { missingObservations, orphanObservations, underMerged, kindMismatches } = consistency;
  if (missingObservations || orphanObservations || underMerged || kindMismatches) {
    logger.error(`[history] observation consistency MISMATCH: missing=${missingObservations} orphans=${orphanObservations} underMerged=${underMerged} kindMismatches=${kindMismatches}`);
  } else {
    logger.info('[history] observation consistency OK');
  }
}

function appendHistoryLog(entry) {
  try {
    upsertEntry(entry);
  } catch (err) {
    logger.error('[history] upsert error:', err.message);
  }
}

/**
 * Persist one poll's connection and observation changes atomically.
 * Unlike appendHistoryLog(), errors propagate so callers cannot publish a
 * partially persisted poll as successful.
 */
function appendHistoryLogs(entries) {
  if (!entries?.length) return 0;
  if (!db || !upsertManyTxn) throw new Error('history database is not initialized');
  const normalized = entries.map(entry => normalizeEntryForWrite(entry));
  try {
    upsertManyTxn(normalized);
    return normalized.length;
  } catch (err) {
    // _ensureRouterRow uses a write-through cache. Rebuild it after rollback
    // so a failed batch cannot leave the cache ahead of SQLite.
    try {
      ensuredRouterIds = new Set(db.prepare('SELECT id FROM routers').all().map(row => row.id));
      routerKinds = new Map(db.prepare('SELECT id, kind FROM routers').all().map(row => [row.id, row.kind]));
    } catch {
      ensuredRouterIds.clear();
    }
    throw err;
  }
}

// Overlap on the window below. It costs a few extra rows and removes any
// dependence on the two clocks agreeing, or on a write landing before the
// snapshot that is already running reads the map.
const SNAPSHOT_OVERLAP_MS = 60 * 1000;
let lastSnapshotAt = 0;

/**
 * Persist the entries whose lastSeen moved since the previous snapshot.
 *
 * What this exists for is the plain lastSeen/count bump: recordConnections
 * writes new and observer-changed entries inline, but not those, so without a
 * snapshot they would live only in memory.
 *
 * It used to write the whole hot cache. Measured on one Hub 2026-09-19: 99,698
 * entries rewritten every ten minutes to save about 100 that had changed,
 * blocking the event loop for 5 to 9.8 seconds each time -- the device list,
 * the connection log and every static file waited behind it. Anything that
 * changes an entry some other way (enrichment, threat re-match) persists it
 * itself.
 */
function snapshotHistory() {
  if (!db || connectionHistory.size === 0) return;
  const startedAt = Date.now();
  const since = lastSnapshotAt ? lastSnapshotAt - SNAPSHOT_OVERLAP_MS : 0;
  const pending = [];
  for (const entry of connectionHistory.values()) {
    if ((entry.lastSeen || 0) >= since) pending.push(entry);
  }
  lastSnapshotAt = startedAt;
  if (!pending.length) return;
  appendHistoryLogs(pending);
  logger.info(`[history] Snapshot ${pending.length}/${connectionHistory.size} entries to SQLite`);
}

// Rows per transaction for the periodic snapshot. Measured on the production
// Hub 2026-10-11: about 2,500 rows in one transaction took 176-196 ms every ten
// minutes, once 632 ms, on the thread that answers every request (P3-190).
//
// 250 rows took 18 ms at the median, but 400-800 ms while the nightly backup's
// verification or the 04:00 integrity check was reading the disk (2026-10-15
// to 10-17), and a pass is usually one slice (~230 rows), so the request
// thread stalled once a day. A pass now starts at 50 rows and halves the slice
// after one that took too long, down to 10.
const SNAPSHOT_SLICE_ROWS = 50;
const SNAPSHOT_SLICE_MIN_ROWS = 10;
const SNAPSHOT_SLICE_SLOW_MS = 100;

/**
 * The same snapshot, written a slice at a time with the event loop let go in
 * between, so requests, agent uploads and /healthz are answered while it runs.
 *
 * The rows are chosen once, up front, exactly as snapshotHistory chooses them;
 * an entry that moves again while the slices are written is picked up by the
 * next snapshot through the overlap. snapshotHistory stays whole for shutdown,
 * where there is nothing left to answer and no next snapshot.
 */
async function snapshotHistoryInSlices({
  sliceRows = SNAPSHOT_SLICE_ROWS,
  minSliceRows = Math.min(SNAPSHOT_SLICE_MIN_ROWS, sliceRows),
  slowSliceMs = SNAPSHOT_SLICE_SLOW_MS,
  measure = fn => fn(),
  yieldToLoop = () => new Promise(resolve => setImmediate(resolve)),
  clock = () => performance.now(),
} = {}) {
  if (!db || connectionHistory.size === 0) return 0;
  const startedAt = Date.now();
  const since = lastSnapshotAt ? lastSnapshotAt - SNAPSHOT_OVERLAP_MS : 0;
  const pending = [];
  for (const entry of connectionHistory.values()) {
    if ((entry.lastSeen || 0) >= since) pending.push(entry);
  }
  lastSnapshotAt = startedAt;
  if (!pending.length) return 0;
  let written = 0;
  let rows = sliceRows;
  for (let offset = 0; offset < pending.length;) {
    // Closed or restored while this was waiting: the rest belongs to whatever
    // database is open next, which reloads the cache from its own rows.
    if (!db) break;
    const slice = pending.slice(offset, offset + rows);
    offset += slice.length;
    const live = slice.filter(entry => !retiredEntries.has(entry));
    const started = clock();
    written += measure(() => appendHistoryLogs(live));
    // The disk is busy with something else: hold the thread for less at a time.
    if (clock() - started > slowSliceMs) rows = Math.max(minSliceRows, Math.floor(rows / 2));
    if (offset < pending.length) await yieldToLoop();
  }
  logger.info(`[history] Snapshot ${written}/${connectionHistory.size} entries to SQLite`);
  return written;
}

// Delete old entries from SQLite (junction rows go in the same transaction
// so the two representations can never diverge on a delete)
function compactHistoryLog() {
  if (!db) return;
  const cutoff = Date.now() - historyTtlMs;
  const deleteTxn = db.transaction(cut => {
    db.prepare(`
      DELETE FROM connection_observations
      WHERE (src, dst, dport, proto) IN
        (SELECT src, dst, dport, proto FROM connections WHERE lastSeen < ?)
    `).run(cut);
    return stmtDeleteOld.run(cut);
  });
  const info = deleteTxn(cutoff);
  if (info.changes > 0) {
    logger.info(`[history] Pruned ${info.changes} old entries from SQLite`);
  }
}

/**
 * Diagnostic validation of the observation junction table.
 * No IP/MAC values are included — counts only.
 */
function checkObservationConsistency() {
  return checkConsistency(db);
}

// Prune memory cache
function pruneHistory() {
  const cutoff = Date.now() - historyTtlMs;
  const result = hotCache.prune(cutoff);
  if (result.evicted) logger.info(`[history] Evicted ${result.evicted} cold entries from memory (${connectionHistory.size}/${hotCache.limit} hot)`);
  return result;
}

function getConnectionHistory() { return connectionHistory; }

function relocateAgentPlaceholder(move) {
  return agentPlaceholderRows.relocate(move);
}

function cacheConnection(key, entry) {
  return hotCache.set(key, entry);
}

function getConnection(key) {
  const cached = connectionHistory.get(key);
  if (cached) return cached;
  if (!db || typeof key !== 'string') return null;
  const [src, dst, dport, proto] = key.split('|');
  if (!src || !dst || dport === undefined || !proto) return null;
  const row = stmtSelectByKey.get(src, dst, Number(dport), proto);
  if (!row) return null;
  const hydrated = hydrateConnectionRow(row);
  if (hydrated.lastSeen >= Date.now() - historyTtlMs) {
    cacheConnection(key, hydrated);
  }
  return hydrated;
}

function setHotMaxEntries(value) {
  const result = hotCache.setLimit(value);
  logger.info(`[history] Hot cache limit set to ${result.hotMaxEntries} entries`);
  return result;
}

function getMemoryStats() {
  const memory = process.memoryUsage();
  return {
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
    heapTotalBytes: memory.heapTotal,
    hotEntries: connectionHistory.size,
    hotMaxEntries: hotCache.limit,
    persistedEntries: db ? db.prepare('SELECT COUNT(*) AS n FROM connections').get().n : 0,
  };
}

// Bulk-inserts entries for demo / seed purposes. Silently skips failures.
function seedConnections(entries) {
  if (!db || !stmtUpsert) return 0;
  let count = 0;
  for (const entry of entries) {
    try { upsertEntry(entry); count++; } catch {}
  }
  return count;
}

function logNotification(entry, type, slackSent) {
  if (!db || !stmtInsertNotifLog) return;
  try {
    stmtInsertNotifLog.run({
      type,
      // 2: a mute kept the message back (notification-mutes.js).
      slackSent: slackSent === 'held' ? 2 : slackSent ? 1 : 0,
      src:             entry.src             || null,
      srcMac:          entry.srcMac          || null,
      srcVendor:       entry.srcVendor       || null,
      srcMdnsName:     entry.srcMdnsName     || null,
      srcDnsName:      entry.srcDnsName      || null,
      dst:             entry.dst             || null,
      dstHost:         entry.dstHost         || null,
      dport:           entry.dport           ?? null,
      proto:           entry.proto           || null,
      country:         entry.country         || null,
      city:            entry.city            || null,
      org:             entry.org             || null,
      threatSource:    entry.threat?.source  || null,
      threatTag:       entry.threat?.tag     || null,
      threatConfidence:entry.threat?.confidence || null,
      detectedAt:      Date.now(),
    });
  } catch (err) {
    logger.error('[history] logNotification error:', err.message);
  }
}


/**
 * Notification-log rows of one type since `since` (ms), oldest first; null
 * while no database is open, so a caller can tell "none" from "not yet".
 */
function getRecentNotifications(type, since) {
  if (!db) return null;
  return db.prepare(`
    SELECT src, srcMac, srcDnsName, dst, threatSource, threatTag, threatConfidence, slackSent, detectedAt FROM notification_log
    WHERE detectedAt >= ? AND type = ?
    ORDER BY detectedAt
  `).all(since, type);
}

/** One notification-log row, with the program its connection was last seen from. */
function getNotification(id) {
  if (!db) return null;
  return db.prepare(`
    SELECT n.*, c.process AS program FROM notification_log n
    LEFT JOIN connections c ON c.src = n.src AND c.dst = n.dst AND c.dport = n.dport AND c.proto = n.proto
    WHERE n.id = ?
  `).get(id) || null;
}

function getKnownMacs() {
  if (!db) return new Set();
  return new Set(
    db.prepare('SELECT DISTINCT srcMac FROM connections WHERE srcMac IS NOT NULL').all().map(r => r.srcMac)
  );
}

function upsertRouterMetadata(record) {
  if (!db || !record?.id) return;
  db.prepare(`
    INSERT INTO routers (id, kind, displayName, createdAt, deletedAt)
    VALUES (?, ?, ?, ?, NULL)
    ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, displayName=excluded.displayName, deletedAt=NULL
  `).run(record.id, record.kind, record.displayName || record.id, record.createdAt || Date.now());
  routerKinds.set(record.id, record.kind);
}

// Which five-minute windows a router answered in. Written once per poll
// cycle, so the chart can tell "no answer" from "nothing was sent" (P3-157).
function recordPollWindow({ id, ok, at } = {}) {
  if (!db || !id) return;
  try {
    routerPollWindows.recordPoll(db, id, at || Date.now(), { ok: !!ok });
  } catch (err) {
    logger.warn(`[history] could not record the poll window for ${id}: ${err.message}`);
  }
}

function pruneDeviceVolume() {
  if (!db) return 0;
  try {
    return routerDeviceVolume.pruneDeviceVolume(db);
  } catch (err) {
    logger.warn(`[history] could not prune the device volume: ${err.message}`);
    return 0;
  }
}

function prunePollWindows() {
  if (!db) return 0;
  try {
    return routerPollWindows.prune(db);
  } catch (err) {
    logger.warn(`[history] could not prune the poll windows: ${err.message}`);
    return 0;
  }
}

function monitoringGaps({ from, to, now = Date.now() } = {}) {
  if (!db) return [];
  try {
    return routerPollWindows.pollGaps(db, { from, to, now });
  } catch (err) {
    logger.warn(`[history] could not read the poll windows: ${err.message}`);
    return [];
  }
}

function tombstoneRouterMetadata(id) {
  if (!db || !id) return;
  db.prepare('UPDATE routers SET deletedAt = ? WHERE id = ?').run(Date.now(), id);
}

function setRetentionDays(days) {
  historyTtlMs = days * 24 * 60 * 60 * 1000;
  logger.info(`[history] Retention set to ${days} days (${historyTtlMs}ms)`);
}

function closeDb() {
  if (db) {
    try {
      db.close();
      closedCleanly = true;
    } catch {
      closedCleanly = false;
    }
    db = null;
  }
}

/**
 * Records that this run stopped in an orderly way, so the next start can use
 * the quick check. Called by the SIGTERM path after every database is closed,
 * and by nothing else. A marker has to be earned:
 *
 *   - this module's connection closed cleanly, and
 *   - the process holds no descriptor on the database, -wal, -shm or
 *     -journal at all -- whichever module opened it.
 *
 * @returns {{ written: boolean, reason: string }}
 */
function markCleanShutdown({ openHandles = openHandlesTo } = {}) {
  if (!currentDbPath || currentDbPath === ':memory:') return { written: false, reason: 'no database file' };
  if (db) return { written: false, reason: 'the database is still open' };
  if (!closedCleanly) return { written: false, reason: 'the database did not close cleanly' };
  const stillOpen = openHandles(currentDbPath);
  if (stillOpen && stillOpen.length) {
    return {
      written: false,
      reason: `${stillOpen.length} handle(s) to the database are still open: `
        + [...new Set(stillOpen.map(file => path.basename(file)))].join(', '),
    };
  }
  writeCleanShutdownMarker(currentDbPath, { lastFullCheckAt });
  return { written: true, reason: stillOpen ? 'every handle closed' : 'handles cannot be listed on this platform' };
}

/** What the startup check did: mode, reason, duration, result. */
/**
 * A check run while the Hub kept working came back (db-background-check): the
 * deferred startup check or the daily full check. Anything but "ok" withdraws
 * the recent full check this run would otherwise vouch for, so the next start
 * checks in full before it begins.
 */
function recordBackgroundCheck({ result, ms = null, error = null, mode = 'quick', at = Date.now() }) {
  if (startupCheck) startupCheck = { ...startupCheck, background: { result, ms, error, mode } };
  if (result !== 'ok') lastFullCheckAt = null;
  // A full check that passed is as good as one run at startup: the next
  // orderly start carries it in its marker (db-startup-check.js).
  else if (mode === 'full') lastFullCheckAt = at;
}

function getStartupCheck() {
  return startupCheck ? { ...startupCheck, lastFullCheckAt } : null;
}

// ─── Test helper ─────────────────────────────────────────────────────────────

/** Re-initialize with an in-memory SQLite DB (or a given path) for unit tests. */
function _initForTest(dbPath, opts = {}) {
  if (db) { try { db.close(); } catch {} db = null; }
  hotCache.clear();
  hotCache.setLimit(opts.hotMaxEntries);
  initDb(dbPath || ':memory:', opts);
}

/** Insert into DB AND sync to in-memory Map (for WebSocket filter tests). */
function _appendAndLoad(entry) {
  appendHistoryLog(entry);
  const key = `${entry.src}|${entry.dst}|${entry.dport ?? 0}|${entry.proto || 'TCP'}`;
  const observedBy = normalizeObservedBy(entry.observedBy).length
    ? normalizeObservedBy(entry.observedBy)
    : expandSourceToRouterIds(entry.source || 'yamaha', sourceRouterMap);
  connectionHistory.set(key, {
    ...entry,
    dport: entry.dport ?? 0,
    proto: entry.proto || 'TCP',
    observedBy,
    source: compatibilitySource(observedBy),
  });
}

module.exports = {
  loadConnectionHistory,
  appendHistoryLog,
  appendHistoryLogs,
  snapshotHistory,
  snapshotHistoryInSlices,
  connectionBuckets,
  agentAppDaily,
  compactHistoryLog,
  pruneHistory,
  getConnectionHistory,
  relocateAgentPlaceholder,
  cacheConnection,
  getConnection,
  setHotMaxEntries,
  getMemoryStats,
  queryByTimeRange,
  queryByTimeRangePaged,
  attachAgentAttributions,
  countByTimeRange,
  countFactsByTimeRange,
  createConnectionExportReader,
  seedConnections,
  groupAgentOnlyDstByTimeRange,
  groupDstByTimeRange,
  groupLocationsForDsts,
  groupServiceByTimeRange,
  groupSrcForDstsByTimeRange,
  groupSrcByTimeRange,
  listSourceDeviceKeys,
  recordsReachBackTo,
  summarizeByTimeRange,
  ...aiConversationStore,
  ...aiUsageStore,
  ...aiNotificationStore,
  getKnownMacs,
  upsertRouterMetadata,
  tombstoneRouterMetadata,
  recordPollWindow,
  monitoringGaps,
  prunePollWindows,
  pruneDeviceVolume,
  logNotification,
  getRecentNotifications,
  getNotification,
  queryNotificationLog,
  queryNewNodes,
  setRetentionDays,
  closeDb,
  markCleanShutdown,
  getStartupCheck,
  recordBackgroundCheck,
  checkObservationConsistency,
  reportObservationConsistency,
  // An agent has no router identity, so it contributes no router observation.
  // Without this it fell through to the legacy placeholder and a machine
  // appeared in the router list as "legacy-agent".
  observationIdsForSource: source =>
    (source === AGENT_SOURCE ? [] : expandSourceToRouterIds(source, sourceRouterMap)),
  HISTORY_TTL_MS,
  DEFAULT_HOT_MAX_ENTRIES,
  _initForTest,
  _appendAndLoad,
};
