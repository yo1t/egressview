#!/usr/bin/env node
'use strict';

// Raises production dependencies that have a published advisory to a fixed
// version, in package.json and package-lock.json only. The daily dependency
// audit (.github/workflows/dependency-audit.yml) runs it and opens a pull
// request with the result; nothing here merges or deploys.
//
// `npm audit fix` alone is not enough: a version pinned exactly in "overrides"
// stays where it is, and Dependabot leaves it alone too. On 2026-12-31 the ws
// and hono advisories had to be fixed by hand for that reason.
//
// Usage: node scripts/fix-advisories.js [--dir <folder>] [--body <file>]
// Prints one JSON line: { changed, id, title, changes, remaining }.

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DAY_MS = 86_400_000;
const REGISTRY = 'https://registry.npmjs.org/';
// The wait before a fixed version may be taken. A fix for a high or critical
// advisory is taken at once; the others wait a day, so that a hijacked release
// has time to be found and pulled.
const WAIT_DAYS = { critical: 0, high: 0, moderate: 1, low: 1, info: 1 };
// npm before 11.10 ignores min-release-age without saying so.
const MIN_NPM = '11.10.0';

function parseVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(text).trim());
  if (!match) return null;
  return { parts: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: match[4] || '' };
}

// Prereleases are never candidates here, so they only need to sort before the
// release they lead to.
function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) throw new Error(`Not a version: ${left ? b : a}`);
  for (let i = 0; i < 3; i++) {
    if (left.parts[i] !== right.parts[i]) return left.parts[i] - right.parts[i];
  }
  if (left.prerelease === right.prerelease) return 0;
  if (!left.prerelease) return 1;
  if (!right.prerelease) return -1;
  return left.prerelease < right.prerelease ? -1 : 1;
}

// Advisory ranges are comparator lists (">=8.0.0 <8.23.4 || <7.5.16"). Anything
// else is refused rather than guessed at: a misread range would call a
// vulnerable version fixed.
function parseRange(range) {
  return String(range).split('||').map((set) => {
    const text = set.trim().replace(/(<=|>=|<|>|=)\s+/g, '$1');
    if (text === '*') return [];
    return text.split(/\s+/).map((comparator) => {
      const match = /^(<=|>=|<|>|=)?(\d\S*)$/.exec(comparator);
      if (!match || !parseVersion(match[2])) throw new Error(`Unreadable advisory range: "${range}"`);
      return { operator: match[1] || '=', version: match[2] };
    });
  });
}

function inRange(version, range) {
  return parseRange(range).some((comparators) => comparators.every(({ operator, version: bound }) => {
    const order = compareVersions(version, bound);
    if (operator === '<') return order < 0;
    if (operator === '<=') return order <= 0;
    if (operator === '>') return order > 0;
    if (operator === '>=') return order >= 0;
    return order === 0;
  }));
}

function advisoriesOf(audit) {
  const byPackage = new Map();
  for (const vulnerability of Object.values(audit.vulnerabilities || {})) {
    for (const via of vulnerability.via || []) {
      if (!via || typeof via !== 'object') continue;
      const list = byPackage.get(via.name) || [];
      if (!list.some((known) => known.url === via.url && known.range === via.range)) {
        list.push({ url: via.url, title: via.title, severity: via.severity, range: via.range });
      }
      byPackage.set(via.name, list);
    }
  }
  return byPackage;
}

function waitDays(advisories) {
  return Math.min(...advisories.map((advisory) => WAIT_DAYS[advisory.severity] ?? 1));
}

// The lowest fixed version of the same major: the smallest step away from what
// has been running. A fix only in a new major is left to a person.
function fixedVersion({ current, advisories, times, now }) {
  const major = parseVersion(current).parts[0];
  const wait = waitDays(advisories) * DAY_MS;
  return Object.keys(times)
    .filter((version) => {
      const parsed = parseVersion(version);
      return parsed && !parsed.prerelease && parsed.parts[0] === major
        && compareVersions(version, current) > 0
        && now - Date.parse(times[version]) >= wait
        && !advisories.some((advisory) => inRange(version, advisory.range));
    })
    .sort(compareVersions)[0] || null;
}

// Every exact pin in "overrides", nested ones included.
function exactPins(overrides, trail = []) {
  const pins = [];
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value && typeof value === 'object') {
      pins.push(...exactPins(value, [...trail, key]));
      continue;
    }
    if (!parseVersion(value)) continue;
    const selector = key === '.' ? trail[trail.length - 1] : key;
    const at = selector.indexOf('@', 1);
    pins.push({ name: at > 0 ? selector.slice(0, at) : selector, trail: [...trail, key], version: value });
  }
  return pins;
}

function raisePins({ manifest, advisories, timesOf, now }) {
  const raised = [];
  for (const pin of exactPins(manifest.overrides)) {
    const found = advisories.get(pin.name);
    if (!found || !found.some((advisory) => inRange(pin.version, advisory.range))) continue;
    const target = fixedVersion({ current: pin.version, advisories: found, times: timesOf(pin.name), now });
    if (!target) continue;
    let holder = manifest.overrides;
    for (const key of pin.trail.slice(0, -1)) holder = holder[key];
    holder[pin.trail[pin.trail.length - 1]] = target;
    raised.push({ name: pin.name, from: pin.version, to: target });
  }
  return raised;
}

function lockedPackages(lock) {
  const packages = new Map();
  for (const [location, entry] of Object.entries(lock.packages || {})) {
    if (!location || entry.link) continue;
    packages.set(location, {
      name: entry.name || location.slice(location.lastIndexOf('node_modules/') + 'node_modules/'.length),
      version: entry.version,
      resolved: entry.resolved,
      integrity: entry.integrity,
    });
  }
  return packages;
}

function lockChanges(before, after) {
  const old = lockedPackages(before);
  const current = lockedPackages(after);
  const changes = new Map();
  for (const location of new Set([...old.keys(), ...current.keys()])) {
    const from = old.get(location);
    const to = current.get(location);
    if (from && to && from.version === to.version) {
      // The same version with other contents is never an update.
      if (from.integrity !== to.integrity || from.resolved !== to.resolved) {
        throw new Error(`${to.name} ${to.version} changed its contents without changing its version`);
      }
      continue;
    }
    if (to && (!String(to.resolved).startsWith(REGISTRY) || !to.integrity)) {
      throw new Error(`${to.name} ${to.version} does not come from the npm registry with a checksum`);
    }
    const change = { name: (to || from).name, from: from?.version || null, to: to?.version || null };
    changes.set(JSON.stringify(change), change);
  }
  return [...changes.values()].sort((a, b) => a.name.localeCompare(b.name) || String(a.to).localeCompare(String(b.to)));
}

// The same set of changes gets the same id on any day, so tomorrow's run finds
// today's pull request instead of opening a second one.
function changeId(changes) {
  return crypto.createHash('sha256').update(JSON.stringify(changes)).digest('hex').slice(0, 10);
}

// Advisory titles and package names come from outside. In a code span neither a
// mention nor a link in them does anything.
function code(text) {
  return `\`${String(text ?? '').replace(/[`\r\n]+/g, ' ').trim().slice(0, 200)}\``;
}

function advisoryLines(byPackage) {
  const lines = [];
  for (const [name, advisories] of byPackage) {
    for (const advisory of advisories) {
      const link = /^https:\/\/github\.com\/advisories\/GHSA-[0-9a-z-]+$/.test(advisory.url || '') ? ` ${advisory.url}` : '';
      lines.push(`- ${code(name)} (${code(advisory.severity)}): ${code(advisory.title)}${link}`);
    }
  }
  return lines;
}

function pullRequestBody({ found, remaining, changes, now }) {
  const lines = [
    'The daily dependency audit found advisories in production dependencies and raised them to fixed versions. Only `package.json` and `package-lock.json` change.',
    '',
    '### Advisories found',
    '',
    ...advisoryLines(found),
    '',
    '### Changes',
    '',
    '| Package | From | To | Published |',
    '| --- | --- | --- | --- |',
  ];
  let majors = 0;
  for (const change of changes) {
    const days = change.published ? Math.floor((now - Date.parse(change.published)) / DAY_MS) : null;
    const age = days === null ? '—' : `${change.published.slice(0, 10)} (${days} days ago)`;
    const major = change.from && change.to && parseVersion(change.from)?.parts[0] !== parseVersion(change.to)?.parts[0];
    if (major) majors += 1;
    lines.push(`| ${code(change.name)} | ${change.from ? code(change.from) : 'new'} | ${change.to ? code(change.to) : 'removed'}${major ? ' **(major)**' : ''} | ${age} |`);
  }
  lines.push('');
  if (majors) lines.push('A new major can change how a package behaves. The packages that use it say they accept it, but read its release notes before merging.', '');
  if (remaining.size) {
    lines.push('### Not fixed here', '', 'There is no fixed version yet, it was published less than a day ago, or the packages in use do not accept it.', '', ...advisoryLines(remaining), '');
  }
  lines.push(
    '### Checked before this was opened',
    '',
    '- Every changed package comes from the npm registry with a checksum.',
    '- `npm audit signatures` verified the registry signatures, and the provenance of the packages that publish it.',
    '- No package\'s install script was run.',
    '',
    '### Left for you',
    '',
    '1. Select **Approve workflows to run** below. GitHub holds the tests of a pull request opened by a workflow until a person starts them.',
    '2. Merge once they pass, then deploy. Neither happens by itself.',
  );
  return `${lines.join('\n')}\n`;
}

function main(argv) {
  const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
  const dir = path.resolve(option('--dir') || path.join(__dirname, '..'));
  const now = Date.now();
  const npm = (args, { mayFail = false } = {}) => {
    try {
      return execFileSync('npm', args, { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      if (mayFail && error.stdout) return error.stdout;
      throw new Error(`npm ${args[0]} failed: ${error.stderr || error.message}`, { cause: error });
    }
  };
  const audit = () => {
    const result = JSON.parse(npm(['audit', '--omit=dev', '--json'], { mayFail: true }));
    // An audit that could not reach the registry has no vulnerabilities either.
    if (!result.vulnerabilities) throw new Error('npm audit returned no result');
    return result;
  };
  const read = (file) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  const cache = new Map();
  const timesOf = (name) => {
    if (!cache.has(name)) {
      const { created: _created, modified: _modified, ...times } = JSON.parse(npm(['view', name, 'time', '--json']));
      cache.set(name, times);
    }
    return cache.get(name);
  };

  const npmVersion = npm(['--version']).trim();
  if (compareVersions(npmVersion, MIN_NPM) < 0) throw new Error(`npm ${MIN_NPM} or newer is needed, this is ${npmVersion}`);

  const lockBefore = read('package-lock.json');
  const found = advisoriesOf(audit());
  if (!found.size) return { changed: false, changes: [], remaining: 0 };

  const manifest = read('package.json');
  if (raisePins({ manifest, advisories: found, timesOf, now }).length) {
    fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  const wait = Math.min(...[...found.values()].map(waitDays));
  const quiet = ['--package-lock-only', '--ignore-scripts', '--no-fund', `--min-release-age=${wait}`];
  npm(['install', '--no-audit', ...quiet]);
  // Fails when something stays vulnerable; what remains is read back below.
  npm(['audit', 'fix', '--omit=dev', ...quiet], { mayFail: true });

  const changes = lockChanges(lockBefore, read('package-lock.json'));
  const remaining = advisoriesOf(audit());
  if (!changes.length) return { changed: false, changes, remaining: remaining.size };
  for (const change of changes) change.published = change.to ? timesOf(change.name)[change.to] : null;

  const body = option('--body');
  if (body) fs.writeFileSync(body, pullRequestBody({ found, remaining, changes, now }));
  const fixed = [...found.keys()].filter((name) => !remaining.has(name));
  return {
    changed: true,
    id: changeId(changes.map(({ name, from, to }) => ({ name, from, to }))),
    title: `fix(deps): raise ${(fixed.length ? fixed : changes.map((change) => change.name)).slice(0, 4).join(', ')} for published advisories`,
    changes,
    remaining: remaining.size,
  };
}

if (require.main === module) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2))));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = {
  advisoriesOf, changeId, compareVersions, exactPins, fixedVersion, inRange, lockChanges, pullRequestBody, raisePins,
};
