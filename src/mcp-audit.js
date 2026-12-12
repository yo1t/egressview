// Append-only audit for the remote MCP endpoint (P2-60 PR 4).
//
// Deliberately separate from EgressView's own `audit_events` store. The MCP
// process runs with a scoped API identity, not the admin token; giving it write
// access to the main audit trail would let a compromised MCP forge or tamper
// with EgressView's records. It therefore owns its own file.
//
// What is recorded: who (pseudonymously), which client, which tool, which
// scopes, the outcome, a reason classification, the request id, and how long
// it took.
//
// What is never recorded: tool arguments, IP or MAC addresses, device note
// bodies, access tokens, raw JWTs, and provider error text. Those either
// identify people directly or hand an attacker material they did not have.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const APP_ROOT = path.join(__dirname, '..');
const DB_FILENAME = '.egressview-mcp-audit.db';
// The program directory. An offline install keeps each version in its own
// directory, so a store left here was out of view after every upgrade.
const DEFAULT_DB_PATH = path.join(APP_ROOT, DB_FILENAME);

/**
 * MCP_AUDIT_DB_PATH names the store outright; otherwise it sits beside the
 * EgressView database when that has been moved out of the program directory,
 * and in the program directory only when nothing was moved.
 */
function resolveDbPath(env = process.env) {
  if (env.MCP_AUDIT_DB_PATH) return path.resolve(env.MCP_AUDIT_DB_PATH);
  const mainDb = env.EGRESSVIEW_DB_PATH || env.EGRESSVIEW_DB;
  if (mainDb) return path.join(path.dirname(path.resolve(mainDb)), DB_FILENAME);
  return DEFAULT_DB_PATH;
}

/**
 * Where an earlier store may be: this version's program directory, and, in an
 * offline install, the program directory of the version it replaced.
 */
function earlierStores(appRoot = APP_ROOT) {
  const stores = [{ file: path.join(appRoot, DB_FILENAME), retire: true }];
  if (fs.existsSync(path.join(appRoot, '.offline-release.json'))) {
    stores.push({ file: path.join(appRoot, '..', '..', 'previous', DB_FILENAME), retire: false });
  }
  return stores;
}

/**
 * Copies the first earlier store found into an absent target, so the audit
 * trail is not split by a move or an upgrade. VACUUM INTO writes a consistent
 * copy including anything still in the WAL. A store in this version's own
 * directory is then renamed .migrated; one in the previous version is left as
 * it is, so a rollback still sees it.
 * @returns {string|null} the store copied from, or null
 */
function adoptEarlierStore(target, stores = earlierStores()) {
  if (fs.existsSync(target)) return null;
  for (const { file, retire } of stores) {
    if (path.resolve(file) === path.resolve(target) || !fs.existsSync(file)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const source = new Database(file, { fileMustExist: true });
    try {
      source.prepare('VACUUM INTO ?').run(target);
    } finally {
      source.close();
    }
    fs.chmodSync(target, 0o600);
    if (retire) {
      for (const suffix of ['-wal', '-shm']) fs.rmSync(`${file}${suffix}`, { force: true });
      fs.renameSync(file, `${file}.migrated`);
    }
    return file;
  }
  return null;
}
// Matches EgressView's own audit retention. Keeping the two in step matters:
// an incident is reconstructed by joining both stores, and if this one expired
// first the main trail would still show that the service identity acted while
// the record of who asked for it had gone.
const DEFAULT_RETENTION_DAYS = 180;
const MAX_TOOL_NAME = 100;
const MAX_MCP_METHOD = 100;
const MAX_REASON = 60;
const MAX_REQUEST_ID = 100;
const MAX_SCOPES = 300;

let db = null;
let hashKey = null;
let lastDbPath = DEFAULT_DB_PATH;
// Write failures must be visible. Silently dropping rows would leave the
// public endpoint running blind while looking healthy.
let writeFailures = 0;
let lastWriteError = null;
let onWriteFailure = null;

/**
 * Pseudonymise an identifier. Without a key we store nothing rather than a
 * bare SHA-256, which would be trivially reversible for short values such as
 * a client id.
 */
function pseudonym(value) {
  if (!value || !hashKey) return null;
  return crypto.createHmac('sha256', hashKey).update(String(value)).digest('hex');
}

function setHashKey(value) {
  if (!value) return;
  hashKey = crypto.createHash('sha256').update(String(value)).digest();
}

function initDb(dbPath, options = {}) {
  lastDbPath = dbPath || DEFAULT_DB_PATH;
  if (options.hashKey) setHashKey(options.hashKey);
  // Opening again would otherwise drop the earlier handle unclosed. Windows
  // keeps that file locked until the collector happens to run.
  closeDb();
  db = new Database(lastDbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  // This store is owned entirely by the MCP process, so it creates its own
  // schema rather than depending on the EgressView migration runner.
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_audit_events (
      seq          INTEGER PRIMARY KEY AUTOINCREMENT,
      eventId      TEXT NOT NULL UNIQUE,
      createdAt    INTEGER NOT NULL,
      eventType    TEXT NOT NULL,
      outcome      TEXT NOT NULL CHECK(outcome IN ('success', 'failure')),
      reason       TEXT,
      subjectHash  TEXT,
      clientIdHash TEXT,
      clientIpHash TEXT,
      toolName     TEXT,
      mcpMethod    TEXT,
      httpStatus   INTEGER,
      scopes       TEXT,
      requestId    TEXT,
      durationMs   INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_audit_created
      ON mcp_audit_events(createdAt DESC);
    CREATE INDEX IF NOT EXISTS idx_mcp_audit_type
      ON mcp_audit_events(eventType, createdAt DESC);
    CREATE INDEX IF NOT EXISTS idx_mcp_audit_subject
      ON mcp_audit_events(subjectHash, createdAt DESC);
  `);

  // This store predates the request-level method/status fields and has no
  // user_version migration runner. Expand existing files in place without
  // guessing values for historical rows.
  const columns = new Set(
    db.prepare('PRAGMA table_info(mcp_audit_events)').all().map(row => row.name)
  );
  if (!columns.has('mcpMethod')) {
    db.exec('ALTER TABLE mcp_audit_events ADD COLUMN mcpMethod TEXT');
  }
  if (!columns.has('httpStatus')) {
    db.exec('ALTER TABLE mcp_audit_events ADD COLUMN httpStatus INTEGER');
  }
  if (!columns.has('clientIpHash')) {
    db.exec('ALTER TABLE mcp_audit_events ADD COLUMN clientIpHash TEXT');
  }
  // Indexed because the question this column answers — "is one source
  // flooding us?" — is always a grouped lookup over recent rows.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_mcp_audit_client_ip
             ON mcp_audit_events(clientIpHash, createdAt DESC)`);
}

function closeDb() {
  if (db) { try { db.close(); } catch {} db = null; }
}

function bounded(value, limit) {
  if (value === undefined || value === null) return null;
  return String(value).slice(0, limit);
}

function normalizeScopes(scopes) {
  if (!scopes) return null;
  const list = Array.isArray(scopes) ? scopes : String(scopes).split(/\s+/);
  const clean = [...new Set(list.map(s => String(s).trim()).filter(Boolean))].sort();
  return clean.length ? bounded(clean.join(' '), MAX_SCOPES) : null;
}

/**
 * Append one event. Never throws: losing an audit row must not turn into a
 * failed tool call, and the caller has already decided the outcome.
 * @returns {string|null} the event id, or null when nothing was written
 */
function append(event = {}) {
  if (!db) return null;
  const row = {
    eventId: crypto.randomUUID(),
    createdAt: Date.now(),
    eventType: bounded(event.eventType || 'unknown', 60),
    outcome: event.outcome === 'success' ? 'success' : 'failure',
    // A short classification such as invalid_token or insufficient_scope.
    // Never provider error text, which can echo token contents.
    reason: bounded(event.reason, MAX_REASON),
    subjectHash: pseudonym(event.subject),
    clientIdHash: pseudonym(event.clientId),
    // The only identifier available when a request fails before
    // authentication: unauthorized and invalid_token rows carry no subject or
    // client, so without this a flood cannot be told from ordinary retries.
    // Pseudonymised with the same key, so a raw address is never stored.
    clientIpHash: pseudonym(event.clientIp),
    toolName: bounded(event.toolName, MAX_TOOL_NAME),
    mcpMethod: bounded(event.mcpMethod, MAX_MCP_METHOD),
    httpStatus: Number.isInteger(event.httpStatus)
      && event.httpStatus >= 100 && event.httpStatus <= 599
      ? event.httpStatus : null,
    scopes: normalizeScopes(event.scopes),
    requestId: bounded(event.requestId, MAX_REQUEST_ID),
    durationMs: Number.isFinite(event.durationMs) ? Math.round(event.durationMs) : null,
  };
  try {
    db.prepare(`
      INSERT INTO mcp_audit_events
        (eventId, createdAt, eventType, outcome, reason, subjectHash,
         clientIdHash, clientIpHash, toolName, mcpMethod, httpStatus, scopes,
         requestId, durationMs)
      VALUES
        (@eventId, @createdAt, @eventType, @outcome, @reason, @subjectHash,
         @clientIdHash, @clientIpHash, @toolName, @mcpMethod, @httpStatus, @scopes,
         @requestId, @durationMs)
    `).run(row);
    return row.eventId;
  } catch (error) {
    // Still never throws — a lost row must not fail a tool call the caller has
    // already been authorized for — but the loss is now counted and reported.
    writeFailures += 1;
    lastWriteError = error.message;
    try { onWriteFailure?.(error, writeFailures); } catch {}
    return null;
  }
}

/** Operational health of the store, for startup checks and monitoring. */
function health() {
  return { open: Boolean(db), writeFailures, lastWriteError, dbPath: lastDbPath };
}

/** Register a reporter so runtime write failures are surfaced, not swallowed. */
function setWriteFailureHandler(handler) {
  onWriteFailure = typeof handler === 'function' ? handler : null;
}

/**
 * Prove the store is actually writable before the public endpoint accepts
 * traffic. Opening the file successfully is not the same as being able to
 * append to it — a read-only mount or a full disk both pass initDb.
 */
function assertWritable() {
  if (!db) throw new Error('MCP audit store is not initialized');
  const probeId = append({ eventType: 'mcp_audit_startup', outcome: 'success' });
  if (!probeId) {
    throw new Error(`MCP audit store is not writable: ${lastWriteError || 'unknown error'}`);
  }
}

function list({ limit = 100, before } = {}) {
  if (!db) return [];
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const sql = `
    SELECT seq, eventId, createdAt, eventType, outcome, reason, subjectHash,
           clientIdHash, clientIpHash, toolName, mcpMethod, httpStatus, scopes,
           requestId, durationMs
    FROM mcp_audit_events
    ${before ? 'WHERE createdAt < ?' : ''}
    ORDER BY seq DESC LIMIT ?
  `;
  return before
    ? db.prepare(sql).all(Number(before), safeLimit)
    : db.prepare(sql).all(safeLimit);
}

/** Counts by event type and reason, for spotting a run of failures. */
function summary({ sinceMs = 24 * 60 * 60 * 1000 } = {}) {
  if (!db) return [];
  return db.prepare(`
    SELECT eventType, outcome, reason, COUNT(*) AS count
    FROM mcp_audit_events WHERE createdAt >= ?
    GROUP BY eventType, outcome, reason
    ORDER BY count DESC
  `).all(Date.now() - Number(sinceMs));
}

// Retention only takes effect while something calls prune(). A single call at
// startup leaves a long-running MCP process never enforcing it, so the
// documented window silently stops applying the longer the process stays up.
// This mirrors the daily schedule the application-side audit already uses.
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
let pruneTimer = null;

function startPruneSchedule({ intervalMs = PRUNE_INTERVAL_MS, retentionDays } = {}) {
  stopPruneSchedule();
  // prune() swallows its own errors, so a failing delete can never take down
  // the process or stop later audit writes.
  pruneTimer = setInterval(() => prune({ retentionDays }), intervalMs);
  // Never hold the event loop open just to wait for the next prune.
  pruneTimer.unref?.();
  return pruneTimer;
}

function stopPruneSchedule() {
  if (pruneTimer) {
    clearInterval(pruneTimer);
    pruneTimer = null;
  }
}

function prune({ retentionDays = DEFAULT_RETENTION_DAYS, now } = {}) {
  if (!db) return 0;
  const at = Number.isFinite(now) ? Number(now) : Date.now();
  const cutoff = at - Number(retentionDays) * 24 * 60 * 60 * 1000;
  try {
    return db.prepare('DELETE FROM mcp_audit_events WHERE createdAt < ?').run(cutoff).changes;
  } catch {
    return 0;
  }
}

module.exports = {
  DEFAULT_RETENTION_DAYS,
  PRUNE_INTERVAL_MS,
  append,
  assertWritable,
  health,
  setWriteFailureHandler,
  closeDb,
  initDb,
  resolveDbPath,
  earlierStores,
  adoptEarlierStore,
  list,
  prune,
  startPruneSchedule,
  stopPruneSchedule,
  setHashKey,
  summary,
  _resetForTest(dbPath = ':memory:', options = {}) {
    closeDb();
    hashKey = null;
    writeFailures = 0;
    lastWriteError = null;
    onWriteFailure = null;
    initDb(dbPath, options.withoutHashKey ? {} : { hashKey: 'test-mcp-audit-key' });
  },
  // Test-only handle. Retention tests need rows with a chosen createdAt, and
  // append() deliberately stamps that itself.
  _dbForTest() { return db; },
};
