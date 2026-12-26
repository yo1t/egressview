'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const threatIntel = require('../../src/threat-intel');
const { _applyFeedResults: apply, matchThreatIntel, reMatchConnections } = threatIntel;

const ok = data => ({ status: 'fulfilled', value: { data } });
const cutOff = { status: 'rejected', reason: new Error('stream has been aborted') };
const skipped = { status: 'skipped' };

// Two made-up hosts and one address that both lists carry.
const FOX_HEADER = '"first_seen_utc","ioc_id","ioc_value","ioc_type","threat_type","fk_malware","malware_alias","malware_printable","last_seen_utc","confidence_level","is_compromised"';
const fox = (value, type, compromised) => `"2026-12-26","1","${value}","${type}","x","y","None","Family","","100","${compromised}"`;
const THREATFOX = ok([
  FOX_HEADER,
  fox('https://github.com/z/q', 'url', 'False'),
  fox('https://shop.example.com/w', 'url', 'True'),
  fox('198.51.100.7:443', 'ip:port', 'False'),
].join('\n'));
const urlhaus = file => ok([
  `"2","2026-12-26","https://github.com/${file}","online"`,
  '"1","2026-12-01","https://shop.example.com/a","online"',
  '"0","2026-12-01","http://198.51.100.7/a","online"',
].join('\n'));

const connections = () => [
  { dst: '192.0.2.1', dstHost: 'github.com' },
  { dst: '192.0.2.2', dstHost: 'shop.example.com' },
  { dst: '198.51.100.7' },
];

describe('a verdict does not depend on which feed was fetched last', () => {
  beforeEach(() => threatIntel._resetForTest());
  afterEach(() => { threatIntel.closeDb(); threatIntel._resetForTest(); });

  it('stays the same when URLhaus fails and comes back', async () => {
    const seen = connections();
    apply([ok(''), THREATFOX, urlhaus('a.exe'), ok('')]);
    assert.equal((await reMatchConnections(seen)).length, 3);
    const first = structuredClone(seen);
    for (const feed of [cutOff, urlhaus('a.exe'), cutOff]) {
      apply([ok(''), THREATFOX, feed, ok('')]);
      assert.equal((await reMatchConnections(seen)).length, 0);
      assert.deepEqual(seen, first);
    }
  });

  it('uses the surer listing whichever list it is on', () => {
    apply([ok(''), THREATFOX, urlhaus('a.exe'), ok('')]);
    assert.equal(matchThreatIntel('192.0.2.2', 'shop.example.com').confidence, 'high');
    const sure = ok([FOX_HEADER, fox('evil.example.net', 'domain', 'False')].join('\n'));
    const known = ok('"1","2026-12-01","https://evil.example.net/a","online"');
    apply([ok(''), sure, known, ok('')]);
    assert.equal(matchThreatIntel('192.0.2.3', 'evil.example.net').source, 'urlhaus', 'equally sure');
    apply([ok(''), ok([FOX_HEADER, fox('evil.example.net', 'domain', 'True')].join('\n')), ok(''), ok('')]);
    assert.equal(matchThreatIntel('192.0.2.3', 'evil.example.net').confidence, 'low');
  });

  it('a weak report does not hide a known C2 address', () => {
    const weak = ok([FOX_HEADER, fox('http://203.0.113.9/a', 'url', 'True')].join('\n'));
    apply([ok(''), weak, ok(''), ok('')]);
    assert.equal(matchThreatIntel('203.0.113.9', null).confidence, 'low');
    apply([ok('2026-01-01 00:00:00,203.0.113.9,443,2026-01-02,online'), weak, ok(''), ok('')]);
    assert.equal(matchThreatIntel('203.0.113.9', null).source, 'feodo');
  });

  it('falls back to the other list when a host leaves one, even if only that one was fetched', () => {
    apply([ok(''), THREATFOX, urlhaus('a.exe'), ok('')]);
    apply([skipped, skipped, ok(''), skipped]);
    assert.equal(matchThreatIntel('192.0.2.2', 'shop.example.com')?.source, 'threatfox');
    assert.equal(matchThreatIntel('198.51.100.7', null)?.source, 'threatfox');
  });

  it('a new example URL is shown but is not a change', async () => {
    const seen = connections();
    apply([ok(''), THREATFOX, urlhaus('a.exe'), ok('')]);
    await reMatchConnections(seen);
    apply([ok(''), THREATFOX, urlhaus('b.exe'), ok('')]);
    assert.equal((await reMatchConnections(seen)).length, 0);
    assert.equal(seen[0].threat.url, 'https://github.com/b.exe');
  });

  it('is the same after a restart, from a cache written by an older Hub too', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'threat-verdict-'));
    const file = path.join(dir, 'hub.db');
    try {
      // The table as it was: one row per host.
      const old = new Database(file);
      old.exec(`CREATE TABLE threat_indicator_cache (kind TEXT NOT NULL, value TEXT NOT NULL, source TEXT NOT NULL,
        meta TEXT, fetchedAt INTEGER NOT NULL, PRIMARY KEY (kind, value));
        CREATE INDEX idx_threat_cache_source ON threat_indicator_cache(source);
        INSERT INTO threat_indicator_cache VALUES ('ip', '203.0.113.5', 'urlhaus', '{"tag":"kept"}', 1);`);
      old.close();
      assert.equal(threatIntel.initDb(file).restored, 1);
      assert.equal(matchThreatIntel('203.0.113.5', null).tag, 'kept');

      apply([ok(''), THREATFOX, urlhaus('a.exe'), ok('')]);
      const before = connections().map(c => matchThreatIntel(c.dst, c.dstHost));
      threatIntel.closeDb();
      threatIntel._resetForTest();
      assert.equal(threatIntel.initDb(file).restored, 6, 'both lists are kept for each of the three hosts');
      assert.deepEqual(connections().map(c => matchThreatIntel(c.dst, c.dstHost)), before);

      apply([ok(''), THREATFOX, cutOff, ok('')]);
      assert.deepEqual(connections().map(c => matchThreatIntel(c.dst, c.dstHost)), before);
    } finally {
      threatIntel.closeDb();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
