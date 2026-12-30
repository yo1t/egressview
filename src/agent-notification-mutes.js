'use strict';

// Mutes of notifications shared between this Hub and an Agent (P3-216 C2-S).
//
// The person at a computer can mute one notice there, and an administrator can
// mute one Slack message here. When the Agent's settings say so, the two are
// the same mute: made or taken back on one side, it follows on the other.
// protocol/agent-notification-mutes/v1 holds the rules and the samples all
// three products are tested against.
//
// What is stored, in tables created here rather than by a schema migration
// (agent-inbound-probes.js explains why):
//   agent_notification_mute_state    one row per Agent: whether it shares, the
//     last request taken, and a number that only grows. The number is both the
//     version an Agent compares and the source of each entry's revision.
//   agent_notification_mute_entries  one row per Agent and subject, a removal
//     included, so that an old "mute" arriving late does not bring it back.
//
// A mute made on this Hub lives in the config file with the others
// (notification-mutes.js), and its entry here is a copy for the Agent. The two
// files cannot be written in one transaction, so `reconcile` derives the copies
// anew before every exchange: a crash between the writes is put right then.

const { randomUUID } = require('node:crypto');
const { z } = require('zod');

const DAY_MS = 24 * 60 * 60 * 1000;
const LONGEST_MS = 30 * DAY_MS;
const SKEW_TOLERATED_MS = 60_000;
// Active mutes one Agent may have here; those made on this Hub are counted
// by notification-mutes.js, separately.
const CAPACITY = 50;
// Removals are kept a day longer than an Agent keeps its own, so the Agent
// always lets go first and has no reason to send one again.
const REMOVAL_KEPT_MS = LONGEST_MS + DAY_MS;
// All entries of one Agent, removals included: far above what a person makes
// in 31 days, and below the length an answer's contract allows.
const MAX_ENTRIES = 400;
const MAX_CHANGES = 100;
const NAME_LIMIT = 255; // UTF-16 code units
const NUMBER_LIMIT = 2 ** 52;
// How far back an Agent's records are read to tell which application and
// destination name a connection had there.
const SEEN_MS = DAY_MS;
const SEEN_ROWS = 500;

// ── Rules (the samples pin these) ───────────────────────────────────────────

// Only these four: what trim() takes differs between the languages. Text with
// half a surrogate pair cannot be normalized everywhere, and a name cut short
// could match another, so neither is shared.
const clean = value => {
  if (typeof value !== 'string' || !value.isWellFormed()) return '';
  const text = value.normalize('NFC').replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  return text.length <= NAME_LIMIT ? text : '';
};
// ASCII letters only: Swift, .NET and JavaScript disagree on the rest.
const fold = value => value.replace(/[A-Z]/g, letter => letter.toLowerCase());
const withoutEndDots = value => {
  let end = value.length;
  while (end > 0 && value[end - 1] === '.') end -= 1;
  return value.slice(0, end);
};

/** What two subjects are compared by, or null when it cannot be shared. */
function subjectKey(subject) {
  if (subject?.kind === 'threat') {
    const application = fold(clean(subject.application));
    const destination = withoutEndDots(fold(clean(subject.destination)));
    if (!application || !destination || ['unknown', '(unknown)'].includes(application)
      || /^pid-[0-9]+$/.test(application)) return null;
    return JSON.stringify(['threat', application, destination]);
  }
  if (subject?.kind === 'decoyPort') {
    const device = fold(clean(subject.device));
    const ports = [...new Set(Array.isArray(subject.ports) ? subject.ports : [])].sort((a, b) => a - b);
    if (!device || !ports.length || ports.some(port => !Number.isInteger(port) || port < 1 || port > 65535)) return null;
    return JSON.stringify(['decoyPort', device, ports]);
  }
  return null;
}

/** The fields of a subject this Hub knows, as they were sent. */
function plainSubject(subject) {
  return subject.kind === 'threat'
    ? { kind: 'threat', application: subject.application, destination: subject.destination }
    : { kind: 'decoyPort', device: subject.device, ports: [...subject.ports] };
}

/** Whether a request comes after the last one taken. Its number only grows. */
function admit(last, requestNumber) {
  if (!Number.isInteger(requestNumber) || requestNumber < 1 || requestNumber > NUMBER_LIMIT) return { status: 400 };
  return requestNumber > last ? { status: 200, last: requestNumber } : { status: 409, last };
}

/**
 * What becomes of one change an Agent sent. `held` is this Hub's entry for the
 * subject, or null; times are in ms.
 */
function decide(held, change, { sentAt, receivedAt, othersMuted = 0 }) {
  if (!subjectKey(change.subject)) return { result: 'rejected', reason: 'invalidSubject' };
  if (held && held.changeId === change.changeId) return { result: 'alreadyTaken' };
  const skew = receivedAt - sentAt;
  const shift = Math.abs(skew) > SKEW_TOLERATED_MS ? skew : 0;
  let changedAt = Math.min(change.changedAt + shift, receivedAt);
  // Made before it arrived, so it cannot have longer left than was chosen,
  // whatever a clock says.
  const expiresAt = change.state === 'muted'
    ? Math.min(change.expiresAt + shift, receivedAt + change.expiresAt - change.changedAt) : null;
  if (change.state === 'muted') {
    if (expiresAt <= receivedAt) return { result: 'rejected', reason: 'expired' };
    if (change.expiresAt - change.changedAt > LONGEST_MS) return { result: 'rejected', reason: 'tooLong' };
    if (held?.state !== 'muted' && othersMuted >= CAPACITY) return { result: 'rejected', reason: 'full' };
  }
  if (held) {
    // Made knowing this Hub's latest, or following another from the same
    // Agent, which sends one request at a time: it is the later one, whatever
    // the clocks say.
    const knewLatest = change.baseRevision === held.revision || held.origin === 'agent';
    if (!knewLatest) {
      if (changedAt < held.changedAt) return { result: 'superseded' };
      // Neither can be called later: the notice comes back.
      if (changedAt === held.changedAt && !(change.state === 'removed' && held.state === 'muted')) return { result: 'superseded' };
    }
    changedAt = Math.max(changedAt, held.changedAt);
  }
  return { result: 'taken', entry: { state: change.state, changedAt, expiresAt, origin: 'agent' } };
}

// ── Request ─────────────────────────────────────────────────────────────────

const isoDate = z.string().max(40).refine(value => Number.isFinite(Date.parse(value)), 'invalid date');
const changeSchema = z.object({
  changeId: z.uuid(),
  // Loose on purpose: a subject this Hub cannot take is answered for that one
  // change (`invalidSubject`) and does not cost the others.
  subject: z.object({
    kind: z.string().max(40),
    application: z.string().max(4096).optional(),
    destination: z.string().max(4096).optional(),
    device: z.string().max(4096).optional(),
    ports: z.array(z.number()).max(64).optional(),
  }).strict(),
  state: z.enum(['muted', 'removed']),
  changedAt: isoDate,
  expiresAt: isoDate.nullable(),
  baseRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
}).strict().superRefine((change, context) => {
  if ((change.state === 'muted') !== (change.expiresAt !== null)) {
    context.addIssue({ code: 'custom', message: 'expiresAt goes with a mute, and only with a mute' });
  }
});
const notificationMutesSchema = z.object({
  schemaVersion: z.literal(1),
  requestNumber: z.number().int().min(1).max(NUMBER_LIMIT),
  sharing: z.boolean(),
  sentAt: isoDate,
  changes: z.array(changeSchema).max(MAX_CHANGES),
}).strict().superRefine((value, context) => {
  if (!value.sharing && value.changes.length > 0) {
    context.addIssue({ code: 'custom', message: 'changes must be empty when sharing is off' });
  }
});

// ── Storage ─────────────────────────────────────────────────────────────────

function ensureNotificationMuteTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_notification_mute_state (
      agentId TEXT PRIMARY KEY,
      sharing INTEGER NOT NULL,
      lastRequestNumber INTEGER NOT NULL,
      version INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_notification_mute_entries (
      agentId TEXT NOT NULL,
      subjectKey TEXT NOT NULL,
      entryId TEXT NOT NULL UNIQUE,
      changeId TEXT NOT NULL,
      subject TEXT NOT NULL,
      state TEXT NOT NULL,
      changedAt INTEGER NOT NULL,
      expiresAt INTEGER,
      origin TEXT NOT NULL,
      revision INTEGER NOT NULL,
      held INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (agentId, subjectKey)
    );
  `);
}

const hasTables = db => !!db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_notification_mute_entries'"
).get();

/** Drops mutes that ended and removals older than any mute could be. */
function pruneNotificationMutes(db, { now = Date.now(), agentId = null } = {}) {
  if (!hasTables(db)) return 0;
  return db.prepare(`
    DELETE FROM agent_notification_mute_entries
    WHERE ((state = 'muted' AND expiresAt <= @now) OR (state = 'removed' AND changedAt <= @cutoff))
      AND (@agentId IS NULL OR agentId = @agentId)
  `).run({ now, cutoff: now - REMOVAL_KEPT_MS, agentId }).changes;
}

/**
 * @param {object} options
 * @param {() => object|null} options.getDb  the Agent store's connection
 * @param {object} options.hubMutes  the mutes made on this Hub: `linked()`,
 *   those with a counterpart on an Agent's computer, and `end(ids)`
 * @param {() => Array<{agentId: string, hostName: string}>} options.agents
 *   the Agents enrolled now; what a removed one left counts for nothing
 */
function createAgentNotificationMutes({ getDb, hubMutes, agents, logger, now = () => Date.now() }) {
  // Agents whose copies were checked against the config file since this
  // database was opened.
  let checked = new Set();
  let checkedDb = null;

  const stateOf = (db, agentId) => db.prepare(
    'SELECT sharing, lastRequestNumber, version FROM agent_notification_mute_state WHERE agentId = ?'
  ).get(agentId) || { sharing: 0, lastRequestNumber: 0, version: 0 };
  const saveState = (db, agentId, state) => db.prepare(`
    INSERT INTO agent_notification_mute_state (agentId, sharing, lastRequestNumber, version)
    VALUES (@agentId, @sharing, @lastRequestNumber, @version)
    ON CONFLICT (agentId) DO UPDATE SET sharing = excluded.sharing,
      lastRequestNumber = excluded.lastRequestNumber, version = excluded.version
  `).run({ agentId, ...state });
  // Never lower than one given before, even after the database was restored
  // from an older copy: the clock has moved on since.
  const nextNumber = state => { state.version = Math.max(state.version + 1, now()); return state.version; };

  const entriesOf = (db, agentId) => db.prepare(
    'SELECT * FROM agent_notification_mute_entries WHERE agentId = ? ORDER BY revision'
  ).all(agentId);

  function saveEntry(db, entry) {
    db.prepare(`
      INSERT INTO agent_notification_mute_entries
        (agentId, subjectKey, entryId, changeId, subject, state, changedAt, expiresAt, origin, revision, held)
      VALUES (@agentId, @subjectKey, @entryId, @changeId, @subject, @state, @changedAt, @expiresAt, @origin, @revision, 0)
      ON CONFLICT (agentId, subjectKey) DO UPDATE SET
        changeId = excluded.changeId, subject = excluded.subject, state = excluded.state,
        changedAt = excluded.changedAt, expiresAt = excluded.expiresAt,
        origin = excluded.origin, revision = excluded.revision,
        -- Set anew on the same side, a mute keeps its count.
        held = CASE WHEN state = 'muted' AND origin = excluded.origin THEN held ELSE 0 END
    `).run({ ...entry, entryId: randomUUID(), subject: JSON.stringify(plainSubject(entry.subject)) });
  }

  /**
   * Makes the copies of the mutes made on this Hub what the config file says.
   * Returns the ids of those the Agent has changed since they were made: they
   * are over here too, and what the Agent said stands instead. `fresh` is one
   * just made on this Hub, which is later than anything held.
   */
  function reconcile(db, agentId, state, fresh = null) {
    pruneNotificationMutes(db, { now: now(), agentId });
    const links = new Map();
    for (const mute of hubMutes.linked()) {
      if (mute.agent.agentId !== agentId) continue;
      const key = subjectKey(mute.agent.subject);
      if (key) links.set(key, [...(links.get(key) || []), mute]);
    }
    const over = [];
    const held = new Map(entriesOf(db, agentId).map(entry => [entry.subjectKey, entry]));
    for (const [key, all] of links) {
      const entry = held.get(key);
      let mutes = all;
      if (entry?.origin === 'agent') {
        mutes = all.filter(mute => mute.id === fresh || mute.mutedAt > entry.changedAt);
        over.push(...all.filter(mute => !mutes.includes(mute)).map(mute => mute.id));
      }
      if (!mutes.length) continue;
      // Two mutes here can come to one thing there: the one that lasts longer.
      const mute = mutes.reduce((best, item) => (item.expiresAt > best.expiresAt ? item : best));
      if (entry?.state === 'muted' && entry.changeId === mute.changeId) continue;
      saveEntry(db, {
        agentId, subjectKey: key, subject: mute.agent.subject, changeId: mute.changeId, state: 'muted',
        changedAt: mute.mutedAt, expiresAt: mute.expiresAt, origin: 'hub', revision: nextNumber(state),
      });
    }
    for (const entry of held.values()) {
      if (entry.origin !== 'hub' || entry.state !== 'muted' || links.has(entry.subjectKey)) continue;
      removeEntry(db, entry, state);
    }
    checked.add(agentId);
    return over;
  }

  function removeEntry(db, entry, state) {
    saveEntry(db, {
      ...entry, subject: JSON.parse(entry.subject), changeId: randomUUID(), state: 'removed',
      changedAt: Math.max(now(), entry.changedAt), expiresAt: null, origin: 'hub', revision: nextNumber(state),
    });
  }

  function endHere(ids) {
    if (!ids.length) return;
    // Left as it was, it is ended before the next exchange.
    try { hubMutes.end(ids); } catch (error) {
      logger.error('[notification-mutes] Ending a mute the Agent changed failed:', error.message);
    }
  }

  function sharingDb(agentId) {
    const db = getDb();
    if (!db) return null;
    if (db !== checkedDb) { checked = new Set(); checkedDb = db; }
    return agentId === undefined || stateOf(db, agentId).sharing ? db : null;
  }

  const enrolled = () => new Set(agents().map(agent => agent.agentId));

  function sharingAgents(db) {
    const here = enrolled();
    return db.prepare('SELECT agentId FROM agent_notification_mute_state WHERE sharing = 1')
      .all().map(row => row.agentId).filter(agentId => here.has(agentId));
  }

  /** Brings one sharing Agent's copies up to date, in a transaction of its own. */
  function refresh(agentId, fresh = null) {
    const db = sharingDb(agentId);
    if (!db) return;
    let over = [];
    db.transaction(() => {
      const state = stateOf(db, agentId);
      const before = state.version;
      over = reconcile(db, agentId, state, fresh);
      if (state.version !== before) saveState(db, agentId, state);
    }).immediate();
    endHere(over);
  }

  const toAgent = entry => ({
    changeId: entry.changeId,
    subject: JSON.parse(entry.subject),
    state: entry.state,
    changedAt: new Date(entry.changedAt).toISOString(),
    expiresAt: entry.expiresAt === null ? null : new Date(entry.expiresAt).toISOString(),
    origin: entry.origin,
    revision: entry.revision,
  });

  /** What an Agent is told: everything held for it, removals included. */
  function read(agentId) {
    refresh(agentId);
    const db = getDb();
    const state = stateOf(db, agentId);
    return {
      sharing: !!state.sharing,
      version: state.version,
      hubTime: new Date(now()).toISOString(),
      entries: state.sharing ? entriesOf(db, agentId).map(toAgent) : [],
    };
  }

  /**
   * Takes in what an Agent sent. The number check and the changes are saved
   * together, so a request is either taken whole or not at all.
   */
  function take(agentId, payload) {
    const db = sharingDb();
    const receivedAt = now();
    const sentAt = Date.parse(payload.sentAt);
    const results = [];
    let stale = null;
    const over = [];
    db.transaction(() => {
      const state = stateOf(db, agentId);
      const door = admit(state.lastRequestNumber, payload.requestNumber);
      if (door.status !== 200) { stale = state.lastRequestNumber; return; }
      state.lastRequestNumber = door.last;
      if (!payload.sharing) {
        const gone = db.prepare('DELETE FROM agent_notification_mute_entries WHERE agentId = ?').run(agentId).changes;
        if (gone || state.sharing) nextNumber(state);
        state.sharing = 0;
        saveState(db, agentId, state);
        return;
      }
      if (!state.sharing) nextNumber(state);
      state.sharing = 1;
      over.push(...reconcile(db, agentId, state));
      const held = new Map(entriesOf(db, agentId).map(entry => [entry.subjectKey, entry]));
      for (const sent of payload.changes) {
        const change = {
          ...sent, changedAt: Date.parse(sent.changedAt), expiresAt: sent.expiresAt === null ? null : Date.parse(sent.expiresAt),
        };
        const key = subjectKey(change.subject);
        const entry = (key && held.get(key)) || null;
        const othersMuted = [...held.values()].filter(item => item.origin === 'agent' && item.state === 'muted' && item !== entry).length;
        let outcome = decide(entry, change, { sentAt, receivedAt, othersMuted });
        if (outcome.result === 'taken' && !entry && held.size >= MAX_ENTRIES) outcome = { result: 'rejected', reason: 'full' };
        results.push({ changeId: change.changeId, result: outcome.result, ...(outcome.reason && { reason: outcome.reason }) });
        if (outcome.result !== 'taken') continue;
        const saved = { ...outcome.entry, agentId, subjectKey: key, subject: change.subject, changeId: change.changeId, revision: nextNumber(state) };
        saveEntry(db, saved);
        held.set(key, saved);
        // The Agent's word replaces the mute made here for the same thing.
        for (const mute of hubMutes.linked()) {
          if (mute.agent.agentId === agentId && subjectKey(mute.agent.subject) === key) over.push(mute.id);
        }
      }
      saveState(db, agentId, state);
    }).immediate();
    if (stale !== null) return { stale: true, lastRequestNumber: stale };
    endHere([...new Set(over)]);
    const { sharing, version, hubTime, entries } = read(agentId);
    return { sharing, version, hubTime, results, entries };
  }

  // ── What an Agent's records say a connection was ──────────────────────────

  /**
   * The application and destination name Agents recorded for one connection.
   * An Agent mutes by the name it saw; this Hub may know the address by
   * another, so names are never compared across the two.
   */
  function seenBy(db, { src, dst, dport, proto, sport = null }, { from, to = Number.MAX_SAFE_INTEGER }) {
    if (!src || !dst || !dport || !proto) return [];
    return db.prepare(`
      SELECT agentId, processName, COALESCE(NULLIF(remoteHostname, ''), remoteAddress) AS destination, localPort
      FROM agent_observations
      WHERE localAddress = ? AND remoteAddress = ? AND remotePort = ? AND networkProtocol = ?
        AND firstObservedAt BETWEEN ? AND ?
      ORDER BY firstObservedAt DESC LIMIT ?
    `).all(src, dst, dport, String(proto).toLowerCase(), from, to, SEEN_ROWS).map(row => {
      const subject = { kind: 'threat', application: row.processName, destination: row.destination };
      return { agentId: row.agentId, subject, key: subjectKey(subject), exact: sport != null && row.localPort === sport };
    });
  }

  function madeByAgents(db, kind = null) {
    const rows = db.prepare(`
      SELECT * FROM agent_notification_mute_entries
      WHERE origin = 'agent' AND state = 'muted' AND expiresAt > ? ORDER BY expiresAt
    `).all(now());
    if (!rows.length) return [];
    const here = enrolled();
    return rows.filter(entry => here.has(entry.agentId))
      .map(entry => ({ ...entry, subject: JSON.parse(entry.subject) }))
      .filter(entry => !kind || entry.subject.kind === kind);
  }

  /**
   * Whether a mute made on an Agent's computer covers what this Hub is about
   * to report. `beside`: something at the same place is muted, and this is not.
   */
  function find(subject, connection) {
    const none = { mutes: [], beside: false };
    const db = getDb();
    if (!db || !subject) return none;
    if (subject.kind === 'decoy_port') {
      const same = madeByAgents(db, 'decoyPort').filter(entry => entry.agentId === subject.agentId
        && fold(clean(entry.subject.device)) === fold(clean(subject.address)));
      // A device that goes on to try another port is news again.
      const mute = same.find(entry => subject.ports.every(port => entry.subject.ports.includes(port)));
      return mute ? { mutes: [mute], beside: false } : { mutes: [], beside: same.length > 0 };
    }
    if (subject.kind !== 'threat' || !connection) return none;
    const made = new Map(madeByAgents(db, 'threat').map(entry => [`${entry.agentId}|${entry.subjectKey}`, entry]));
    if (!made.size) return none;
    const muteOf = item => made.get(`${item.agentId}|${item.key}`);
    const seen = seenBy(db, connection, { from: now() - SEEN_MS });
    const named = subject.program ? seen.filter(item => fold(item.subject.application) === fold(subject.program)) : seen;
    const exact = named.find(item => item.exact);
    // Without the very connection, all it could have been must be muted.
    const could = exact ? [exact] : named;
    if (could.length && could.every(muteOf)) return { mutes: [...new Set(could.map(muteOf))], beside: false };
    return { mutes: [], beside: seen.some(muteOf) };
  }

  /**
   * What a detection-log row is on the computer it came from: the Agent and
   * the subject it would mute, or null unless its records leave one answer.
   */
  function counterpart(subject, row) {
    if (subject.kind === 'decoy_port') {
      const same = { kind: 'decoyPort', device: subject.address, ports: subject.ports };
      return subjectKey(same) ? { agentId: subject.agentId, subject: same } : null;
    }
    const db = getDb();
    if (!db || subject.kind !== 'threat') return null;
    const here = enrolled();
    const seen = seenBy(db, row, { from: row.detectedAt - SEEN_MS, to: row.detectedAt + SEEN_MS })
      .filter(item => here.has(item.agentId))
      .filter(item => !subject.program || fold(item.subject.application) === fold(subject.program));
    const found = new Map(seen.map(item => [`${item.agentId}|${item.key}`, item]));
    const [only] = found.values();
    return found.size === 1 && only.key ? { agentId: only.agentId, subject: only.subject } : null;
  }

  /** The sharing Agent whose computer a mute's device is, or null. */
  function sharingAgentOf(subject) {
    const db = getDb();
    if (!db || !['threat', 'decoy_port'].includes(subject.kind)) return null;
    const agents = sharingAgents(db);
    if (subject.kind === 'decoy_port') return agents.includes(subject.agentId) ? subject.agentId : null;
    const at = db.prepare('SELECT 1 FROM agent_app_hourly WHERE agentId = ? AND hourStart >= ? AND localAddress = ? LIMIT 1');
    return agents.find(agentId => subject.address && at.get(agentId, now() - SEEN_MS, subject.address)) || null;
  }

  function attempt(work, fallback, what) {
    try { return work(); } catch (error) {
      logger.error(`[notification-mutes] ${what} failed:`, error.message);
      return fallback;
    }
  }

  return {
    take,
    read,
    counterpart: (subject, row) => attempt(() => counterpart(subject, row), null, "Reading an Agent's records"),
    sharingAgentOf: subject => attempt(() => sharingAgentOf(subject), null, 'Finding the computer'),
    isSharing: agentId => { const db = getDb(); return !!db && !!stateOf(db, agentId).sharing; },
    // A failed lookup is not a mute: the message goes out.
    find: (subject, connection) => attempt(() => find(subject, connection), { mutes: [], beside: false }, 'Looking up a shared mute'),
    countHeld(mute) {
      attempt(() => getDb().prepare('UPDATE agent_notification_mute_entries SET held = held + 1 WHERE entryId = ?').run(mute.entryId), null, 'Counting');
    },
    /** The number an Agent compares to know whether to ask. */
    version(agentId) {
      const db = sharingDb(agentId);
      if (db && !checked.has(agentId)) refresh(agentId);
      return stateOf(getDb(), agentId).version;
    },
    /** After a change on this Hub. A failure is put right before the next exchange. */
    changedHere(agentId, fresh = null) {
      checked.delete(agentId);
      attempt(() => refresh(agentId, fresh), null, 'Passing a change on');
    },
    listMadeByAgents() {
      const db = getDb();
      return db ? madeByAgents(db) : [];
    },
    /** Takes back on this Hub a mute made on an Agent's computer. */
    remove(entryId) {
      const db = getDb();
      if (!db) return false;
      return db.transaction(() => {
        const entry = db.prepare(`
          SELECT * FROM agent_notification_mute_entries WHERE entryId = ? AND state = 'muted' AND origin = 'agent' AND expiresAt > ?
        `).get(entryId, now());
        if (!entry) return false;
        const state = stateOf(db, entry.agentId);
        removeEntry(db, entry, state);
        saveState(db, entry.agentId, state);
        return true;
      }).immediate();
    },
    /** After an Agent was removed from this Hub: nothing of it stays. */
    forgetRemoved() {
      const db = getDb();
      if (!db) return;
      attempt(() => db.transaction(() => {
        const here = enrolled();
        for (const { agentId } of db.prepare('SELECT agentId FROM agent_notification_mute_state').all()) {
          if (here.has(agentId)) continue;
          db.prepare('DELETE FROM agent_notification_mute_entries WHERE agentId = ?').run(agentId);
          db.prepare('DELETE FROM agent_notification_mute_state WHERE agentId = ?').run(agentId);
        }
      }).immediate(), null, 'Forgetting a removed Agent');
    },
    nameOf: agentId => attempt(() => agents().find(agent => agent.agentId === agentId)?.hostName, null, 'Naming a computer') || null,
  };
}

module.exports = {
  MAX_CHANGES, CAPACITY, DAY_MS, notificationMutesSchema, subjectKey, withoutEndDots, admit, decide,
  ensureNotificationMuteTables, pruneNotificationMutes, createAgentNotificationMutes,
};
