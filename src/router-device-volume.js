'use strict';

// How much each device behind the routers did, by hour and by who it talked to
// (P3-216).
//
// `connection_buckets` says how much went out and to where, but not from which
// device, and `connections` keeps only the newest time of each flow. So "this
// camera talked twice as much as last Monday" could not be answered from
// anything on record. This table is that record: device x hour x the
// organisation holding the destination.
//
// Counted from the same rows, at the same moment, as the router half of
// `connection_buckets` (see connection-buckets.js for why it has to be then):
// one flow counts once in every five-minute window it was seen in. Nothing can
// be filled in for the past; `startedAt` says from when.
//
// A device is its MAC address, for the reason daily-changes.js gives. Rows
// without one are not counted here, nor are destinations inside the LAN.
// A computer with an Agent is noted (`agentAt`) and left out when read: its
// own Agent describes it better.
//
// Kept in tables created here rather than by a schema migration, for the
// reason agent-app-bytes.js gives.

const { hourStartFor, isPrivateDestination } = require('./agent-app-bytes');
const { isSpecialUseAddress } = require('./special-use-address');

const DAY_MS = 24 * 60 * 60 * 1000;
// Five weeks: a day can be put beside the same weekday four weeks earlier.
const RETENTION_MS = 35 * DAY_MS;
// One MAC speaking for more addresses than this in one window is a repeater or
// a router standing in front of the real devices, not one device.
const MAX_ADDRESSES_PER_DEVICE = 4;

const PRIVATE_SRC = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/;

function usableMac(mac) {
  const value = String(mac || '').toLowerCase();
  return /[1-9a-f]/.test(value) && value !== 'ff:ff:ff:ff:ff:ff' ? value : null;
}

function isLocalDestination(address) {
  return isPrivateDestination(address) || isSpecialUseAddress(address);
}

function ensureDeviceVolumeTables(db, { now = Date.now() } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS router_device_hourly (
      hourStart INTEGER NOT NULL,
      mac TEXT NOT NULL,
      org TEXT NOT NULL,
      flows INTEGER NOT NULL,
      PRIMARY KEY (hourStart, mac, org)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS router_device_labels (
      mac TEXT PRIMARY KEY,
      ip TEXT NOT NULL,
      name TEXT,
      lastSeenAt INTEGER NOT NULL,
      agentAt INTEGER,
      sharedAt INTEGER
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS router_device_meta (
      key TEXT PRIMARY KEY,
      value INTEGER NOT NULL
    );
  `);
  db.prepare("INSERT OR IGNORE INTO router_device_meta (key, value) VALUES ('startedAt', ?)").run(now);
}

/**
 * Adds one closed window to the hour it belongs to. Called inside the
 * transaction that counts the same window for the chart, so a window is in
 * both records or in neither, and never twice.
 */
function recordDeviceWindow(db, start, end) {
  const rows = db.prepare(`
    SELECT c.src, c.dst, c.srcMac, c.org, COALESCE(c.srcMdnsName, c.srcDnsName) AS name, c.lastSeen,
      (c.agentHost IS NOT NULL OR c.process IS NOT NULL) AS fromAgent,
      EXISTS (
        SELECT 1 FROM connection_agent_observations a
        WHERE a.src = c.src AND a.dst = c.dst AND a.dport = c.dport AND a.proto = c.proto
      ) AS matched
    FROM connections c
    WHERE c.lastSeen >= ? AND c.lastSeen < ?
  `).all(start, end);
  const labels = new Map();
  const counts = new Map();
  for (const row of rows) {
    const mac = usableMac(row.srcMac);
    if (!mac || !PRIVATE_SRC.test(row.src)) continue;
    let label = labels.get(mac);
    if (!label) {
      label = { ip: row.src, name: null, lastSeenAt: 0, agentAt: null, addresses: new Set() };
      labels.set(mac, label);
    }
    label.addresses.add(row.src);
    if (row.lastSeen >= label.lastSeenAt) { label.lastSeenAt = row.lastSeen; label.ip = row.src; }
    if (row.name) label.name = row.name;
    if (row.fromAgent || row.matched) { label.agentAt = start; continue; }
    if (isLocalDestination(row.dst)) continue;
    const key = `${mac}\n${row.org || ''}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const addCount = db.prepare(`
    INSERT INTO router_device_hourly (hourStart, mac, org, flows) VALUES (?, ?, ?, ?)
    ON CONFLICT(hourStart, mac, org) DO UPDATE SET flows = flows + excluded.flows
  `);
  const hour = hourStartFor(start);
  for (const [key, flows] of counts) {
    const cut = key.indexOf('\n');
    addCount.run(hour, key.slice(0, cut), key.slice(cut + 1), flows);
  }
  const setLabel = db.prepare(`
    INSERT INTO router_device_labels (mac, ip, name, lastSeenAt, agentAt, sharedAt)
    VALUES (@mac, @ip, @name, @lastSeenAt, @agentAt, @sharedAt)
    ON CONFLICT(mac) DO UPDATE SET ip = excluded.ip, name = COALESCE(excluded.name, name),
      lastSeenAt = excluded.lastSeenAt, agentAt = COALESCE(excluded.agentAt, agentAt),
      sharedAt = COALESCE(excluded.sharedAt, sharedAt)
  `);
  for (const [mac, { addresses, ...label }] of labels) {
    setLabel.run({ mac, ...label, sharedAt: addresses.size > MAX_ADDRESSES_PER_DEVICE ? start : null });
  }
  return counts.size;
}

function pruneDeviceVolume(db, { now = Date.now(), retentionMs = RETENTION_MS } = {}) {
  const before = hourStartFor(now - retentionMs);
  const removed = db.prepare('DELETE FROM router_device_hourly WHERE hourStart < ?').run(before).changes;
  db.prepare('DELETE FROM router_device_labels WHERE lastSeenAt < ?').run(before);
  return removed;
}

module.exports = {
  RETENTION_MS, ensureDeviceVolumeTables, recordDeviceWindow, pruneDeviceVolume, isLocalDestination,
};
