'use strict';
// Unit tests for src/cloud-metadata.js

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { METADATA_ADDRESSES, METADATA_REPEAT_MS, METADATA_FORGET_MS, isCloudMetadataAddress, programName, createMetadataWatch } = require('../../src/cloud-metadata');

const NOW = Date.UTC(2026, 11, 19, 12);
const conn = extra => ({ src: '192.168.1.20', srcMac: 'aa:bb:cc:00:00:01', dst: '169.254.169.254', dport: 80, proto: 'tcp', process: null, ...extra });

describe('cloud-metadata: 対象のアドレス', () => {
  it('取得先だけを対象にし、ほかのリンクローカルは対象にしない', () => {
    assert.equal(isCloudMetadataAddress('169.254.169.254'), true);
    assert.equal(isCloudMetadataAddress('FD00:EC2::254'), true);
    assert.equal(isCloudMetadataAddress('169.254.10.20'), false);
    assert.equal(isCloudMetadataAddress(null), false);
  });

  it('画面が過去の行を読み替えるための一覧と一致する', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../public/js/notif-log.js'), 'utf8');
    const listed = [...source.match(/METADATA_ADDRESSES = new Set\(\[([^\]]+)\]/)[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
    assert.deepEqual(listed, [...METADATA_ADDRESSES]);
  });

  it('pid-数字は、名前が分からないものとして扱う', () => {
    assert.equal(programName('pid-40823'), null);
    assert.equal(programName('Kiro Helper (Plugin)'), 'Kiro Helper (Plugin)');
  });
});

describe('cloud-metadata: 知らせる回数', () => {
  function setup(rows = [], deviceOfAgentHost) {
    const sent = [];
    const state = { now: NOW, rows, slack: true };
    const watch = createMetadataWatch({
      notifier: { notifyCloudMetadata: async finding => { sent.push(finding); return state.slack && !finding.repeat; } },
      history: { getRecentNotifications: () => state.rows }, logger: { warn() {} }, now: () => state.now, deviceOfAgentHost,
    });
    return { sent, state, observe: extra => watch.observe(conn(extra)) };
  }

  const DAY = METADATA_REPEAT_MS;
  const row = extra => ({ src: '192.168.1.20', srcMac: 'aa:bb:cc:00:00:01', dst: '169.254.169.254', threatSource: 'aws', threatTag: '{"kind":"cloud-metadata"}', slackSent: 1, detectedAt: NOW - 2 * DAY, ...extra });

  it('Slackへは初回だけで、翌日からは記録だけにする。毎日続けば30日を過ぎても繰り返さない', async () => {
    const { sent, state, observe } = setup();
    for (let day = 0; day < 40; day++) {
      await observe({ process: 'aws' });
      state.now += DAY;
    }
    assert.equal(sent.length, 40);
    assert.deepEqual(sent.map(f => f.repeat), [false, ...Array(39).fill(true)]);
    await observe({ process: 'curl' });
    await observe({ process: 'aws', srcMac: 'aa:bb:cc:00:00:02' });
    assert.deepEqual(sent.slice(-2).map(f => f.repeat), [false, false], 'another program or device is new');
  });

  it('30日つながらなければ、もう一度知らせる', async () => {
    const { sent, state, observe } = setup();
    await observe({ process: 'aws' });
    state.now += METADATA_FORGET_MS - 1;
    await observe({ process: 'aws' });
    state.now += METADATA_FORGET_MS;
    await observe({ process: 'aws' });
    assert.deepEqual(sent.map(f => f.repeat), [false, true, false]);
  });

  it('Slackへ届かなかったものは、知らせたことにしない', async () => {
    const { sent, state, observe } = setup();
    state.slack = false;
    await observe({ process: 'aws' });
    state.now += DAY;
    state.slack = true;
    await observe({ process: 'aws' });
    state.now += DAY;
    await observe({ process: 'aws' });
    assert.deepEqual(sent.map(f => f.repeat), [false, false, true]);
  });

  it('再起動しても、知らせ済みかどうかを検出ログから読み戻す', async () => {
    const repeatOf = async rows => {
      const { sent, observe } = setup(rows);
      await observe({ process: 'aws' });
      return sent.map(f => f.repeat);
    };
    assert.deepEqual(await repeatOf([row()]), [true]);
    assert.deepEqual(await repeatOf([row({ slackSent: 0, threatTag: '{"kind":"cloud-metadata","repeat":true}' })]), [true], 'told before the rows that were read back');
    assert.deepEqual(await repeatOf([row({ slackSent: 0 })]), [false], 'never told');
    assert.deepEqual(await repeatOf([row({ slackSent: 2 })]), [false], 'muted');
    assert.deepEqual(await repeatOf([row({ slackSent: 0, threatTag: 'not json' })]), [false]);
  });

  it('機器とプログラムの組ごとに、記録は1日1回だけにする', async () => {
    const { sent, state, observe } = setup();
    await observe({ process: 'aws' });
    await observe({ process: 'aws' });
    assert.equal(sent.length, 1);
    await observe({ process: 'curl' });
    await observe({ process: 'aws', srcMac: 'aa:bb:cc:00:00:02' });
    assert.equal(sent.length, 3);
    state.now += METADATA_REPEAT_MS;
    await observe({ process: 'aws' });
    assert.equal(sent.length, 4);
  });

  it('同じ通信をルーターから名前なしで見ても繰り返さず、あとから名前が分かれば知らせる', async () => {
    const { sent, observe } = setup();
    await observe({ process: 'pid-1' });
    await observe({ process: 'pid-2' });
    await observe();
    assert.equal(sent.length, 1);
    await observe({ process: 'aws' });
    await observe();
    assert.deepEqual(sent.map(f => f.program), [null, 'aws']);
  });

  it('再起動の前に知らせたものは繰り返さない。履歴がまだ開いていなければ待つ', async () => {
    const { sent, state, observe } = setup([{ src: '192.168.1.20', srcMac: 'aa:bb:cc:00:00:01', threatSource: 'aws', detectedAt: NOW - 1000 }]);
    await observe({ process: 'aws' });
    await observe();
    assert.equal(sent.length, 0);
    const waiting = setup();
    waiting.state.rows = null;
    assert.equal(await waiting.observe(), false);
    waiting.state.rows = [];
    assert.equal(await waiting.observe(), true);
    assert.equal(state.rows.length, 1);
  });

  it('送り元が0.0.0.0のAgentの記録は、PC名から機器を特定し、別のPCと混ぜない', async () => {
    const known = { mac1: { ip: '192.168.1.45', mac: 'aa:bb:cc:00:00:45', dnsName: 'mac1.local' } };
    const { sent, observe } = setup([], host => known[host] || null);
    const blank = { src: '0.0.0.0', srcMac: null, process: 'aws' };
    await observe({ ...blank, agentHost: 'mac1' });
    await observe({ ...blank, agentHost: 'mac2' });
    await observe({ ...blank, agentHost: 'mac1' });
    assert.deepEqual(sent.map(f => [f.entry.src, f.entry.srcMac, f.entry.srcDnsName]), [
      ['192.168.1.45', 'aa:bb:cc:00:00:45', 'mac1.local'],
      [null, null, 'mac2'],
    ]);
    // The router's record of the same attempt is the same device.
    await observe({ src: '192.168.1.45', srcMac: 'aa:bb:cc:00:00:45' });
    assert.equal(sent.length, 2);
    const again = setup([{ src: null, srcMac: null, srcDnsName: 'mac2', threatSource: 'aws', detectedAt: NOW - 1000 }]);
    await again.observe({ ...blank, agentHost: 'mac2' });
    assert.equal(again.sent.length, 0);
  });

  it('ほかの宛先には何もしない', async () => {
    const { sent, observe } = setup();
    await observe({ dst: '203.0.113.9' });
    assert.equal(sent.length, 0);
  });
});
