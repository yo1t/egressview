'use strict';

// Which entrances a router's settings leave open to the outside (P3-207):
// port forwards, whole devices exposed by static NAT and, on Cisco, the
// router's own administration services.
//
// **What is asked for.** Only `show` commands, each filtered on the router so
// that no line able to hold a password, key or SNMP community is ever sent to
// this Hub. `ip http` is spelled out per keyword for that reason (`ip http
// client password` exists), `sshd` is not asked for at all on a Yamaha (its
// host key is in the configuration), and for SNMP only whether the agent runs
// is read. Do not widen a pattern without checking what else it matches.
//
// **What this may claim.** "Open in the settings", never "reachable from the
// Internet": nothing here connects from outside, the far end may be down, and
// another router may stand in front. IPv6 is not covered and the UI says so.

const Database = require('better-sqlite3');
const { applyWalPragmas } = require('./sqlite-wal');

const READ_EVERY_MS = 60 * 60 * 1000;
// An entrance missing for less than this is not announced again when it
// returns, so one truncated reply or a router restart does not repeat it.
const REMEMBER_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 200;

// Remote administration, file sharing and databases: rarely meant to be open.
const SENSITIVE_PORTS = [22, 23, 135, 139, 445, 1433, 3306, 3389, 5432, 5900, 5985, 5986, 6379, 27017];
const PORT_NAMES = {
  telnet: 23, www: 80, domain: 53, smtp: 25, pop3: 110, ftp: 21, ntp: 123, snmp: 161, isakmp: 500,
  'non500-isakmp': 4500, ssh: 22, http: 80, https: 443,
};

const YAMAHA = {
  nat: 'show config | grep "nat descriptor"',
  filter: 'show config | grep "secure filter in"',
  upnp: 'show config | grep "upnp use"',
};
const CISCO = {
  nat: 'show running-config | include ^ip nat inside source static|^ip nat source static',
  interfaces: 'show running-config | include ^interface|^ ip nat outside|^ ip access-group|^ zone-member security',
  addresses: 'show ip interface brief',
  http: 'show running-config | include ^ip http server|^ip http secure-server|^ip http access-class',
  vty: 'show running-config | include ^line |^ access-class|^ transport input',
  snmp: 'show snmp | include agent not enabled|packets input',
};

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function isPrivateV4(address) {
  const [a, b] = String(address).split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** true or false when every address is known to be so, null when none is known. */
function allPrivate(addresses) {
  const known = addresses.filter(address => IPV4.test(address) && address !== '0.0.0.0');
  return known.length ? known.every(isPrivateV4) : null;
}

function linesOf(raw) {
  return String(raw || '').replace(/\r/g, '').replace(/---つづく---/g, '').split('\n');
}

function portRanges(port) {
  return String(port ?? '').split(',').map(part => {
    const [from, to] = part.split('-').map(value => PORT_NAMES[value] ?? Number(value));
    return [from, to ?? from];
  }).filter(([from, to]) => Number.isInteger(from) && Number.isInteger(to));
}

function isVpn(protocol, port) {
  if (['esp', 'ah', 'gre'].includes(protocol)) return true;
  const only = portRanges(port);
  const among = allowed => only.length > 0 && only.every(([from, to]) => from === to && allowed.includes(from));
  return (protocol === 'udp' && among([500, 1701, 4500])) || (protocol === 'tcp' && among([1723]));
}

function makeEntry({ kind, protocol = null, outsidePort = null, insideAddress = null, insidePort = null, filtered = null }) {
  const vpn = kind === 'port' && isVpn(protocol, insidePort);
  // The service behind the entrance is what matters, whatever port is outside.
  const sensitive = kind === 'port' && !vpn
    && portRanges(insidePort).some(([from, to]) => SENSITIVE_PORTS.some(port => port >= from && port <= to));
  return {
    id: [kind, protocol, outsidePort, insideAddress, insidePort].map(value => value ?? '').join('|'),
    kind: vpn ? 'vpn' : kind, protocol, outsidePort, insideAddress, insidePort, sensitive, filtered,
  };
}

/**
 * A Yamaha RTX's static entries, for the NAT descriptors applied to an
 * interface. A descriptor nobody applied opens nothing.
 */
function parseYamahaNat(raw, filterRaw = '') {
  const applied = new Map();
  const found = [];
  const filteredInterfaces = new Set();
  for (const line of linesOf(filterRaw)) {
    const m = line.match(/^\s*ip (\S+) secure filter in \S/);
    if (m) filteredInterfaces.add(m[1]);
  }
  for (const raw1 of linesOf(raw)) {
    const line = raw1.trim();
    let m = line.match(/^ip (\S+) nat descriptor ([\d ]+)/);
    if (m) {
      for (const number of m[2].trim().split(/\s+/)) applied.set(number, m[1]);
      continue;
    }
    m = line.match(/^nat descriptor masquerade static (\d+) \d+ (\d+(?:\.\d+){3}) ([a-z0-9]+)(?:\s+(\S+))?/i);
    if (m) {
      const [outer, inner] = m[4]?.includes('=') ? m[4].split('=') : [m[4], m[4]];
      found.push([m[1], {
        kind: 'port', protocol: m[3].toLowerCase(), insideAddress: m[2],
        outsidePort: outer || null, insidePort: inner || null,
      }]);
      continue;
    }
    m = line.match(/^nat descriptor static (\d+) \d+ [^\s=]+=(\d+(?:\.\d+){3}(?:\/\S+)?)(?:\s+(\d+))?/);
    if (m) {
      const many = m[3] && Number(m[3]) > 1 ? ` +${Number(m[3]) - 1}` : '';
      found.push([m[1], { kind: 'host', insideAddress: `${m[2]}${many}` }]);
      continue;
    }
    m = line.match(/^nat descriptor masquerade incoming (\d+) (forward|through)(?:\s+(\d+(?:\.\d+){3}))?/);
    if (m) found.push([m[1], { kind: 'default', insideAddress: m[3] || null }]);
  }
  const entries = found.filter(([number]) => applied.has(number))
    .map(([number, entry]) => makeEntry({ ...entry, filtered: filteredInterfaces.has(applied.get(number)) }));
  return { entries, descriptors: [...applied.keys()] };
}

/** The outside addresses in `show nat descriptor address N`. */
function parseYamahaOutside(raw) {
  const addresses = [];
  for (const line of linesOf(raw)) {
    const m = line.match(/^\s*(?:外側アドレス|Outer address)[^:]*:\s*(.*)$/i);
    if (m) addresses.push(...(m[1].match(/\d{1,3}(?:\.\d{1,3}){3}/g) || []));
  }
  return addresses;
}

function parseCiscoNat(raw, { filtered = null } = {}) {
  const entries = [];
  const outside = [];
  for (const line of linesOf(raw)) {
    const m = line.match(/^ip nat (?:inside )?source static (.+?)\s*$/);
    if (!m) continue;
    const words = m[1].split(/\s+/);
    if (['tcp', 'udp'].includes(words[0])) {
      const [protocol, insideAddress, insidePort, target] = words;
      const outsidePort = target === 'interface' ? words[5] : words[4];
      if (IPV4.test(target)) outside.push(target);
      entries.push(makeEntry({ kind: 'port', protocol, insideAddress, insidePort, outsidePort: outsidePort || insidePort, filtered }));
    } else if (['esp', 'ah', 'gre'].includes(words[0])) {
      entries.push(makeEntry({ kind: 'port', protocol: words[0], insideAddress: words[1], filtered }));
    } else if (words[0] === 'network') {
      const mask = words.slice(3).find(word => /^\/\d+$|^255\./.test(word)) || '';
      if (IPV4.test(words[2])) outside.push(words[2]);
      entries.push(makeEntry({ kind: 'host', insideAddress: `${words[1]}${mask.startsWith('/') ? mask : mask && ` ${mask}`}`, filtered }));
    } else if (IPV4.test(words[0])) {
      if (IPV4.test(words[1])) outside.push(words[1]);
      entries.push(makeEntry({ kind: 'host', insideAddress: words[0], filtered }));
    }
  }
  return { entries, outside };
}

/** The NAT outside interfaces, and whether each one filters what comes in. */
function parseCiscoInterfaces(raw) {
  const outside = [];
  let current = null;
  for (const line of linesOf(raw)) {
    const m = line.match(/^interface (\S+)/);
    if (m) current = { name: m[1], outside: false, filtered: false };
    else if (current && /^ ip nat outside/.test(line)) { current.outside = true; outside.push(current); }
    else if (current && (/^ ip access-group \S+ in\b/.test(line) || /^ zone-member security/.test(line))) current.filtered = true;
  }
  return outside.map(({ name, filtered }) => ({ name, filtered }));
}

function parseCiscoAddresses(raw, names) {
  const out = [];
  for (const line of linesOf(raw)) {
    const [name, address] = line.trim().split(/\s+/);
    if (names.includes(name) && IPV4.test(address || '')) out.push(address);
  }
  return out;
}

/**
 * The administration services a Cisco router offers. `restricted`: true when
 * an access list names who may connect, false when none does, null when it
 * was not read.
 */
function parseCiscoServices({ http = '', vty = '', snmp = '' }) {
  const services = [];
  const httpLines = linesOf(http);
  const httpRestricted = httpLines.some(line => /^ip http access-class \S/.test(line));
  if (httpLines.some(line => /^ip http server/.test(line))) services.push({ service: 'http', restricted: httpRestricted });
  if (httpLines.some(line => /^ip http secure-server/.test(line))) services.push({ service: 'https', restricted: httpRestricted });

  const lines = [];
  for (const line of linesOf(vty)) {
    if (/^line /.test(line)) lines.push({ vty: /^line vty/.test(line), transport: null, restricted: false });
    const current = lines[lines.length - 1];
    if (!current) continue;
    const transport = line.match(/^ transport input (.+?)\s*$/);
    if (transport) current.transport = transport[1].split(/\s+/);
    if (/^ access-class \S+ in\b/.test(line)) current.restricted = true;
  }
  for (const service of ['ssh', 'telnet']) {
    // With no `transport input` line the default depends on the release, so
    // it is left out rather than guessed.
    const open = lines.filter(line => line.vty && (line.transport?.includes(service) || line.transport?.includes('all')));
    if (open.length) services.push({ service, restricted: open.every(line => line.restricted) });
  }
  if (/packets input/i.test(snmp) && !/agent not enabled/i.test(snmp)) services.push({ service: 'snmp', restricted: null });
  return services;
}

function assertYamaha(raw) {
  // Printed before the matches, and before nothing when there are none. Its
  // absence means the command was refused, which must not read as "none open".
  if (!/Searching/i.test(String(raw))) throw new Error('configuration not readable');
  return raw;
}

function assertCisco(raw) {
  if (/^%\s*(Invalid|Incomplete|Ambiguous|Authorization|Unrecognized)/mi.test(String(raw))) throw new Error('configuration not readable');
  return raw;
}

/** @param {(command: string) => Promise<string>} exec */
async function readYamaha(exec) {
  const nat = assertYamaha(await exec(YAMAHA.nat));
  const filter = assertYamaha(await exec(YAMAHA.filter));
  const upnpRaw = assertYamaha(await exec(YAMAHA.upnp));
  const { entries, descriptors } = parseYamahaNat(nat, filter);
  const upnp = linesOf(upnpRaw).some(line => /^\s*upnp use on/.test(line));
  const outside = [];
  if (entries.length || upnp) {
    for (const number of descriptors) outside.push(...parseYamahaOutside(await exec(`show nat descriptor address ${number}`)));
  }
  return { entries, services: [], upnp, behindNat: allPrivate(outside) };
}

async function readCisco(exec) {
  const interfaces = parseCiscoInterfaces(assertCisco(await exec(CISCO.interfaces)));
  const filtered = interfaces.length ? interfaces.every(item => item.filtered) : null;
  const { entries, outside } = parseCiscoNat(assertCisco(await exec(CISCO.nat)), { filtered });
  const http = assertCisco(await exec(CISCO.http));
  const vty = assertCisco(await exec(CISCO.vty));
  // Refused on some images; the rest is still worth showing.
  const snmp = await exec(CISCO.snmp);
  const addresses = interfaces.length
    ? parseCiscoAddresses(assertCisco(await exec(CISCO.addresses)), interfaces.map(item => item.name)) : [];
  const services = parseCiscoServices({ http, vty, snmp }).map(item => ({ ...item, filtered }));
  return { entries, services, upnp: false, behindNat: allPrivate([...addresses, ...outside]) };
}

const READERS = { yamaha: readYamaha, cisco: readCisco };

/** Everything that opens an entrance, keyed so that a change can be noticed. */
function openings(reading) {
  return [
    ...reading.entries.map(entry => [entry.id, { type: 'entry', ...entry }]),
    ...reading.services.filter(item => item.restricted !== true)
      .map(item => [`service|${item.service}`, { type: 'service', ...item }]),
    ...(reading.upnp ? [['upnp', { type: 'upnp' }]] : []),
  ];
}

/**
 * What each router last said and which openings were already known. Kept in
 * this Hub's database, one row per router, so an entrance opened while the
 * Hub was stopped is still noticed. The first reading is the baseline: it is
 * shown, and not announced.
 */
function createExposureWatch({ now = () => Date.now() } = {}) {
  const records = new Map();
  let db = null;

  function persist(id, record) {
    if (!db) return;
    db.prepare(`
      INSERT INTO router_exposures (routerId, kind, readAt, reading, known) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (routerId) DO UPDATE SET kind = excluded.kind, readAt = excluded.readAt,
        reading = excluded.reading, known = excluded.known
    `).run(id, record.kind, record.readAt, JSON.stringify(record.reading), JSON.stringify([...record.known]));
  }

  return {
    initDb(dbPath) {
      db = new Database(dbPath);
      applyWalPragmas(db);
      db.pragma('busy_timeout = 5000');
      db.exec(`
        CREATE TABLE IF NOT EXISTS router_exposures (
          routerId TEXT PRIMARY KEY,
          kind     TEXT NOT NULL,
          readAt   INTEGER NOT NULL,
          reading  TEXT NOT NULL,
          known    TEXT NOT NULL
        )
      `);
      for (const row of db.prepare('SELECT * FROM router_exposures').all()) {
        try {
          records.set(row.routerId, {
            kind: row.kind, readAt: row.readAt, attemptedAt: row.readAt, error: null,
            reading: JSON.parse(row.reading), known: new Map(JSON.parse(row.known)),
          });
        } catch { /* unreadable: the next reading is a new baseline */ }
      }
    },
    closeDb() {
      if (db) { try { db.close(); } catch { /* already closed */ } db = null; }
    },
    supports(kind) { return !!READERS[kind]; },
    isDue(id, kind) {
      if (!READERS[kind]) return false;
      const record = records.get(id);
      return !record || now() - record.attemptedAt >= READ_EVERY_MS;
    },
    read(kind, exec) { return READERS[kind](exec); },
    /** Stores a reading. Returns the openings not known before. */
    record(id, kind, reading) {
      const previous = records.get(id);
      const at = now();
      const bounded = { ...reading, entries: reading.entries.slice(0, MAX_ENTRIES), entryCount: reading.entries.length };
      const known = new Map([...(previous?.known || [])].filter(([, seenAt]) => at - seenAt < REMEMBER_MS));
      const current = openings(reading);
      const fresh = previous?.known ? current.filter(([key]) => !known.has(key)).map(([, opening]) => opening) : [];
      for (const [key] of current) known.set(key, at);
      const record = { kind, reading: bounded, readAt: at, attemptedAt: at, error: null, known };
      records.set(id, record);
      persist(id, record);
      return fresh;
    },
    recordError(id, kind, error) {
      records.set(id, {
        kind, reading: null, readAt: null, known: null, ...records.get(id),
        attemptedAt: now(), error: String(error?.message || error || 'error').slice(0, 200),
      });
    },
    get(id) {
      const record = records.get(id);
      return record ? { reading: record.reading, readAt: record.readAt, error: record.error } : null;
    },
    forget(id) {
      records.delete(id);
      db?.prepare('DELETE FROM router_exposures WHERE routerId = ?').run(id);
    },
  };
}

module.exports = {
  YAMAHA, CISCO, READ_EVERY_MS, REMEMBER_MS,
  parseYamahaNat, parseYamahaOutside, parseCiscoNat, parseCiscoInterfaces, parseCiscoAddresses, parseCiscoServices,
  readYamaha, readCisco, createExposureWatch,
};
