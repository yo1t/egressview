'use strict';

// Which firmware each router runs, and whether a published advisory covers
// it (P3-201).
//
// The routers this Hub polls sit at the edge of the network, and edge devices
// were 14% of the vulnerabilities exploited in 2026. The Hub already logs in
// to read connection tables; reading the firmware revision takes one more
// read-only command, once a day.
//
// **What this may claim.** "Affected" only when an advisory in the table
// names the model and the revision is older than the fixed one. The table is
// incomplete by construction, so "no advisory in the table" is reported as
// exactly that, with the date it was checked and a link to the vendor's
// list -- never as "safe".
//
// For Cisco the table holds the releases Cisco lists as affected by each
// vulnerability in CISA's KEV (P3-204, scripts/build-cisco-kev-releases.js).
// The match is exact, never a range. It says the release is on the list; it
// cannot say whether the feature concerned is in use, so the condition goes
// with it. KEV entries with no release list are counted as unchecked.

const advisories = require('./data/router-advisories.json');
const ciscoKev = require('./data/cisco-kev-releases.json');
const { normalizeCiscoRelease } = require('./cisco-releases');

const REFRESH_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 60 * 60 * 1000;
const CISCO_SOFTWARE_CHECKER = 'https://sec.cloudapps.cisco.com/security/center/softwarechecker.x';

const COMMANDS = {
  yamaha: 'show environment',
  cisco: 'show version',
};

/**
 * `show environment` on a Yamaha RTX:
 *   RTX830 BootROM Ver. 1.01
 *   RTX830 Rev.15.02.30 (Fri Nov 10 15:56:24 2023)
 *   main=RTX830 ver=00 serial=...
 */
function parseYamahaEnvironment(raw) {
  const textValue = String(raw || '');
  const rev = textValue.match(/^\s*([A-Za-z][A-Za-z0-9-]*)\s+Rev\.(\d+\.\d+\.\d+)/m);
  if (rev) return { model: rev[1], version: rev[2] };
  const main = textValue.match(/\bmain=([A-Za-z][A-Za-z0-9-]*)/);
  const bare = textValue.match(/\bRev\.(\d+\.\d+\.\d+)/);
  if (main && bare) return { model: main[1], version: bare[1] };
  return null;
}

/**
 * `show version` on Cisco IOS / IOS XE:
 *   Cisco IOS Software, C880 Software (C880DATA-UNIVERSALK9-M), Version 15.4(3)M2, RELEASE SOFTWARE (fc2)
 *   Cisco IOS XE Software, Version 17.03.04a
 *   cisco C891FJ-K9 (revision 1.0) with 488524K/35763K bytes of memory.
 */
function parseCiscoVersion(raw) {
  const textValue = String(raw || '');
  let train = null;
  if (/Cisco IOS XR Software/i.test(textValue)) train = 'IOS XR';
  else if (/Cisco IOS[ -]XE Software/i.test(textValue)) train = 'IOS XE';
  else if (/Cisco IOS Software/i.test(textValue) || /\bIOS \(tm\)/i.test(textValue)) train = 'IOS';
  if (!train) return null;
  const xe = textValue.match(/Cisco IOS[ -]XE Software,?\s+Version\s+([^\s,]+)/i);
  const any = textValue.match(/\bVersion\s+([0-9][^\s,]*)/i);
  const version = (train === 'IOS XE' && xe ? xe[1] : any?.[1]) || null;
  const model = textValue.match(/^\s*cisco\s+([A-Za-z0-9][\w/-]*)\s*\(/im)?.[1] || null;
  if (!version) return null;
  return { model, version, train };
}

function parseFirmware(kind, raw) {
  if (kind === 'yamaha') return parseYamahaEnvironment(raw);
  if (kind === 'cisco') return parseCiscoVersion(raw);
  return null;
}

function revisionParts(version) {
  const m = String(version || '').match(/^(?:Rev\.)?(\d+)\.(\d+)\.(\d+)$/);
  return m ? m.slice(1).map(Number) : null;
}

/** -1, 0 or 1; null when either is not a Yamaha revision. */
function compareYamahaRevisions(a, b) {
  const pa = revisionParts(a);
  const pb = revisionParts(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/** Advisories in the table whose fixed revision is newer than `version`. */
function yamahaAdvisoriesFor(model, version) {
  const key = String(model || '').toUpperCase();
  const out = [];
  for (const advisory of advisories.yamaha) {
    const fixedEntry = Object.entries(advisory.fixed).find(([name]) => name.toUpperCase() === key);
    if (!fixedEntry) continue;
    const fixedIn = fixedEntry[1];
    if (compareYamahaRevisions(version, fixedIn) === -1) {
      out.push({
        id: advisory.id, cve: advisory.cve, published: advisory.published,
        url: advisory.url, fixedIn,
      });
    }
  }
  return out;
}

/** Whether a KEV product name covers a Cisco software family. */
function ciscoProductCovers(product, train) {
  const p = String(product || '').toLowerCase();
  // "IOS, XR, and XE Software" names the families without repeating IOS.
  if (train === 'IOS XR') return /\bios[ -]?xr\b/.test(p) || (/\bios\b/.test(p) && /\bxr\b/.test(p));
  if (train === 'IOS XE') return /\bios[ -]?xe\b/.test(p) || (/\bios\b/.test(p) && /\bxe\b/.test(p));
  // Classic IOS: the word IOS on its own, not as part of IOS XE/XR only.
  return /\bios\b(?![ -]?x[er]\b)/.test(p);
}

const CISCO_FAMILY = { IOS: 'ios', 'IOS XE': 'iosXe' };

/** KEV vulnerabilities whose Cisco advisory names exactly this release. */
function ciscoKevFor({ version, train }) {
  const family = CISCO_FAMILY[train];
  if (!family) return [];
  const release = normalizeCiscoRelease(version);
  const releases = ciscoKev.releases[family];
  const indexes = Object.hasOwn(releases, release) ? releases[release] : [];
  // The fixed releases on file are those of the mainline (M) train only.
  const mainline = family === 'ios' && /\)M\d*[a-z]?$/.test(release);
  return indexes.map(index => {
    const entry = ciscoKev.entries[index];
    return {
      id: entry.cve, cve: [entry.cve], name: entry.name, url: entry.url,
      condition: entry.condition || null,
      fixedIn: (mainline && entry.fixedIn) || null,
    };
  });
}

/** Whether the table can answer for this CVE on this software family. */
function ciscoKevCovers(cveID, train) {
  const family = CISCO_FAMILY[train];
  return !!family && ciscoKev.entries.some(entry => entry.cve === cveID && entry.families.includes(family));
}

/**
 * The whole verdict for one router's firmware.
 * @param {{ kind, firmware: { model, version, train? } | null }} input
 * @param {{ findKevEntries?: Function }} deps
 */
function evaluate({ kind, firmware }, { findKevEntries = () => [] } = {}) {
  if (!firmware) return null;
  if (kind === 'yamaha') {
    const affected = yamahaAdvisoriesFor(firmware.model, firmware.version);
    return {
      kind,
      verdict: affected.length ? 'affected' : 'none-in-table',
      affected,
      tableCheckedAt: advisories.checkedAt,
      vendorUrl: advisories.indexUrl,
    };
  }
  if (kind === 'cisco') {
    const kevEntries = findKevEntries({
      vendorTest: vendor => /^cisco\b/i.test(String(vendor || '')),
      productTest: product => ciscoProductCovers(product, firmware.train),
    });
    const affected = ciscoKevFor(firmware);
    const unchecked = kevEntries.filter(entry => !ciscoKevCovers(entry.cveID, firmware.train));
    // An entry KEV gained after the table was built is news nobody has looked
    // at; an old one without a release list will stay unanswered.
    const uncheckedNew = unchecked.filter(entry => String(entry.dateAdded || '') > ciscoKev.checkedAt);
    let verdict = 'none-in-table';
    if (affected.length) verdict = 'affected';
    else if (uncheckedNew.length || !CISCO_FAMILY[firmware.train]) verdict = 'check-with-vendor';
    return {
      kind,
      verdict,
      affected,
      uncheckedCount: unchecked.length,
      tableCheckedAt: ciscoKev.checkedAt,
      kevCount: kevEntries.length,
      kevLatest: kevEntries.slice(0, 5).map(entry => ({
        cveID: entry.cveID, product: entry.product, dateAdded: entry.dateAdded,
        vulnerabilityName: entry.vulnerabilityName,
      })),
      vendorUrl: CISCO_SOFTWARE_CHECKER,
    };
  }
  return null;
}

/**
 * Per-router state: what was read, when, and why not. Kept in memory; one
 * read a day costs one command, so nothing needs to survive a restart.
 */
function createFirmwareWatch({ now = () => Date.now() } = {}) {
  const records = new Map();
  return {
    commandFor(kind) { return COMMANDS[kind] || null; },
    isDue(id, kind) {
      if (!COMMANDS[kind]) return false;
      const record = records.get(id);
      if (!record) return true;
      const age = now() - (record.attemptedAt || 0);
      // A failed read is retried within the hour even when an older one is kept.
      return record.error ? age >= RETRY_MS : age >= REFRESH_MS;
    },
    /** Records a command's output; returns the parsed firmware or null. */
    record(id, kind, raw) {
      const firmware = parseFirmware(kind, raw);
      const previous = records.get(id);
      records.set(id, {
        kind,
        firmware: firmware || previous?.firmware || null,
        readAt: firmware ? now() : previous?.readAt || null,
        attemptedAt: now(),
        error: firmware ? null : 'unrecognised-output',
      });
      return firmware;
    },
    recordError(id, kind, error) {
      const previous = records.get(id);
      records.set(id, {
        kind,
        firmware: previous?.firmware || null,
        readAt: previous?.readAt || null,
        attemptedAt: now(),
        error: String(error?.message || error || 'error').slice(0, 200),
      });
    },
    get(id) { return records.get(id) || null; },
    forget(id) { records.delete(id); },
    list() { return [...records].map(([id, record]) => ({ id, ...record })); },
  };
}

module.exports = {
  COMMANDS,
  CISCO_SOFTWARE_CHECKER,
  ADVISORY_TABLE_CHECKED_AT: advisories.checkedAt,
  ADVISORY_INDEX_URL: advisories.indexUrl,
  parseYamahaEnvironment,
  parseCiscoVersion,
  parseFirmware,
  compareYamahaRevisions,
  yamahaAdvisoriesFor,
  ciscoProductCovers,
  ciscoKevFor,
  ciscoKevCovers,
  evaluate,
  createFirmwareWatch,
};
