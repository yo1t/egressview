'use strict';

// Destinations no device in the house had used before, which two or more
// devices started using on the same day (P3-195). One device's part can be too
// small to stand out in its own list. A sign to look, not a verdict: an app
// update, or two people opening the same app, looks the same.
//
// Fed row by row by the pass in daily-changes.js, so the table is read once
// for both lists. Routers and Agents are taken together here, which that list
// never does; what is counted is devices, never connections or bytes, so a
// flow both of them saw cannot count twice.
//
// Why the list is cut the way it is, measured on the production Hub
// (2026-12-29, about 1,000,000 rows):
//   - Every new address reached by two devices: 27 to 111 a day, nearly all of
//     them the big clouds'. So an address counts only when few devices had
//     used its owner before, or when its port is new to the devices as well.
//     The rest cannot be told from ordinary use, and the screen says so.
//   - One computer on a cable, on Wi-Fi and with a virtual machine is several
//     MAC addresses. Counted apart they about doubled the list.
//     What the same Agent reports is one computer, and so are two that keep
//     reaching the same new addresses within minutes of each other. The second
//     rule is a guess, so the screen names whom it joined.

const { isPrivateDestination, HOUR_MS } = require('./agent-app-bytes');
const { isSpecialUseAddress } = require('./special-use-address');
const { ownerFamily } = require('./owner-families');

const DAY_MS = 24 * HOUR_MS;
const MIN_HISTORY_MS = 7 * DAY_MS;
const COMMON_PORTS = new Set([80, 443, 53, 123, 853]);
const DYNAMIC_PORT_FLOOR = 49152;
const NTP_PORT = 123;
// An owner more devices than this had used before is an everyday one.
const RARE_OWNER_MAX_DEVICES = 9;
// Two that started on this many new addresses within minutes of each other,
// and on this share of the new addresses of the one with fewer.
const TOGETHER_MS = 6 * 60 * 1000;
const TOGETHER_MIN = 20;
const TOGETHER_SHARE = 0.3;
// A destination many devices reached says nothing about any two of them.
const TOGETHER_MAX_DEVICES = 12;
// One MAC holding more addresses than this in a day speaks for others.
const MAX_ADDRESSES_PER_DEVICE = 4;
const MAX_LISTED = 12;
const MAX_VALUES = 5;
const MAX_DEVICES_LISTED = 12;

const PRIVATE_SRC = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/;

function usableMac(mac) {
  const value = String(mac || '').toLowerCase();
  return /[1-9a-f]/.test(value) && value !== 'ff:ff:ff:ff:ff:ff' ? value : null;
}

const earliest = (map, key, at) => {
  const known = map.get(key);
  if (known === undefined || at < known) map.set(key, at);
};

// The name or owner an address was first seen with, whatever order the rows
// come in: rows are added again when they change.
function noteText(target, field, value, at) {
  const known = target[field];
  if (known !== null && (at > target[`${field}At`] || (at === target[`${field}At`] && value >= known))) return;
  target[field] = value;
  target[`${field}At`] = at;
}

/** Keys that stand for the same thing, found through a chain of parents. */
function createGroups() {
  const parent = new Map();
  const root = key => {
    let at = key;
    while (parent.has(at)) at = parent.get(at);
    return at;
  };
  const join = (a, b) => {
    const [first, second] = [root(a), root(b)];
    if (first !== second) parent.set(second, first);
  };
  return { root, join };
}

/**
 * @param {{ since: number }} range  days before `since` are never asked about
 * @returns {{ add, finish, find }}  `add` takes every row of `connections`, and
 *   a row again once it changed; `finish` settles what was added so far
 */
function createSharedDestinations({ since }) {
  const devices = new Map();
  const local = new Map();
  // Per address: null once anything had used it before `since`, for then it
  // can never be new on a day that is asked about.
  const targets = new Map();
  // Those that two devices reached: only they can be listed.
  let listed = [];
  const owners = new Map();
  const families = new Map();
  let groups = createGroups();
  let guessed = [];

  const isLocal = dst => {
    let known = local.get(dst);
    if (known === undefined) {
      known = isPrivateDestination(dst) || isSpecialUseAddress(dst);
      local.set(dst, known);
    }
    return known;
  };

  const familyOf = org => {
    if (!org) return null;
    if (!families.has(org)) families.set(org, ownerFamily(org));
    return families.get(org);
  };

  function add(row) {
    if (!PRIVATE_SRC.test(row.src) || row.firstSeen == null || isLocal(row.dst)) return;
    const at = row.firstSeen;
    const mac = usableMac(row.srcMac);
    const key = mac || (row.agentHost ? `agent ${row.agentHost}` : null);
    let device = null;
    if (key) {
      device = devices.get(key);
      if (!device) {
        device = { key, mac: mac ? row.srcMac : null, first: at, last: 0, name: null, nameAt: 0, hosts: new Set(), addresses: new Map(), ports: new Map() };
        devices.set(key, device);
      }
      device.first = Math.min(device.first, at);
      device.last = Math.max(device.last, row.lastSeen);
      if (row.name && row.lastSeen >= device.nameAt) { device.name = row.name; device.nameAt = row.lastSeen; }
      if (row.agentHost) device.hosts.add(row.agentHost);
      const span = device.addresses.get(row.src);
      if (!span) device.addresses.set(row.src, { first: at, last: row.lastSeen });
      else { span.first = Math.min(span.first, at); span.last = Math.max(span.last, row.lastSeen); }
      if (row.dport < DYNAMIC_PORT_FLOOR && !COMMON_PORTS.has(row.dport)) earliest(device.ports, row.dport, at);
      const owner = familyOf(row.org);
      if (owner) {
        if (!owners.has(owner)) owners.set(owner, new Map());
        earliest(owners.get(owner), key, at);
      }
    }
    if (at < since) { targets.set(row.dst, null); return; }
    let target = targets.get(row.dst);
    if (target === null) return;
    if (!target) {
      target = { address: row.dst, first: at, host: null, hostAt: 0, org: null, orgAt: 0, uses: null };
      targets.set(row.dst, target);
    }
    // Also from a row whose device is unknown: someone had used it.
    target.first = Math.min(target.first, at);
    if (row.dstHost && row.dstHost !== row.dst) noteText(target, 'host', row.dstHost, at);
    if (row.org) noteText(target, 'org', row.org, at);
    // The clock's servers come from a pool that hands out new ones all the time.
    if (!device || row.dport === NTP_PORT) return;
    target.uses ??= new Map();
    let use = target.uses.get(key);
    if (!use) { use = { at: Infinity, ports: new Map() }; target.uses.set(key, use); }
    if (at < use.at) Object.assign(use, { at, ip: row.src, process: row.process || null, agentHost: row.agentHost || null });
    if (row.dport < DYNAMIC_PORT_FLOOR) earliest(use.ports, row.dport, at);
  }

  function joinSameAgent() {
    const byHost = new Map();
    for (const device of devices.values()) {
      // More than one Agent behind one MAC is a repeater, not one computer.
      if (device.hosts.size !== 1) continue;
      const [host] = device.hosts;
      if (byHost.has(host)) groups.join(byHost.get(host), device.key);
      else byHost.set(host, device.key);
    }
  }

  function joinTogether() {
    const totals = new Map();
    const together = new Map();
    for (const target of targets.values()) {
      if (!target?.uses) continue;
      const { uses } = target;
      const list = [...uses];
      for (const [key] of list) totals.set(key, (totals.get(key) || 0) + 1);
      if (list.length > TOGETHER_MAX_DEVICES) continue;
      for (let a = 0; a < list.length; a += 1) {
        for (let b = a + 1; b < list.length; b += 1) {
          if (Math.abs(list[a][1].at - list[b][1].at) > TOGETHER_MS) continue;
          const pair = [list[a][0], list[b][0]].sort().join('\n');
          together.set(pair, (together.get(pair) || 0) + 1);
        }
      }
    }
    for (const [pair, count] of together) {
      const [a, b] = pair.split('\n');
      if (count < TOGETHER_MIN || count < Math.min(totals.get(a), totals.get(b)) * TOGETHER_SHARE) continue;
      if (groups.root(a) === groups.root(b)) continue;
      groups.join(a, b);
      guessed.push([a, b]);
    }
  }

  /** Settles which keys are one device, from every row so far. */
  function finish() {
    groups = createGroups();
    guessed = [];
    joinSameAgent();
    joinTogether();
    listed = [...targets.values()].filter(target => target?.uses?.size > 1);
    local.clear();
  }

  const label = key => {
    const device = devices.get(key);
    const newest = [...device.addresses].sort((a, b) => b[1].last - a[1].last)[0][0];
    return {
      mac: device.mac, ip: newest,
      name: device.hosts.size === 1 ? [...device.hosts][0] : device.name && device.name.replace(/\.local$/, ''),
    };
  };

  function find({ from, to }) {
    const firstOf = new Map();
    const repeaters = new Set();
    for (const device of devices.values()) {
      earliest(firstOf, groups.root(device.key), device.first);
      const inDay = [...device.addresses.values()].filter(span => span.first < to && span.last >= from);
      if (inDay.length > MAX_ADDRESSES_PER_DEVICE) repeaters.add(device.key);
    }
    const usersBefore = org => {
      const users = new Set();
      for (const [key, at] of owners.get(familyOf(org)) || []) if (at < from) users.add(groups.root(key));
      return users.size;
    };
    const portIsNew = (root, port) => {
      for (const device of devices.values()) {
        if (groups.root(device.key) === root && device.ports.get(port) < from) return false;
      }
      return true;
    };
    const found = new Map();
    for (const target of listed) {
      if (target.first < from || target.first >= to) continue;
      const users = new Map();
      for (const [key, use] of target.uses) {
        const root = groups.root(key);
        if (use.at >= to || repeaters.has(key) || from - firstOf.get(root) < MIN_HISTORY_MS) continue;
        const known = users.get(root);
        if (!known || use.at < known.use.at) users.set(root, { key, use, ports: known ? known.ports : new Set() });
        for (const [port, at] of use.ports) if (at < to) users.get(root).ports.add(port);
      }
      if (users.size < 2) continue;
      const ownerUsers = target.org ? usersBefore(target.org) : 0;
      let kind = 'destination';
      let ports = [...new Set([...users.values()].flatMap(user => [...user.ports]))];
      if (ownerUsers > RARE_OWNER_MAX_DEVICES) {
        kind = 'port';
        ports = ports.filter(port => !COMMON_PORTS.has(port)
          && [...users].filter(([root, user]) => user.ports.has(port) && portIsNew(root, port)).length > 1);
        if (!ports.length) continue;
        for (const [root, user] of users) {
          if (!ports.some(port => user.ports.has(port) && portIsNew(root, port))) users.delete(root);
        }
      }
      // One owner's several addresses are one thing to look at.
      const id = `${kind}\n${familyOf(target.org) || target.address}${kind === 'port' ? `\n${Math.min(...ports)}` : ''}`;
      let entry = found.get(id);
      if (!entry) {
        entry = { kind, org: target.org, ownerUsers, ports: new Set(), targets: [], devices: new Map() };
        found.set(id, entry);
      }
      entry.targets.push({ address: target.address, host: target.host, at: target.first });
      for (const port of ports) entry.ports.add(port);
      for (const [root, { key, use }] of users) {
        const known = entry.devices.get(root);
        if (!known || use.at < known.at) entry.devices.set(root, { key, target: target.address, ...use });
      }
    }
    const entries = [...found.values()].map(entry => {
      const list = [...entry.devices.values()].sort((a, b) => a.at - b.at);
      const ports = [...entry.ports].sort((a, b) => a - b);
      return {
        kind: entry.kind,
        org: entry.org,
        ownerUsers: entry.ownerUsers,
        targets: entry.targets.sort((a, b) => a.at - b.at).slice(0, MAX_VALUES).map(({ address, host }) => ({ address, host })),
        targetCount: entry.targets.length,
        ports: ports.slice(0, MAX_VALUES),
        portCount: ports.length,
        firstAt: list[0].at,
        lastAt: list[list.length - 1].at,
        devices: list.slice(0, MAX_DEVICES_LISTED).map(use => ({
          ...label(use.key), ip: use.ip, at: use.at, target: use.target,
          source: use.agentHost ? 'agent' : 'router', process: use.agentHost ? use.process : null,
        })),
        deviceCount: list.length,
      };
    });
    entries.sort((a, b) => b.deviceCount - a.deviceCount || a.firstAt - b.firstAt);
    const joined = guessed.filter(pair => pair.every(key => {
      const { first, last } = devices.get(key);
      return first < to && last >= from;
    }));
    return {
      entries: entries.slice(0, MAX_LISTED),
      count: entries.length,
      joined: joined.slice(0, MAX_VALUES).map(pair => pair.map(label)),
    };
  }

  return { add, finish, find };
}

module.exports = { createSharedDestinations, MAX_LISTED, MAX_VALUES, MAX_DEVICES_LISTED };
