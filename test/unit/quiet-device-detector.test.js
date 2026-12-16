'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const {
  findQuietDeviceChanges, createOutboundChangeCooldown, cooldownSeedsFromLog,
} = require('../../src/quiet-device-detector');

const H = 60 * 60 * 1000;
const DAY = 24 * H;
const FROM = Date.parse('2026-12-17T03:00:00Z');

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE connections (
    src TEXT, dst TEXT, dport INTEGER, proto TEXT, country TEXT, dstHost TEXT,
    srcMac TEXT, srcVendor TEXT, srcDnsName TEXT, srcMdnsName TEXT,
    agentHost TEXT, process TEXT, firstSeen INTEGER, lastSeen INTEGER
  )`);
  const insert = db.prepare(`INSERT INTO connections
    (src, dst, dport, proto, country, dstHost, srcMac, srcVendor, srcDnsName, srcMdnsName, agentHost, process, firstSeen, lastSeen)
    VALUES (@src, @dst, @dport, 'tcp', @country, @dstHost, @srcMac, @srcVendor, NULL, @srcMdnsName, @agentHost, @process, @firstSeen, @lastSeen)`);
  const add = (row) => insert.run({
    dstHost: null, srcMac: 'aa:bb:cc:00:00:01', srcVendor: 'Example', srcMdnsName: null,
    agentHost: null, process: null, country: 'JP', dport: 443, ...row,
  });
  return { db, add };
}

/** A printer that has talked to the same two hosts for ten days. */
function quietHistory(add, src = '192.168.1.40') {
  add({ src, dst: '203.0.113.1', firstSeen: FROM - 10 * DAY, lastSeen: FROM - H, srcMdnsName: 'printer.local' });
  add({ src, dst: '203.0.113.2', dport: 123, firstSeen: FROM - 9 * DAY, lastSeen: FROM - 2 * H });
}

describe('quiet-device-detector', () => {
  it('ふだん静かな機器が初めての国へ出たら知らせる', () => {
    const { db, add } = makeDb();
    quietHistory(add);
    add({ src: '192.168.1.40', dst: '198.51.100.7', country: 'RO', firstSeen: FROM + 10 * 60e3, lastSeen: FROM + 20 * 60e3 });
    const [finding] = findQuietDeviceChanges(db, { from: FROM });
    assert.equal(finding.src, '192.168.1.40');
    assert.deepEqual(finding.newCountries, ['RO']);
    assert.deepEqual(finding.newPorts, []);
    assert.equal(finding.label, 'printer');
    assert.equal(finding.sample[0].dst, '198.51.100.7');
    assert.equal(finding.baselineDestinations, 2);
  });

  it('初めての宛先ポートは数えるが、よく使うポートと49152以上は数えない', () => {
    const { db, add } = makeDb();
    quietHistory(add);
    add({ src: '192.168.1.40', dst: '203.0.113.9', dport: 7000, firstSeen: FROM + 60e3, lastSeen: FROM + 60e3 });
    add({ src: '192.168.1.40', dst: '203.0.113.9', dport: 53, firstSeen: FROM + 60e3, lastSeen: FROM + 60e3 });
    add({ src: '192.168.1.40', dst: '203.0.113.9', dport: 50000, firstSeen: FROM + 60e3, lastSeen: FROM + 60e3 });
    const [finding] = findQuietDeviceChanges(db, { from: FROM });
    assert.deepEqual(finding.newPorts, [7000]);
  });

  it('1時間に新しい宛先が20件以上なら burst', () => {
    const { db, add } = makeDb();
    quietHistory(add);
    for (let i = 0; i < 20; i++) {
      add({ src: '192.168.1.40', dst: `198.51.100.${i}`, firstSeen: FROM + i * 60e3, lastSeen: FROM + i * 60e3 });
    }
    const [finding] = findQuietDeviceChanges(db, { from: FROM });
    assert.equal(finding.burst, true);
    assert.equal(finding.newDestinations, 20);
  });

  it('ふだんから宛先の多い機器・履歴が7日未満の機器・Agentのある機械は見ない', () => {
    const { db, add } = makeDb();
    // Busy: 51 destinations active in the prior week.
    for (let i = 0; i < 51; i++) {
      add({ src: '192.168.1.50', dst: `203.0.113.${i}`, firstSeen: FROM - 8 * DAY, lastSeen: FROM - DAY });
    }
    add({ src: '192.168.1.50', dst: '198.51.100.1', country: 'RO', firstSeen: FROM + 60e3, lastSeen: FROM + 60e3 });
    // New: first seen three days ago.
    add({ src: '192.168.1.60', dst: '203.0.113.1', firstSeen: FROM - 3 * DAY, lastSeen: FROM - DAY });
    add({ src: '192.168.1.60', dst: '198.51.100.1', country: 'RO', firstSeen: FROM + 60e3, lastSeen: FROM + 60e3 });
    // A computer with an Agent.
    quietHistory(add, '192.168.1.70');
    add({ src: '192.168.1.70', dst: '203.0.113.5', agentHost: 'mac', process: 'Safari', firstSeen: FROM - DAY, lastSeen: FROM - DAY });
    add({ src: '192.168.1.70', dst: '198.51.100.1', country: 'RO', firstSeen: FROM + 60e3, lastSeen: FROM + 60e3 });
    assert.deepEqual(findQuietDeviceChanges(db, { from: FROM }), []);
  });

  it('その時間に何も新しくなければ何も返さない', () => {
    const { db, add } = makeDb();
    quietHistory(add);
    assert.deepEqual(findQuietDeviceChanges(db, { from: FROM }), []);
  });
});

describe('quiet-device-detector: 1日1回まで', () => {
  const finding = (over = {}) => ({
    src: '192.168.1.40', newCountries: ['RO'], newPorts: [7000], burst: false, ...over,
  });

  it('同じ機器・同じ種類は24時間に1回。別の種類は知らせる', () => {
    const cooldown = createOutboundChangeCooldown();
    const first = cooldown.admit(finding(), 0);
    assert.deepEqual(first.newCountries, ['RO']);
    assert.equal(cooldown.admit(finding(), H), null);
    const burstOnly = cooldown.admit(finding({ burst: true }), 2 * H);
    assert.equal(burstOnly.burst, true);
    assert.deepEqual(burstOnly.newCountries, [], '知らせ済みの種類は外す');
    assert.ok(cooldown.admit(finding(), DAY + H));
  });

  it('通知履歴から再起動前の分を読み戻す', () => {
    const rows = [{
      src: '192.168.1.40', detectedAt: 1000,
      threatTag: JSON.stringify({ kind: 'outbound-change', countries: ['RO'], ports: [], burst: false }),
    }, { src: '192.168.1.41', detectedAt: 1000, threatTag: 'not json' }];
    const seeds = cooldownSeedsFromLog(rows);
    assert.deepEqual(seeds, [{ src: '192.168.1.40', signal: 'country', at: 1000 }]);
    const cooldown = createOutboundChangeCooldown();
    for (const s of seeds) cooldown.seed(s.src, s.signal, s.at);
    const admitted = cooldown.admit(finding(), 2000);
    assert.deepEqual(admitted.newCountries, []);
    assert.deepEqual(admitted.newPorts, [7000]);
  });
});
