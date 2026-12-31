// The start fills the device list from the stored connections. It writes once
// per address where it can; the list must come out as if every connection had
// been written in turn.
'use strict';

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const devices = require('../../src/devices');

const pick = (random, list) => list[Math.floor(random() * list.length)];

// A repeatable sequence, so a failure can be run again from its number.
function sequence(seed) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function connections(random) {
  const entries = new Map();
  for (let i = 0; i < 60; i++) {
    const firstSeen = 1_000 + Math.floor(random() * 9_000);
    entries.set(String(i), {
      src: pick(random, ['192.0.2.10', '192.0.2.11', '192.0.2.12', '10.0.0.9', '2001:db8::1']),
      dst: pick(random, ['198.51.100.1', '203.0.113.7', '10.0.0.1']),
      srcMac: pick(random, [null, null, '00:00:5E:00:53:01', '00:00:5e:00:53:01', '00:00:5e:00:53:02']),
      srcVendor: pick(random, [null, null, 'Maker A', 'Maker B']),
      srcDnsName: pick(random, [null, null, 'one.example.net', 'two.example.net']),
      srcMdnsName: pick(random, [null, null, null, 'one.local']),
      agentHost: pick(random, [null, null, 'computer']),
      observedBy: pick(random, [[], ['yamaha1']]),
      firstSeen,
      lastSeen: firstSeen + Math.floor(random() * 9_000),
    });
  }
  return entries;
}

// Written out the long way: one write per connection.
function writeEachInTurn(entries) {
  const { isPrivateIpLiteral } = require('../../src/offline-mode');
  for (const entry of entries.values()) {
    if (entry.src.includes(':')) continue;
    const agentOnly = entry.agentHost && !entry.observedBy.length;
    if (agentOnly && !isPrivateIpLiteral(entry.src) && isPrivateIpLiteral(entry.dst)) continue;
    const known = !!devices.getByIp(entry.src)?.mac;
    devices.upsert({
      ip: entry.src,
      mac: known ? null : entry.srcMac, vendor: known ? null : entry.srcVendor,
      dnsName: known ? null : entry.srcDnsName, mdnsName: known ? null : entry.srcMdnsName,
      firstSeen: entry.firstSeen, lastSeen: entry.lastSeen, source: agentOnly ? 'agent' : 'nat',
    });
  }
}

const listed = () => devices.getAll()
  .map(({ deviceId, ...row }) => { assert.ok(deviceId); return row; })
  .sort((a, b) => a.ip.localeCompare(b.ip));

describe('接続の記録から端末の一覧を作る', () => {
  beforeEach(() => devices._initForTest());
  after(() => devices._initForTest());

  it('まとめて書いても、1件ずつ書いたときと同じ一覧になる', () => {
    let rows = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const entries = connections(sequence(seed));
      const before = () => {
        devices._initForTest();
        // Some addresses are known from an earlier run, one with its hardware.
        devices.upsert({ ip: '192.0.2.10', mac: '00:00:5e:00:53:09', dnsName: 'now.example.net', firstSeen: 5_000, lastSeen: 6_000, source: 'arp' });
        devices.upsert({ ip: '192.0.2.11', dnsName: 'now.example.net', firstSeen: 5_000, lastSeen: 6_000, source: 'dhcp' });
      };
      before();
      writeEachInTurn(entries);
      const expected = listed();
      before();
      devices.seedFromConnectionHistory(entries);
      assert.deepEqual(listed(), expected, `sequence ${seed}`);
      rows += expected.length;
    }
    assert.ok(rows > 400, 'the comparison covered real rows');
  });
});
