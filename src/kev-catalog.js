'use strict';

// CISA's catalogue of Known Exploited Vulnerabilities (P3-201, P3-202).
//
// Every entry is a vulnerability CISA has evidence of being exploited, with
// the vendor, the product and what to do. It is published as one public JSON
// file (about 1.9 MB, 1,828 entries on 2026-12-15) and updated on working
// days; once a day is enough.
//
// Kept in this Hub's own SQLite file, as the threat indicators are, so a
// restart while CISA is unreachable still has yesterday's catalogue. Each row
// records when *this Hub* first saw it: "new" means new to this Hub, which is
// what a notification has to be about. The first successful fetch records
// everything as already known, otherwise every Hub would announce 1,800
// vulnerabilities on the day it was upgraded.

const axios = require('axios');
const path = require('path');
const Database = require('better-sqlite3');
const { applyWalPragmas } = require('./sqlite-wal');
const logger = require('./logger');

const KEV_URL = 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';
const FETCH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 60 * 60 * 1000;
// A response larger than this is not the catalogue.
const MAX_BYTES = 32 * 1024 * 1024;
const DB_PATH = path.join(__dirname, '..', '.egressview.db');

let _offline = null;
function setOfflinePolicy(policy) { _offline = policy; }

let db = null;
let _http = (url, options) => axios.get(url, options);
let fetching = false;
const state = {
  catalogVersion: null,
  dateReleased: null,
  count: 0,
  lastSuccessAt: null,
  lastAttemptAt: null,
  lastError: null,
};

function initDb(dbPath) {
  db = new Database(dbPath || DB_PATH);
  applyWalPragmas(db);
  db.pragma('busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS kev_catalog (
      cveID             TEXT PRIMARY KEY,
      vendorProject     TEXT NOT NULL,
      product           TEXT NOT NULL,
      vulnerabilityName TEXT,
      dateAdded         TEXT,
      shortDescription  TEXT,
      requiredAction    TEXT,
      dueDate           TEXT,
      ransomware        TEXT,
      firstSeenAt       INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_kev_firstSeen ON kev_catalog(firstSeenAt);
    CREATE TABLE IF NOT EXISTS kev_catalog_meta (
      key   TEXT PRIMARY KEY,
      value TEXT
    );
  `);
  const meta = Object.fromEntries(db.prepare('SELECT key, value FROM kev_catalog_meta').all()
    .map(row => [row.key, row.value]));
  state.catalogVersion = meta.catalogVersion || null;
  state.dateReleased = meta.dateReleased || null;
  state.lastSuccessAt = meta.lastSuccessAt ? Number(meta.lastSuccessAt) : null;
  state.count = db.prepare('SELECT COUNT(*) AS n FROM kev_catalog').get().n;
}

function closeDb() {
  if (db) { try { db.close(); } catch { /* already closed */ } db = null; }
}

function text(value, limit = 2000) {
  if (value == null) return null;
  return String(value).slice(0, limit);
}

/**
 * Validates a downloaded catalogue. Returns the entries worth keeping, or
 * throws when the body is not the catalogue at all.
 */
function parseCatalog(body) {
  const data = typeof body === 'string' ? JSON.parse(body) : body;
  if (!data || typeof data !== 'object' || !Array.isArray(data.vulnerabilities)) {
    throw new Error('not a KEV catalogue (no vulnerabilities array)');
  }
  const entries = [];
  for (const raw of data.vulnerabilities) {
    if (!raw || typeof raw !== 'object') continue;
    const cveID = text(raw.cveID, 40);
    if (!cveID || !/^CVE-\d{4}-\d{4,}$/.test(cveID)) continue;
    if (!raw.vendorProject || !raw.product) continue;
    entries.push({
      cveID,
      vendorProject: text(raw.vendorProject, 200),
      product: text(raw.product, 300),
      vulnerabilityName: text(raw.vulnerabilityName, 500),
      dateAdded: text(raw.dateAdded, 20),
      shortDescription: text(raw.shortDescription),
      requiredAction: text(raw.requiredAction),
      dueDate: text(raw.dueDate, 20),
      ransomware: text(raw.knownRansomwareCampaignUse, 20),
    });
  }
  // An empty or near-empty list is a broken download, not a catalogue that
  // shrank overnight; storing it would mark every later entry "new" again.
  if (entries.length < 100) throw new Error(`KEV catalogue has only ${entries.length} usable entries`);
  return {
    catalogVersion: text(data.catalogVersion, 40),
    dateReleased: text(data.dateReleased, 40),
    entries,
  };
}

/**
 * Stores a parsed catalogue. Returns the entries this Hub had not seen,
 * which is empty on the first successful fetch.
 */
function storeCatalog(parsed, now = Date.now()) {
  if (!db) throw new Error('KEV catalogue database is not open');
  const firstEver = db.prepare("SELECT value FROM kev_catalog_meta WHERE key = 'initializedAt'").get() == null;
  const known = new Set(db.prepare('SELECT cveID FROM kev_catalog').all().map(row => row.cveID));
  const added = [];
  const upsert = db.prepare(`
    INSERT INTO kev_catalog (cveID, vendorProject, product, vulnerabilityName, dateAdded,
      shortDescription, requiredAction, dueDate, ransomware, firstSeenAt)
    VALUES (@cveID, @vendorProject, @product, @vulnerabilityName, @dateAdded,
      @shortDescription, @requiredAction, @dueDate, @ransomware, @firstSeenAt)
    ON CONFLICT(cveID) DO UPDATE SET
      vendorProject = excluded.vendorProject, product = excluded.product,
      vulnerabilityName = excluded.vulnerabilityName, dateAdded = excluded.dateAdded,
      shortDescription = excluded.shortDescription, requiredAction = excluded.requiredAction,
      dueDate = excluded.dueDate, ransomware = excluded.ransomware
  `);
  const setMeta = db.prepare('INSERT INTO kev_catalog_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  db.transaction(() => {
    for (const entry of parsed.entries) {
      upsert.run({ ...entry, firstSeenAt: now });
      if (!known.has(entry.cveID) && !firstEver) added.push(entry);
    }
    if (firstEver) setMeta.run('initializedAt', String(now));
    setMeta.run('catalogVersion', parsed.catalogVersion || '');
    setMeta.run('dateReleased', parsed.dateReleased || '');
    setMeta.run('lastSuccessAt', String(now));
  })();
  state.catalogVersion = parsed.catalogVersion || null;
  state.dateReleased = parsed.dateReleased || null;
  state.lastSuccessAt = now;
  state.count = db.prepare('SELECT COUNT(*) AS n FROM kev_catalog').get().n;
  return added;
}

function needsRefresh(now = Date.now()) {
  if (state.lastSuccessAt && now - state.lastSuccessAt < FETCH_INTERVAL_MS) return false;
  if (state.lastAttemptAt && now - state.lastAttemptAt < RETRY_AFTER_FAILURE_MS) return false;
  return true;
}

/**
 * Downloads and stores the catalogue when it is due. Resolves to the entries
 * new to this Hub ([] when nothing was fetched or nothing was new).
 */
async function refresh({ force = false, now = Date.now() } = {}) {
  if (_offline?.allows && !_offline.allows('threat-intel')) return [];
  if (!db || fetching) return [];
  if (!force && !needsRefresh(now)) return [];
  fetching = true;
  state.lastAttemptAt = now;
  try {
    const response = await _http(KEV_URL, {
      timeout: 60_000,
      responseType: 'text',
      maxContentLength: MAX_BYTES,
      maxBodyLength: MAX_BYTES,
    });
    const parsed = parseCatalog(response.data);
    const added = storeCatalog(parsed, now);
    state.lastError = null;
    logger.info(`[kev] catalogue ${parsed.catalogVersion || '?'}: ${state.count} entries, ${added.length} new to this Hub`);
    return added;
  } catch (error) {
    // The status, never the body: a proxy error page is not worth a log line.
    state.lastError = error.response?.status ? `HTTP ${error.response.status}` : String(error.message || error).slice(0, 200);
    logger.warn(`[kev] fetch failed (keeping ${state.count} stored entries): ${state.lastError}`);
    return [];
  } finally {
    fetching = false;
  }
}

/** Entries whose vendor satisfies `vendorTest` and product `productTest`. */
function findEntries({ vendorTest = () => true, productTest = () => true, limit = 500 } = {}) {
  if (!db) return [];
  const out = [];
  for (const row of db.prepare('SELECT * FROM kev_catalog ORDER BY dateAdded DESC, cveID DESC').iterate()) {
    if (!vendorTest(row.vendorProject) || !productTest(row.product)) continue;
    out.push(row);
    if (out.length >= limit) break;
  }
  return out;
}

/** Which of these CVE numbers are in the catalogue: known to be exploited. */
function knownAmong(cves) {
  if (!db || !cves.length) return new Set();
  return new Set(db.prepare('SELECT cveID FROM kev_catalog WHERE cveID IN (SELECT value FROM json_each(?))').pluck().all(JSON.stringify([...new Set(cves)])));
}

function getStats() {
  return { ...state, url: KEV_URL };
}

function _setHttp(fn) { _http = fn; }
function _resetForTest() {
  closeDb();
  Object.assign(state, {
    catalogVersion: null, dateReleased: null, count: 0,
    lastSuccessAt: null, lastAttemptAt: null, lastError: null,
  });
  fetching = false;
}

module.exports = {
  KEV_URL,
  setOfflinePolicy,
  initDb,
  closeDb,
  parseCatalog,
  storeCatalog,
  needsRefresh,
  refresh,
  findEntries,
  knownAmong,
  getStats,
  _setHttp,
  _resetForTest,
};
