// Notes: per-device memo storage keyed by IP, MAC, or IP|MAC.
// Pure module — no external module dependencies.
'use strict';
const logger = require('./logger');

const fs   = require('fs');
const path = require('path');

// Where notes lived before they could follow the data directory: inside the
// program directory. An offline install keeps each version in its own
// directory, so notes written there stayed behind on every upgrade.
const LEGACY_NOTES_FILE = path.join(__dirname, '..', '.egressview.notes.json');
const NOTES_FILENAME = '.egressview.notes.json';

/**
 * Notes belong with the rest of the mutable data. EGRESSVIEW_NOTES_PATH names
 * the file outright; otherwise it sits beside the database when the database
 * has been moved out of the program directory, and in the program directory
 * only when nothing was moved (the layout every existing in-place install has).
 */
function resolveNotesFile(env = process.env) {
  if (env.EGRESSVIEW_NOTES_PATH) return path.resolve(env.EGRESSVIEW_NOTES_PATH);
  const dbPath = env.EGRESSVIEW_DB_PATH || env.EGRESSVIEW_DB;
  if (dbPath) return path.join(path.dirname(path.resolve(dbPath)), NOTES_FILENAME);
  return LEGACY_NOTES_FILE;
}

/**
 * Copies notes left in the program directory to the data directory the first
 * time the two differ, then renames the old file so it is neither read again
 * nor carried into the next version by the offline installer. An existing
 * file at the destination always wins: it is newer than anything left behind.
 */
function migrateLegacyNotes(legacyFile, targetFile) {
  if (legacyFile === targetFile) return false;
  if (fs.existsSync(targetFile) || !fs.existsSync(legacyFile)) return false;
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.copyFileSync(legacyFile, targetFile, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(targetFile, 0o600);
  fs.renameSync(legacyFile, `${legacyFile}.migrated`);
  return true;
}

let notesFile = LEGACY_NOTES_FILE;

// Allowed key: an IPv4 address, an IPv6 address, a MAC address, their combination
// separated by |, OR a UUID (deviceId-based canonical key introduced in P1-5 step 8).
const IPV4_RE  = /\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/;
const IPV6_RE  = /[0-9a-fA-F]{0,4}(?::[0-9a-fA-F]{0,4}){1,7}/;
const MAC_RE   = /[0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5}/;
const ADDR_RE  = `(?:${IPV4_RE.source}|${IPV6_RE.source}|${MAC_RE.source})`;
const NOTE_KEY_RE = new RegExp(`^${ADDR_RE}(?:\\|${ADDR_RE})?$`);
const UUID_RE     = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** @type {Object.<string, string>} */
let notes = Object.create(null);

// ─── Key validation ───────────────────────────────────────────────────────────

function isSafeKey(k) {
  if (typeof k !== 'string' || k.length > 96) return false;
  return NOTE_KEY_RE.test(k) || UUID_RE.test(k);
}

/**
 * Look up a note for a device using deviceId first (canonical), then IP|MAC fallbacks.
 * @param {string|null} deviceId
 * @param {string|null} ip
 * @param {string|null} mac
 * @returns {string|null}
 */
function getForDevice(deviceId, ip, mac) {
  if (deviceId && notes[deviceId]) return notes[deviceId];
  if (ip && mac && notes[`${ip}|${mac}`]) return notes[`${ip}|${mac}`];
  if (ip  && notes[ip])  return notes[ip];
  if (mac && notes[mac]) return notes[mac];
  return null;
}

// ─── Persistence ──────────────────────────────────────────────────────────────

function load() {
  notesFile = resolveNotesFile();
  try {
    if (migrateLegacyNotes(LEGACY_NOTES_FILE, notesFile)) {
      logger.info(`[notes] Moved device notes to ${notesFile}`);
    }
  } catch (e) {
    logger.warn(`[notes] Could not move device notes to ${notesFile}: ${e.message}`);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(notesFile, 'utf8'));
    notes = Object.create(null);
    let kept = 0, dropped = 0;
    for (const k of Object.keys(parsed)) {
      if (isSafeKey(k) && typeof parsed[k] === 'string') { notes[k] = parsed[k]; kept++; }
      else { dropped++; }
    }
    logger.info(`[notes] Loaded ${kept} entries${dropped ? ` (dropped ${dropped} unsafe)` : ''}`);
  } catch {
    notes = Object.create(null);
  }
}

function save() {
  const tmp = notesFile + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(notes, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, notesFile);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

function snapshot() {
  return { ...notes };
}

function restore(snapshotValue) {
  notes = Object.assign(Object.create(null), snapshotValue);
}

// ─── CRUD ─────────────────────────────────────────────────────────────────────

/** Returns the whole notes object (reference — do not mutate externally). */
function getAll() { return notes; }

function get(key) { return notes[key]; }

function set(key, value) { notes[key] = value; }

function del(key) { delete notes[key]; }

/**
 * Remove all keys that match ip or mac (exact or as part of a composite key).
 * Used before setting a new note to avoid duplicate keys.
 */
function clearByIpMac(ip, mac) {
  for (const k of Object.keys(notes)) {
    const [kip, kmac] = k.split('|');
    if ((ip && kip === ip) || (mac && (kmac === mac || kip === mac))) delete notes[k];
  }
}

/**
 * Returns true when any stored key references the given ip or mac.
 */
function has(ip, mac) {
  if (ip  && notes[ip])  return true;
  if (mac && notes[mac]) return true;
  for (const k of Object.keys(notes)) {
    const [kip, kmac] = k.split('|');
    if (ip  && kip === ip)                     return true;
    if (mac && (kmac === mac || kip === mac))   return true;
  }
  return false;
}

module.exports = {
  isSafeKey, load, save, snapshot, restore, resolveNotesFile, migrateLegacyNotes,
  getAll, get, set, del, clearByIpMac, has, getForDevice,
};
