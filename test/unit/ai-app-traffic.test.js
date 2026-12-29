'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { HOUR_MS, ensureAppBytesTables, createAppBytesRecorder } = require('../../src/agent-app-bytes');
const { MAX_AGENTS, MAX_APPS, amount, readAppTraffic } = require('../../src/ai-app-traffic');

const DAY = 24 * HOUR_MS;
const START = 1000 * DAY;
const MB = 1e6;
const agents = [{ agentId: 'a1', hostName: 'work-mac' }, { agentId: 'a2', hostName: 'desk-pc' }];

function setup() {
  const db = new Database(':memory:');
  ensureAppBytesTables(db);
  const record = createAppBytesRecorder(db);
  const send = (agentId, app, bytes, { at = START, to = '198.51.100.7' } = {}) => record({
    agentId, appIdentity: `id.${app}`, processName: app, remoteAddress: to, at, newFlow: true, bytesOut: bytes == null ? null : String(bytes),
  });
  return { db, send, read: (rest = {}) => readAppTraffic(db, { from: START, to: START + DAY, agents, ...rest }) };
}

describe('AIに渡す、Agentの送信量', () => {
  it('量は画面と同じ書き方にする', () => {
    assert.deepEqual([0, 999, 1500, 855312907, 49312e6].map(amount), ['0 B', '999 B', '1.50 KB', '855.3 MB', '49.3 GB']);
  });

  it('端末ごとの合計を、インターネット宛てとLAN宛てに分け、送信の多い端末から出す', () => {
    const { send, read } = setup();
    send('a1', 'Sync', 5 * MB);
    send('a1', 'Copy', 80 * MB, { to: '192.168.1.4' });
    send('a1', 'Mail', null);
    send('a2', 'Mail', 90 * MB);
    send('gone', 'Secret', 900 * MB);
    const result = read();
    assert.deepEqual(result.computers.map(one => [one.name, one.sentToInternet, one.sentToPrivateNetwork, one.connectionsWithoutSize]),
      [['desk-pc', '90.0 MB', '0 B', 0], ['work-mac', '5.00 MB', '80.0 MB', 1]]);
    assert.equal(JSON.stringify(result).includes('Secret'), false, '登録を取り消した端末は渡さない');
    assert.equal(JSON.stringify(result).includes('id.Sync'), false);
  });

  it('アプリは5個まで。LAN内へ最も送ったものは必ず入れる', () => {
    const { send, read } = setup();
    for (let n = 1; n <= 8; n += 1) send('a1', `App${n}`, n * MB);
    send('a1', 'Copy', 80 * MB, { to: '192.168.1.4' });
    const names = read().computers[0].topApps.map(app => app.name);
    assert.deepEqual(names, ['App8', 'App7', 'App6', 'App5', 'Copy']);
    assert.equal(names.length, MAX_APPS);
  });

  it('前の期間と比べるのは、その記録が全部あるときだけ', () => {
    const { send, read } = setup();
    send('a1', 'Sync', 5 * MB);
    send('a1', 'Sync', 2 * MB, { at: START - DAY });
    send('a2', 'Mail', 4 * MB);
    send('a2', 'Mail', 1 * MB, { at: START - HOUR_MS });
    const [mac, pc] = read().computers;
    assert.deepEqual([mac.previousSentToInternet, mac.topApps[0].previousSentToInternet], ['2.00 MB', '2.00 MB']);
    assert.equal(pc.previousSentToInternet, null, '途中から始まった記録は、急に増えたように見える');
    assert.equal(read({ from: START, to: START + 6 * HOUR_MS }).computers[0].previousSentToInternet, null);
  });

  it('記録の始まりが期間の途中なら、その時刻を渡す', () => {
    const { send, read } = setup();
    send('a1', 'Sync', MB, { at: START + 5 * HOUR_MS });
    assert.equal(read().computers[0].recordedFrom, START + 5 * HOUR_MS);
  });

  it('記録が無ければnull。端末は10台まで', () => {
    const { send, read } = setup();
    assert.equal(read(), null);
    const many = Array.from({ length: 13 }, (_, n) => ({ agentId: `m${n}`, hostName: `pc-${n}` }));
    for (const { agentId } of many) send(agentId, 'Mail', MB);
    const result = read({ agents: many });
    assert.deepEqual([result.computers.length, result.omittedComputers], [MAX_AGENTS, 3]);
  });
});
