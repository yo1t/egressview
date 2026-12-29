'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const express = require('express');
const { CONNECTIONS_SQL } = require('../../src/history-schema');
const { createConnectionBuckets, BUCKET_MS } = require('../../src/connection-buckets');
const { recordPoll } = require('../../src/router-poll-windows');
const { ensureAppBytesTables } = require('../../src/agent-app-bytes');
const {
  RETENTION_MS, ensureDeviceVolumeTables, recordDeviceWindow, pruneDeviceVolume,
} = require('../../src/router-device-volume');
const { MAX_LISTED, createVolumeChanges } = require('../../src/volume-changes');
const volumeChangesRoutes = require('../../src/routes/volume-changes');

const H = 60 * 60 * 1000;
const DAY = 24 * H;
const FROM = Date.parse('2026-12-27T15:00:00Z');   // 28 December in Japan
const TO = FROM + DAY;
const BEFORE = FROM - DAY;
const CAMERA = 'aa:bb:cc:00:00:01';
const TV = 'aa:bb:cc:00:00:02';

function makeDb({ startedAt = FROM - 30 * DAY } = {}) {
  const db = new Database(':memory:');
  db.exec(CONNECTIONS_SQL);
  db.exec(`
    CREATE TABLE connection_buckets (bucketStart INTEGER, dst TEXT, source TEXT, flows INTEGER, PRIMARY KEY (bucketStart, dst, source));
    CREATE TABLE connection_agent_observations (src TEXT, dst TEXT, dport INTEGER, proto TEXT);
    CREATE TABLE router_poll_windows (routerId TEXT, bucketStart INTEGER, polls INTEGER DEFAULT 0, failures INTEGER DEFAULT 0,
      PRIMARY KEY (routerId, bucketStart)) WITHOUT ROWID;
  `);
  ensureAppBytesTables(db, { now: startedAt });
  ensureDeviceVolumeTables(db, { now: startedAt });
  const row = db.prepare(`INSERT INTO connections (src, dst, dport, proto, srcMac, srcMdnsName, org, firstSeen, lastSeen, agentHost)
    VALUES (@src, @dst, @dport, 'tcp', @srcMac, @srcMdnsName, @org, @lastSeen, @lastSeen, @agentHost)`);
  const connect = values => row.run({
    src: '192.168.1.40', dst: '8.8.4.4', dport: 443, srcMac: CAMERA, srcMdnsName: null, org: 'Example Video',
    agentHost: null, lastSeen: FROM + 1000, ...values,
  });
  const bucket = db.prepare("INSERT INTO connection_buckets VALUES (?, ?, 'router', ?)");
  const device = db.prepare('INSERT INTO router_device_hourly VALUES (?, ?, ?, ?)');
  const label = db.prepare('INSERT INTO router_device_labels VALUES (?, ?, ?, ?, ?, ?)');
  const app = db.prepare("INSERT INTO agent_app_bytes_hourly VALUES (?, ?, 'com.example.app', ?, 'app', 1, 1, ?)");
  const poll = (from, to, routerId = 'r1') => db.transaction(() => {
    for (let at = from; at < to; at += BUCKET_MS) recordPoll(db, routerId, at, { ok: true });
  })();
  const find = (values = {}, now = TO + 2 * H) => createVolumeChanges({ getDb: () => db, clock: () => now })(
    { from: FROM, to: TO, against: BEFORE, ...values });
  return { db, connect, bucket, device, label, app, poll, find };
}

describe('端末ごとの1時間の記録', () => {
  const setup = () => {
    const made = makeDb();
    const buckets = createConnectionBuckets({ getDb: () => made.db, now: () => made.now, onRouterWindow: recordDeviceWindow });
    return Object.assign(made, { fold: at => { made.now = at; return buckets.foldRouter(); } });
  };

  it('5分ごとの集計と同じ取引で1回だけ数え、同じ時間に足す', () => {
    const made = setup();
    made.connect({});
    made.connect({ dst: '8.8.8.8', dport: 53 });
    made.connect({ dst: '1.1.1.1', org: null, lastSeen: FROM + BUCKET_MS + 1000, srcMdnsName: 'camera.local' });
    made.fold(FROM + BUCKET_MS + 5000);
    made.fold(FROM + BUCKET_MS + 9000);
    made.fold(FROM + 2 * BUCKET_MS + 5000);
    assert.deepEqual(made.db.prepare('SELECT * FROM router_device_hourly ORDER BY org').all(), [
      { hourStart: FROM, mac: CAMERA, org: '', flows: 1 },
      { hourStart: FROM, mac: CAMERA, org: 'Example Video', flows: 2 },
    ]);
    assert.equal(made.db.prepare('SELECT name FROM router_device_labels').get().name, 'camera.local');
  });

  it('LAN内の宛先、MACの無い行、Agentのあるパソコンは数えない', () => {
    const made = setup();
    made.connect({ dst: '192.168.1.1' });
    made.connect({ dst: '8.8.8.8', srcMac: null });
    made.connect({ src: '192.168.1.41', srcMac: TV, agentHost: 'work-mac' });
    made.connect({ src: '192.168.1.41', srcMac: TV, dst: '1.1.1.1' });
    made.db.exec("INSERT INTO connection_agent_observations VALUES ('192.168.1.41', '1.1.1.1', 443, 'tcp')");
    made.fold(FROM + BUCKET_MS + 5000);
    assert.equal(made.db.prepare('SELECT COUNT(*) AS n FROM router_device_hourly').get().n, 0);
    assert.equal(made.db.prepare('SELECT agentAt FROM router_device_labels WHERE mac = ?').get(TV).agentAt, FROM);
  });

  it('35日より前の分を消す', () => {
    const { db, device } = makeDb();
    device.run(FROM - RETENTION_MS - H, CAMERA, '', 1);
    device.run(FROM - RETENTION_MS + H, CAMERA, '', 1);
    assert.equal(pruneDeviceVolume(db, { now: FROM }), 1);
  });
});

describe('volume-changes: 2つの日を比べる', () => {
  it('相手は、差が100件以上で2倍以上のものだけを増減に分ける', () => {
    const { connect, bucket, poll, find } = makeDb();
    poll(BEFORE, TO);
    const dst = { video: '8.8.4.4', update: '8.8.8.8', steady: '1.1.1.1', small: '1.0.0.1' };
    connect({ dst: dst.video, org: 'Video' });
    connect({ dst: dst.update, org: 'Updates' });
    connect({ dst: dst.steady, org: 'Steady' });
    connect({ dst: dst.small, org: 'Small' });
    const rows = { video: [900, 300], update: [10, 800], steady: [1900, 1000], small: [90, 0] };
    for (const [name, [now, before]] of Object.entries(rows)) {
      bucket.run(FROM, dst[name], now);
      bucket.run(BEFORE, dst[name], before);
    }
    bucket.run(FROM, '192.168.1.9', 5000);
    bucket.run(FROM, '9.9.9.9', 7);
    const { router } = find();
    assert.equal(router.comparable, true);
    assert.deepEqual(router.orgs, {
      grown: [{ org: 'Video', flows: 900, before: 300 }], grownCount: 1,
      shrunk: [{ org: 'Updates', flows: 10, before: 800 }], shrunkCount: 1,
    });
    assert.deepEqual(router.now, { flows: 2907, destinations: 5, unknownFlows: 7 });
  });

  it('記録が95%に満たない日とは比べず、数だけ返す', () => {
    const { connect, bucket, poll, find } = makeDb();
    poll(BEFORE + 6 * H, TO);
    connect({});
    bucket.run(BEFORE, '8.8.4.4', 10);
    bucket.run(FROM, '8.8.4.4', 900);
    const { router } = find();
    assert.equal(router.comparable, false);
    assert.equal(router.beforeCoverage, 0.75);
    assert.equal(router.coverage, 1);
    assert.equal(router.now.flows, 900);
    assert.equal(router.orgs.grownCount, 0);
  });

  it('ルーターが2台あれば、答えの少ないほうで判断する', () => {
    const { bucket, poll, find } = makeDb();
    poll(BEFORE, TO, 'r1');
    poll(BEFORE, FROM, 'r2');
    bucket.run(BEFORE, '8.8.4.4', 10);
    const { router } = find();
    assert.equal(router.coverage, 0);
    assert.equal(router.comparable, false);
  });

  it('集計がもう消えた日は、記録が無いとして扱う', () => {
    const { bucket, poll, find } = makeDb();
    poll(BEFORE, TO);
    bucket.run(FROM, '8.8.4.4', 10);
    assert.equal(find().router.beforeCoverage, 0);
  });

  it('端末ごとの増減と、いちばん変わった相手を返す', () => {
    const { bucket, device, label, poll, find } = makeDb();
    poll(BEFORE, TO);
    bucket.run(BEFORE, '8.8.4.4', 1);
    const PC = 'aa:bb:cc:00:00:03';
    const REPEATER = 'aa:bb:cc:00:00:04';
    label.run(CAMERA, '192.168.1.40', 'camera.local', TO, null, null);
    label.run(TV, '192.168.1.41', null, TO, null, null);
    label.run(PC, '192.168.1.42', null, TO, FROM, null);
    label.run(REPEATER, '192.168.1.43', null, TO, null, BEFORE);
    device.run(FROM, CAMERA, 'Cloud', 500);
    device.run(FROM + H, CAMERA, 'Video', 40);
    device.run(BEFORE, CAMERA, 'Cloud', 100);
    device.run(FROM, TV, 'Video', 130);
    device.run(BEFORE, TV, 'Video', 100);
    device.run(FROM, PC, 'Cloud', 5000);
    device.run(FROM, REPEATER, 'Cloud', 5000);
    const { devices } = find();
    assert.equal(devices.comparable, true);
    assert.equal(devices.compared, 2);
    assert.equal(devices.sharedMac, 1);
    assert.deepEqual(devices.grown, [{
      mac: CAMERA, ip: '192.168.1.40', name: 'camera', flows: 540, before: 100,
      mover: { org: 'Cloud', flows: 500, before: 100 },
    }]);
    assert.equal(devices.shrunkCount, 0);
  });

  it('端末ごとの記録が始まる前の日とは、端末を比べない', () => {
    const { bucket, device, label, poll, find } = makeDb({ startedAt: BEFORE + 5 * H });
    poll(BEFORE, TO);
    bucket.run(BEFORE, '8.8.4.4', 1);
    label.run(CAMERA, '192.168.1.40', null, TO, null, null);
    device.run(FROM, CAMERA, 'Cloud', 5000);
    const { devices, router } = find();
    assert.equal(router.comparable, true);
    assert.equal(devices.comparable, false);
    assert.equal(devices.startedAt, BEFORE + 5 * H);
    assert.equal(devices.grownCount, 0);
  });

  it('今日は直前の正時で切り、比べる日も同じ長さにする', () => {
    const { bucket, app, poll, find } = makeDb();
    const now = FROM + 5 * H + 20 * 60 * 1000;
    poll(BEFORE, now);
    app.run(BEFORE - DAY, 'agent-1', 0, 1);
    app.run(BEFORE + 4 * H, 'agent-1', 0, 100);
    app.run(BEFORE + 5 * H, 'agent-1', 0, 9000);
    app.run(FROM + 4 * H, 'agent-1', 0, 200);
    app.run(FROM + 4 * H, 'agent-1', 1, 7777);
    bucket.run(BEFORE + 6 * H, '8.8.4.4', 50);
    bucket.run(BEFORE, '8.8.4.4', 5);
    const result = find({}, now);
    assert.equal(result.to, FROM + 5 * H);
    assert.equal(result.beforeTo, BEFORE + 5 * H);
    assert.equal(result.router.before.flows, 5);
    assert.deepEqual(result.agents, [{ agentId: 'agent-1', comparable: true, bytesOut: 200, beforeBytesOut: 100 }]);
    assert.equal(find({}, FROM + 60 * 1000).router, null);
  });

  it('Agentの記録が始まる前の日とは比べない', () => {
    const { app, find } = makeDb();
    app.run(BEFORE + H, 'agent-1', 0, 100);
    app.run(FROM, 'agent-1', 0, 200);
    assert.equal(find().agents[0].comparable, false);
  });

  it('並べるのは12件までで、全体の数を添える', () => {
    const { connect, bucket, poll, find } = makeDb();
    poll(BEFORE, TO);
    bucket.run(BEFORE, '8.8.4.4', 1);
    for (let i = 1; i <= MAX_LISTED + 3; i += 1) {
      connect({ dst: `8.8.9.${i}`, org: `Org ${i}` });
      bucket.run(FROM, `8.8.9.${i}`, 100 + i);
    }
    const { orgs } = find().router;
    assert.equal(orgs.grown.length, MAX_LISTED);
    assert.equal(orgs.grownCount, MAX_LISTED + 3);
  });
});

describe('volume-changes route', () => {
  const clock = () => TO + 2 * H;
  const result = {
    from: FROM, to: TO, beforeFrom: BEFORE, beforeTo: FROM, router: null,
    devices: { startedAt: 1, comparable: true, compared: 1, sharedMac: 0, grownCount: 1, shrunk: [], shrunkCount: 0,
      grown: [{ mac: CAMERA, ip: '192.168.1.40', name: null, flows: 500, before: 1, mover: null }] },
    agents: ['a', 'gone'].map(agentId => ({ agentId, comparable: true, bytesOut: 1, beforeBytesOut: 2 })),
    apps: ['a', 'gone'].map(agentId => ({ agentId, processName: 'sync', bytesOut: 1, beforeBytesOut: 2 })),
  };
  async function get(path, run = async () => result) {
    const app = express();
    app.use('/api', volumeChangesRoutes({
      requireAdmin: (req, res, next) => next(), clock, dbReadWorker: { run },
      devices: { getByMac: () => [{ ip: '192.168.1.40', dnsName: 'cam', vendor: 'Example' }] },
      agentIdentities: { listAgents: () => [{ agentId: 'a', hostName: 'work' }, { agentId: 'gone', revokedAt: 1 }] },
    }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(done => server.once('listening', done));
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
      return { status: response.status, body: await response.json() };
    } finally { server.close(); }
  }
  const path = (from, to, against) => `/api/volume-changes?from=${from}&to=${to}&against=${against}`;

  it('端末とAgentに名前を付け、失効したAgentを除く', async () => {
    const { status, body } = await get(path(FROM, TO, BEFORE));
    assert.equal(status, 200);
    assert.equal(body.devices.grown[0].name, 'cam');
    assert.deepEqual(body.agents.map(agent => agent.hostName), ['work']);
    assert.deepEqual(body.apps.map(app => app.hostName), ['work']);
  });

  it('1日でない範囲、後ろの日、28日より前、古すぎる日を断る', async () => {
    for (const [from, to, against] of [
      [FROM, FROM + 26 * H, BEFORE], [FROM, TO, FROM], [FROM, TO, FROM - 30 * DAY], [FROM - 20 * DAY, TO - 20 * DAY, FROM - 21 * DAY],
    ]) assert.equal((await get(path(from, to, against))).status, 400);
  });

  it('読めなければ500を返す', async () => {
    assert.equal((await get(path(FROM, TO, BEFORE), async () => { throw new Error('x'); })).status, 500);
  });
});
