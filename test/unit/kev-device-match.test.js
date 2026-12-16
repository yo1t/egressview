'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { matchNewEntries } = require('../../src/kev-device-match');

const NOW = Date.parse('2026-12-17T00:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

const entry = (over = {}) => ({ cveID: 'CVE-2026-1', vendorProject: 'QNAP', product: 'QTS', dateAdded: '2026-12-16', ...over });
const device = (over = {}) => ({ ip: '192.168.1.20', mac: 'aa:bb:cc:dd:ee:01', vendor: 'QNAP Systems, Inc.', lastSeen: NOW - DAY, ...over });

describe('kev-device-match', () => {
  it('同じメーカーの最近見た機器に当てる', () => {
    const [match] = matchNewEntries([entry()], [device({ mdnsName: 'nas.local' })], { now: NOW });
    assert.equal(match.entry.cveID, 'CVE-2026-1');
    assert.equal(match.devices[0].ip, '192.168.1.20');
    assert.equal(match.devices[0].label, 'nas.local');
  });

  it('アーカイブ済み・30日より前に見た機器・メーカー不明の機器は数えない', () => {
    const devices = [
      device({ archivedAt: NOW - DAY }),
      device({ ip: '192.168.1.21', lastSeen: NOW - 31 * DAY }),
      device({ ip: '192.168.1.22', vendor: null }),
    ];
    assert.deepEqual(matchNewEntries([entry()], devices, { now: NOW }), []);
  });

  it('30日より前にKEVへ載った項目は知らせない', () => {
    assert.deepEqual(matchNewEntries([entry({ dateAdded: '2026-10-01' })], [device()], { now: NOW }), []);
  });

  it('1項目あたり10台までに絞り、残りを数で返す', () => {
    const devices = Array.from({ length: 13 }, (_, i) => device({ ip: `192.168.1.${100 + i}` }));
    const [match] = matchNewEntries([entry()], devices, { now: NOW });
    assert.equal(match.devices.length, 10);
    assert.equal(match.moreDevices, 3);
  });
});
