'use strict';

// Who tried this Hub without being signed in, and what they tried.
//
// Only requests the Hub refused are recorded. Opening the sign-in page makes
// none (measured: 2 calls, both answered 200), so a person who merely opens the
// address leaves nothing here, and neither does anything done while signed in.
//
// One row is one visit: the refused requests of one address with no pause of
// 30 minutes. The address is kept as it is, unlike in the authentication audit
// log, because telling who came is the purpose; it is deleted after 90 days.
// Addresses that were signed in are kept only as the audit log's hash. Query
// strings, bodies and the passwords or tokens that were tried are never kept.
//
// Kept in tables created here rather than by a schema migration: a migration
// on this Hub begins with a verified copy of the whole database, minutes
// during which nothing is collected.

const net = require('node:net');
const Database = require('better-sqlite3');
const logger = require('./logger');
const { safeRequestPath } = require('./request-context');
const { applyWalPragmas } = require('./sqlite-wal');
const { aimOf, vulnerabilityOf, AIMS } = require('./probe-aims');
const { networkName } = require('./special-use-address');

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const VISIT_GAP_MS = 30 * MINUTE;
const RETENTION_DAYS = 90;
const KNOWN_FOR_MS = 30 * DAY;
const KNOWN_WRITE_MS = 60 * MINUTE;
const FLUSH_MS = 5_000;
// What someone sending from many addresses can make this Hub hold.
const MAX_OPEN_VISITS = 2_000;
const MAX_KNOWN = 5_000;
const MAX_ROWS = 20_000;
// Pruned after this many new rows too: a flood must not wait for the daily run.
const PRUNE_EVERY_ROWS = 1_000;
const MAX_PATHS = 30;
// Kept beyond those: addresses known for a vulnerability. A scan asks for
// hundreds, and the one that matters is rarely among the first 30.
const MAX_NAMED_PATHS = 20;
const MAX_CLIENTS = 3;
const READ_ROWS = 2_000;
const MAX_VISITORS = 100;

// Most serious first; a visitor is shown under the first one that applies.
const KINDS = ['passwordOk', 'signIn', 'credential', 'missing', 'read', 'limited', 'other'];

// Asked for by browsers, phones and monitors on their own.
const ORDINARY = /\/(?:favicon\.ico|robots\.txt|healthz|readyz|(?:site\.webmanifest|manifest\.json)|apple-touch-icon[\w-]*\.png|\.well-known\/(?:appspecific\/com\.chrome\.devtools\.json|change-password|assetlinks\.json|apple-app-site-association))$/;
const SIGN_IN = /\/api\/(?:auth\/login|admin\/verify|auth\/oidc\/callback)$/;

const plainAddress = value => String(value || '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '').slice(0, 64);
const isPrivateHop = address => /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|::1$|f[cd])/i.test(address);

/**
 * The line an address belongs to, for telling a new place from a new address:
 * phones and PCs change their own IPv6 address every day within one /64, and a
 * LAN hands out a different address after a while.
 */
function placeOf(address) {
  if (net.isIPv4(address)) return networkName(address) === 'LAN' ? address.replace(/\d+$/, '0/24') : address;
  const [value] = address.split('%');
  if (!net.isIPv6(value)) return address;
  const [left, right] = value.split('::');
  const groups = left ? left.split(':') : [];
  if (right !== undefined) {
    const tail = right ? right.split(':') : [];
    groups.push(...Array(Math.max(0, 8 - groups.length - tail.length)).fill('0'), ...tail);
  }
  return `${groups.slice(0, 4).map(group => parseInt(group, 16).toString(16)).join(':')}::/64`;
}

/** Why a request was refused, or null when it is not one to record. */
function kindOf({ path, status, presented, passwordAccepted }) {
  if (status < 400 || ORDINARY.test(path)) return null;
  if (passwordAccepted) return 'passwordOk';
  if (status === 429) return 'limited';
  if ((status === 401 || status === 403) && SIGN_IN.test(path)) return 'signIn';
  if (status === 401) return presented ? 'credential' : 'read';
  if (status === 404 || status === 405) return 'missing';
  return 'other';
}

function parsed(json, fallback) {
  try { return JSON.parse(json) ?? fallback; } catch { return fallback; }
}

function splitKey(key) {
  const [, method, path, status] = /^(\S+) (.*) (\d+)$/.exec(key) || [null, '', key, '0'];
  return { method, path, status: Number(status) };
}

function createHubAccess({ now = Date.now, fingerprint = value => value } = {}) {
  let db = null;
  let lastDbPath = null;
  let timer = null;
  const open = new Map();   // address -> visit
  const known = new Map();  // address -> when it was last signed in, and last written
  let notRecorded = 0;
  let newRows = 0;
  // Behind a proxy this Hub was not told to trust, every visitor has the
  // proxy's address.
  let behindUnknownProxy = false;

  function initDb(dbPath) {
    lastDbPath = dbPath;
    db = new Database(dbPath);
    applyWalPragmas(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS hub_access_visits (
        id          INTEGER PRIMARY KEY,
        address     TEXT    NOT NULL,
        startedAt   INTEGER NOT NULL,
        lastAt      INTEGER NOT NULL,
        counts      TEXT    NOT NULL,
        paths       TEXT    NOT NULL,
        clients     TEXT    NOT NULL,
        knownBefore INTEGER NOT NULL,
        signedInAt  INTEGER,
        aims        TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_hub_access_visits_last ON hub_access_visits(lastAt);
      CREATE TABLE IF NOT EXISTS hub_access_known (
        addressHash TEXT PRIMARY KEY,
        lastAt      INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS hub_access_waiting (
        address    TEXT PRIMARY KEY,
        passwordAt INTEGER NOT NULL,
        toldAt     INTEGER
      ) WITHOUT ROWID;
    `);
    // Added later. Visits recorded before it hold null: what they were looking
    // for is known only from the addresses kept.
    if (!db.pragma('table_info(hub_access_visits)').some(column => column.name === 'aims')) {
      db.exec('ALTER TABLE hub_access_visits ADD COLUMN aims TEXT');
    }
    prune();
    timer = setInterval(flush, FLUSH_MS);
    timer.unref();
  }

  function closeDb() {
    clearInterval(timer);
    timer = null;
    if (!db) return;
    flush();
    open.clear();
    known.clear();
    try { db.close(); } catch {}
    db = null;
  }

  function reopen() {
    closeDb();
    initDb(lastDbPath);
  }

  function knownSince(address, at) {
    const held = known.get(address);
    if (held) return at - held.lastAt < KNOWN_FOR_MS;
    const row = db.prepare('SELECT lastAt FROM hub_access_known WHERE addressHash = ?').get(fingerprint(address));
    return Boolean(row) && at - row.lastAt < KNOWN_FOR_MS;
  }

  function signedIn(address) {
    if (!db || !address) return;
    const at = now();
    const visit = open.get(address);
    if (visit && !visit.signedInAt) {
      visit.signedInAt = at;
      visit.dirty = true;
    }
    const held = known.get(address);
    if (held && at - held.writtenAt < KNOWN_WRITE_MS) {
      held.lastAt = at;
      return;
    }
    if (known.size >= MAX_KNOWN) known.clear();
    known.set(address, { lastAt: at, writtenAt: at });
    const write = db.prepare(`
      INSERT INTO hub_access_known (addressHash, lastAt) VALUES (?, ?)
      ON CONFLICT (addressHash) DO UPDATE SET lastAt = excluded.lastAt
    `);
    for (const place of new Set([address, placeOf(address)])) write.run(fingerprint(place), at);
  }

  /** Whether anyone was signed in from this place in the last 30 days. */
  function knownPlace(address) {
    if (!db) return false;
    return Boolean(db.prepare('SELECT 1 FROM hub_access_known WHERE addressHash IN (?, ?) AND lastAt > ?')
      .get(fingerprint(address), fingerprint(placeOf(address)), now() - KNOWN_FOR_MS));
  }

  function anyKnownPlace() {
    return Boolean(db?.prepare('SELECT 1 FROM hub_access_known LIMIT 1').get());
  }

  // Addresses that gave the right password and have not finished signing in
  // (sign-in-watch.js). In the database, so a restart does not forget them.
  // Only a right password adds a row, so a stranger cannot fill this table.
  const waiting = {
    add(address) {
      if (!db) return;
      db.prepare('DELETE FROM hub_access_waiting WHERE toldAt <= ?').run(now() - DAY);
      db.prepare('INSERT INTO hub_access_waiting (address, passwordAt) VALUES (?, ?) ON CONFLICT (address) DO NOTHING').run(address, now());
    },
    clear(address) {
      db?.prepare('DELETE FROM hub_access_waiting WHERE address = ?').run(address);
    },
    /** Takes the ones waiting since `before`; each is handed out once. */
    takeDue(before) {
      if (!db) return [];
      return db.prepare(`
        UPDATE hub_access_waiting SET toldAt = ? WHERE toldAt IS NULL AND passwordAt <= ? RETURNING address, passwordAt
      `).all(now(), before);
    },
  };

  function refused(address, { kind, method, path, status, client }) {
    if (!db || !address) return;
    const at = now();
    let visit = open.get(address);
    if (visit && at - visit.lastAt >= VISIT_GAP_MS) {
      flush();
      open.delete(address);
      visit = null;
    }
    if (!visit) {
      if (open.size >= MAX_OPEN_VISITS) {
        notRecorded += 1;
        return;
      }
      visit = {
        id: null, startedAt: at, counts: {}, aims: {}, paths: new Map(), clients: [],
        knownBefore: knownSince(address, at), signedInAt: null,
      };
      open.set(address, visit);
    }
    visit.lastAt = at;
    visit.dirty = true;
    visit.counts[kind] = (visit.counts[kind] || 0) + 1;
    const kept = path.slice(0, 200);
    const key = `${method} ${kept} ${status}`;
    const aim = aimOf(kept, status);
    // Counted here, not from the addresses kept: those are only the first ones.
    if (aim) visit.aims[aim] = (visit.aims[aim] || 0) + 1;
    const room = vulnerabilityOf(kept, aim) ? MAX_PATHS + MAX_NAMED_PATHS : MAX_PATHS;
    if (visit.paths.has(key) || visit.paths.size < room) visit.paths.set(key, (visit.paths.get(key) || 0) + 1);
    if (client && visit.clients.length < MAX_CLIENTS && !visit.clients.includes(client)) visit.clients.push(client);
  }

  function flush() {
    if (!db) return;
    const at = now();
    try {
      db.transaction(() => {
        for (const [address, visit] of open) {
          if (!visit.dirty) continue;
          const row = {
            id: visit.id, address, startedAt: visit.startedAt, lastAt: visit.lastAt,
            counts: JSON.stringify(visit.counts), paths: JSON.stringify([...visit.paths]),
            clients: JSON.stringify(visit.clients), knownBefore: visit.knownBefore ? 1 : 0, signedInAt: visit.signedInAt,
            aims: JSON.stringify(visit.aims),
          };
          const { lastInsertRowid } = db.prepare(`
            INSERT INTO hub_access_visits (id, address, startedAt, lastAt, counts, paths, clients, knownBefore, signedInAt, aims)
            VALUES (@id, @address, @startedAt, @lastAt, @counts, @paths, @clients, @knownBefore, @signedInAt, @aims)
            ON CONFLICT (id) DO UPDATE SET lastAt = excluded.lastAt, counts = excluded.counts,
              paths = excluded.paths, clients = excluded.clients, signedInAt = excluded.signedInAt, aims = excluded.aims
          `).run(row);
          if (visit.id === null) {
            visit.id = Number(lastInsertRowid);
            newRows += 1;
          }
          visit.dirty = false;
        }
      })();
      if (newRows >= PRUNE_EVERY_ROWS) prune();
    } catch (error) {
      logger.warn('[hub-access] could not write the visits:', error.message);
      return;
    }
    for (const [address, visit] of open) {
      if (at - visit.lastAt >= VISIT_GAP_MS) open.delete(address);
    }
  }

  function prune() {
    if (!db) return;
    newRows = 0;
    const at = now();
    db.prepare('DELETE FROM hub_access_visits WHERE lastAt < ?').run(at - RETENTION_DAYS * DAY);
    db.prepare(`
      DELETE FROM hub_access_visits WHERE id <= (SELECT id FROM hub_access_visits ORDER BY id DESC LIMIT 1 OFFSET ?)
    `).run(MAX_ROWS);
    db.prepare('DELETE FROM hub_access_known WHERE lastAt < ?').run(at - KNOWN_FOR_MS);
  }

  function middleware(req, res, next) {
    res.on('finish', () => {
      try {
        const address = plainAddress(req.ip || req.socket?.remoteAddress);
        // `actor` is set once a credential was accepted (auth-middleware.js).
        if (req.actor) return signedIn(address);
        const kind = kindOf({
          path: safeRequestPath(req), status: res.statusCode,
          presented: Boolean(req.get('X-Admin-Token') || req.get('Authorization')),
          passwordAccepted: res.locals.passwordAccepted === true,
        });
        if (!kind) return undefined;
        if (req.get('X-Forwarded-For') && isPrivateHop(address)
          && plainAddress(req.socket?.remoteAddress) === address) behindUnknownProxy = true;
        return refused(address, {
          kind, status: res.statusCode, path: safeRequestPath(req),
          method: String(req.method).slice(0, 16),
          client: String(req.get('User-Agent') || '').replace(/[^\x20-\x7e]/g, '?').slice(0, 200),
        });
      } catch (error) {
        logger.warn('[hub-access] could not record a request:', error.message);
        return undefined;
      }
    });
    next();
  }

  /**
   * The visitors of a period, one entry per address, latest first. A visit
   * that only passed through the two sign-in steps and got in is not one.
   */
  function list({ from, to }) {
    flush();
    const rows = db.prepare(`
      SELECT * FROM hub_access_visits WHERE lastAt >= ? AND startedAt <= ? ORDER BY lastAt DESC LIMIT ?
    `).all(from, to, READ_ROWS);
    const byAddress = new Map();
    for (const row of rows) {
      const counts = parsed(row.counts, {});
      if (row.signedInAt && Object.keys(counts).every(kind => kind === 'passwordOk')) continue;
      let visitor = byAddress.get(row.address);
      if (!visitor) {
        visitor = {
          address: row.address, visits: 0, firstAt: row.startedAt, lastAt: row.lastAt, requests: 0,
          counts: {}, paths: new Map(), clients: [], knownBefore: false, signedInAt: null,
          aims: new Map(), aimsPartial: false,
        };
        byAddress.set(row.address, visitor);
      }
      visitor.visits += 1;
      visitor.firstAt = Math.min(visitor.firstAt, row.startedAt);
      for (const kind of KINDS) {
        // Right password, then the code: how signing in goes.
        if (!counts[kind] || (kind === 'passwordOk' && row.signedInAt)) continue;
        visitor.counts[kind] = (visitor.counts[kind] || 0) + counts[kind];
        visitor.requests += counts[kind];
      }
      const paths = parsed(row.paths, []);
      for (const [key, count] of paths) visitor.paths.set(key, (visitor.paths.get(key) || 0) + count);
      let aims = parsed(row.aims, null);
      if (!aims) {
        aims = {};
        for (const [key, count] of paths) {
          const { path, status } = splitKey(key);
          const aim = aimOf(path, status);
          if (aim) aims[aim] = (aims[aim] || 0) + count;
        }
        const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
        if (paths.reduce((sum, [, count]) => sum + count, 0) < total) visitor.aimsPartial = true;
      }
      for (const aim of AIMS) if (aims[aim]) visitor.aims.set(aim, (visitor.aims.get(aim) || 0) + aims[aim]);
      for (const client of parsed(row.clients, [])) {
        if (visitor.clients.length < MAX_CLIENTS && !visitor.clients.includes(client)) visitor.clients.push(client);
      }
      // Rows come latest first, so this ends as it was at the first visit: an
      // address that got in after guessing must not look like an old friend.
      visitor.knownBefore = Boolean(row.knownBefore);
      if (row.signedInAt) visitor.signedInAt = row.signedInAt;
    }
    const all = [...byAddress.values()].map(visitor => ({
      ...visitor, kind: KINDS.find(kind => visitor.counts[kind]) || 'other',
    }));
    const strangers = all.filter(visitor => !visitor.knownBefore);
    const summary = Object.fromEntries(KINDS.map(kind => [kind, strangers.filter(visitor => visitor.kind === kind).length]));
    return {
      total: strangers.length, known: all.length - strangers.length,
      requests: strangers.reduce((sum, visitor) => sum + visitor.requests, 0),
      summary, cut: rows.length === READ_ROWS, notRecorded, behindUnknownProxy, retentionDays: RETENTION_DAYS,
      // Strangers first, so that a busy device of one's own cannot push them out.
      visitors: [...strangers, ...all.filter(visitor => visitor.knownBefore)].slice(0, MAX_VISITORS).map(({ paths, aims, ...visitor }) => {
        const tried = [...paths].sort((a, b) => b[1] - a[1]).map(([key, count]) => {
          const { method, path, status } = splitKey(key);
          const aim = aimOf(path, status);
          const vulnerability = vulnerabilityOf(path, aim);
          return { method, path, status, count, aim, product: vulnerability?.product || null, vulnerability };
        });
        const products = new Map();
        for (const { vulnerability, count } of tried) {
          if (!vulnerability) continue;
          const known = products.get(vulnerability.product);
          if (!known) products.set(vulnerability.product, { ...vulnerability, count });
          else {
            known.count += count;
            // An attack says more than a look at the front page.
            if (known.entrance && !vulnerability.entrance) Object.assign(known, { cves: vulnerability.cves, entrance: false });
            else if (known.entrance === vulnerability.entrance) known.cves = [...new Set([...known.cves, ...vulnerability.cves])];
          }
        }
        // Those known for a vulnerability first, or they would drop off the end.
        const listed = tried.sort((a, b) => Boolean(b.vulnerability) - Boolean(a.vulnerability)).slice(0, MAX_PATHS).map(({ vulnerability: _shown, ...path }) => path);
        return { ...visitor, vulnerabilities: [...products.values()], aims: [...aims].map(([id, count]) => ({ id, count })).sort((a, b) => b.count - a.count), paths: listed, otherRequests: visitor.requests - listed.reduce((sum, path) => sum + path.count, 0) };
      }),
    };
  }

  return {
    initDb, closeDb, reopen, middleware, list, flush, prune, signedIn, refused,
    knownPlace, anyKnownPlace, waiting, isBehindUnknownProxy: () => behindUnknownProxy,
  };
}

module.exports = { createHubAccess, kindOf, plainAddress, placeOf, KINDS, VISIT_GAP_MS, RETENTION_DAYS, MAX_PATHS, MAX_NAMED_PATHS, MAX_OPEN_VISITS, MAX_ROWS };
