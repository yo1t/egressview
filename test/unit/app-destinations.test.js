'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const express = require('express');
const {
  LIST_MAX, readAppDestinations, aboutAppRecords, findAppDestinations, summarizeAppDestinations, findDeviceDestinations, summarizeDeviceDestinations,
} = require('../../src/app-destinations');
const { ensureAppBytesTables } = require('../../src/agent-app-bytes');
const { ensureDeviceVolumeTables } = require('../../src/router-device-volume');
const appDestinationsRoutes = require('../../src/routes/app-destinations');

const H = 60 * 60 * 1000;
const TO = Date.parse('2026-12-29T09:00:00Z');
const FROM = TO - 24 * H;
const AGENT = '11111111-1111-4111-8111-111111111111';
const MAC = '00:11:22:aa:bb:01';
const none = () => null;

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE agent_observations (
    agentId TEXT, processName TEXT, networkProtocol TEXT, localAddress TEXT, remoteAddress TEXT, remotePort INTEGER,
    remoteHostname TEXT, lastObservedAt INTEGER, bytesIn TEXT, bytesOut TEXT
  );
  CREATE INDEX idx_agent_observations_time ON agent_observations(agentId, lastObservedAt DESC);
  CREATE TABLE connections (src TEXT, dst TEXT, dport INTEGER, proto TEXT, srcMac TEXT, dstHost TEXT, org TEXT, country TEXT, lastSeen INTEGER);
  CREATE TABLE router_poll_windows (routerId TEXT, bucketStart INTEGER, polls INTEGER);`);
  ensureAppBytesTables(db, { now: 1 });
  ensureDeviceVolumeTables(db, { now: 1 });
  const insert = db.prepare(`INSERT INTO agent_observations VALUES
    (@agentId, @app, 'tcp', '192.168.1.10', @to, @port, @host, @at, @bytesIn, @bytesOut)`);
  const add = row => insert.run({ agentId: AGENT, app: 'sync', to: '8.8.8.8', port: 443, host: null, at: FROM + H, bytesIn: '10', bytesOut: '100', ...row });
  const connection = db.prepare(`INSERT INTO connections VALUES
    (@src, @dst, @dport, 'tcp', @srcMac, @dstHost, @org, @country, @lastSeen)`);
  const own = (dst, org, country = 'US', extra = {}) => connection.run({
    src: '192.168.1.10', dst, dport: 443, srcMac: null, dstHost: null, org, country, lastSeen: TO - H, ...extra,
  });
  return { db, add, own };
}
const reads = { 'appDestinations.read': readAppDestinations, 'appDestinations.about': aboutAppRecords };
const find = (db, extra = {}) => findAppDestinations(async (op, args) => reads[op](db, args), { agentId: AGENT, app: 'sync', from: FROM, to: TO, ...extra });

describe('app-destinations: アプリの通信先と量', () => {
  it('IPアドレスの持ち主ごとにまとめ、同じ会社の別名は1つにし、内訳は名前で分ける', async () => {
    const { db, add, own } = makeDb();
    own('52.0.0.1', 'Amazon.com, Inc.'); own('52.0.0.2', 'Amazon Technologies Inc.', 'JP'); own('8.8.8.8', 'Google LLC');
    add({ to: '52.0.0.1', host: 'up.example.net', bytesOut: '900' });
    add({ to: '52.0.0.2', host: 'up.example.net', bytesOut: '50' });
    add({ to: '52.0.0.2', host: 'api.example.net', port: 8443, bytesOut: '1' });
    add();
    const { entries, total } = summarizeAppDestinations(await find(db), none);
    assert.deepEqual(entries.map(entry => [entry.name, entry.bytesOut, entry.flows]), [['Amazon', 951, 3], ['Google', 100, 1]]);
    assert.deepEqual(entries[0].orgs, ['Amazon.com, Inc.', 'Amazon Technologies Inc.']);
    assert.deepEqual(entries[0].countries, ['US', 'JP']);
    assert.deepEqual(entries[0].targets.map(target => [target.host, target.ports, target.addresses, target.bytesOut]),
      [['up.example.net', [443], 2, 950], ['api.example.net', [8443], 1, 1]]);
    assert.deepEqual([total.bytesOut, total.owners, total.addresses], [1051, 2, 3]);
  });

  it('LANの機器は1台ずつ、一斉送信と、持ち主の分からない宛先は、それぞれ別に出す', async () => {
    const { db, add } = makeDb();
    add({ to: '192.168.1.4', bytesOut: '500' });
    add({ to: '192.168.1.5' });
    add({ to: '224.0.0.251' });
    add({ to: '9.9.9.9' });
    const { entries, total } = summarizeAppDestinations(await find(db), none);
    assert.deepEqual(entries.map(entry => entry.kind).sort(), ['private', 'private', 'special', 'unknown']);
    assert.equal(entries[0].address, '192.168.1.4');
    assert.equal(total.privateBytesOut, 600);
    assert.equal(total.owners, 0);
  });

  it('脅威リストの宛先は、量が少なくても会社にまとめず先頭に出す', async () => {
    const { db, add, own } = makeDb();
    own('8.8.8.8', 'Google LLC'); own('8.8.4.4', 'Google LLC');
    add({ bytesOut: '9000' });
    add({ to: '8.8.4.4', bytesOut: '1' });
    const match = address => (address === '8.8.4.4' ? { source: 'URLhaus', matchType: 'ip', matchValue: address } : null);
    const { entries } = summarizeAppDestinations(await find(db), match);
    assert.deepEqual(entries.map(entry => [entry.kind, entry.bytesOut]), [['threat', 1], ['owner', 9000]]);
    assert.equal(entries[0].source, '192.168.1.10');
  });

  it('弱い一致は1枚にまとめ、確かな一致だけを1枚ずつにして、根拠は宛先ごとに残す', async () => {
    const { db, add, own } = makeDb();
    own('8.8.8.8', 'Google LLC'); own('140.82.0.1', 'GitHub, Inc.'); own('140.82.0.2', 'GitHub, Inc.');
    add({ bytesOut: '9000' });
    add({ to: '140.82.0.1', host: 'api.site.example', bytesOut: '5' });
    add({ to: '140.82.0.2', host: 'api.site.example', bytesOut: '6' });
    add({ to: '140.82.0.2', host: 'live.site.example', bytesOut: '1' });
    add({ to: '9.9.9.9', bytesOut: '2' });
    // The same site, at another address, on the day before.
    add({ to: '140.82.0.7', host: 'api.site.example', bytesOut: '40', at: FROM - H });
    add({ at: FROM - 24 * H });
    const match = (address, host) => (host ? { source: 'URLhaus', matchType: 'domain', matchValue: host, confidence: 'low' }
      : address === '9.9.9.9' ? { source: 'Feodo', matchType: 'ip', matchValue: address, confidence: 'high' } : null);
    const { entries } = summarizeAppDestinations(await find(db), match);
    assert.deepEqual(entries.map(entry => [entry.kind, entry.bytesOut]), [['threat', 2], ['owner', 9000], ['review', 12]]);
    const [, , review] = entries;
    assert.deepEqual([review.threat, review.address, review.before.bytesOut], [null, null, 40]);
    assert.deepEqual(review.targets.map(target => [target.host, target.addresses, target.evidence.threat.matchValue, target.evidence.org]),
      [['api.site.example', 2, 'api.site.example', 'GitHub, Inc.'], ['live.site.example', 1, 'live.site.example', 'GitHub, Inc.']]);
    assert.equal('evidence' in entries[1].targets[0], false);
  });

  it('弱い一致は、ほかの通信先が多くても残す', async () => {
    const { db, add, own } = makeDb();
    for (let n = 0; n < LIST_MAX + 5; n += 1) { own(`52.0.1.${n}`, `Owner ${n}`); add({ to: `52.0.1.${n}`, bytesOut: '900', bytesIn: '900' }); }
    add({ to: '9.9.9.9', bytesOut: '1', bytesIn: '1' });
    const match = address => (address === '9.9.9.9' ? { source: 'URLhaus', matchType: 'domain', matchValue: 'x', confidence: 'low' } : null);
    const { entries, rest } = summarizeAppDestinations(await find(db), match);
    assert.equal(entries.filter(entry => entry.kind === 'review').length, 1);
    assert.equal(entries.length + rest.count, LIST_MAX + 6);
  });

  it('ほかのアプリ・ほかのAgent・期間の外は数えず、終わりちょうどの記録は次の期間に入れる', async () => {
    const { db, add } = makeDb();
    add(); add({ app: 'other' }); add({ agentId: 'b' }); add({ at: FROM - 1 }); add({ at: TO }); add({ at: TO - 1 });
    const { total, sent } = summarizeAppDestinations(await find(db), none);
    assert.equal(total.flows, 2);
    assert.equal(sent.length, 24);
    assert.deepEqual([sent[1], sent[23]], [100, 100]);
  });

  it('量の届いていない通信は、0ではなく「量が分からない」と数える', async () => {
    const { db, add } = makeDb();
    add(); add({ bytesIn: null, bytesOut: null });
    const { total, entries } = summarizeAppDestinations(await find(db), none);
    assert.deepEqual([total.flows, total.unsized, entries[0].unsized], [2, 1, 1]);
  });

  it('相手のポートが毎回違っても、内訳は1行にして、ポートは3つまで名前を出す', async () => {
    const { db, add } = makeDb();
    for (let port = 50000; port < 50040; port += 1) add({ to: '192.168.1.4', port });
    const [entry] = summarizeAppDestinations(await find(db), none).entries;
    assert.equal(entry.targetCount, 1);
    assert.deepEqual([entry.targets[0].ports.length, entry.targets[0].portCount], [3, 40]);
  });

  it('長い期間は1日ずつに分けて読み、合計は変わらない', async () => {
    const { db, add } = makeDb();
    for (let day = 0; day < 7; day += 1) add({ at: TO - 1 - day * 24 * H });
    const slices = [];
    const found = await findAppDestinations(async (op, args) => {
      if (op === 'appDestinations.read') slices.push(args.to - args.from);
      return reads[op](db, args);
    }, { agentId: AGENT, app: 'sync', from: TO - 7 * 24 * H, to: TO });
    assert.deepEqual(slices, Array(7).fill(24 * H));
    const { total, entries } = summarizeAppDestinations(found, none);
    assert.deepEqual([total.flows, total.bytesOut, entries.length], [7, 700, 1]);
  });

  it('ほとんどを短い時間に送っていれば、その時間を言い、ばらばらなら言わない', async () => {
    const { db, add } = makeDb();
    add({ at: FROM + 7 * H + 1, bytesOut: '5000' }); add({ at: FROM + 8 * H + 1, bytesOut: '5000' }); add({ at: FROM + 20 * H });
    assert.deepEqual(summarizeAppDestinations(await find(db), none).entries[0].busy, { from: FROM + 7 * H, to: FROM + 9 * H });
    const even = makeDb();
    for (let hour = 0; hour < 24; hour += 1) even.add({ at: FROM + hour * H });
    const [entry] = summarizeAppDestinations(await find(even.db), none).entries;
    assert.deepEqual([entry.busy, entry.mostOfPeriod], [null, true]);
  });

  it('前の24時間がそろっていれば比べ、無かった相手を数える', async () => {
    const { db, add, own } = makeDb();
    own('8.8.8.8', 'Google LLC'); own('52.0.0.1', 'Amazon.com, Inc.');
    add({ at: FROM - 24 * H - 1 }); add({ at: FROM - H, bytesOut: '40' });
    add(); add({ to: '52.0.0.1' });
    const { previous, entries, total } = summarizeAppDestinations(await find(db), none);
    assert.deepEqual([previous.state, previous.bytesOut, previous.flows], ['full', 40, 1]);
    assert.equal(total.newOwners, 1);
    assert.equal(entries.find(entry => entry.name === 'Google').before.bytesOut, 40);
    assert.equal(entries.find(entry => entry.name === 'Amazon').before.flows, 0);
  });

  it('前の期間が欠けていれば比べず、短い期間はそもそも比べない', async () => {
    const { db, add } = makeDb();
    add({ at: FROM - 5 * H }); add();
    const result = summarizeAppDestinations(await find(db), none);
    assert.equal(result.previous.state, 'notKept');
    assert.equal(result.total.newOwners, null);
    assert.equal(result.entries[0].before, null);
    assert.equal((await find(db, { from: TO - H })).previous.state, 'short');
  });

  it('7日の期間は、送信の合計だけを1時間ごとの記録と比べる', async () => {
    const { db, add } = makeDb();
    add();
    const from = TO - 7 * 24 * H;
    const hour = db.prepare(`INSERT INTO agent_app_bytes_hourly VALUES (?, ?, 'sync', 0, 'sync', 1, 1, ?)`);
    hour.run(from - 7 * 24 * H, AGENT, 700); hour.run(from - H, AGENT, 70); hour.run(from, AGENT, 7);
    const result = summarizeAppDestinations(await find(db, { from }), none);
    assert.deepEqual(result.previous, { state: 'sent', bytesOut: 770, bytesIn: null, flows: null });
    assert.equal(result.sent.length, 28);
    assert.equal(result.recordedFrom, FROM + H);
  });

  it('Agentから届かなくなった期間は、最後に届いた時刻を返し、前の期間と比べない', async () => {
    const { db, add } = makeDb();
    add(); add({ at: FROM - H }); add({ at: FROM - 24 * H });
    const read = async (lastSeenAt, extra) => summarizeAppDestinations(await find(db, { lastSeenAt, ...extra }), none);
    const stopped = await read(TO - 12 * H);
    assert.equal(stopped.silentSince, TO - 12 * H);
    assert.deepEqual(stopped.previous, { state: 'silent', bytesOut: null, bytesIn: null, flows: null });
    assert.equal(stopped.entries[0].before, null);
    // A nap at the end is told, and leaves the comparison alone.
    const nap = await read(TO - H);
    assert.deepEqual([nap.silentSince, nap.previous.state], [TO - H, 'full']);
    // Delivering, or delivering again after a past period: nothing to tell.
    for (const at of [TO - 10 * 60 * 1000, TO + H, null]) {
      const result = await read(at);
      assert.deepEqual([result.silentSince, result.previous.state], [null, 'full']);
    }
    assert.deepEqual((await read(TO - 12 * H, { from: TO - H })).previous.state, 'short');
  });

  it('多いときは送信順と受信順のそれぞれ上位だけを返し、残りは合計にする', async () => {
    const { db, add, own } = makeDb();
    for (let n = 1; n <= 100; n += 1) {
      own(`9.9.9.${n}`, `Owner ${n}`);
      add({ to: `9.9.9.${n}`, bytesOut: String(n), bytesIn: String(1000 - n) });
    }
    const { entries, rest, total } = summarizeAppDestinations(await find(db), none);
    assert.equal(entries.length, LIST_MAX * 2);
    assert.equal(rest.count, 100 - LIST_MAX * 2);
    assert.equal(entries.reduce((sum, entry) => sum + entry.bytesOut, rest.bytesOut), total.bytesOut);
  });
});

describe('app-destinations: Agentの無い端末', () => {
  function withDevice() {
    const made = makeDb();
    made.db.prepare('INSERT INTO router_device_labels VALUES (?, ?, ?, ?, NULL, NULL)').run(MAC, '192.168.1.4', 'nas', TO);
    const hourly = made.db.prepare('INSERT INTO router_device_hourly VALUES (?, ?, ?, ?)');
    const polled = made.db.prepare("INSERT INTO router_poll_windows VALUES ('r', ?, 1)");
    for (let at = FROM - 24 * H; at < TO; at += 5 * 60 * 1000) polled.run(at);
    return { ...made, hour: (at, org, flows) => hourly.run(at, MAC, org, flows) };
  }
  const read = db => findDeviceDestinations(db, { mac: MAC, from: FROM, to: TO, now: TO + H });

  it('件数だけを持ち主ごとに返し、量は返さない', () => {
    const { db, hour, own } = withDevice();
    hour(FROM, 'Example Update', 400); hour(FROM + H, 'Example Update', 12); hour(FROM + H, 'Example Hosting', 96); hour(FROM - H, 'Example Update', 398);
    own('198.18.5.5', 'Example Update');
    own('9.9.9.9', 'Example Update', 'JP', { src: '192.168.1.4', srcMac: MAC.toUpperCase(), dstHost: 'updates.example.net' });
    const result = summarizeDeviceDestinations(read(db), none);
    assert.equal(result.previous, 'full');
    assert.deepEqual(result.entries.map(entry => [entry.name, entry.flows, entry.before]), [['Example Update', 412, 398], ['Example Hosting', 96, 0]]);
    assert.deepEqual(result.entries[0].targets.map(target => target.host), ['updates.example.net']);
    assert.equal('bytesOut' in result.entries[0], false);
  });

  it('脅威リストの宛先は件数を言わずに先頭に出す', () => {
    const { db, hour, own } = withDevice();
    hour(FROM, 'Example Hosting', 5);
    own('9.9.9.9', 'Example Hosting', 'DE', { src: '192.168.1.4', srcMac: MAC });
    const { entries } = summarizeDeviceDestinations(read(db), () => ({ source: 'URLhaus', matchType: 'ip', matchValue: 'x' }));
    assert.deepEqual(entries.map(entry => [entry.kind, entry.flows]), [['threat', null], ['owner', 5]]);
  });

  it('弱い一致は端末でも1枚にまとめ、持ち主の件数にはそのまま入れる', () => {
    const { db, hour, own } = withDevice();
    hour(FROM, 'Example Hosting', 5);
    for (const [dst, dstHost] of [['9.9.9.9', 'a.site.example'], ['9.9.9.10', 'b.site.example']]) {
      own(dst, 'Example Hosting', 'DE', { src: '192.168.1.4', srcMac: MAC, dstHost });
    }
    const { entries } = summarizeDeviceDestinations(read(db), (_address, host) => ({ source: 'URLhaus', matchType: 'domain', matchValue: host, confidence: 'low' }));
    assert.deepEqual(entries.map(entry => [entry.kind, entry.flows, entry.targetCount]), [['review', null, 2], ['owner', 5, 2]]);
    assert.deepEqual(entries[0].targets.map(target => target.evidence.threat.matchValue).sort(), ['a.site.example', 'b.site.example']);
    assert.equal(entries[1].targets.some(target => 'evidence' in target), false);
  });

  it('ルーターの記録が欠けていれば比べず、知らない端末にはnullを返す', () => {
    const { db, hour } = withDevice();
    hour(FROM, 'Example Hosting', 5);
    db.prepare('DELETE FROM router_poll_windows WHERE bucketStart < ?').run(FROM);
    assert.equal(summarizeDeviceDestinations(read(db), none).previous, 'notKept');
    assert.equal(findDeviceDestinations(db, { mac: '00:11:22:aa:bb:99', from: FROM, to: TO, now: TO }), null);
  });
});

describe('app-destinations route', () => {
  async function get(path, run) {
    const app = express();
    app.use('/api', appDestinationsRoutes({
      requireAdmin: (_req, _res, next) => next(), clock: () => TO + H, dbReadWorker: { run },
      threatIntel: { matchThreatIntel: address => (address === '192.168.1.4' || address === '9.9.9.9'
        ? { source: 'URLhaus', matchType: 'ip', matchValue: address } : null) },
      devices: { getByIp: () => ({ mac: MAC }), getByMac: () => [{ ip: '192.168.1.4', dnsName: 'nas.local', vendor: 'Example' }] },
      agentIdentities: { listAgents: () => [{ agentId: AGENT, hostName: 'work' }, { agentId: AGENT.replace(/1/g, '2'), revokedAt: 1 }] },
    }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(done => server.once('listening', done));
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/${path}`);
      return { status: response.status, body: await response.json() };
    } finally { server.close(); }
  }
  const path = (extra = {}) => `agents/app-destinations?${new URLSearchParams({ agentId: AGENT, app: 'sync', from: FROM, to: TO, ...extra })}`;

  it('LANの機器に名前を付け、LANの中のアドレスは脅威リストと照合しない', async () => {
    const { db, add } = makeDb();
    add({ to: '192.168.1.4' }); add({ to: '9.9.9.9' });
    const { status, body } = await get(path(), async (op, args) => reads[op](db, args));
    assert.equal(status, 200);
    assert.equal(body.hostName, 'work');
    assert.deepEqual(body.entries.map(entry => [entry.kind, entry.deviceName, entry.network]), [['threat', null, null], ['private', 'nas', 'LAN']]);
  });

  it('知らないAgentと失効したAgentは404、長すぎる期間や逆の期間は400、読めなければ500', async () => {
    const never = async () => { throw new Error('x'); };
    assert.equal((await get(path({ agentId: AGENT.replace(/1/g, '2') }), never)).status, 404);
    assert.equal((await get(path({ from: TO - 8 * 24 * H }), never)).status, 400);
    assert.equal((await get(path({ from: TO, to: FROM }), never)).status, 400);
    assert.equal((await get(path(), never)).status, 500);
    assert.equal((await get(`device-destinations?mac=nas&from=${FROM}&to=${TO}`, never)).status, 400);
  });

  it('端末の記録が無ければ、無いと返す', async () => {
    const { status, body } = await get(`device-destinations?mac=${MAC}&from=${FROM}&to=${TO}`, async () => null);
    assert.deepEqual([status, body], [200, { mac: MAC, recorded: null }]);
  });
});
