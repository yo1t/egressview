'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const express = require('express');
const { createDailyChanges, readDailyChanges, siteOf } = require('../../src/daily-changes');
const { ensureAppBytesTables } = require('../../src/agent-app-bytes');
const dailyChangesRoutes = require('../../src/routes/daily-changes');

const H = 60 * 60 * 1000;
const DAY = 24 * H;
const FROM = Date.parse('2026-12-25T15:00:00Z');   // 26 December in Japan
const TO = FROM + DAY;
const NOW = TO + 2 * H;
const CAMERA = 'aa:bb:cc:00:00:01';

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE connections (
    src TEXT, dst TEXT, dport INTEGER, proto TEXT, country TEXT, dstHost TEXT,
    srcMac TEXT, srcDnsName TEXT, srcMdnsName TEXT, agentHost TEXT, process TEXT, firstSeen INTEGER, lastSeen INTEGER,
    PRIMARY KEY (src, dst, dport, proto)
  )`);
  ensureAppBytesTables(db, { now: FROM - 30 * DAY });
  const insert = db.prepare(`INSERT INTO connections VALUES
    (@src, @dst, @dport, 'tcp', @country, @dstHost, @srcMac, NULL, @srcMdnsName, @agentHost, @process, @firstSeen, @lastSeen)`);
  const add = row => insert.run({
    src: '192.168.1.40', dst: '8.8.4.4', dport: 443, country: 'JP', dstHost: null, srcMac: CAMERA,
    srcMdnsName: null, agentHost: null, process: null, firstSeen: FROM - 10 * DAY, lastSeen: FROM + H, ...row,
  });
  const app = db.prepare(`INSERT INTO agent_app_bytes_hourly VALUES (?, 'agent-1', ?, ?, ?, 1, 1, ?)`);
  const addApp = (at, name, bytes, isPrivate = 0) => app.run(Math.floor(at / H) * H, `com.example.${name}`, isPrivate, name, bytes);
  const find = () => {
    const step = createDailyChanges({ getDb: () => db, clock: () => NOW });
    let result;
    do { result = step({ from: FROM, to: TO }); } while (result.pending);
    return result;
  };
  return { db, add, addApp, find };
}

describe('daily-changes: ルーターの記録だけの端末', () => {
  it('初めての国とポートを、それまでの国とポートと並べて返す', () => {
    const { add, find } = makeDb();
    add({ srcMdnsName: 'camera.local' });
    add({ dst: '1.1.1.1', dport: 8883, country: 'NL', dstHost: 'mq.example.com', firstSeen: FROM + H });
    const { devices: [device], compared } = find();
    assert.equal(compared, 1);
    assert.equal(device.name, 'camera');
    assert.equal(device.notable, true);
    assert.deepEqual(device.newCountries, [{ value: 'NL', target: 'mq.example.com' }]);
    assert.deepEqual(device.knownCountries, ['JP']);
    assert.deepEqual(device.newPorts, [{ value: 8883, target: 'mq.example.com' }]);
    assert.deepEqual(device.knownPorts, [443]);
    assert.deepEqual(device.newSites, ['example.com']);
  });

  it('よく使うポート、49152以上、LAN内の宛先は初めてに数えない', () => {
    const { add, find } = makeDb();
    add();
    add({ dst: '1.1.1.1', dport: 53, firstSeen: FROM + H });
    add({ dst: '1.1.1.1', dport: 50000, firstSeen: FROM + H });
    add({ dst: '192.168.1.5', dport: 8080, country: null, firstSeen: FROM + H });
    assert.deepEqual(find().devices, []);
  });

  it('同じアドレスを前に使っていた別の機器の記録とは比べない', () => {
    const { add, find } = makeDb();
    add({ srcMac: 'aa:bb:cc:00:00:09', country: 'NL', dst: '9.9.9.9', lastSeen: FROM - 3 * DAY });
    add();
    add({ dst: '1.1.1.1', country: 'NL', firstSeen: FROM + H });
    assert.deepEqual(find().devices[0].newCountries.map(entry => entry.value), ['NL']);
  });

  it('アドレスが変わっても、同じMACなら前の記録と比べる', () => {
    const { add, find } = makeDb();
    add({ src: '192.168.1.77', lastSeen: FROM - DAY });
    add({ dst: '1.1.1.1', firstSeen: FROM + H, lastSeen: FROM + 2 * H });
    assert.deepEqual(find().devices, []);
  });

  it('記録が7日に満たない端末とMACの分からない端末は、比べずに数を返す', () => {
    const { add, find } = makeDb();
    add({ firstSeen: FROM - 3 * DAY });
    add({ src: '192.168.1.41', srcMac: null });
    const result = find();
    assert.deepEqual(result.notCompared, { shortHistory: 1, noMac: 1, sharedMac: 0 });
    assert.equal(result.compared, 0);
  });

  it('1つのMACで多くのアドレスを使う機器は比べない', () => {
    const { add, find } = makeDb();
    for (let n = 0; n < 5; n += 1) add({ src: `192.168.1.${50 + n}`, country: n ? 'NL' : 'JP', firstSeen: n ? FROM + H : FROM - 10 * DAY });
    assert.equal(find().notCompared.sharedMac, 1);
  });

  it('Agentのあるパソコンはルーターの記録では出さない', () => {
    const { add, find } = makeDb();
    add();
    add({ dst: '1.1.1.1', country: 'NL', firstSeen: FROM + H });
    add({ dst: '1.0.0.1', agentHost: 'mac', process: 'Example', firstSeen: FROM + H });
    assert.deepEqual(find().devices, []);
  });

  it('初めての通信先だけなら目立たせず、20件以上なら目立たせる', () => {
    const { add, find } = makeDb();
    add();
    add({ dst: '1.1.1.1', dstHost: 'a.one.example', firstSeen: FROM + H });
    assert.equal(find().devices[0].notable, false);
    for (let n = 0; n < 20; n += 1) add({ dst: `1.1.2.${n}`, dstHost: `www.site${n}.com`, firstSeen: FROM + H });
    assert.equal(find().devices[0].notable, true);
  });

  it('少しずつ読んで、終わるまでpendingを返す', async () => {
    const { db, add } = makeDb();
    // More rows than one step reads.
    for (let port = 10000; port < 14500; port += 1) add({ dport: port });
    add({ src: '192.168.1.41', srcMac: 'aa:bb:cc:00:00:02' });
    const step = createDailyChanges({ getDb: () => db, clock: () => NOW, stepMs: 0 });
    assert.deepEqual(step({ from: FROM, to: TO }), { pending: true });
    const result = await readDailyChanges(async (_op, args) => step(args), { from: FROM, to: TO });
    assert.equal(result.compared, 2);
  });

  it('通信先は登録名の単位にまとめ、IPアドレスは名前とみなさない', () => {
    assert.equal(siteOf('cdn.example.co.jp'), 'example.co.jp');
    assert.equal(siteOf('a.b.example.com'), 'example.com');
    assert.equal(siteOf('1.2.3.4'), null);
    assert.equal(siteOf('2606:4700::1111'), null);
  });
});

describe('daily-changes: Agentのアプリ', () => {
  const MIB = 1024 * 1024;

  it('記録に無かったアプリと、ふだんより大きく増えた送信を返す', () => {
    const { addApp, find } = makeDb();
    for (let day = 1; day <= 6; day += 1) addApp(FROM - day * DAY + H, 'backup', 60 * MIB);
    addApp(FROM + H, 'backup', 300 * MIB);
    addApp(FROM + H, 'helper', 5 * MIB);
    addApp(FROM + H, 'tiny', 1000);
    addApp(FROM + H, 'lan', 900 * MIB, 1);
    addApp(TO + H, 'tomorrow', 900 * MIB);
    const [agent] = find().agents;
    assert.equal(agent.comparable, true);
    assert.deepEqual(agent.newApps.map(app => app.processName), ['helper']);
    assert.deepEqual(agent.smallNewApps.map(app => app.processName), ['tiny']);
    assert.deepEqual(agent.aboveUsual.map(app => [app.processName, app.usualBytesOut]), [['backup', 60 * MIB]]);
  });

  it('35日分の記録があっても、直前の6日とだけ比べる', () => {
    const { addApp, find } = makeDb();
    addApp(FROM - 30 * DAY + H, 'backup', 5000 * MIB);
    addApp(FROM - 30 * DAY + H, 'helper', 5 * MIB);
    for (let day = 1; day <= 6; day += 1) addApp(FROM - day * DAY + H, 'backup', 60 * MIB);
    addApp(FROM + H, 'backup', 300 * MIB);
    addApp(FROM + H, 'helper', 5 * MIB);
    const [agent] = find().agents;
    assert.equal(agent.historyDays, 6);
    assert.deepEqual(agent.newApps.map(app => app.processName), ['helper']);
    assert.deepEqual(agent.aboveUsual.map(app => app.usualBytesOut), [60 * MIB]);
  });

  it('アプリの記録が5日に満たなければ比べない', () => {
    const { addApp, find } = makeDb();
    addApp(FROM - 2 * DAY, 'backup', MIB);
    addApp(FROM + H, 'helper', 5 * MIB);
    const [agent] = find().agents;
    assert.equal(agent.comparable, false);
    assert.equal(agent.historyDays, 2);
    assert.deepEqual(agent.newApps, []);
  });
});

describe('daily-changes route', () => {
  function makeApp({ run, now = NOW } = {}) {
    const app = express();
    app.use('/api', dailyChangesRoutes({
      requireAdmin: (_req, _res, next) => next(),
      devices: { getByMac: mac => (mac === CAMERA ? [{ ip: '192.168.1.40', mac, mdnsName: 'door.local', vendor: 'Example' }] : []) },
      agentIdentities: { listAgents: () => [
        { agentId: 'agent-1', hostName: 'office-mac', revokedAt: null }, { agentId: 'agent-2', hostName: 'old', revokedAt: 5 },
      ] },
      dbReadWorker: { run }, clock: () => now,
    }));
    return app;
  }
  async function get(app, path) {
    const server = app.listen(0);
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
      return { status: response.status, body: await response.json() };
    } finally {
      server.close();
    }
  }

  it('端末一覧の名前とAgentの名前を付け、登録を外したAgentは出さない', async () => {
    const { db, add, addApp } = makeDb();
    add();
    add({ dst: '1.1.1.1', country: 'NL', dport: 8883, dstHost: 'mq.example.com', firstSeen: FROM + H });
    for (let day = 1; day <= 6; day += 1) addApp(FROM - day * DAY + H, 'backup', 60e6);
    addApp(FROM + H, 'backup', 900e6);
    addApp(FROM + H, 'helper', 5e6);
    addApp(FROM + H, 'tiny', 10);
    db.exec("INSERT INTO agent_app_bytes_hourly SELECT hourStart, 'agent-2', appIdentity, privateDestination, processName, flows, flowsWithBytes, bytesOut FROM agent_app_bytes_hourly");
    const step = createDailyChanges({ getDb: () => db, clock: () => NOW });
    const app = makeApp({ run: async (op, args) => { assert.equal(op, 'dailyChanges.find'); return step(args); } });
    const { status, body } = await get(app, `/api/daily-changes?from=${FROM}&to=${TO}`);
    assert.equal(status, 200);
    assert.equal(body.devices[0].name, 'door');
    assert.equal(body.devices[0].vendor, 'Example');
    assert.deepEqual(body.agents.map(agent => agent.hostName), ['office-mac']);
  });

  it('1日より長い範囲、14日より前、これから先の日は断る', async () => {
    const app = makeApp({ run: async () => { throw new Error('must not read'); } });
    for (const [from, to] of [[FROM, FROM + 2 * DAY], [TO, FROM], [FROM - 20 * DAY, FROM - 19 * DAY], [NOW + DAY, NOW + 2 * DAY]]) {
      assert.equal((await get(app, `/api/daily-changes?from=${from}&to=${to}`)).status, 400);
    }
    assert.equal((await get(app, '/api/daily-changes')).status, 400);
  });

  it('読み取りに失敗したら500を返す', async () => {
    const app = makeApp({ run: async () => { throw new Error('closed'); } });
    assert.equal((await get(app, `/api/daily-changes?from=${FROM}&to=${TO}`)).status, 500);
  });
});
