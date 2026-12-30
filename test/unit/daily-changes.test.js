'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const express = require('express');
const { createDailyChanges, readDailyChanges, prepareDailyChanges, siteOf } = require('../../src/daily-changes');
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
    src TEXT, dst TEXT, dport INTEGER, proto TEXT, country TEXT, org TEXT, dstHost TEXT,
    srcMac TEXT, srcDnsName TEXT, srcMdnsName TEXT, agentHost TEXT, process TEXT, firstSeen INTEGER, lastSeen INTEGER,
    PRIMARY KEY (src, dst, dport, proto)
  )`);
  ensureAppBytesTables(db, { now: FROM - 30 * DAY });
  const insert = db.prepare(`INSERT INTO connections VALUES
    (@src, @dst, @dport, 'tcp', @country, @org, @dstHost, @srcMac, NULL, @srcMdnsName, @agentHost, @process, @firstSeen, @lastSeen)`);
  const add = row => insert.run({
    src: '192.168.1.40', dst: '8.8.4.4', dport: 443, country: 'JP', org: null, dstHost: null, srcMac: CAMERA,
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

describe('daily-changes: 読んだ結果を持ち続ける', () => {
  /** The same numbers every run. */
  function randomFrom(seed) {
    let state = seed;
    return max => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return (state >>> 8) % max;
    };
  }
  const without = ({ readAt: _, ...rest }) => rest;
  const all = (step, range) => { let result; do { result = step(range); } while (result.pending); return result; };

  it('変わった行だけを足した結果が、全部を読み直した結果と同じになる', () => {
    let sharedSeen = 0;
    let devicesSeen = 0;
    for (let seed = 1; seed <= 12; seed += 1) {
      const { db } = makeDb();
      db.exec('CREATE TABLE agent_ingest_batches (agentId TEXT, receivedAt INTEGER)');
      const deliver = (agentId, at) => db.prepare('INSERT INTO agent_ingest_batches VALUES (?, ?)').run(agentId, at);
      const pick = randomFrom(seed);
      const write = db.prepare(`INSERT INTO connections VALUES
        (@src, @dst, @dport, 'tcp', @country, @org, @dstHost, @srcMac, NULL, @srcMdnsName, @agentHost, @process, @firstSeen, @lastSeen)
        ON CONFLICT(src, dst, dport, proto) DO UPDATE SET dstHost = COALESCE(excluded.dstHost, dstHost),
          firstSeen = MIN(firstSeen, excluded.firstSeen), lastSeen = MAX(lastSeen, excluded.lastSeen)`);
      let tick = 0;
      const exists = db.prepare('SELECT 1 FROM connections WHERE src = ? AND dst = ? AND dport = ?');
      const someRow = (earliest, latest, { n = pick(9), onlyNew = false, seenAfter = 0 } = {}) => {
        const d = pick(60);
        // No two rows start in the same millisecond, as ties go by reading order.
        const firstSeen = earliest + pick(Math.floor((latest - earliest) / 1000)) * 1000 + (tick += 1) % 1000;
        const agent = n >= 7;
        const flow = { src: `192.168.1.${40 + n}`, dst: `8.8.${d % 7}.${d}`, dport: [443, 80, 8443, 554, 123][pick(5)] };
        if (onlyNew && exists.get(flow.src, flow.dst, flow.dport)) return;
        write.run({
          ...flow,
          country: ['JP', 'US', 'DE', 'NL'][d % 4], org: `Owner ${d % 11}`, dstHost: d % 3 ? `h${d}.site${d % 20}.example` : null,
          srcMac: n === 6 ? null : `aa:bb:cc:00:00:0${n}`, srcMdnsName: `device-${n}.local`,
          agentHost: agent ? `pc-${n}` : null, process: agent ? 'helper' : null,
          firstSeen, lastSeen: Math.max(seenAfter, Math.min(latest, firstSeen + pick(3 * DAY))),
        });
      };
      for (let n = 0; n < 120; n += 1) someRow(FROM - 25 * DAY, FROM + 6 * H);
      let now = FROM + 6 * H;
      const leftAt = FROM - 2 * DAY;
      deliver('pc-8', leftAt); deliver('pc-7', now);
      const step = createDailyChanges({ getDb: () => db, clock: () => now });
      all(step, { from: FROM, to: TO });
      for (let round = 0; round < 4; round += 1) {
        const before = now;
        now += 90 * 60 * 1000;
        for (let n = 0; n < 15; n += 1) someRow(before - 10 * 60 * 1000, now);
        // New to the table, though from days ago.
        for (let n = 0; n < 5; n += 1) someRow(FROM - 5 * DAY, FROM, { onlyNew: true });
        // A computer that had been away sends what it kept, also of flows that
        // were known already.
        if (round === 2) {
          for (let n = 0; n < 12; n += 1) someRow(FROM - 4 * DAY, FROM, { n: 8, seenAfter: leftAt });
          deliver('pc-8', now);
        }
        const fresh = createDailyChanges({ getDb: () => db, clock: () => now });
        for (const from of [FROM, FROM - DAY, FROM - 3 * DAY]) {
          const kept = all(step, { from, to: from + DAY });
          assert.deepEqual(without(kept), without(all(fresh, { from, to: from + DAY })), `seed ${seed}, round ${round}`);
          sharedSeen += kept.shared.count;
          devicesSeen += kept.devices.length;
        }
      }
    }
    assert.ok(sharedSeen > 20 && devicesSeen > 100, 'the comparison was not of empty answers');
  });

  it('前から使っていた通信先は、新しい宛先が増えても初めてにしない', () => {
    const { db, add } = makeDb();
    let now = FROM + 2 * H;
    add({ dst: '8.8.4.5', dstHost: 'a.known.example', firstSeen: FROM - 30 * DAY, lastSeen: FROM - 20 * DAY });
    const step = createDailyChanges({ getDb: () => db, clock: () => now });
    all(step, { from: FROM, to: TO });
    now = FROM + 4 * H;
    add({ dst: '8.8.4.6', dstHost: 'b.known.example', firstSeen: FROM + 3 * H, lastSeen: FROM + 3 * H });
    add({ dst: '8.8.4.7', dstHost: 'b.fresh.example', firstSeen: FROM + 3 * H, lastSeen: FROM + 3 * H });
    assert.deepEqual(all(step, { from: FROM, to: TO }).devices[0].newSites, ['fresh.example']);
  });

  it('離れていたAgentが後から送った分は、前からある通信のものも足す', () => {
    const { db, add } = makeDb();
    db.exec('CREATE TABLE agent_ingest_batches (agentId TEXT, receivedAt INTEGER)');
    const deliver = at => db.prepare("INSERT INTO agent_ingest_batches VALUES ('agent-1', ?)").run(at);
    const laptop = { src: '192.168.1.42', srcMac: 'aa:bb:cc:00:00:03', agentHost: 'laptop', process: 'helper' };
    add({}); add(laptop);
    const target = { dst: '1.2.3.4', org: 'Small Host' };
    add({ ...target, firstSeen: FROM + 3 * H });
    add({ ...target, ...laptop, firstSeen: FROM + 2 * H, lastSeen: FROM + 2 * H });
    deliver(FROM - 2 * DAY);
    let now = NOW;
    const step = createDailyChanges({ getDb: () => db, clock: () => now });
    assert.equal(all(step, { from: FROM, to: TO }).shared.count, 1);
    db.prepare('UPDATE connections SET firstSeen = ? WHERE dst = ? AND agentHost IS NOT NULL').run(FROM - DAY, '1.2.3.4');
    deliver(NOW);
    now += 90 * 60 * 1000;
    assert.equal(all(step, { from: FROM, to: TO }).shared.count, 0, 'the laptop had used it the day before');
  });

  it('同じ1台とみなした組は、その後の通信で違うと分かれば分ける', () => {
    const { db, add } = makeDb();
    let now = FROM + 3 * H;
    const one = { src: '192.168.1.42', srcMac: 'aa:bb:cc:00:00:03' };
    const other = { src: '192.168.1.43', srcMac: 'aa:bb:cc:00:00:04' };
    add(one); add(other);
    for (let n = 1; n <= 25; n += 1) {
      for (const device of [one, other]) add({ ...device, dst: `9.9.1.${n}`, org: 'Small Host', firstSeen: FROM + H, lastSeen: FROM + H });
    }
    const step = createDailyChanges({ getDb: () => db, clock: () => now });
    const before = all(step, { from: FROM, to: TO }).shared;
    assert.deepEqual([before.count, before.joined.length], [0, 1]);
    now = FROM + 6 * H;
    for (let n = 1; n <= 100; n += 1) {
      add({ ...one, dst: `9.9.2.${n}`, firstSeen: FROM + 4 * H, lastSeen: FROM + 4 * H });
      add({ ...other, dst: `9.9.3.${n}`, firstSeen: FROM + 4 * H, lastSeen: FROM + 4 * H });
    }
    const after = all(step, { from: FROM, to: TO }).shared;
    assert.deepEqual([after.count, after.joined.length], [1, 0]);
  });

  it('用意しておけば最初から待たせず、全部の読み直し中も前の結果で答える', () => {
    const { db, add } = makeDb();
    let now = NOW;
    add({});
    const step = createDailyChanges({ getDb: () => db, clock: () => now, stepMs: 0 });
    const prepare = () => { let steps = 1; while (step().pending) steps += 1; return steps; };
    prepare();
    const first = step({ from: FROM, to: TO });
    assert.equal(first.pending, undefined);
    assert.equal(first.readAt, NOW);

    // Half an hour later the same reading is only brought up to date.
    now += H / 2;
    prepare();
    assert.equal(step({ from: FROM, to: TO }).readAt, now);

    // Old enough to read everything again: a row deleted since is gone then,
    // and until that is done the answer is the one that is kept.
    db.exec('DELETE FROM connections');
    now += 12 * H;
    assert.deepEqual(step(), { pending: true });
    let looked;
    do { looked = step({ from: now - DAY, to: now }); } while (looked.pending);
    assert.equal(looked.compared + looked.notCompared.shortHistory, 0);
    assert.equal(step({ from: FROM, to: TO }).compared, 1);
    prepare();
    assert.equal(step({ from: FROM, to: TO }).compared, 0);
  });

  it('読み取りに失敗したら、次は全部を読み直す', () => {
    const { db, add } = makeDb();
    let now = NOW;
    let broken = false;
    add({});
    const step = createDailyChanges({ getDb: () => { if (broken) throw new Error('gone'); return db; }, clock: () => now });
    all(step, { from: FROM, to: TO });
    now += H / 2;
    broken = true;
    assert.throws(() => step(), /gone/);
    broken = false;
    assert.deepEqual(all(step, { from: FROM, to: TO }).compared, 1);
  });

  it('前もって用意する処理は、終わるまで少しずつ頼み、終わらなければ知らせる', async () => {
    const asked = [];
    await prepareDailyChanges(async op => { asked.push(op); return { pending: asked.length < 3 }; }, { restMs: 1 });
    assert.deepEqual(asked, Array(3).fill('dailyChanges.prepare'));
    await assert.rejects(prepareDailyChanges(async () => ({ pending: true }), { maxSteps: 2, restMs: 1 }), /did not finish/);
  });
});

describe('daily-changes: 複数の端末が同じ日に使い始めた宛先', () => {
  const TV = 'aa:bb:cc:00:00:02';
  const PC = 'aa:bb:cc:00:00:03';
  const OUTSIDE = '1.2.3.4';
  const known = (add, mac, n, row = {}) => add({ src: `192.168.1.${n}`, srcMac: mac, ...row });
  const use = (add, mac, n, row = {}) => add({ src: `192.168.1.${n}`, srcMac: mac, dst: OUTSIDE, org: 'Small Host', firstSeen: FROM + H, ...row });

  it('家で初めての宛先を2台が使い始めたら、端末と時刻を早い順に返す', () => {
    const { add, find } = makeDb();
    known(add, CAMERA, 40, { srcMdnsName: 'camera.local' });
    known(add, TV, 41);
    use(add, TV, 41, { firstSeen: FROM + 3 * H });
    use(add, CAMERA, 40, { dstHost: 'sync.example.net' });
    const { shared } = find();
    assert.equal(shared.count, 1);
    const [entry] = shared.entries;
    assert.equal(entry.kind, 'destination');
    assert.deepEqual([entry.org, entry.ownerUsers, entry.targetCount, entry.ports], ['Small Host', 0, 1, [443]]);
    assert.deepEqual(entry.targets, [{ address: OUTSIDE, host: 'sync.example.net' }]);
    assert.deepEqual(entry.devices.map(device => [device.mac, device.name, device.at, device.source]),
      [[CAMERA, 'camera', FROM + H, 'router'], [TV, null, FROM + 3 * H, 'router']]);
    assert.deepEqual([entry.firstAt, entry.lastAt], [FROM + H, FROM + 3 * H]);
  });

  it('1台だけ、別の日、前にだれかが使っていた宛先、LAN内の宛先は出さない', () => {
    const { add, find } = makeDb();
    known(add, CAMERA, 40); known(add, TV, 41); known(add, PC, 42);
    use(add, CAMERA, 40, { dst: '1.2.3.1' });
    use(add, CAMERA, 40, { dst: '1.2.3.2' });
    use(add, TV, 41, { dst: '1.2.3.2', firstSeen: TO + H, lastSeen: TO + H });
    use(add, CAMERA, 40, { dst: '1.2.3.3' });
    use(add, TV, 41, { dst: '1.2.3.3' });
    use(add, PC, 42, { dst: '1.2.3.3', srcMac: null, firstSeen: FROM - DAY });
    use(add, CAMERA, 40, { dst: '192.168.1.5' });
    use(add, TV, 41, { dst: '192.168.1.5' });
    assert.deepEqual(find().shared.entries, []);
  });

  it('時刻合わせだけの宛先と、記録が7日に満たない端末は数えない', () => {
    const { add, find } = makeDb();
    known(add, CAMERA, 40); known(add, TV, 41);
    known(add, PC, 42, { firstSeen: FROM - 3 * DAY });
    use(add, CAMERA, 40, { dst: '1.2.3.1', dport: 123 });
    use(add, TV, 41, { dst: '1.2.3.1', dport: 123 });
    use(add, CAMERA, 40);
    use(add, PC, 42);
    assert.equal(find().shared.count, 0);
  });

  it('多くの端末が使う持ち主は、2台とも初めてのポートのときだけ出す', () => {
    const { add, find } = makeDb();
    for (let n = 0; n < 10; n += 1) known(add, `aa:bb:cc:00:01:0${n}`, 100 + n, { org: 'Big Cloud' });
    known(add, CAMERA, 40); known(add, TV, 41); known(add, PC, 42);
    use(add, CAMERA, 40, { org: 'Big Cloud' });
    use(add, TV, 41, { org: 'Big Cloud' });
    assert.equal(find().shared.count, 0, 'an everyday port');
    // The port is new to one of the two only.
    known(add, PC, 42, { dst: '1.0.0.1', dport: 8443 });
    use(add, PC, 42, { org: 'Big Cloud', dport: 8443 });
    use(add, CAMERA, 40, { org: 'Big Cloud', dport: 8443 });
    assert.equal(find().shared.count, 0, 'one of them had used the port');
    use(add, TV, 41, { org: 'Big Cloud', dport: 8443 });
    const [entry] = find().shared.entries;
    assert.equal(entry.kind, 'port');
    assert.equal(entry.ownerUsers, 10);
    assert.deepEqual(entry.ports, [8443]);
    assert.deepEqual(entry.devices.map(device => device.mac).sort(), [CAMERA, TV]);
  });

  it('同じ持ち主の宛先はいくつあっても1件にまとめ、持ち主が違えば分ける', () => {
    const { add, find } = makeDb();
    known(add, CAMERA, 40); known(add, TV, 41);
    for (const [dst, org] of [['1.2.3.4', 'Small Host'], ['1.2.3.5', 'Small Host'], ['1.2.9.9', 'Other Host']]) {
      use(add, CAMERA, 40, { dst, org }); use(add, TV, 41, { dst, org });
    }
    const { shared } = find();
    assert.deepEqual(shared.entries.map(entry => [entry.org, entry.targetCount]).sort(), [['Other Host', 1], ['Small Host', 2]]);
  });

  it('大きなクラウドの地域ごとの名前は、同じ持ち主として数える', () => {
    const { add, find } = makeDb();
    for (let n = 0; n < 10; n += 1) known(add, `aa:bb:cc:00:01:0${n}`, 100 + n, { org: 'Amazon.com, Inc.' });
    known(add, CAMERA, 40); known(add, TV, 41);
    use(add, CAMERA, 40, { org: 'Amazon Data Services Mexico', dport: 80 });
    use(add, TV, 41, { org: 'Amazon Data Services Mexico', dport: 80 });
    assert.equal(find().shared.count, 0, 'a region of a company many devices use');
    use(add, CAMERA, 40, { dst: '1.2.3.5', org: 'Amazon Data Services Chile', dport: 8443 });
    use(add, TV, 41, { dst: '1.2.3.5', org: 'Amazon Data Services Chile', dport: 8443 });
    const [entry] = find().shared.entries;
    // A port new to both is still listed, under the name the registry gives.
    assert.deepEqual([entry.kind, entry.org, entry.ownerUsers], ['port', 'Amazon Data Services Chile', 10]);
  });

  it('同じAgentの有線とWi-Fiは1台と数え、ルーターも見た通信を二重に数えない', () => {
    const { add, find } = makeDb();
    known(add, PC, 42, { agentHost: 'office-mac', process: 'Example' });
    known(add, CAMERA, 43, { agentHost: 'office-mac', process: 'Example' });
    use(add, PC, 42, { agentHost: 'office-mac', process: 'helper' });
    use(add, CAMERA, 43); // the router's row for the same computer
    assert.equal(find().shared.count, 0);
    known(add, TV, 41);
    use(add, TV, 41, { firstSeen: FROM + 2 * H });
    const [entry] = find().shared.entries;
    assert.equal(entry.deviceCount, 2);
    assert.deepEqual(entry.devices.map(device => [device.name, device.source, device.process]),
      [['office-mac', 'agent', 'helper'], [null, 'router', null]]);
  });

  it('いつも同時に同じ宛先を使い始める2つは1台とみなし、その組を返す', () => {
    const { add, find } = makeDb();
    known(add, CAMERA, 40); known(add, TV, 41);
    for (let n = 0; n < 20; n += 1) {
      const row = { dst: `1.2.4.${n}`, org: `Host ${n}`, firstSeen: FROM + n * 60000 };
      use(add, CAMERA, 40, row);
      use(add, TV, 41, { ...row, firstSeen: row.firstSeen + 5 * 60000 });
    }
    const { shared } = find();
    assert.equal(shared.count, 0);
    assert.deepEqual(shared.joined.map(pair => pair.map(device => device.mac).sort()), [[CAMERA, TV]]);
  });

  it('時刻が離れていれば、同じ宛先が多くても別の端末のまま出す', () => {
    const { add, find } = makeDb();
    known(add, CAMERA, 40); known(add, TV, 41);
    for (let n = 0; n < 20; n += 1) {
      use(add, CAMERA, 40, { dst: `1.2.4.${n}`, org: `Host ${n}` });
      use(add, TV, 41, { dst: `1.2.4.${n}`, org: `Host ${n}`, firstSeen: FROM + 3 * H });
    }
    const { shared } = find();
    assert.deepEqual([shared.count, shared.entries.length, shared.joined.length], [20, 12, 0]);
  });

  it('多くのアドレスを1つのMACで使う機器は、後ろの端末が分からないので数えない', () => {
    const { add, find } = makeDb();
    known(add, TV, 41);
    for (let n = 0; n < 5; n += 1) known(add, CAMERA, 50 + n);
    use(add, CAMERA, 50); use(add, TV, 41);
    assert.equal(find().shared.count, 0);
  });

  it('その日の記録がまだ届いていないAgentを返し、届いたら1時間で読み直す', () => {
    const { db, add } = makeDb();
    db.exec('CREATE TABLE agent_ingest_batches (agentId TEXT, receivedAt INTEGER)');
    const deliver = (agentId, at) => db.prepare('INSERT INTO agent_ingest_batches VALUES (?, ?)').run(agentId, at);
    deliver('agent-1', TO - 5 * H); deliver('agent-2', TO + H);
    known(add, CAMERA, 40); known(add, PC, 42);
    use(add, CAMERA, 40);
    let now = NOW;
    const step = createDailyChanges({ getDb: () => db, clock: () => now });
    const ask = () => { let result; do { result = step({ from: FROM, to: TO }); } while (result.pending); return result.shared; };
    assert.deepEqual(ask().agentsBehind, [{ agentId: 'agent-1', deliveredAt: TO - 5 * H }]);
    use(add, PC, 42, { agentHost: 'office-mac', process: 'helper', firstSeen: FROM + 20 * H });
    deliver('agent-1', NOW + H / 2);
    now = NOW + 2 * H;
    const late = ask();
    assert.equal(late.count, 1);
    assert.deepEqual(late.agentsBehind, []);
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

  it('複数の端末の一覧にも端末一覧の名前を付け、登録を外したAgentの遅れは出さない', async () => {
    const { db, add } = makeDb();
    db.exec(`CREATE TABLE agent_ingest_batches (agentId TEXT, receivedAt INTEGER);
      INSERT INTO agent_ingest_batches VALUES ('agent-1', ${TO - H}), ('agent-2', ${TO - H})`);
    add();
    add({ src: '192.168.1.42', srcMac: null, agentHost: 'office-mac', process: 'helper' });
    add({ dst: '1.2.3.4', firstSeen: FROM + H });
    add({ src: '192.168.1.42', srcMac: null, agentHost: 'office-mac', process: 'helper', dst: '1.2.3.4', firstSeen: FROM + 2 * H });
    const step = createDailyChanges({ getDb: () => db, clock: () => NOW });
    const { status, body } = await get(makeApp({ run: async (_op, args) => step(args) }), `/api/daily-changes?from=${FROM}&to=${TO}`);
    assert.equal(status, 200);
    assert.deepEqual(body.shared.entries[0].devices.map(device => [device.name, device.mac]), [['door', CAMERA], ['office-mac', null]]);
    assert.deepEqual(body.shared.agentsBehind, [{ agentId: 'agent-1', hostName: 'office-mac', deliveredAt: TO - H }]);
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
