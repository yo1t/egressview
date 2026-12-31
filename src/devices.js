// Device inventory: aggregates IP/MAC/name/vendor data from all sources into a single table.
// Sources: connection history (NAT/INSPECT), DHCP events, ARP/NDP, mDNS, investigation results.
'use strict';

const Database = require('better-sqlite3');
const path     = require('path');
const crypto   = require('crypto');
const { applyWalPragmas } = require('./sqlite-wal');

const DB_PATH = path.join(__dirname, '..', '.egressview.db');

// Merge candidate thresholds
const CANDIDATE_SCORE = 0.4;  // save for manual review
// AUTO_MERGE_SCORE = 0.8 — reserved, not enabled (too risky without user confirmation)

// Minimum interval between observations for the same (deviceId, source).
// Prevents count explosion when a source emits conflicting data on consecutive polls.
// Set to 0 in tests to allow back-to-back observations.
let OBS_MIN_INTERVAL_MS = 2 * 60 * 1000; // 2 minutes

let db        = null;
let _dbPath   = DB_PATH;
let stmtUpsert            = null;
let stmtSelectAll         = null;
let stmtSelectIp          = null;
let stmtSelectMac         = null;
let stmtSelectDeviceId    = null;
let stmtLastObservation   = null;
let stmtInsertObservation = null;
let stmtByMdns            = null;
let stmtByDns             = null;
let stmtUpsertCandidate   = null;
let observeManyTxn        = null;

// ─── isStableMac ──────────────────────────────────────────────────────────────

// Moved to src/mac.js: what a MAC can tell you is a property of the address,
// not of this store, and the OUI lookup needs the same answer.
const { isStableMac } = require('./mac');
const { isPrivateIpLiteral } = require('./offline-mode');

// ─── Choosing between candidates that claim the same IP ───────────────────────

/** Case-insensitive MAC comparison; a missing value never matches. */
function _sameMac(a, b) {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

/**
 * Pick the one observation to keep when a single poll reports several for one IP.
 *
 * A source can legitimately see two MACs on one address -- a device using MAC
 * randomisation alongside its hardware address, or a stale entry beside the
 * live one. Something has to choose, and the choice used to be made on data
 * that moves: strongest RSSI, or simply the last record in the list. Measured
 * on one Hub 2026-09-19: two independent sources each reported two MACs for the
 * same IP in almost exactly equal numbers (1285/1284 and 1141/1134), because
 * whichever way the tie fell flipped on every poll. The device's vendor and
 * name then alternated once a minute, and each flip wrote another observation
 * row. The deduplication added to stop the flapping was producing it.
 *
 * So prefer the MAC this IP is already recorded with. A device keeps its
 * identity as long as that identity is still being reported; only when it stops
 * appearing does the fallback get to choose a new one.
 *
 * @param {string}   ip
 * @param {Array}    candidates   every observation this poll has for the IP
 * @param {Function} macOf        candidate -> MAC string or null
 * @param {Function} pickBetween  reducer used only when stickiness cannot decide
 */
function chooseForIp(ip, candidates, macOf, pickBetween) {
  if (!candidates?.length) return null;
  if (candidates.length === 1) return candidates[0];
  const recorded = getByIp(ip)?.mac || null;
  if (recorded) {
    const sticky = candidates.find(candidate => _sameMac(macOf(candidate), recorded));
    if (sticky) return sticky;
  }
  return candidates.reduce(pickBetween);
}

// ─── Merge redirect conflict detection ────────────────────────────────────────

/**
 * True when two MACs are both globally unique and name different hardware.
 * A null/privacy MAC on either side is not evidence of a conflict, so it
 * returns false and the caller keeps its previous behaviour.
 */
function _isConflictingHardware(macA, macB) {
  if (!isStableMac(macA) || !isStableMac(macB)) return false;
  return macA.toLowerCase() !== macB.toLowerCase();
}

// Observations dropped because a merged-away device is still live and is
// different hardware from the device that absorbed it. Key: "dropId>keepId".
const discardedRedirects = new Map();

function _countDiscardedRedirect(dropId, keepId) {
  const key = `${dropId}>${keepId}`;
  discardedRedirects.set(key, (discardedRedirects.get(key) || 0) + 1);
}

/**
 * Merge pairs whose observations are being discarded, most frequent first.
 * A non-empty result means those devices were merged by mistake and should be
 * restored from the archived list.
 *
 * @returns {Array<{ dropId: string, keepId: string, discarded: number }>}
 */
function getDiscardedRedirects() {
  return [...discardedRedirects.entries()]
    .map(([key, discarded]) => {
      const [dropId, keepId] = key.split('>');
      return { dropId, keepId, discarded };
    })
    .sort((a, b) => b.discarded - a.discarded);
}

// ─── Init ─────────────────────────────────────────────────────────────────────

function initDb(dbPath) {
  // The hysteresis below is a debounce over a particular database. Opening a
  // different one -- a test, or a restore from backup -- starts a new world,
  // and carrying counters across would hold an identity steady on evidence
  // that no longer exists.
  pendingMacSwitch.clear();
  heldMacSwitches.clear();
  _dbPath = dbPath || DB_PATH;
  db = new Database(_dbPath);
  applyWalPragmas(db);
  db.pragma('busy_timeout = 5000');

  // ── Core devices table ───────────────────────────────────────────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS devices (
      ip          TEXT PRIMARY KEY,
      mac         TEXT,
      vendor      TEXT,
      dnsName     TEXT,
      mdnsName    TEXT,
      netbiosName TEXT,
      ipv6Addr    TEXT,
      firstSeen   INTEGER NOT NULL,
      lastSeen    INTEGER NOT NULL,
      sources     TEXT NOT NULL DEFAULT '',
      noteKey     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_devices_mac      ON devices(mac);
    CREATE INDEX IF NOT EXISTS idx_devices_lastSeen ON devices(lastSeen);
  `);

  // Step 1a: deviceId column migration + backfill ────────────────────────────
  const cols = db.prepare('PRAGMA table_info(devices)').all().map(c => c.name);
  if (!cols.includes('deviceId')) {
    db.exec('ALTER TABLE devices ADD COLUMN deviceId TEXT');
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_deviceId ON devices(deviceId)');

  // P1-8: soft-delete columns ─────────────────────────────────────────────────
  // archivedAt: set on merge/manual archive; archivedAt IS NULL = active device
  // mergedInto: deviceId of the surviving device after a merge
  if (!cols.includes('archivedAt')) {
    db.exec('ALTER TABLE devices ADD COLUMN archivedAt INTEGER DEFAULT NULL');
  }
  if (!cols.includes('mergedInto')) {
    db.exec('ALTER TABLE devices ADD COLUMN mergedInto TEXT DEFAULT NULL');
  }

  const _backfill = db.transaction(() => {
    const rows = db.prepare('SELECT ip FROM devices WHERE deviceId IS NULL').all();
    const fill = db.prepare('UPDATE devices SET deviceId = ? WHERE ip = ?');
    for (const row of rows) fill.run(crypto.randomUUID(), row.ip);
  });
  _backfill();

  // Step 2: device_observations table ─────────────────────────────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_observations (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      deviceId    TEXT    NOT NULL,
      observedAt  INTEGER NOT NULL,
      source      TEXT    NOT NULL,
      ip          TEXT,
      mac         TEXT,
      ipv6        TEXT,
      hostname    TEXT,
      mdnsName    TEXT,
      netbiosName TEXT,
      asusName    TEXT,
      vendor      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_obs_deviceId
      ON device_observations(deviceId, observedAt DESC);
    CREATE INDEX IF NOT EXISTS idx_obs_source
      ON device_observations(source, observedAt DESC);
    -- The write-on-change check asks for one row: the latest observation of
    -- this device from this source. With only the two indexes above, SQLite
    -- chose the source one and walked every observation of that source,
    -- newest first, until it found the device -- which on a table that has
    -- grown to millions of rows is most of the table.
    --
    -- Measured on one Hub 2026-09-19, 3,666,245 observations across 432
    -- devices: 148-183 ms per lookup, against 0-2 ms when the deviceId index
    -- was forced. A poll asks this for every device it saw, so the router
    -- poll spent about three seconds of synchronous CPU here, and every
    -- request behind it waited -- a static file took 5.7 s in the same window.
    CREATE INDEX IF NOT EXISTS idx_obs_device_source
      ON device_observations(deviceId, source, observedAt DESC);
  `);

  // Step 6: device_merge_candidates table ──────────────────────────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_merge_candidates (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      deviceIdA  TEXT    NOT NULL,
      deviceIdB  TEXT    NOT NULL,
      score      REAL    NOT NULL,
      reasons    TEXT    NOT NULL DEFAULT '[]',
      status     TEXT    NOT NULL DEFAULT 'pending',
      createdAt  INTEGER NOT NULL,
      resolvedAt INTEGER,
      UNIQUE(deviceIdA, deviceIdB)
    );
    CREATE INDEX IF NOT EXISTS idx_merge_status
      ON device_merge_candidates(status, createdAt DESC);
  `);

  // The address each Agent's computer was on, as the device list matched it
  // (P3-199). Kept past the Agent's own 7-day records, so a move found later
  // can still name the row the computer left behind.
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_device_addresses (
      agentId TEXT NOT NULL,
      ip      TEXT NOT NULL,
      firstAt INTEGER NOT NULL,
      lastAt  INTEGER NOT NULL,
      PRIMARY KEY (agentId, ip)
    );
  `);

  // ── Prepared statements ──────────────────────────────────────────────────────

  stmtUpsert = db.prepare(`
    INSERT INTO devices
      (ip, mac, vendor, dnsName, mdnsName, netbiosName, ipv6Addr,
       firstSeen, lastSeen, sources, noteKey, deviceId)
    VALUES
      (@ip, @mac, @vendor, @dnsName, @mdnsName, @netbiosName, @ipv6Addr,
       @firstSeen, @lastSeen, @sources, @noteKey, @deviceId)
    ON CONFLICT(ip) DO UPDATE SET
      -- An address handed to other hardware does not keep the name, maker or
      -- IPv6 address of whatever held it before. An unknown MAC on either side
      -- compares as NULL and keeps what is recorded.
      vendor      = CASE WHEN lower(@mac) <> lower(mac) THEN @vendor ELSE COALESCE(@vendor, vendor) END,
      dnsName     = CASE WHEN lower(@mac) <> lower(mac) THEN @dnsName ELSE COALESCE(@dnsName, dnsName) END,
      mdnsName    = CASE WHEN lower(@mac) <> lower(mac) THEN @mdnsName ELSE COALESCE(@mdnsName, mdnsName) END,
      netbiosName = CASE WHEN lower(@mac) <> lower(mac) THEN @netbiosName ELSE COALESCE(@netbiosName, netbiosName) END,
      ipv6Addr    = CASE WHEN lower(@mac) <> lower(mac) THEN @ipv6Addr ELSE COALESCE(@ipv6Addr, ipv6Addr) END,
      mac         = COALESCE(@mac,         mac),
      firstSeen   = MIN(firstSeen, @firstSeen),
      lastSeen    = MAX(lastSeen,  @lastSeen),
      sources     = CASE
        WHEN instr(sources, @newSource) > 0 THEN sources
        WHEN sources = ''                   THEN @newSource
        ELSE sources || ',' || @newSource
      END,
      noteKey     = COALESCE(@noteKey,     noteKey),
      deviceId    = COALESCE(deviceId,     excluded.deviceId),
      archivedAt  = devices.archivedAt    -- NEVER overwrite: preserve archived/merged status
    RETURNING deviceId
  `);

  stmtSelectAll      = db.prepare('SELECT * FROM devices WHERE archivedAt IS NULL ORDER BY lastSeen DESC');
  stmtSelectIp       = db.prepare('SELECT * FROM devices WHERE ip = ?');           // includes archived (needed for merge detection)
  stmtSelectMac      = db.prepare('SELECT * FROM devices WHERE mac = ? AND archivedAt IS NULL');
  stmtSelectDeviceId = db.prepare('SELECT * FROM devices WHERE deviceId = ?');     // includes archived (needed for approveMerge)

  stmtLastObservation = db.prepare(`
    SELECT observedAt, ip, mac, ipv6, hostname, mdnsName, netbiosName, asusName, vendor
    FROM   device_observations
    WHERE  deviceId = ? AND source = ?
    ORDER  BY observedAt DESC
    LIMIT  1
  `);

  // Keep the newest @maxPerPair rows of each (deviceId, source), drop the rest.
  stmtPruneByCount = db.prepare(`
    DELETE FROM device_observations
    WHERE id IN (
      SELECT id FROM (
        SELECT id, ROW_NUMBER() OVER (
          PARTITION BY deviceId, source ORDER BY observedAt DESC, id DESC
        ) AS rank
        FROM device_observations
      )
      WHERE rank > @maxPerPair
      LIMIT @batchSize
    )
  `);

  // Drop what is older than the cutoff, except each pair's newest row -- that
  // one is the baseline the write-on-change check reads.
  stmtPruneByAge = db.prepare(`
    DELETE FROM device_observations
    WHERE id IN (
      SELECT id FROM (
        SELECT id, observedAt, ROW_NUMBER() OVER (
          PARTITION BY deviceId, source ORDER BY observedAt DESC, id DESC
        ) AS rank
        FROM device_observations
      )
      WHERE rank > 1 AND observedAt < @cutoff
      LIMIT @batchSize
    )
  `);

  stmtInsertObservation = db.prepare(`
    INSERT INTO device_observations
      (deviceId, observedAt, source, ip, mac, ipv6, hostname, mdnsName, netbiosName, asusName, vendor)
    VALUES
      (@deviceId, @observedAt, @source,
       @ip, @mac, @ipv6, @hostname, @mdnsName, @netbiosName, @asusName, @vendor)
  `);

  stmtByMdns = db.prepare(
    'SELECT * FROM devices WHERE mdnsName = ? AND deviceId != ? AND archivedAt IS NULL COLLATE NOCASE'
  );
  stmtByDns = db.prepare(
    'SELECT * FROM devices WHERE dnsName  = ? AND deviceId != ? AND archivedAt IS NULL COLLATE NOCASE'
  );
  stmtUpsertCandidate = db.prepare(`
    INSERT INTO device_merge_candidates
      (deviceIdA, deviceIdB, score, reasons, status, createdAt)
    VALUES (?, ?, ?, ?, 'pending', ?)
    ON CONFLICT(deviceIdA, deviceIdB) DO UPDATE SET
      score   = MAX(score,   excluded.score),
      reasons = excluded.reasons
    WHERE status = 'pending'
  `);
  observeManyTxn = db.transaction(rows => rows.map(observeDevice));
}

// ─── Upsert ───────────────────────────────────────────────────────────────────

/**
 * Upsert a device into the summary devices table.
 * Returns the canonical deviceId for this device.
 */
// ─── MAC hysteresis ───────────────────────────────────────────────────────────

// How many consecutive polls must agree before a device is allowed to change
// which hardware it is. The routers poll about every two minutes, so three
// agreeing reports is roughly six minutes of the new MAC being the only answer.
const MAC_SWITCH_CONFIRMATIONS = 3;
// A debounce, not a record: it is rebuilt from the next few polls after a
// restart, and it must not grow without bound on a large network.
const MAC_SWITCH_PENDING_LIMIT = 500;

// ip -> { mac, count }: how many polls in a row have reported this new MAC.
const pendingMacSwitch = new Map();
// Switches held back, so the flapping is visible rather than merely absent.
// Key: "ip recorded>proposed".
const heldMacSwitches = new Map();

function _rememberPendingMac(ip, mac) {
  const current = pendingMacSwitch.get(ip);
  const next = current && _sameMac(current.mac, mac)
    ? { mac, count: current.count + 1 }
    : { mac, count: 1 };
  pendingMacSwitch.set(ip, next);
  if (pendingMacSwitch.size > MAC_SWITCH_PENDING_LIMIT) {
    const oldest = pendingMacSwitch.keys().next().value;
    if (oldest !== ip) pendingMacSwitch.delete(oldest);
  }
  return next.count;
}

function _countHeldMacSwitch(ip, recorded, proposed) {
  const key = `${ip} ${recorded}>${proposed}`;
  heldMacSwitches.set(key, (heldMacSwitches.get(key) || 0) + 1);
}

/**
 * Which IPs keep being reported as two different machines, most often first.
 *
 * An empty answer means the network settled. A large one means the hysteresis
 * is holding something back every poll, which is a fact about the network the
 * operator should be able to see rather than a problem quietly absorbed here.
 */
function getHeldMacSwitches() {
  return [...heldMacSwitches.entries()]
    .map(([key, count]) => {
      const [ip, pair] = key.split(' ');
      const [recorded, proposed] = pair.split('>');
      return { ip, recorded, proposed, count };
    })
    .sort((a, b) => b.count - a.count);
}

/**
 * The MAC to record for this IP, which is not always the one just reported.
 *
 * A device does not change which hardware it is between one poll and the next.
 * When an IP that already has a globally unique MAC is reported with a
 * different globally unique MAC, one of the two reports is wrong, and taking
 * the newer one on sight is what made two IPs on the production Hub alternate
 * between two identities every two minutes -- the operator saw the vendor and
 * name change under them, every flip wrote another observation row, and the
 * merge logic absorbed live hardware into the wrong device eleven times.
 *
 * So the change has to be argued for: the same new MAC, in three polls in a
 * row, before the identity moves. A genuine re-assignment still lands, about
 * six minutes later. Flapping never does.
 *
 * The observation written further down is left alone on purpose. What the
 * router said is evidence, and holding an identity steady is not a licence to
 * record something the router did not report.
 */
function _macForRecord(ip, recordedMac, reportedMac) {
  if (!ip || !isStableMac(reportedMac)) return reportedMac;
  if (!isStableMac(recordedMac) || _sameMac(recordedMac, reportedMac)) {
    pendingMacSwitch.delete(ip);
    return reportedMac;
  }
  const agreed = _rememberPendingMac(ip, reportedMac);
  if (agreed >= MAC_SWITCH_CONFIRMATIONS) {
    pendingMacSwitch.delete(ip);
    return reportedMac;
  }
  _countHeldMacSwitch(ip, recordedMac, reportedMac);
  return recordedMac;
}

function upsert(d) {
  if (!db) return null;
  const now = Date.now();
  const row = stmtUpsert.get({
    ip:          d.ip,
    mac:         d.mac         || null,
    vendor:      d.vendor      || null,
    dnsName:     d.dnsName     || null,
    mdnsName:    d.mdnsName    || null,
    netbiosName: d.netbiosName || null,
    ipv6Addr:    d.ipv6Addr    || null,
    firstSeen:   d.firstSeen   ?? now,
    lastSeen:    d.lastSeen    ?? now,
    sources:     d.source      || '',
    newSource:   d.source      || '',
    noteKey:     d.noteKey     || null,
    deviceId:    d.deviceId    || crypto.randomUUID(),
  });
  return row?.deviceId || null;
}

// ─── observeDevice ────────────────────────────────────────────────────────────

/**
 * Higher-level device tracking. In addition to upsert():
 *   1. stable-MAC auto-linking: if IP is new but MAC is globally unique and matches
 *      exactly one known device, reuse its deviceId and migrate the row's IP.
 *   2. write-on-change: writes device_observations only when attributes change.
 *   3. merge candidate detection: when a name-bearing device changes, checks for
 *      other devices with matching mdnsName/dnsName and saves merge candidates.
 *
 * @returns {string|null} deviceId
 */
// ─── What counts as a device's address ────────────────────────────────────────

// A device list should contain devices.
//
// Agents report every address their machine holds, and the Hub turned each one
// into a row: measured on the production Hub 2026-09-20, 305 of 427 rows (72%)
// were not devices. They were one machine's other addresses -- rotating IPv6
// temporary addresses, per-interface link-local addresses including AirDrop's
// `%awdl0`, virtual-machine bridges, loopback, broadcast and the unspecified
// address. The IPv6 ones rotate every few days, so the list grew for ever.
//
// IPv6 is not excluded because it does not matter. It is excluded because a
// device's IPv6 addresses are an attribute of the device here -- the `ipv6Addr`
// column, filled from the neighbour cache -- and a device that owns eight
// temporary addresses is one device, not eight.
const NOT_A_DEVICE = [
  { re: /^0\.0\.0\.0$/,                        why: 'unspecified' },
  { re: /^127\./,                              why: 'loopback' },
  { re: /^169\.254\./,                         why: 'link-local' },
  { re: /^22[4-9]\.|^23\d\./,                  why: 'multicast' },
  { re: /^255\.255\.255\.255$/,                why: 'broadcast' },
  // 100.64/10, carrier-grade NAT. Tailscale hands these out; they name a peer
  // on an overlay, not a machine on this network.
  { re: /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, why: 'carrier-grade NAT' },
];

/**
 * True when an address can name a device on the network being watched.
 *
 * Deliberately permissive about which IPv4 ranges are "local": a Hub may watch
 * a network that is publicly addressed, and refusing anything outside RFC1918
 * would make it blind there. What is refused is what cannot be a device under
 * any addressing scheme.
 */
function isDeviceAddress(ip) {
  if (typeof ip !== 'string' || !ip) return false;
  if (ip.includes(':')) return false;                    // IPv6 is an attribute
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
  return !NOT_A_DEVICE.some(rule => rule.re.test(ip));
}

/**
 * The host side of a virtual network (.1) or a subnet broadcast (.255): what
 * an Agent's computer sends from or to besides its LAN address.
 */
function isAgentSideAddress(ip) {
  return /\.(1|255)$/.test(String(ip || ''));
}

/**
 * A flow an Agent reported the wrong way round: it names a public address as
 * the computer's own and a LAN address as the far end. On the production Hub
 * 2026-11-26 seven device rows were Microsoft and Cloudflare servers, each made
 * from one or two Windows flows whose destination was the PC's LAN address
 * and its ephemeral port (P3-199). A computer that really is on a public
 * address -- carried off the LAN -- reaches public servers, so its rows are
 * not this shape and are kept.
 */
function isReversedAgentFlow(src, dst) {
  if (!isDeviceAddress(src) || isPrivateIpLiteral(src)) return false;
  return typeof dst === 'string' && !dst.includes(':') && isPrivateIpLiteral(dst);
}

// Sources that say only an Agent saw the address. 'nat' is not a router: it
// is the tag the start-up seeding used to put on every row, Agent-only flows
// included, so on the production Hub 2026-11-23 eleven virtual-adapter and
// broadcast rows read 'agent,nat' and were kept. A router poll tags its own
// kind ('yamaha', 'cisco') and 'inspect' is the Hub's own capture.
function isAgentOnlySources(sources) {
  const tags = String(sources || '').split(',').filter(Boolean);
  return tags.includes('agent') && tags.every(tag => tag === 'agent' || tag === 'nat');
}

/**
 * Hides rows that were never devices: addresses isDeviceAddress refuses, and
 * rows an Agent alone started for its virtual adapters or a broadcast. They
 * are archived, not deleted, so any can be brought back from the list.
 * Rows these rules no longer make are made again only by a mistake, so this
 * runs at every start and normally finds nothing.
 *
 * @returns {number} rows archived
 */
function archiveNonDevices(now = Date.now()) {
  if (!db) return 0;
  const rows = db.prepare(
    'SELECT deviceId, ip, mac, sources FROM devices WHERE archivedAt IS NULL'
  ).all();
  const archive = db.prepare('UPDATE devices SET archivedAt = ? WHERE deviceId = ? AND archivedAt IS NULL');
  const flowsFrom = connectionsBySource();
  let archived = 0;
  db.transaction(() => {
    for (const row of rows) {
      const agentRow = !row.mac && isAgentOnlySources(row.sources);
      const agentOnly = agentRow && (isAgentSideAddress(row.ip) || madeOnlyFromReversedFlows(row.ip, flowsFrom));
      if (isDeviceAddress(row.ip) && !agentOnly) continue;
      archived += archive.run(now, row.deviceId).changes;
    }
  })();
  return archived;
}

const NAME_OBSERVED_AS = { dnsName: 'hostname', mdnsName: 'mdnsName', netbiosName: 'netbiosName' };

/**
 * Clears names and makers a row kept from hardware that held its address
 * before. Rows no longer inherit them, but one written by an older version
 * keeps the wrong name until something reports another. On the production Hub
 * 2026-12-20 a phone was listed under the name of a PC that was switched off.
 *
 * Only what the records prove is cleared: a name seen here beside another MAC
 * and never beside this one, the name of an Agent's computer that left before
 * this MAC arrived, and a maker on a MAC that names none. A name that is right
 * after all comes back with the next report of it. Runs at every start and
 * normally finds nothing.
 *
 * @returns {number} rows corrected
 */
function clearInheritedIdentity() {
  if (!db) return 0;
  const seen = db.prepare(`
    SELECT mac, hostname, mdnsName, netbiosName, MIN(observedAt) AS firstAt
    FROM device_observations WHERE deviceId = ? AND mac IS NOT NULL
    GROUP BY mac, hostname, mdnsName, netbiosName
  `);
  const agents = agentsByAddress();
  const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
  let corrected = 0;
  db.transaction(() => {
    for (const row of db.prepare('SELECT * FROM devices WHERE archivedAt IS NULL AND mac IS NOT NULL').all()) {
      const wrong = row.vendor && !isStableMac(row.mac) ? ['vendor'] : [];
      if (row.dnsName || row.mdnsName || row.netbiosName) {
        const reports = seen.all(row.deviceId);
        const own = reports.filter(report => _sameMac(report.mac, row.mac));
        const arrivedAt = own.length ? Math.min(...own.map(report => report.firstAt)) : null;
        for (const [column, reported] of Object.entries(NAME_OBSERVED_AS)) {
          const named = reports.filter(report => same(report[reported], row[column]));
          const otherHardware = named.length > 0 && !named.some(report => _sameMac(report.mac, row.mac));
          const agentLeft = arrivedAt != null && (agents?.(row.ip) || [])
            .some(agent => same(agent.hostName, row[column]) && agent.lastAt < arrivedAt);
          if (otherHardware || agentLeft) wrong.push(column);
        }
      }
      if (!wrong.length) continue;
      // Column names come from the constants above, never from data.
      db.prepare(`UPDATE devices SET ${wrong.map(column => `${column} = NULL`).join(', ')} WHERE deviceId = ?`)
        .run(row.deviceId);
      corrected++;
    }
  }).immediate();
  return corrected;
}

// The Agents that used an address, when this database holds the agents table
// too (the Hub's does; some tests open devices alone).
function agentsByAddress() {
  try {
    const stmt = db.prepare(`
      SELECT a.hostName, x.lastAt FROM agent_device_addresses x
      JOIN agents a ON a.agentId = x.agentId WHERE x.ip = ?
    `);
    return ip => stmt.all(ip);
  } catch {
    return null;
  }
}

// The flows recorded from an address, when this database holds the
// connections table too (the Hub's does; some tests open devices alone).
function connectionsBySource() {
  try {
    const stmt = db.prepare('SELECT dst, agentHost FROM connections WHERE src = ? LIMIT 1000');
    return ip => stmt.all(ip);
  } catch {
    return null;
  }
}

// A public row an Agent alone made, whose every recorded flow is one an Agent
// reported the wrong way round. With no flows left there is nothing to judge
// by, and the row is kept.
function madeOnlyFromReversedFlows(ip, flowsFrom) {
  if (!flowsFrom || isPrivateIpLiteral(ip)) return false;
  const flows = flowsFrom(ip);
  return flows.length > 0 && flows.every(flow => flow.agentHost && isReversedAgentFlow(ip, flow.dst));
}

// How long after an Agent last used an address its row may still have been
// seen, and still be the Agent's: a router polls every two minutes and keeps
// a session a little after it ends.
const AGENT_MOVE_GRACE_MS = 15 * 60 * 1000;
// A move older than this is not offered.
const AGENT_MOVE_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const AGENT_MOVE_SCORE = 0.6;

/**
 * Records that an Agent's computer is on `ip` now, and offers to merge the
 * row of an address it was on before (P3-199). Offered, not merged: the old
 * address may belong to another device by now, and merging would send that
 * device's sightings to this one. The old row is offered only when nothing
 * was seen at that address after the Agent left it.
 *
 * @returns {number} merge candidates saved
 */
function noteAgentAddress({ agentId, hostName = null, ip, at = Date.now() } = {}) {
  if (!db || !agentId || !isDeviceAddress(ip)) return 0;
  db.prepare(`
    INSERT INTO agent_device_addresses (agentId, ip, firstAt, lastAt) VALUES (?, ?, ?, ?)
    ON CONFLICT(agentId, ip) DO UPDATE SET lastAt = MAX(lastAt, excluded.lastAt)
  `).run(agentId, ip, at, at);
  const current = getByIp(ip);
  if (!current) return 0;
  const earlier = db.prepare(`
    SELECT ip, lastAt FROM agent_device_addresses
    WHERE agentId = ? AND ip <> ? AND lastAt >= ?
  `).all(agentId, ip, at - AGENT_MOVE_LOOKBACK_MS);
  let saved = 0;
  for (const before of earlier) {
    const old = getByIp(before.ip);
    if (!old || old.deviceId === current.deviceId) continue;
    if ((old.lastSeen || 0) > before.lastAt + AGENT_MOVE_GRACE_MS) continue;
    if (_isConflictingHardware(old.mac, current.mac)) continue;
    const [idA, idB] = current.deviceId < old.deviceId
      ? [current.deviceId, old.deviceId] : [old.deviceId, current.deviceId];
    const reason = hostName ? `sameAgent="${hostName}"` : 'sameAgent';
    stmtUpsertCandidate.run(idA, idB, AGENT_MOVE_SCORE, JSON.stringify([reason]), at);
    saved += 1;
  }
  return saved;
}

/**
 * The device an Agent's computer is now, by its host name: the row at the LAN
 * address it used last. Null when that is not known, or when two Agents share
 * the name and it could be either.
 */
function getByAgentHost(hostName) {
  if (!db || !hostName) return null;
  const rows = db.prepare(`
    SELECT x.agentId, x.ip FROM agent_device_addresses x
    JOIN agents a ON a.agentId = x.agentId AND a.revokedAt IS NULL
    WHERE a.hostName = ? ORDER BY x.lastAt DESC
  `).all(hostName);
  if (!rows.length || rows.some(row => row.agentId !== rows[0].agentId)) return null;
  return getByIp(rows[0].ip) || { ip: rows[0].ip };
}

/**
 * Correct what a device *is*, without claiming to have seen it.
 *
 * A DHCP lease is not a sighting. It says an address was assigned, and it
 * stays assigned for days after the machine is switched off. Feeding leases
 * through observeDevice() made every leased device permanently "seen just
 * now": on the production Hub a printer that had last been seen two hours
 * earlier read as zero minutes, and active / stale / archived stopped meaning
 * anything (P3-138).
 *
 * So the lease updates identity and nothing else. It does not move lastSeen,
 * and it does not create a row: a device becomes visible when something
 * actually observes it -- ARP, or its own traffic -- and until then there is
 * no evidence it is here.
 *
 * @returns {boolean} whether a row was updated
 */
function updateIdentity({ ip, mac = null, vendor = null, dnsName = null } = {}) {
  if (!db || !isDeviceAddress(ip)) return false;
  const existing = stmtSelectIp.get(ip);
  if (!existing || existing.archivedAt != null) return false;
  // Every name on the row belongs to the hardware it was reported with, and the
  // vendor is read from the MAC. A lease that gives the address to other
  // hardware brings its own or none.
  const handedOver = !!(mac && existing.mac && !_sameMac(mac, existing.mac));
  const next = {
    mac: mac || existing.mac,
    vendor: handedOver || !existing.mac ? vendor : (existing.vendor || vendor),
    dnsName: dnsName || (handedOver ? null : existing.dnsName),
  };
  if (next.mac === existing.mac && next.vendor === existing.vendor && next.dnsName === existing.dnsName) {
    return false;
  }
  const forget = handedOver ? ', mdnsName = NULL, netbiosName = NULL, ipv6Addr = NULL' : '';
  return db.prepare(
    `UPDATE devices SET mac = ?, vendor = ?, dnsName = ?${forget} WHERE deviceId = ?`
  ).run(next.mac, next.vendor, next.dnsName, existing.deviceId).changes > 0;
}

function observeDevice(d) {
  if (!db) return null;
  // The list is of devices, so an address that cannot name one does not make a
  // row. See isDeviceAddress.
  if (!isDeviceAddress(d?.ip)) return null;
  const now = Date.now();

  // ── 1. Look up by IP ──────────────────────────────────────────────────────
  let existingDevice = d.ip ? stmtSelectIp.get(d.ip) : null;

  // ── 1a. Archived IP guard / mergedInto redirect ──────────────────────────
  // If the IP row is archived (merged away), redirect the observation to the
  // surviving device (mergedInto) so its lastSeen and attributes stay current
  // even when the old IP resurfaces (e.g. DHCP re-assign).
  // Manual-archive rows (mergedInto = null) are silently dropped as before.
  if (existingDevice && existingDevice.archivedAt != null) {
    if (existingDevice.mergedInto) {
      const keepDevice = stmtSelectDeviceId.get(existingDevice.mergedInto);
      if (keepDevice && keepDevice.archivedAt == null && keepDevice.ip) {
        if (_isConflictingHardware(d.mac, keepDevice.mac)) {
          // The merged-away device is still live and is different hardware, so
          // the merge that produced this redirect was wrong. Redirecting anyway
          // makes the surviving device alternate between two identities on every
          // poll -- the user sees its vendor and name change once a minute, and
          // each flip writes another observation row. Drop it instead and count
          // it, so the bad merge is visible rather than silently corrupting.
          _countDiscardedRedirect(existingDevice.deviceId, keepDevice.deviceId);
          return null;
        }
        // Redirect: treat this observation as if it arrived for the keep device.
        existingDevice = keepDevice;
        d = { ...d, ip: keepDevice.ip };
        // fall through to normal upsert / observation logic
      } else {
        return null; // keep is itself archived or has no IP — drop
      }
    } else {
      return null; // no merge target (manual archive) — silently drop
    }
  }

  // ── 1b. An Agent's other addresses ───────────────────────────────────────
  // A flow an Agent reports names the address it left from, and a computer
  // also sends from its virtual adapters (Hyper-V, WSL, VMware, VirtualBox,
  // Docker: the host side is the .1 of its network) and to its subnet's
  // broadcast. Neither is a device, and a router sees neither, so an Agent
  // alone does not start a row for them (P3-199). An existing row is still
  // kept current.
  if (!existingDevice && d.source === 'agent' && isAgentSideAddress(d.ip)) return null;
  // Nor a row for a server named as the computer by a reversed flow.
  if (!existingDevice && d.source === 'agent' && isReversedAgentFlow(d.ip, d.peer)) return null;

  // ── 2. Stable-MAC auto-link ───────────────────────────────────────────────
  if (!existingDevice && d.mac && isStableMac(d.mac)) {
    const byMac = stmtSelectMac.all(d.mac);
    if (byMac.length === 1 && d.ip) {
      const candidate = byMac[0];
      const newIpTaken = stmtSelectIp.get(d.ip);
      if (!newIpTaken) {
        db.prepare('UPDATE devices SET ip = ?, lastSeen = ? WHERE deviceId = ?')
          .run(d.ip, now, candidate.deviceId);
        existingDevice = { ...candidate, ip: d.ip };
      }
    }
  }

  // ── 3. Upsert summary table ───────────────────────────────────────────────
  // What this IP is, not merely what the last poll called it. See
  // _macForRecord: an identity that changes every two minutes is not an
  // identity, and it was the source of eleven wrong merges on production.
  const macForRecord = _macForRecord(d.ip, existingDevice?.mac || null, d.mac || null);
  const heldBack = macForRecord !== (d.mac || null);
  const deviceId = upsert({
    ip:          d.ip,
    mac:         macForRecord   || null,
    // The vendor is derived from the MAC, so it follows it. Keeping the new
    // vendor beside the old MAC would state something neither report made.
    vendor:      (heldBack ? existingDevice?.vendor : d.vendor) || null,
    // So do the names: held back with the MAC they were reported beside.
    dnsName:     (!heldBack && d.dnsName)     || null,
    mdnsName:    (!heldBack && d.mdnsName)    || null,
    netbiosName: (!heldBack && d.netbiosName) || null,
    ipv6Addr:    (!heldBack && (d.ipv6Addr || d.ipv6)) || null,
    firstSeen:   d.firstSeen   ?? now,
    lastSeen:    d.lastSeen    ?? now,
    source:      d.source,
    noteKey:     d.noteKey     || null,
    deviceId:    existingDevice?.deviceId,
  });

  // ── 4. Write observation (write-on-change) ────────────────────────────────
  const attrs = {
    ip:          d.ip          || null,
    mac:         d.mac         || null,
    ipv6:        d.ipv6        || d.ipv6Addr || null,
    hostname:    d.dnsName     || null,
    mdnsName:    d.mdnsName    || null,
    netbiosName: d.netbiosName || null,
    asusName:    d.asusName    || null,
    vendor:      d.vendor      || null,
  };

  const changed = deviceId && _hasObservationChanged(deviceId, d.source || 'nat', attrs);
  if (changed) {
    stmtInsertObservation.run({
      deviceId,
      observedAt: now,
      source:     d.source || 'nat',
      ...attrs,
    });

    // ── 5. Merge candidate check ─────────────────────────────────────────
    // Only when name data is present — these are the scoring signals
    if (d.mdnsName || d.dnsName) {
      checkMergeCandidates(deviceId);
    }
  }

  return deviceId;
}

/**
 * Persist a poll's deduplicated device observations in one transaction.
 *
 * The write lock is taken up front. observeDevice reads before it writes, and
 * when another connection (the maintenance thread's prune) commits in between,
 * SQLite fails the write at once: busy_timeout does not apply to a transaction
 * that has already read. Taking the lock first makes it wait instead.
 */
function observeDevices(observations) {
  if (!db || !observations?.length) return [];
  return observeManyTxn.immediate(observations);
}

function _hasObservationChanged(deviceId, source, attrs) {
  const last = stmtLastObservation.get(deviceId, source);
  if (!last) return true;
  // Safety net: suppress writes within the minimum interval even if attrs differ.
  // This prevents observation explosions when a source emits conflicting data rapidly.
  // observedAt must stay in the SELECT above: without it this comparison is
  // NaN < interval, which is false, and the safety net never fires at all.
  if (OBS_MIN_INTERVAL_MS > 0 && (Date.now() - last.observedAt) < OBS_MIN_INTERVAL_MS) return false;
  const keys = ['ip', 'mac', 'ipv6', 'hostname', 'mdnsName', 'netbiosName', 'asusName', 'vendor'];
  return keys.some(k => (attrs[k] || null) !== (last[k] || null));
}

// ─── Merge scoring (step 5) ──────────────────────────────────────────────────

/**
 * Compute a similarity score between two device rows.
 * Considers soft evidence (names, vendor) — not MAC (handled by isStableMac auto-link).
 *
 * @param {object} a
 * @param {object} b
 * @returns {{ score: number, reasons: string[] }}  score is 0-1
 */
function computeMergeScore(a, b) {
  if (!a || !b || a.deviceId === b.deviceId) return { score: 0, reasons: [] };

  let score = 0;
  const reasons = [];

  // mDNS name (strong: device-announced, usually globally unique hostname like "Johns-iPhone.local")
  if (a.mdnsName && b.mdnsName &&
      a.mdnsName.toLowerCase() === b.mdnsName.toLowerCase()) {
    score += 0.5;
    reasons.push(`mdnsName="${a.mdnsName}"`);
  }

  // DNS/hostname (medium: assigned by DHCP or reverse-DNS, may not be unique)
  if (a.dnsName && b.dnsName &&
      a.dnsName.toLowerCase() === b.dnsName.toLowerCase()) {
    score += 0.3;
    reasons.push(`dnsName="${a.dnsName}"`);
  }

  // Vendor (weak: many devices share a vendor string)
  if (a.vendor && b.vendor && a.vendor === b.vendor) {
    score += 0.15;
    reasons.push(`vendor="${a.vendor}"`);
  }

  return { score: Math.min(score, 1), reasons };
}

// ─── Merge candidate detection (step 6) ──────────────────────────────────────

/**
 * After a device's name data changes, search for other devices that share the
 * same mdnsName or dnsName and save as merge candidates if score >= CANDIDATE_SCORE.
 */
function checkMergeCandidates(deviceId) {
  if (!db) return;
  const device = stmtSelectDeviceId.get(deviceId);
  if (!device) return;

  // Collect matching devices (deduplicated)
  const seen  = new Set();
  const peers = [];

  const addPeers = (rows) => {
    for (const r of rows) {
      if (!seen.has(r.deviceId)) { seen.add(r.deviceId); peers.push(r); }
    }
  };

  if (device.mdnsName) addPeers(stmtByMdns.all(device.mdnsName, deviceId));
  if (device.dnsName)  addPeers(stmtByDns.all(device.dnsName,  deviceId));

  for (const other of peers) {
    const { score, reasons } = computeMergeScore(device, other);
    if (score < CANDIDATE_SCORE) continue;

    // Canonical ordering: smaller deviceId first (prevents (A,B) vs (B,A) duplicates)
    const [idA, idB] = device.deviceId < other.deviceId
      ? [device.deviceId, other.deviceId]
      : [other.deviceId, device.deviceId];

    stmtUpsertCandidate.run(idA, idB, score, JSON.stringify(reasons), Date.now());
  }
}

/**
 * Return merge candidates, joined with both device rows for context.
 * @param {'pending'|'approved'|'rejected'|'all'} status
 */
function getMergeCandidates(status = 'pending') {
  if (!db) return [];
  const where = status === 'all' ? '' : 'WHERE c.status = ?';
  const args  = status === 'all' ? []  : [status];
  return db.prepare(`
    SELECT
      c.id, c.deviceIdA, c.deviceIdB, c.score, c.reasons, c.status,
      c.createdAt, c.resolvedAt,
      a.ip as ipA, a.mac as macA, a.vendor as vendorA,
      a.mdnsName as mdnsNameA, a.dnsName as dnsNameA,
      b.ip as ipB, b.mac as macB, b.vendor as vendorB,
      b.mdnsName as mdnsNameB, b.dnsName as dnsNameB
    FROM device_merge_candidates c
    LEFT JOIN devices a ON a.deviceId = c.deviceIdA
    LEFT JOIN devices b ON b.deviceId = c.deviceIdB
    ${where}
    ORDER BY c.score DESC, c.createdAt DESC
  `).all(...args);
}

/**
 * Approve a merge: fold dropId into keepId, reassign observations, delete dropId.
 * @returns {boolean}
 */
function approveMerge(keepId, dropId) {
  if (!db) return false;
  const keep = stmtSelectDeviceId.get(keepId);
  const drop = stmtSelectDeviceId.get(dropId);
  if (!keep || !drop) return false;

  db.transaction(() => {
    // 1. Reassign all observations from drop → keep
    db.prepare('UPDATE device_observations SET deviceId = ? WHERE deviceId = ?')
      .run(keepId, dropId);

    // 2. Fill any null fields in keep from drop
    db.prepare(`
      UPDATE devices SET
        mac         = COALESCE(mac,         ?),
        vendor      = COALESCE(vendor,      ?),
        dnsName     = COALESCE(dnsName,     ?),
        mdnsName    = COALESCE(mdnsName,    ?),
        netbiosName = COALESCE(netbiosName, ?),
        ipv6Addr    = COALESCE(ipv6Addr,    ?),
        firstSeen   = MIN(firstSeen,        ?)
      WHERE deviceId = ?
    `).run(drop.mac, drop.vendor, drop.dnsName, drop.mdnsName,
           drop.netbiosName, drop.ipv6Addr, drop.firstSeen, keepId);

    // 3. Soft-delete the dropped device (archive instead of DELETE)
    //    archivedAt IS NOT NULL → excluded from getAll / observeDevice / stmtSelectMac
    //    mergedInto  tracks which device absorbed it (for audit/future unarchive)
    db.prepare('UPDATE devices SET archivedAt = ?, mergedInto = ? WHERE deviceId = ?')
      .run(Date.now(), keepId, dropId);

    // 4. Mark all pending candidates involving either device as approved
    db.prepare(`
      UPDATE device_merge_candidates
      SET status = 'approved', resolvedAt = ?
      WHERE (deviceIdA IN (?,?) OR deviceIdB IN (?,?)) AND status = 'pending'
    `).run(Date.now(), keepId, dropId, keepId, dropId);
  })();

  return true;
}

/**
 * Reject a merge candidate by id.
 */
function rejectCandidate(candidateId) {
  if (!db) return false;
  db.prepare(`
    UPDATE device_merge_candidates SET status = 'rejected', resolvedAt = ? WHERE id = ?
  `).run(Date.now(), candidateId);
  return true;
}

// ─── Status ───────────────────────────────────────────────────────────────────

/**
 * Compute display status from lastSeen timestamp.
 * 'active'  : seen within 24 h
 * 'recent'  : seen within 7 days
 * 'stale'   : not seen for 7+ days
 */
function deviceStatus(lastSeen) {
  const age = Date.now() - (lastSeen || 0);
  if (age < 24 * 60 * 60 * 1000)      return 'active';
  if (age < 7  * 24 * 60 * 60 * 1000) return 'recent';
  return 'stale';
}

// ─── Queries ──────────────────────────────────────────────────────────────────

/**
 * Return all devices with a computed `status` field.
 * @param {{ includeArchived?: boolean }} [opts]
 */
function getAll({ includeArchived = false } = {}) {
  if (!db) return [];
  const rows = includeArchived
    ? db.prepare('SELECT * FROM devices ORDER BY lastSeen DESC').all()
    : stmtSelectAll.all();
  return rows.map(d => ({
    ...d,
    status: d.archivedAt != null ? 'archived' : deviceStatus(d.lastSeen),
  }));
}

/**
 * Manually archive a device (soft-delete without merge).
 * @returns {boolean}
 */
function archiveDevice(deviceId) {
  if (!db) return false;
  const r = db.prepare(
    'UPDATE devices SET archivedAt = ? WHERE deviceId = ? AND archivedAt IS NULL'
  ).run(Date.now(), deviceId);
  return r.changes > 0;
}

/**
 * Restore an archived device back to active tracking.
 * Clears archivedAt and mergedInto so the device becomes visible again.
 * @returns {boolean}
 */
function unarchiveDevice(deviceId) {
  if (!db) return false;
  const r = db.prepare(
    'UPDATE devices SET archivedAt = NULL, mergedInto = NULL WHERE deviceId = ?'
  ).run(deviceId);
  return r.changes > 0;
}

function getByIp(ip) {
  if (!db) return null;
  const row = stmtSelectIp.get(ip);
  return (row && row.archivedAt == null) ? row : null;
}

function getByMac(mac) {
  if (!db) return [];
  return stmtSelectMac.all(mac);
}

function getByDeviceId(deviceId) {
  if (!db) return null;
  return stmtSelectDeviceId.get(deviceId) || null;
}

// ─── Startup: stale merge-candidate batch ─────────────────────────────────

/**
 * Run checkMergeCandidates() for every non-archived stale device (lastSeen older than 7 days).
 * Called once at startup so devices that haven't been observed recently still
 * get their duplicate candidates surfaced for manual review.
 * @returns {number} number of stale devices scanned
 */
function checkStaleMergeCandidates() {
  if (!db) return 0;
  const STALE_MS = 7 * 24 * 60 * 60 * 1000;
  const cutoff = Date.now() - STALE_MS;
  const staleDevices = db.prepare(
    'SELECT deviceId FROM devices WHERE archivedAt IS NULL AND lastSeen < ?'
  ).all(cutoff);
  for (const { deviceId } of staleDevices) {
    checkMergeCandidates(deviceId);
  }
  return staleDevices.length;
}

// ─── Observation retention ────────────────────────────────────────────────────

// Nothing reads this table except the write-on-change check, which asks for one
// row: the newest observation of a device from a source. Measured on one Hub
// 2026-09-19 -- 3,671,407 rows and 586 MB with indexes, the largest table in a
// 4 GB database, five times the size of `connections`, serving a query that
// needs 780 rows. What it holds beyond that is a record of how a device's
// identity changed, which is worth keeping, but not without a ceiling.
//
// Age alone is not a ceiling: a source that reports conflicting data can write
// 720 rows a day for one device and stay inside any retention window. Capping
// each (deviceId, source) is what bounds the table -- 780 pairs at 200 rows is
// 156,000 rows however badly a source misbehaves.
const OBS_MAX_PER_PAIR = 200;
const OBS_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

// Deleting everything over the cap in one statement would block the event loop
// for far longer than anything this Hub has been stalling on: measured on one
// Hub 2026-09-19, just scanning 3,671,415 rows to find the 3,626,901 victims
// took 4,826 ms, before a single row was deleted. So the work is done in
// bounded batches under a time budget, and the caller comes back for the rest.
//
// The batch size was measured against a copy of that table rather than guessed.
// Deleting the whole backlog took 1,209 batches: at 3,000 rows a batch ran 74 ms
// at the median, 108 ms at p90 and 380 ms at worst -- in line with the periodic
// history snapshot. At 10,000 the worst batch was 806 ms, which is a stall
// someone would notice.
const OBS_PRUNE_BATCH = 3000;
const OBS_PRUNE_BUDGET_MS = 200;

let stmtPruneByCount = null;
let stmtPruneByAge   = null;

/**
 * Bound device_observations. Safe to call on a schedule.
 *
 * The newest row of every (deviceId, source) survives both rules regardless of
 * age: it is the baseline the write-on-change check compares against, and
 * deleting it would make the next observation look like a change and start the
 * writes over again.
 *
 * @returns {{ byCount: number, byAge: number }} rows deleted
 */
function pruneObservations({
  maxPerPair = OBS_MAX_PER_PAIR,
  maxAgeMs   = OBS_MAX_AGE_MS,
  batchSize  = OBS_PRUNE_BATCH,
  budgetMs   = OBS_PRUNE_BUDGET_MS,
} = {}) {
  if (!db) return { byCount: 0, byAge: 0, more: false };
  const cutoff = Date.now() - maxAgeMs;
  const startedAt = Date.now();
  const result = { byCount: 0, byAge: 0, more: false };

  const drain = (statement, params, key) => {
    for (;;) {
      const deleted = db.transaction(() => statement.run({ ...params, batchSize }).changes)();
      result[key] += deleted;
      if (deleted < batchSize) return true;            // nothing left for this rule
      if (Date.now() - startedAt >= budgetMs) {
        result.more = true;
        return false;                                  // out of budget, resume next call
      }
    }
  };

  if (drain(stmtPruneByCount, { maxPerPair }, 'byCount')) {
    drain(stmtPruneByAge, { cutoff }, 'byAge');
  }
  return result;
}

// ─── Populate from existing connection history ─────────────────────────────

function seedFromConnectionHistory(connectionHistory) {
  if (!db) return;
  // A stored connection says who held the address then, which may be a device
  // that has left it since. So it identifies a row only until the row has a
  // MAC; after that it can only widen the time the address was seen.
  //
  // The history holds one entry per flow, 100,000 of them from about 550
  // addresses on the production Hub, and most only widen that time. Those are
  // gathered and written once per address: writing each cost two to three
  // seconds of every start.
  const byAddress = new Map();
  const seed = db.transaction(() => {
    for (const entry of connectionHistory.values()) {
      // The same rule as observeDevice. Without it every restart put back
      // the rows that rule keeps out: on the production Hub 2026-11-22,
      // about 3,950 of 4,100 visible rows were IPv6 addresses (P3-200).
      if (!isDeviceAddress(entry.src)) continue;
      if (entry.agentHost && isAgentSideAddress(entry.src)) continue;
      const agentOnly = entry.agentHost && !(entry.observedBy || []).length;
      if (agentOnly && isReversedAgentFlow(entry.src, entry.dst)) continue;
      let state = byAddress.get(entry.src);
      if (!state) {
        state = {
          identified: !!stmtSelectIp.get(entry.src)?.mac, told: null, sources: new Set(),
          source: '', firstSeen: Infinity, lastSeen: -Infinity,
        };
        byAddress.set(entry.src, state);
      }
      const { identified } = state;
      const identity = {
        mac:       (!identified && entry.srcMac)      || null,
        vendor:    (!identified && entry.srcVendor)   || null,
        dnsName:   (!identified && entry.srcDnsName)  || null,
        mdnsName:  (!identified && entry.srcMdnsName) || null,
      };
      // A flow no router observed came from an Agent; calling it 'nat'
      // made the row look as if a router had seen it.
      const source = agentOnly ? 'agent' : 'nat';
      const firstSeen = entry.firstSeen ?? Date.now();
      const lastSeen = entry.lastSeen ?? Date.now();
      const told = JSON.stringify(identity);
      if (told === state.told && state.sources.has(source)) {
        state.firstSeen = Math.min(state.firstSeen, firstSeen);
        state.lastSeen = Math.max(state.lastSeen, lastSeen);
        continue;
      }
      upsert({ ip: entry.src, ...identity, firstSeen, lastSeen, source });
      state.told = told;
      state.source = source;
      state.sources.add(source);
      if (identity.mac) state.identified = true;
    }
    for (const [ip, { source, firstSeen, lastSeen }] of byAddress) {
      if (firstSeen !== Infinity) upsert({ ip, firstSeen, lastSeen, source });
    }
  });
  seed();
}

// ─── Reopen ───────────────────────────────────────────────────────────────────

function reopen() {
  if (db) { try { db.close(); } catch {} db = null; }
  initDb(_dbPath);
}

function closeDb() {
  if (db) { try { db.close(); } catch {} db = null; }
}

// ─── Test helpers ─────────────────────────────────────────────────────────────

/**
 * Every stored observation of one (deviceId, source), newest first.
 *
 * Production has no reader for this -- the write-on-change check asks for a
 * single row -- so it exists for tests, which otherwise cannot see whether a
 * row was written or pruned at all.
 */
function _observationsForTest(deviceId, source) {
  if (!db) return [];
  return db.prepare(`
    SELECT * FROM device_observations
    WHERE deviceId = ? AND source = ?
    ORDER BY observedAt DESC, id DESC
  `).all(deviceId, source);
}

function _initForTest() {
  if (db) { try { db.close(); } catch {} db = null; }
  OBS_MIN_INTERVAL_MS = 0;   // disable cooldown so back-to-back test observations work
  discardedRedirects.clear();
  initDb(':memory:');
}

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  initDb,
  reopen,
  closeDb,
  upsert,
  observeDevice,
  observeDevices,
  deviceStatus,
  getAll,
  getByIp,
  getByMac,
  getByDeviceId,
  archiveDevice,
  unarchiveDevice,
  isStableMac,
  computeMergeScore,
  getMergeCandidates,
  approveMerge,
  rejectCandidate,
  seedFromConnectionHistory,
  checkStaleMergeCandidates,
  pruneObservations,
  getDiscardedRedirects,
  chooseForIp,
  isDeviceAddress,
  isReversedAgentFlow,
  isAgentSideAddress,
  archiveNonDevices,
  clearInheritedIdentity,
  noteAgentAddress,
  getByAgentHost,
  updateIdentity,
  getHeldMacSwitches,
  MAC_SWITCH_CONFIRMATIONS,
  _initForTest,
  _observationsForTest,
};
