'use strict';

// Slack messages a person asked not to get again for a while (P3-216 C2-H).
//
// A mute holds back the Slack message and nothing else: the detection still
// runs and still goes in the detection log. It covers one kind of detection,
// from one device, to one destination, for 1, 7 or 30 days. When the person at
// an Agent's computer chose to share mutes, one about that computer is passed
// on to it, and those made there hold back the message here as well
// (agent-notification-mutes.js).
//
// The rules follow the Agents' (NotificationMute.swift), with one difference.
// An Agent refuses to mute traffic whose program it cannot name. The Hub
// cannot refuse: all 29 cloud-metadata messages of the week to 2026-12-27 came
// from a router's records, which never name a program. So a mute made from
// such a detection covers only detections without a name; one that names a
// program is news.
//
// Kept in the config file rather than the database: a new table means a schema
// change, and the last one stopped the Hub for over 8 minutes while the
// database was copied.
//
// Whatever cannot be read is not a mute. Damage costs messages the person did
// not want, never one they did.

const { randomUUID } = require('node:crypto');
const { programName } = require('./cloud-metadata');
const { subjectKey } = require('./agent-notification-mutes');

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_CHOICES = [1, 7, 30];
const LONGEST_MS = 30 * DAY_MS;
const MAX_ACTIVE = 50;
// How long one that ended is still listed, with what it held back.
const ENDED_KEPT_MS = 30 * DAY_MS;
const MAX_ENDED = 50;
const NOTE_MAX = 200;
// Trouble with an Agent or a router, a known vulnerability and a new device are
// not here: hidden, they would be missed.
const KINDS = ['threat', 'cloud_metadata', 'decoy_port', 'lan_scan'];

const text = (value, max = 255) => {
  const clean = typeof value === 'string' ? value.trim() : '';
  return clean ? clean.slice(0, max) : null;
};
const same = (left, right) => (left || '').toLowerCase() === (right || '').toLowerCase();

function parseTag(value) {
  try {
    const tag = JSON.parse(value || '');
    return tag && typeof tag === 'object' ? tag : null;
  } catch { return null; }
}

const portList = value => [...new Set((Array.isArray(value) ? value : [])
  .filter(port => Number.isInteger(port) && port > 0 && port < 65536))].sort((a, b) => a - b);

/**
 * What a mute covers, read back or newly made, or null when it cannot be one.
 *   mac, address   the device; the MAC decides when both sides have one
 *   agentId        the computer a decoy port or a scan belongs to
 *   program        null: detections that name no program
 *   scan           lan_scan only: its kind, with the protocol when a device probed
 */
function normalizeSubject(input) {
  if (!input || typeof input !== 'object' || !KINDS.includes(input.kind)) return null;
  const subject = {
    kind: input.kind,
    mac: text(input.mac)?.toLowerCase() ?? null,
    address: text(input.address),
    label: text(input.label),
    program: text(input.program),
    destination: text(input.destination)?.replace(/\.+$/, '') || null,
    destinationLabel: text(input.destinationLabel),
    agentId: text(input.agentId),
    ports: portList(input.ports),
    scan: text(input.scan, 40),
  };
  if (subject.kind === 'lan_scan') {
    if (!subject.scan || !subject.agentId) return null;
    if (subject.scan.startsWith('probed') && !subject.address) return null;
    return subject;
  }
  if (!subject.mac && !subject.address) return null;
  if (subject.kind === 'decoy_port') return subject.agentId && subject.ports.length ? subject : null;
  return subject.destination ? subject : null;
}

/** The subject of a detection-log row, or of the entry about to become one. */
function subjectOf(type, { src, srcMac, name, dst, dstHost, source, tag, program }) {
  const device = { kind: type, mac: srcMac, address: src, label: name };
  if (type === 'threat') {
    // The name when there was one, because an address behind a name changes.
    return normalizeSubject({ ...device, program, destination: dstHost || dst });
  }
  if (type === 'cloud_metadata') return normalizeSubject({ ...device, program: source, destination: dst });
  const detail = parseTag(tag);
  if (!detail) return null;
  if (type === 'decoy_port') {
    return normalizeSubject({ ...device, agentId: detail.agentId, destinationLabel: detail.host, ports: detail.ports });
  }
  if (type === 'lan_scan') {
    const probed = detail.kind === 'probed';
    return normalizeSubject({
      ...device,
      agentId: detail.agentId,
      program: probed ? null : programName(source),
      destination: detail.kind === 'port-probe' ? detail.target : null,
      destinationLabel: probed ? detail.host : null,
      scan: probed ? `probed-${detail.protocol || 'tcp'}` : detail.kind,
    });
  }
  return null;
}

/** For a connection entry the notifier was given. */
function subjectOfEntry(type, entry) {
  return subjectOf(type, {
    src: entry.src,
    srcMac: entry.srcMac,
    name: entry.srcMdnsName || entry.srcDnsName || null,
    dst: entry.dst,
    dstHost: entry.dstHost,
    source: entry.threat?.source,
    tag: entry.threat?.tag,
    program: programName(entry.process),
  });
}

/**
 * For a row of the detection log. The row of a threat does not say which
 * program connected; the connection it was about does.
 */
function subjectOfRow(row, { program = null } = {}) {
  return subjectOf(row.type, {
    ...row,
    name: row.srcMdnsName || row.srcDnsName || null,
    source: row.threatSource,
    tag: row.threatTag,
    program: programName(program),
  });
}

function sameDevice(left, right) {
  if (left.mac && right.mac) return left.mac === right.mac;
  return !!left.address && same(left.address, right.address);
}

/** Same kind, device and destination, whatever the program and the ports. */
function samePlace(muted, seen) {
  if (muted.kind !== seen.kind) return false;
  if (muted.kind === 'lan_scan') {
    return muted.agentId === seen.agentId && muted.scan === seen.scan
      && same(muted.destination, seen.destination)
      && (!muted.scan.startsWith('probed') || sameDevice(muted, seen));
  }
  if (muted.kind === 'decoy_port' && muted.agentId !== seen.agentId) return false;
  return sameDevice(muted, seen) && same(muted.destination, seen.destination);
}

/**
 * Whether `seen` shares a once-a-day limit with `muted`. The limit on cloud
 * credentials is per device and program, whichever of the addresses it was.
 */
function besides(muted, seen) {
  if (muted.kind === 'cloud_metadata') return seen.kind === muted.kind && sameDevice(muted, seen);
  return samePlace(muted, seen);
}

/** Whether a mute for `muted` holds back a message about `seen`. */
function covers(muted, seen) {
  if (!samePlace(muted, seen)) return false;
  // A device that goes on to try another decoy port is news again.
  if (muted.kind === 'decoy_port') return seen.ports.every(port => muted.ports.includes(port));
  // A router sees an Agent's connection too, without its program: that second
  // sighting is the same thing. The other way round a name is new knowledge.
  return !seen.program || same(muted.program, seen.program);
}

/** What the mute is on an Agent's computer, when that is known. */
function normalizeAgent(input) {
  const agentId = text(input?.agentId, 64);
  return agentId && subjectKey(input.subject) ? { agentId, subject: input.subject } : null;
}

function createNotificationMutes({ now = () => Date.now(), onChange = () => {} } = {}) {
  let mutes = [];
  // Those made on Agents' computers; null until connected, and in tests.
  let shared = null;
  const NONE = { mutes: [], beside: false };
  const findShared = (subject, connection) => shared?.find(subject, connection) || NONE;

  const isActive = (mute, at) => !mute.removedAt && at < mute.expiresAt
    // A clock that was set back must not make a mute outlast the longest one.
    && mute.expiresAt - at <= LONGEST_MS + 60 * 60 * 1000;
  const endedAt = mute => Math.min(mute.removedAt ?? mute.expiresAt, mute.expiresAt);

  function prune(at) {
    const active = mutes.filter(mute => isActive(mute, at));
    const ended = mutes.filter(mute => !isActive(mute, at) && at - endedAt(mute) < ENDED_KEPT_MS)
      .sort((a, b) => endedAt(b) - endedAt(a)).slice(0, MAX_ENDED);
    mutes = [...active, ...ended];
  }

  function load(stored) {
    const time = value => (Number.isSafeInteger(value) && value > 0 ? value : null);
    mutes = (Array.isArray(stored) ? stored : []).slice(0, 500).flatMap(item => {
      const subject = normalizeSubject(item?.subject);
      const id = text(item?.id, 64);
      const mutedAt = time(item?.mutedAt);
      const expiresAt = time(item?.expiresAt);
      if (!subject || !id || !mutedAt || !expiresAt || expiresAt - mutedAt > LONGEST_MS) return [];
      return [{
        id, subject, agent: normalizeAgent(item.agent), changeId: text(item.changeId, 64) || id,
        note: text(item.note, NOTE_MAX) || '', mutedAt, expiresAt,
        removedAt: time(item.removedAt), held: time(item.held) || 0, lastHeldAt: time(item.lastHeldAt),
      }];
    });
    prune(now());
  }

  const find = (subject, at) => mutes.find(mute => isActive(mute, at) && covers(mute.subject, subject)) || null;

  // The file is written after the change. A failed write undoes it, so what
  // the screen shows is what a restart will read back.
  function change(apply) {
    const before = mutes;
    mutes = mutes.map(mute => ({ ...mute }));
    const result = apply();
    try {
      onChange();
    } catch (error) {
      mutes = before;
      throw error;
    }
    return result;
  }

  /** Muting the same thing again sets its time anew and keeps its count. */
  function add(input, { days, note = '', agent = null }) {
    const subject = normalizeSubject(input);
    if (!subject || !DAY_CHOICES.includes(days)) return { error: 'invalid' };
    const at = now();
    const matches = mute => isActive(mute, at) && covers(mute.subject, subject) && covers(subject, mute.subject);
    if (!mutes.some(matches) && mutes.filter(mute => isActive(mute, at)).length >= MAX_ACTIVE) return { error: 'full' };
    return change(() => {
      prune(at);
      let mute = mutes.find(matches);
      if (!mute) {
        mute = { id: randomUUID(), held: 0, lastHeldAt: null, removedAt: null };
        mutes.push(mute);
      }
      Object.assign(mute, { subject, agent: normalizeAgent(agent), changeId: randomUUID(), note: text(note, NOTE_MAX) || '', mutedAt: at, expiresAt: at + days * DAY_MS });
      return { mute: { ...mute } };
    });
  }

  function remove(id) {
    const at = now();
    if (!mutes.some(mute => mute.id === id && isActive(mute, at))) return false;
    return change(() => {
      mutes.find(mute => mute.id === id).removedAt = at;
      return true;
    });
  }

  /** Ends several at once: an Agent's own change took their place. */
  function end(ids) {
    const at = now();
    const ending = new Set(ids);
    if (!mutes.some(mute => ending.has(mute.id) && isActive(mute, at))) return;
    change(() => {
      for (const mute of mutes) if (ending.has(mute.id) && isActive(mute, at)) mute.removedAt = at;
    });
  }

  /** Counts a message this kept back. */
  function countHeld(subject, connection = null) {
    const at = now();
    const mute = subject && find(subject, at);
    if (subject && !mute) for (const item of findShared(subject, connection).mutes) shared.countHeld(item);
    if (!mute) return;
    mute.held += 1;
    mute.lastHeldAt = at;
    // Only the count is at stake: a failed write must not stop the detection
    // from being recorded.
    try { onChange(); } catch { /* the config writer has logged it */ }
  }

  function list() {
    const at = now();
    const shown = mutes.map(mute => ({ ...mute, active: isActive(mute, at), endedAt: isActive(mute, at) ? null : endedAt(mute) }));
    return {
      active: shown.filter(mute => mute.active).sort((a, b) => a.expiresAt - b.expiresAt),
      ended: shown.filter(mute => !mute.active && at - mute.endedAt < ENDED_KEPT_MS).sort((a, b) => b.endedAt - a.endedAt),
    };
  }

  return {
    load,
    exportConfig: () => { prune(now()); return mutes.map(mute => ({ ...mute })); },
    add,
    remove,
    countHeld,
    list,
    end,
    connect: agentMutes => { shared = agentMutes; },
    /** Active mutes that are also about an Agent's computer. */
    linked: () => { const at = now(); return mutes.filter(mute => mute.agent && isActive(mute, at)); },
    // `connection` says which connection it was (src, dst, dport, proto, and
    // sport when known): an Agent may know its destination by another name.
    /** Until when this is muted, or null. */
    mutedUntil(subject, connection = null) {
      if (!subject) return null;
      const here = find(subject, now())?.expiresAt;
      if (here) return here;
      const there = findShared(subject, connection).mutes.map(mute => mute.expiresAt);
      return there.length ? Math.min(...there) : null;
    },
    isMuted: (subject, connection = null) => !!subject
      && (!!find(subject, now()) || findShared(subject, connection).mutes.length > 0),
    /**
     * Whether something under the same limit is muted, and this is not. The
     * notifier's own limits speak once per place: without this, the message
     * that made the person mute one program would also keep the next program
     * from being announced until that limit ran out.
     */
    isNewsBesideMute(subject, connection = null) {
      const at = now();
      if (!subject || find(subject, at)) return false;
      const there = findShared(subject, connection);
      return !there.mutes.length
        && (there.beside || mutes.some(mute => isActive(mute, at) && besides(mute.subject, subject)));
    },
  };
}

/** What tells apart two things at one place, for a limit kept beside a mute. */
function newsKey(subject) {
  return JSON.stringify([
    subject.kind, subject.mac || subject.address, subject.agentId, subject.destination?.toLowerCase(),
    subject.program?.toLowerCase(), subject.ports,
  ]);
}

module.exports = {
  KINDS, DAY_CHOICES, DAY_MS, MAX_ACTIVE, NOTE_MAX, normalizeSubject, subjectOfEntry, subjectOfRow, covers, newsKey, createNotificationMutes,
};
