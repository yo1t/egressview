'use strict';

// Which locations changed since an Agent last asked.
//
// GET /api/agent/geo-cache answers every location the Hub knows, and is built
// at most once in five minutes because building it reads the whole table. An
// Agent that had just reached a new place therefore waited minutes for its
// coordinates and then downloaded all of them again to get one. This is the
// short answer in between: only the rows that moved, in order, without the
// Agent saying which address it is waiting for.
//
// Kept in memory on purpose. A restart, a restore or falling too far behind
// makes a cursor unusable, and the Agent then takes the whole list once --
// which it can always do -- instead of the database carrying an order column
// and an index for every row.

const { randomBytes } = require('node:crypto');

// Each address is held once however often it moves, so this bounds both the
// memory and the largest answer (about half a megabyte before compression).
const MAX_CHANGES = 10_000;

const CURSOR_PATTERN = /^([0-9a-f]{16})\.(0|[1-9][0-9]{0,14})$/;

function isPlaced(entry) {
  return entry?.lat != null && entry?.lon != null;
}

/** Whether an Agent would put the two in the same place, under the same name. */
function samePlace(before, after) {
  if (!isPlaced(before) || !isPlaced(after)) return isPlaced(before) === isPlaced(after);
  return before.lat === after.lat
    && before.lon === after.lon
    && (before.countryCode || null) === (after.countryCode || null)
    && (before.city || null) === (after.city || null);
}

function createGeoChangeLog({ maxChanges = MAX_CHANGES } = {}) {
  let epoch;
  let sequence;
  // The newest change that is no longer held: a cursor before it has missed
  // something this log cannot tell it about.
  let forgottenUpTo;
  const changes = new Map(); // ip -> { sequence, entry }, oldest change first

  function reset() {
    epoch = randomBytes(8).toString('hex');
    sequence = 0;
    forgottenUpTo = 0;
    changes.clear();
  }
  reset();

  function cursor() {
    return `${epoch}.${sequence}`;
  }

  /** Records a stored location. A refresh that changed nothing is not a change. */
  function record(ip, before, after) {
    if (samePlace(before, after)) return false;
    sequence += 1;
    changes.delete(ip); // so the address moves to the end, where the newest are
    changes.set(ip, {
      sequence,
      entry: isPlaced(after)
        ? [ip, after.lat, after.lon, after.countryCode || null, after.city || null]
        : null,
    });
    if (changes.size > maxChanges) {
      const [oldest, { sequence: forgotten }] = changes.entries().next().value;
      changes.delete(oldest);
      forgottenUpTo = forgotten;
    }
    return true;
  }

  /** Whether the cursor was handed out by this log since it last started over. */
  function isCurrent(value) {
    return typeof value === 'string' && value.startsWith(`${epoch}.`);
  }

  /**
   * Everything that changed after the cursor, or null when that cannot be
   * answered and the whole list has to be fetched.
   */
  function since(value) {
    const match = CURSOR_PATTERN.exec(value);
    if (!match || match[1] !== epoch) return null;
    const from = Number(match[2]);
    if (from > sequence || from < forgottenUpTo) return null;
    const entries = [];
    const removed = [];
    if (from < sequence) {
      for (const [ip, change] of changes) {
        if (change.sequence <= from) continue;
        if (change.entry) entries.push(change.entry);
        else removed.push(ip);
      }
    }
    return { cursor: cursor(), entries, removed };
  }

  return { cursor, isCurrent, record, reset, since };
}

module.exports = { CURSOR_PATTERN, MAX_CHANGES, createGeoChangeLog };
