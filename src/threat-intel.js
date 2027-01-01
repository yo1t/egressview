// Threat Intelligence: fetch external feeds and match against NAT sessions
'use strict';
const logger = require('./logger');
const { isCloudMetadataAddress } = require('./cloud-metadata');

// Injected at startup; see src/offline-mode.js.
let _offline = null;
function setOfflinePolicy(policy) { _offline = policy; }

const axios = require('axios');
const { withNote, canonicalThreatTag } = require('./threat-tag');
const { downloadCompressedList } = require('./threat-feed-download');
const crypto = require('crypto');
const { Worker } = require('node:worker_threads');
const path = require('path');
const Database = require('better-sqlite3');
const { applyWalPragmas } = require('./sqlite-wal');

// IP set: exact match
const threatIps = new Map(); // ip → { source, tag, port? }

// What each feed lists, kept apart: source → { ips, domains }. A host can be on
// two lists. Merged as they arrived, the last feed fetched owned the verdict,
// so on 2026-12-26 about 80 connections changed between ThreatFox's and
// URLhaus's every time a URLhaus download failed, and back when it succeeded.
const feedEntries = new Map();
// Which feed's entry is used when two are equally sure of a host.
const MERGE_ORDER = ['urlhaus', 'threatfox', 'feodo'];

/** Rebuild what is matched against: for each host, the surest listing. */
function mergeFeedEntries() {
  threatIps.clear();
  threatDomains.clear();
  for (const source of MERGE_ORDER) {
    const listed = feedEntries.get(source);
    if (!listed) continue;
    for (const [entries, merged] of [[listed.ips, threatIps], [listed.domains, threatDomains]]) {
      for (const [host, entry] of entries) {
        const kept = merged.get(host);
        if (!kept || (kept.confidence === 'low' && entry.confidence !== 'low')) merged.set(host, entry);
      }
    }
  }
}

/**
 * What each feed is currently contributing, and when it last managed to (P3-54).
 *
 * The counts alone cannot answer "is anything missing". On 2026-08-29
 * abuse.ch's Feodo Tracker returned 503 -- an expired certificate at their
 * CDN -- and the startup line still read `Ready: 6995 IPs`, because the other
 * three feeds are large. Feodo's C2 list was absent and nothing said so.
 *
 * Retaining a failed source's previous entries is already handled below, and
 * is right. What it cannot survive is a restart: these maps live in memory
 * only, so a process that starts while a feed is down starts without it
 * entirely. That is P3-54's part B; this is part A -- being able to say which
 * feed is contributing what, and when it last succeeded. Read through
 * `getStats()`, which `GET /api/status` returns.
 */
const feedState = new Map();

// ─── Persistence ─────────────────────────────────────────────────────────────
//
// Indicators used to live only in these maps, so a restart while a feed was
// down started without that feed entirely and stayed that way (P3-54 part A
// found production in exactly that state, twice in one day). Keeping a failed
// feed's previous entries in memory is right, and useless across a restart.
//
// Stored the way enrichment stores its RDAP and geo caches: this Hub's own
// SQLite file, its own tables, loaded once at startup.
//
// **Loaded entries are marked as restored, not as fetched.** A feed whose
// entries came from disk has not answered in this process, and the difference
// is the whole point of part A -- reporting them as a success would put back
// the silence that was just removed.

const DB_PATH = path.join(__dirname, '..', '.egressview.db');
let db = null;

const CACHE_SCHEMA = `
    CREATE TABLE IF NOT EXISTS threat_indicator_cache (
      kind       TEXT NOT NULL,
      value      TEXT NOT NULL,
      source     TEXT NOT NULL,
      meta       TEXT,
      fetchedAt  INTEGER NOT NULL,
      PRIMARY KEY (kind, value, source)
    );
    CREATE INDEX IF NOT EXISTS idx_threat_cache_source
      ON threat_indicator_cache(source);
`;

function initDb(dbPath) {
  db = new Database(dbPath || DB_PATH);
  applyWalPragmas(db);
  db.pragma('busy_timeout = 5000');
  rebuildCacheWithSourceKey();
  db.exec(CACHE_SCHEMA);
  return loadFromDisk();
}

/**
 * The table used to hold one row per host, so of two feeds listing the same
 * host only the one written last came back after a restart.
 */
function rebuildCacheWithSourceKey() {
  const key = db.prepare("SELECT name FROM pragma_table_info('threat_indicator_cache') WHERE pk > 0").all();
  if (!key.length || key.some(column => column.name === 'source')) return;
  db.transaction(() => {
    db.exec(`
      DROP INDEX IF EXISTS idx_threat_cache_source;
      ALTER TABLE threat_indicator_cache RENAME TO threat_indicator_cache_old;
      ${CACHE_SCHEMA}
      INSERT INTO threat_indicator_cache (kind, value, source, meta, fetchedAt)
        SELECT kind, value, source, meta, fetchedAt FROM threat_indicator_cache_old;
      DROP TABLE threat_indicator_cache_old;
    `);
  })();
}

function closeDb() {
  if (db) { try { db.close(); } catch { /* already gone */ } db = null; }
}

// Rows written per transaction when the cache is written in slices. Each
// slice is followed by a turn of the event loop, so requests and agent uploads
// are answered between them.
const CACHE_WRITE_SLICE = 2000;
// What each feed's cache last held, so an unchanged feed is not rewritten.
const persistedDigest = new Map();
let lastCacheStamp = 0;

// The stall profiler, when the server has one (P3-184). Without it the work
// runs unmeasured.
let profiler = null;
function setProfiler(p) { profiler = p; }
function measured(name, fn) {
  return profiler ? profiler.measureSync(name, fn) : fn();
}

function feedDigest(rows) {
  return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

// Strictly increasing, so a second write in the same millisecond still
// replaces the first one's rows.
function cacheStamp() {
  lastCacheStamp = Math.max(Date.now(), lastCacheStamp + 1);
  return lastCacheStamp;
}

function writeCacheRows(source, rows, stamp) {
  const insert = db.prepare(
    'INSERT OR REPLACE INTO threat_indicator_cache (kind, value, source, meta, fetchedAt) '
    + 'VALUES (?, ?, ?, ?, ?)'
  );
  db.transaction(() => {
    for (const row of rows) {
      insert.run(row.kind, row.value, source, JSON.stringify(row.meta || {}), stamp);
    }
  })();
}

function dropOlderCacheRows(source, stamp) {
  db.prepare('DELETE FROM threat_indicator_cache WHERE source = ? AND fetchedAt < ?').run(source, stamp);
}

/**
 * Everything one feed contributed, replacing what was there for that feed.
 *
 * In slices, yielding between them, when `sliced` (P3-184). Written in one
 * transaction on the thread that answers requests, the hourly refresh stopped
 * the Hub for 0.7-1.1 s every hour: URLhaus alone is about 33,000 rows. New
 * rows are written first and the feed's older rows deleted last, so a Hub that
 * stops part-way keeps a mix of old and new indicators -- every one of them a
 * real indicator -- until the next refresh. The cache is read only at start.
 *
 * Skipped when the feed is the same as the last one written.
 */
async function persistFeeds(jobs, { sliced = false } = {}) {
  if (!db) return;
  for (const { source, rows } of jobs) {
    const digest = feedDigest(rows);
    if (persistedDigest.get(source) === digest) continue;
    try {
      const stamp = cacheStamp();
      for (let start = 0; start < rows.length; start += CACHE_WRITE_SLICE) {
        const slice = rows.slice(start, start + CACHE_WRITE_SLICE);
        measured('threatIntel.cacheWrite', () => writeCacheRows(source, slice, stamp));
        if (sliced) await new Promise(resolve => setImmediate(resolve));
      }
      measured('threatIntel.cacheWrite', () => dropOlderCacheRows(source, stamp));
      persistedDigest.set(source, digest);
    } catch (error) {
      // Never the reason a fetch fails. The indicators are already in memory and
      // matching works; losing the cache costs a restart, not this run.
      logger.error(`[threat-intel] Could not cache ${source} indicators: ${error.message}`);
    }
  }
}

/** The synchronous form, for callers that need the cache written on return. */
function persistFeedsNow(jobs) {
  if (!db) return;
  for (const { source, rows } of jobs) {
    const digest = feedDigest(rows);
    if (persistedDigest.get(source) === digest) continue;
    try {
      const stamp = cacheStamp();
      writeCacheRows(source, rows, stamp);
      dropOlderCacheRows(source, stamp);
      persistedDigest.set(source, digest);
    } catch (error) {
      logger.error(`[threat-intel] Could not cache ${source} indicators: ${error.message}`);
    }
  }
}

function loadFromDisk() {
  if (!db) return { restored: 0 };
  try {
    const rows = db.prepare(
      'SELECT kind, value, source, meta, fetchedAt FROM threat_indicator_cache'
    ).all();
    const perSource = new Map();
    for (const row of rows) {
      let meta = {};
      try { meta = JSON.parse(row.meta) || {}; } catch { meta = {}; }
      // A list cached before 2026-12-31 holds its notes in Japanese.
      if (meta.tag) meta.tag = canonicalThreatTag(meta.tag);
      if (row.kind === 'ip' || row.kind === 'domain') {
        if (!feedEntries.has(row.source)) feedEntries.set(row.source, { ips: new Map(), domains: new Map() });
        const listed = feedEntries.get(row.source);
        (row.kind === 'ip' ? listed.ips : listed.domains).set(row.value, { ...meta, source: row.source });
      }
      else if (row.kind === 'cidr' && Number.isFinite(meta.network) && Number.isFinite(meta.prefix)) {
        threatCidrs.push({ ...meta, source: row.source });
        cidrIndex = null;
      } else continue;
      const state = perSource.get(row.source) || { count: 0, fetchedAt: row.fetchedAt };
      state.count += 1;
      state.fetchedAt = Math.max(state.fetchedAt, row.fetchedAt);
      perSource.set(row.source, state);
    }
    mergeFeedEntries();
    for (const [source, state] of perSource) {
      // restoredAt, not lastSuccessAt. Nothing has answered yet in this
      // process, and saying otherwise would hide the thing part A exposes.
      feedState.set(source, {
        lastAttemptAt: null,
        lastSuccessAt: null,
        restoredAt: state.fetchedAt,
        count: state.count,
        lastError: null,
      });
    }
    if (rows.length) {
      logger.info(
        `[threat-intel] Restored ${rows.length} cached indicators from disk `
        + `(${[...perSource.keys()].join(', ')}). Matching starts before the first fetch.`
      );
    }
    return { restored: rows.length };
  } catch (error) {
    logger.error(`[threat-intel] Could not read cached indicators: ${error.message}`);
    return { restored: 0 };
  }
}

function recordFeed(name, { count = null, error = null } = {}) {
  const previous = feedState.get(name) || { lastSuccessAt: null, count: 0 };
  feedState.set(name, {
    lastAttemptAt: Date.now(),
    lastSuccessAt: error ? previous.lastSuccessAt : Date.now(),
    // On failure the previous entries are kept, so the previous count is still
    // what this feed is contributing. Zeroing it here would under-report.
    count: error ? previous.count : count,
    lastError: error,
    // Kept across attempts. A feed restored from the cache whose first fetch
    // fails is still matching on those entries; dropping this made the log and
    // the settings screen say it was contributing nothing.
    restoredAt: previous.restoredAt || null,
  });
}

// CIDR ranges: Spamhaus DROP
const threatCidrs = []; // [{ network, mask, source, tag }]
let cidrIndex = null;   // built from threatCidrs on the next match; null after it changes

// Domain set: URLhaus, ThreatFox
const threatDomains = new Map(); // domain → { source, tag, url?, confidence? }

let lastFetch = 0;
let fetching = false;
const FETCH_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

// ─── Feed parsers ─────────────────────────────────────────────────────────────

function parseCsvLine(line) {
  const fields = [];
  let cur = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

function parseFeodoTracker(text) {
  // CSV: skip comments (#), fields: first_seen_utc,dst_ip,dst_port,last_online,c2_status
  const entries = [];
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const parts = parseCsvLine(line);
    if (parts.length < 2) continue;
    const ip = parts[1]?.trim();
    if (!ip || !ip.match(/^\d+\.\d+\.\d+\.\d+$/)) continue;
    const port = parseInt(parts[2], 10) || null;
    entries.push({ ip, port, source: 'feodo', tag: 'Feodo C2 (Emotet/Dridex/TrickBot)' });
  }
  return entries;
}

function parseThreatFox(text) {
  // CSV: skip comments (#), fields: first_seen_utc,ioc_id,ioc_value,ioc_type,...,malware,tags
  //
  // ip:port IOCs become IP entries. Since the keyed export (2026-10-22) the
  // same file also carries domain and url IOCs -- about 3,000 of 7,600 rows on
  // 2026-10-24 -- which become domain entries keyed by host (a url whose host
  // is an IPv4 address becomes an IP entry). Hash IOCs say nothing about a
  // connection and are skipped.
  const entries = [];
  // Column positions come from the header when there is one; the keyed export
  // added last_seen_utc and is_compromised, which moved confidence_level.
  let columns = null;
  for (const line of text.split('\n')) {
    if (!line) continue;
    const header = line.replace(/^#\s*/, '');
    if (header.startsWith('"first_seen')) {
      const names = parseCsvLine(header).map(v => v.trim());
      columns = { confidence: names.indexOf('confidence_level'), compromised: names.indexOf('is_compromised') };
      continue;
    }
    if (line.startsWith('#')) continue;
    const parts = parseCsvLine(line);
    if (parts.length < 7) continue;
    const iocRaw = (parts[2] || '').trim();
    const iocType = (parts[3] || '').trim();
    // malware_alias, or in the keyed recent.csv (where the alias is often
    // "None") malware_printable, the column after it.
    const malware = [parts[6], parts[7]].map(v => (v || '').trim()).find(v => v && v !== 'None') || '';
    const name = malware || 'malware IOC';

    if (iocType === 'domain' || iocType === 'url') {
      let host = iocRaw;
      if (iocType === 'url') {
        try { host = new URL(iocRaw).hostname; } catch { continue; }
      }
      host = host.toLowerCase().replace(/\.$/, '');
      if (!host || !host.includes('.')) continue;
      const field = (key) => (columns && columns[key] >= 0 ? (parts[columns[key]] || '').trim() : '');
      const compromised = field('compromised') === 'True';
      const level = parseInt(field('confidence'), 10);
      const parentDomain = host.split('.').slice(-2).join('.');
      const sharedHosting = LOW_CONFIDENCE_DOMAINS.has(host) || LOW_CONFIDENCE_DOMAINS.has(parentDomain);
      // A compromised legitimate site, a file on a shared service, or a
      // report ThreatFox itself rates below 75: worth a warning, not the same
      // alarm as a C2 server.
      const low = compromised || sharedHosting || (Number.isFinite(level) && level < 75);
      const note = compromised ? 'compromised' : sharedHosting ? 'shared' : null;
      const entry = {
        source: 'threatfox',
        tag: withNote(`ThreatFox: ${name}`, note),
        confidence: low ? 'low' : 'high',
      };
      if (iocType === 'url') entry.url = iocRaw;
      if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) entries.push({ ip: host, port: null, ...entry });
      else entries.push({ domain: host, ...entry });
      continue;
    }

    // ioc_value is quoted: "ip:port"
    const [ip, portStr] = iocRaw.split(':');
    if (!ip || !ip.match(/^\d+\.\d+\.\d+\.\d+$/)) continue;
    const port = parseInt(portStr, 10) || null;
    entries.push({ ip, port, source: 'threatfox', tag: `ThreatFox: ${name}` });
  }
  return entries;
}

// Domains that host user-generated content — domain-level match has low confidence
// (malware can be hosted there, but the domain itself is legitimate)
// GitHub release downloads are served from release-assets. and objects.: on
// 2026-11-15 a 1.87 GB Ollama update from release-assets. was the one "high"
// threat match on a Windows PC, and notified three times.
const LOW_CONFIDENCE_DOMAINS = new Set([
  'github.com', 'raw.githubusercontent.com', 'gist.githubusercontent.com',
  'release-assets.githubusercontent.com', 'objects.githubusercontent.com',
  'gitlab.com', 'bitbucket.org',
  'drive.google.com', 'docs.google.com', 'storage.googleapis.com',
  'dropbox.com', 'dl.dropboxusercontent.com',
  'onedrive.live.com', '1drv.ms',
  'cdn.discordapp.com', 'media.discordapp.net',
  'pastebin.com', 'paste.ee',
  'transfer.sh', 'anonfiles.com',
  'amazonaws.com', 's3.amazonaws.com',
  'cloudfront.net', 'azureedge.net', 'blob.core.windows.net',
  'archive.org',
  // Package registries, CDNs and communities. The npm update check
  // was a "high" match on a Windows PC on 2026-12-27.
  'registry.npmjs.org', 'cdn.jsdelivr.net', 'huggingface.co',
  'discord.com', 'steamcommunity.com',
  // Anyone gets a page under this one name, so a listed page says nothing about
  // the others. Tunnels (trycloudflare.com, loca.lt, ngrok) stay out: each is
  // listed under a name of its own, and that name is the hostile one.
  'webhook.site',
]);

function parseUrlhaus(text) {
  // CSV: skip comments (#), fields: id,dateadded,url,url_status,last_online,threat,tags,urlhaus_link,reporter
  // One entry per host. URLhaus lists a host under every URL it served, so
  // counting rows put "65,319 entries" on the settings screen for about
  // 7,000 hosts, and the figure jumped back to 7,000 after each restart. The
  // confidence depends only on the host, so the first row (the newest) wins.
  const entries = [];
  const seen = new Set();
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#') || line.startsWith('"id"')) continue;
    const parts = parseCsvLine(line);
    if (parts.length < 3) continue;
    const url = (parts[2] || '').trim();
    try {
      const u = new URL(url);
      const host = u.hostname;
      const parentDomain = host.split('.').slice(-2).join('.');
      const isLowConf = LOW_CONFIDENCE_DOMAINS.has(host) || LOW_CONFIDENCE_DOMAINS.has(parentDomain);
      const confidence = isLowConf ? 'low' : 'high';
      const tag = isLowConf
        ? withNote(`URLhaus: malware hosted on ${host}`, 'shared')
        : 'URLhaus: malware distribution';
      const type = /^\d+\.\d+\.\d+\.\d+$/.test(host) ? 'ip' : 'domain';
      const key = `${type}:${host}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ type, value: host, source: 'urlhaus', tag, url, confidence });
    } catch {}
  }
  return entries;
}

function parseSpamhausDrop(text) {
  // Lines: CIDR ; SBnnnn  (or comments starting with ;)
  // The list can carry one range twice under different SBL ids (62.60.226.0/24
  // on 2026-10-24); it is one range to match, and one to count.
  const entries = [];
  const seen = new Set();
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(';')) continue;
    const parts = trimmed.split(';');
    const cidr = parts[0].trim();
    const m = cidr.match(/^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/);
    if (!m) continue;
    const ip = m[1];
    const prefix = parseInt(m[2], 10);
    const ipNum = ipToNum(ip);
    const mask = (0xFFFFFFFF << (32 - prefix)) >>> 0;
    const key = `${ipNum & mask}/${prefix}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ network: ipNum & mask, mask, prefix, source: 'spamhaus', tag: 'Spamhaus DROP (hijacked network)' });
  }
  return entries;
}

function ipToNum(ip) {
  if (ip.includes(':')) return null; // IPv6 — CIDR feeds are IPv4-only
  const parts = ip.split('.');
  return ((parseInt(parts[0], 10) << 24) | (parseInt(parts[1], 10) << 16) | (parseInt(parts[2], 10) << 8) | parseInt(parts[3], 10)) >>> 0;
}

// ─── Fetch all feeds ──────────────────────────────────────────────────────────

/**
 * Apply Promise.allSettled-style results to the staging maps and atomically swap
 * into the live structures. Extracted so tests can inject synthetic results without
 * making real HTTP calls.
 *
 * results: [feodoResult, threatfoxResult, urlhausResult, spamhausResult]
 * Each element is { status: 'fulfilled', value: { data: string } }
 *                or { status: 'rejected', reason: Error }
 *                or { status: 'skipped' }: not asked this time, left as it was
 */
function _applyFeedResults(results, { deferCache = false, parsed = {} } = {}) {
  const cacheJobs = [];
  const newCidrs   = [...threatCidrs];

  // Feodo Tracker
  if (results[0].status === 'fulfilled') {
    const entries = parsed.feodo ?? parseFeodoTracker(results[0].value.data);
    const ips = new Map();
    feedEntries.set('feodo', { ips, domains: new Map() });
    for (const e of entries) { ips.set(e.ip, { source: e.source, tag: e.tag, port: e.port }); }
    logger.info(`[threat-intel] Feodo: ${entries.length} IPs`);
    recordFeed('feodo', { count: entries.length });
    cacheJobs.push({ source: 'feodo', rows: entries.map(e => ({
      kind: 'ip', value: e.ip, meta: { tag: e.tag, port: e.port },
    })) });
  } else if (results[0].status === 'rejected') {
    logger.error('[threat-intel] Feodo fetch failed:', results[0].reason?.message);
    recordFeed('feodo', { error: results[0].reason?.message || 'unknown error' });
  }

  // ThreatFox
  if (results[1].status === 'fulfilled') {
    const entries = parsed.threatfox ?? parseThreatFox(results[1].value.data);
    const ips = new Map();
    const domains = new Map();
    feedEntries.set('threatfox', { ips, domains });
    // One indicator can appear as several IOCs (an ip:port and a url on the
    // same address, a domain reported both as compromised and not). The
    // stronger reading wins, so a C2 address is never downgraded by a
    // weaker report of the same host.
    const kept = new Map();
    for (const e of entries) {
      const key = e.domain ? `d:${e.domain}` : `i:${e.ip}`;
      const previous = kept.get(key);
      if (previous && previous.confidence !== 'low' && e.confidence === 'low') continue;
      kept.set(key, e);
    }
    const rows = [];
    for (const e of kept.values()) {
      const meta = { tag: e.tag };
      if (e.port) meta.port = e.port;
      if (e.url) meta.url = e.url;
      if (e.confidence) meta.confidence = e.confidence;
      if (e.domain) domains.set(e.domain, { source: e.source, ...meta });
      else ips.set(e.ip, { source: e.source, ...meta });
      rows.push({ kind: e.domain ? 'domain' : 'ip', value: e.domain || e.ip, meta });
    }
    const domainCount = rows.filter(r => r.kind === 'domain').length;
    logger.info(`[threat-intel] ThreatFox: ${entries.length} IOCs (${rows.length - domainCount} IPs, ${domainCount} domains)`);
    recordFeed('threatfox', { count: rows.length });
    cacheJobs.push({ source: 'threatfox', rows });
  } else if (results[1].status === 'rejected') {
    logger.error('[threat-intel] ThreatFox fetch failed:', results[1].reason?.message);
    recordFeed('threatfox', { error: results[1].reason?.message || 'unknown error' });
  }

  // URLhaus — owns both IPs and domains with 'urlhaus' source
  if (results[2].status === 'fulfilled') {
    const entries = parsed.urlhaus ?? parseUrlhaus(results[2].value.data);
    const ips = new Map();
    const domains = new Map();
    feedEntries.set('urlhaus', { ips, domains });
    for (const e of entries) {
      if (e.type === 'ip') { ips.set(e.value,     { source: e.source, tag: e.tag, url: e.url, confidence: e.confidence }); }
      else                  { domains.set(e.value, { source: e.source, tag: e.tag, url: e.url, confidence: e.confidence }); }
    }
    logger.info(`[threat-intel] URLhaus: ${entries.length} entries (IPs + domains)`);
    recordFeed('urlhaus', { count: entries.length });
    cacheJobs.push({ source: 'urlhaus', rows: entries.map(e => ({
      kind: e.type === 'ip' ? 'ip' : 'domain',
      value: e.value,
      meta: { tag: e.tag, url: e.url, confidence: e.confidence },
    })) });
  } else if (results[2].status === 'rejected') {
    // Keep existing URLhaus data rather than wiping it on transient failure
    logger.error('[threat-intel] URLhaus fetch failed (keeping previous data):', results[2].reason?.message);
    recordFeed('urlhaus', { error: results[2].reason?.message || 'unknown error' });
  }

  // Spamhaus DROP — owns CIDRs
  if (results[3].status === 'fulfilled') {
    const entries = parsed.spamhaus ?? parseSpamhausDrop(results[3].value.data);
    newCidrs.length = 0;
    newCidrs.push(...entries);
    logger.info(`[threat-intel] Spamhaus DROP: ${entries.length} CIDRs`);
    recordFeed('spamhaus', { count: entries.length });
    cacheJobs.push({ source: 'spamhaus', rows: entries.map(e => ({
      kind: 'cidr',
      value: `${numToIp(e.network)}/${e.prefix}`,
      meta: { network: e.network, mask: e.mask, prefix: e.prefix, tag: e.tag },
    })) });
  } else if (results[3].status === 'rejected') {
    logger.error('[threat-intel] Spamhaus DROP fetch failed (keeping previous data):', results[3].reason?.message);
    recordFeed('spamhaus', { error: results[3].reason?.message || 'unknown error' });
  }

  // Atomic swap
  mergeFeedEntries();
  threatCidrs.length = 0; threatCidrs.push(...newCidrs); cidrIndex = null;

  lastFetch = Date.now();
  // Totals, then what is missing from them.
  //
  // `Ready: 6995 IPs` read as healthy on 2026-08-29 while Feodo's C2 list was
  // absent, because the other feeds are large enough to hide one. A count is
  // not an inventory (P3-54).
  const unavailable = [...feedState].filter(([, state]) => state.lastError);
  logger.info(
    `[threat-intel] Ready: ${threatIps.size} IPs, ${threatDomains.size} domains, `
    + `${threatCidrs.length} CIDRs`
  );
  if (unavailable.length) {
    logger.error(
      `[threat-intel] ${unavailable.length} of ${feedState.size} feeds did not answer, so `
      + 'matching is running without them: '
      + unavailable.map(([name, state]) => {
        if (state.lastSuccessAt) {
          return `${name} (last succeeded ${new Date(state.lastSuccessAt).toISOString()}, `
            + `${state.count} entries retained)`;
        }
        if (state.restoredAt) {
          return `${name} (not reached since start; matching on the saved list from `
            + `${new Date(state.restoredAt).toISOString()}, ${state.count} entries)`;
        }
        return `${name} (never succeeded since start, contributing nothing)`;
      }).join(', ')
    );
  }
  if (deferCache) return cacheJobs;
  persistFeedsNow(cacheJobs);
  return undefined;
}


const FEED_NAMES = ['feodo', 'threatfox', 'urlhaus', 'spamhaus'];

/**
 * The feeds' entries, parsed on a worker thread (P3-184). Resolves to {} if
 * the worker cannot run, and the apply then parses on this thread as before:
 * slower for a moment, never wrong.
 */
function parseFeedsOffThread(results) {
  const texts = {};
  results.forEach((result, index) => {
    if (result.status === 'fulfilled' && typeof result.value?.data === 'string') {
      texts[FEED_NAMES[index]] = result.value.data;
    }
  });
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (!settled) { settled = true; resolve(value); } };
    let worker;
    try {
      worker = new Worker(path.join(__dirname, 'threat-feed-parse-worker.js'), { workerData: texts });
    } catch (error) {
      logger.error(`[threat-intel] Could not start the feed parser thread: ${error.message}`);
      finish({});
      return;
    }
    worker.once('message', finish);
    worker.once('error', error => {
      logger.error(`[threat-intel] Feed parser thread failed, parsing here instead: ${error.message}`);
      finish({});
    });
    worker.once('exit', () => finish({}));
  });
}

/**
 * Whether asking again in a few minutes could help. Not without a key, and not
 * when the server answered that the request itself is at fault (a refused key,
 * a feed that moved, or asking too often).
 */
function worthRetrying(result) {
  if (result.status !== 'rejected' || result.reason?.noKey) return false;
  const status = result.reason?.response?.status;
  return !(status >= 400 && status < 500);
}

/**
 * Fetch every feed, or only the named ones. Resolves to the names that failed
 * and are worth asking again, and the names put off because the server sent a
 * large list uncompressed (threat-feed-download.js), or to undefined when
 * another fetch was still running.
 */
async function fetchThreatIntel({ only = FEED_NAMES, acceptUncompressed = false } = {}) {
  if (_offline?.allows && !_offline.allows('threat-intel')) {
    // Decided before any feed URL is touched, so nothing leaves the host.
    logger.info('[threat-intel] Offline mode: feeds are disabled');
    return { failed: [], postponed: [] };
  }
  if (fetching) return undefined;
  fetching = true;
  logger.info(`[threat-intel] Fetching ${only === FEED_NAMES ? 'feeds' : only.join(', ')}...`);

  try {
    const key = abuseChAuthKey();
    const get = url => axios.get(url, { timeout: 30000, responseType: 'text' });
    const requests = {
      feodo: () => get('https://feodotracker.abuse.ch/downloads/ipblocklist.csv'),
      threatfox: () => (key ? get(abuseChExportUrl('threatfox', key)) : missingAbuseChKey()),
      urlhaus: () => (key
        ? downloadCompressedList(abuseChExportUrl('urlhaus', key), { acceptUncompressed })
        : missingAbuseChKey()),
      spamhaus: () => get('https://www.spamhaus.org/drop/drop.txt'),
    };
    const settled = await Promise.allSettled(
      FEED_NAMES.map(name => (only.includes(name) ? requests[name]() : null)));
    // Put off is not failed: the list in use stays, and no error is shown.
    const postponed = FEED_NAMES.filter((_, index) => settled[index].reason?.uncompressed);
    if (postponed.length) {
      logger.info(`[threat-intel] ${postponed.join(', ')}: the server sent the list uncompressed, so it was not downloaded`);
    }
    const results = settled.map((result, index) => (
      only.includes(FEED_NAMES[index]) && !postponed.includes(FEED_NAMES[index]) ? result : { status: 'skipped' }));
    const parsed = await parseFeedsOffThread(results);
    const cacheJobs = measured('threatIntel.apply', () => _applyFeedResults(results, { deferCache: true, parsed }));
    await persistFeeds(cacheJobs, { sliced: true });
    return { failed: FEED_NAMES.filter((_, index) => worthRetrying(results[index])), postponed };
  } catch (err) {
    logger.error('[threat-intel] Unexpected error during fetch/parse (existing data preserved):', err.message);
    return { failed: [], postponed: [] };
  } finally {
    fetching = false;
  }
}

// ─── abuse.ch keyed exports ───────────────────────────────────────────────────
// On 2026-10-22 abuse.ch retired the keyless ThreatFox and URLhaus downloads
// (410 Gone). The same CSV files are now served under a free Auth-Key, which
// goes in the URL path as abuse.ch documents. The key is never logged: axios
// errors carry the status, not the URL. Feodo Tracker is still keyless.

function abuseChAuthKey() {
  return String(process.env.ABUSE_CH_AUTH_KEY || '').trim();
}

function abuseChExportUrl(feed, key) {
  const host = feed === 'threatfox' ? 'threatfox-api.abuse.ch' : 'urlhaus-api.abuse.ch';
  return `https://${host}/v2/files/exports/${encodeURIComponent(key)}/recent.csv`;
}

function missingAbuseChKey() {
  return Promise.reject(Object.assign(new Error(
    'ABUSE_CH_AUTH_KEY is not set (abuse.ch requires a free Auth-Key since 2026-10-22: https://auth.abuse.ch/)'
  ), { noKey: true }));
}

// ─── Match a connection against threat intel ──────────────────────────────────

/**
 * The first range in the list that holds the address, found with one lookup
 * per prefix length (about a dozen) instead of a comparison with every range.
 * Matching a period's destinations one range at a time (about 1,600 ranges)
 * held the main thread for up to 0.4 s on production.
 */
function matchCidr(num) {
  if (!cidrIndex) {
    cidrIndex = new Map(); // mask -> Map(network -> position in threatCidrs)
    threatCidrs.forEach(({ network, mask }, position) => {
      const key = mask | 0;
      let networks = cidrIndex.get(key);
      if (!networks) cidrIndex.set(key, networks = new Map());
      if (!networks.has(network)) networks.set(network, position);
    });
  }
  let first = Infinity;
  for (const [mask, networks] of cidrIndex) {
    const position = networks.get(num & mask);
    if (position < first) first = position;
  }
  return first === Infinity ? null : threatCidrs[first];
}

function matchThreatIntel(dstIp, dstHost) {
  // Not a server on the internet, whatever a feed says (cloud-metadata.js).
  if (isCloudMetadataAddress(dstIp)) return null;

  // 1. Exact IP match
  const ipHit = threatIps.get(dstIp);
  if (ipHit) return { ...ipHit, matchType: 'ip', matchValue: dstIp };

  // 2. Domain match (if dstHost is resolved)
  if (dstHost && dstHost !== dstIp) {
    const domainHit = threatDomains.get(dstHost);
    if (domainHit) return { ...domainHit, matchType: 'domain', matchValue: dstHost };
    // Check subdomains: "evil.bad.com" should match "bad.com"
    const parts = dstHost.split('.');
    for (let i = 1; i < parts.length - 1; i++) {
      const parent = parts.slice(i).join('.');
      const hit = threatDomains.get(parent);
      if (hit) return { ...hit, matchType: 'domain', matchValue: parent };
    }
  }

  // 3. CIDR match (Spamhaus DROP — IPv4 only; IPv6 skipped)
  if (threatCidrs.length > 0) {
    const num = ipToNum(dstIp);
    const cidr = num === null ? null : matchCidr(num);
    if (cidr) {
      return { source: cidr.source, tag: cidr.tag, matchType: 'cidr', matchValue: `${numToIp(cidr.network)}/${cidr.prefix}` };
    }
  }

  return null;
}

function numToIp(num) {
  return `${(num >>> 24) & 0xFF}.${(num >>> 16) & 0xFF}.${(num >>> 8) & 0xFF}.${num & 0xFF}`;
}

// ─── Public API ───────────────────────────────────────────────────────────────

function needsRefresh() {
  return Date.now() - lastFetch > FETCH_INTERVAL_MS;
}

// Every indicator, for agents to match against locally.
//
// Handed over whole, the same way the location cache is: an agent that asks
// "is this destination on a list?" by sending the destination has told a third
// party -- or its own Hub -- exactly what it was worried about. The set is
// about ten thousand entries, six times smaller than the location cache
// already being distributed, so there is no reason to be cleverer than this.
function listIndicators() {
  // Confidence is the fourth element, appended rather than keyed.
  //
  // Without it an Agent judging on its own -- away from home, or with delivery
  // switched off -- had no way to tell a C2 address from a file someone put on
  // Google Drive, and warned about both equally (P3-19). The Hub has drawn
  // that line since P2-71 and simply dropped it here.
  //
  // **The schema version does not change.** Agents accept version 1 only, so
  // raising it would make every deployed Agent reject the whole payload and
  // stop matching threats, silently. Positional rows are read by index, so an
  // older Agent ignores a fourth element it does not know about.
  const confidenceOf = (meta) => (meta.confidence === 'low' ? 'low' : 'high');
  return {
    ips: Array.from(threatIps).filter(([ip]) => !isCloudMetadataAddress(ip)).map(([ip, meta]) => [
      ip, meta.source || null, meta.tag || null, confidenceOf(meta),
    ]),
    domains: Array.from(threatDomains, ([domain, meta]) => [
      domain, meta.source || null, meta.tag || null, confidenceOf(meta),
    ]),
    // Sent as text so the agent parses one thing, not the network/mask pair
    // this side happens to keep for speed.
    cidrs: threatCidrs.map((entry) => [
      `${numToIp(entry.network)}/${entry.prefix}`,
      entry.source || null,
      entry.tag || null,
      confidenceOf(entry),
    ]),
    lastFetch,
  };
}

function getStats() {
  return {
    ips: threatIps.size,
    domains: threatDomains.size,
    cidrs: threatCidrs.length,
    lastFetch,
    // Per feed, so "6,995 indicators" cannot stand in for "every feed
    // answered". A feed that never succeeded since this process started is
    // contributing nothing, and that is a different state from one whose
    // entries are simply old (P3-54).
    feeds: [...feedState].map(([name, state]) => ({
      name,
      entries: state.count,
      lastSuccessAt: state.lastSuccessAt,
      lastAttemptAt: state.lastAttemptAt,
      lastError: state.lastError,
      // When these entries were written to disk, if they came from there.
      // Present without lastSuccessAt means: matching on cached indicators,
      // this process has not reached the feed yet.
      restoredAt: state.restoredAt || null,
      // True only when this process has never had this feed. The retained
      // entries of a feed that failed later are still being matched against.
      // Nothing at all -- neither a fetch nor a restore. A feed running on
      // restored entries is contributing; it is just not fresh.
      contributingNothing: !state.lastSuccessAt && !state.restoredAt,
    })),
  };
}

/**
 * Whether a connection's threat verdict has actually changed.
 *
 * "No verdict recorded" and "checked, no match" are the same fact. A
 * connection read back from the database has no `threat` field at all --
 * `connections` has no column for it -- while a match that finds nothing
 * returns null. Compared as JSON, `undefined` and `null` differ, so every
 * clean connection loaded at startup looked changed: on the production Hub
 * each start re-saved and re-broadcast about 98,900 connections (98,897 on
 * 2026-09-22, 98,614 on 2026-09-23), where the hourly re-match of the same
 * cache finds between 1 and 7.
 *
 * The URL is an example, not part of the verdict: URLhaus names the newest one
 * on the host, so a shared service such as GitHub gets another every few hours.
 */
const VERDICT_FIELDS = ['source', 'tag', 'confidence', 'port', 'matchType', 'matchValue'];
function threatChanged(previous, next) {
  if (!previous || !next) return Boolean(previous) !== Boolean(next);
  return VERDICT_FIELDS.some(field => previous[field] !== next[field]);
}

/**
 * Re-applies the current indicators to connections already in memory, and
 * returns the ones whose verdict changed.
 *
 * Yields to the event loop every `chunk` entries: the hot cache holds up to
 * 100,000, and matching them all in one go holds the loop for seconds.
 */
async function reMatchConnections(entries, { match = matchThreatIntel, chunk = 5000 } = {}) {
  const updated = [];
  let processed = 0;
  for (const entry of entries) {
    const next = match(entry.dst, entry.dstHost || entry.dst) || null;
    if (threatChanged(entry.threat, next)) {
      entry.threat = next;
      updated.push(entry);
    } else {
      // Record the verdict so the next pass compares like with like, and so the
      // example URL is the current one. Nothing changed for anyone watching, so
      // it is neither saved nor broadcast.
      entry.threat = next;
    }
    if (++processed % chunk === 0) {
      await new Promise(resolve => setImmediate(resolve));
    }
  }
  return updated;
}

module.exports = {
  initDb,
  threatChanged,
  reMatchConnections,
  closeDb,
  setOfflinePolicy,
  setProfiler,
  fetchThreatIntel,
  matchThreatIntel,
  needsRefresh,
  getStats,
  listIndicators,
  // Exposed for testing
  parseCsvLine,
  abuseChExportUrl,
  parseFeodoTracker,
  parseThreatFox,
  parseUrlhaus,
  parseSpamhausDrop,
  ipToNum,
  _applyFeedResults,
  _persistFeeds: persistFeeds,
  _parseFeedsOffThread: parseFeedsOffThread,
  _isFetching: () => fetching,
  _resetForTest: () => { persistedDigest.clear(); feedEntries.clear(); threatIps.clear(); threatDomains.clear(); threatCidrs.length = 0; cidrIndex = null; fetching = false; lastFetch = 0; },
};
