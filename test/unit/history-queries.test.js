'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');
const {
  buildFilterConditions,
  buildWhereAndParams,
  escapeLikeValue,
  makeLikePat,
} = require('../../src/history-queries');

describe('history query helpers', () => {
  it('escapes LIKE wildcard characters and backslashes', () => {
    assert.equal(escapeLikeValue('a%b_c\\d'), 'a\\%b\\_c\\\\d');
  });

  it('creates LIKE patterns for every supported match mode', () => {
    assert.equal(makeLikePat('startsWith', 'host'), 'host%');
    assert.equal(makeLikePat('endsWith', 'host'), '%host');
    assert.equal(makeLikePat('contains', 'host'), '%host%');
  });

  it('uses exact matching for source addresses when requested', () => {
    assert.deepEqual(buildFilterConditions({ src: { mode: 'exact', value: '192.0.2.10' } }), {
      conditions: ['src = ?'],
      params: ['192.0.2.10'],
    });
  });

  it('builds destination and source-name filters with matching parameters', () => {
    const result = buildFilterConditions({
      src: { mode: 'contains', value: 'laptop' },
      dst: { mode: 'startsWith', value: 'example' },
      srcMac: { mode: 'exact', value: '02:00:00:00:00:01' },
    });
    assert.deepEqual(result.params, [
      '%laptop%', '%laptop%', '%laptop%',
      'example%', 'example%',
      '02:00:00:00:00:01',
    ]);
    assert.equal(result.conditions.length, 3);
  });

  it('prepends time bounds to filter conditions', () => {
    assert.deepEqual(
      buildWhereAndParams(100, 200, { conditions: ['proto = ?'], params: ['TCP'] }),
      {
        where: ' WHERE lastSeen >= ? AND lastSeen <= ? AND proto = ?',
        params: [100, 200, 'TCP'],
      }
    );
  });
});

describe('エージェントで絞った一覧の下ごしらえの共有（P3-184）', () => {
  const Database = require('better-sqlite3');
  const { createHistoryQueries, connectionSource } = require('../../src/history-queries');
  const minute = 60_000;
  const base = Date.parse('2026-10-01T00:00:00Z');

  function setup(dbPath = ':memory:') {
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE connections (
        src TEXT, dst TEXT, dport INTEGER, proto TEXT, sport INTEGER, ttl INTEGER,
        srcMac TEXT, srcVendor TEXT, srcDnsName TEXT, srcMdnsName TEXT, dstHost TEXT,
        country TEXT, org TEXT, lat REAL, lon REAL, city TEXT,
        firstSeen INTEGER, lastSeen INTEGER, agentHost TEXT, process TEXT, pid INTEGER,
        PRIMARY KEY (src, dst, dport, proto)
      );
      CREATE TABLE agents (agentId TEXT PRIMARY KEY, hostName TEXT);
      CREATE TABLE agent_observations (
        agentId TEXT, observationId TEXT, networkProtocol TEXT,
        localAddress TEXT, localPort INTEGER, remoteAddress TEXT, remotePort INTEGER,
        processId INTEGER, processName TEXT, firstObservedAt INTEGER, lastObservedAt INTEGER,
        PRIMARY KEY (agentId, observationId)
      );
      CREATE TABLE connection_agent_observations (
        src TEXT, dst TEXT, dport INTEGER, proto TEXT, agentId TEXT, observationId TEXT
      );
      INSERT INTO agents VALUES ('agent-a', 'macbook');
    `);
    let clock = base;
    const queries = createHistoryQueries({
      getDb: () => db,
      getDbPath: () => dbPath,
      Database,
      connectionReadColumns: alias => `${alias}.*`,
      hydrateConnectionRows: rows => rows,
      normalizeObservedBy: value => value,
      compatibilitySource: value => value,
      summarizeAppGroups: value => value,
      now: () => clock,
    });
    let seq = 0;
    const observe = (dst, at) => db.prepare(`INSERT INTO agent_observations VALUES
      ('agent-a', ?, 'udp', '192.0.2.30', 52000, ?, 443, 1, 'app', ?, ?)`).run(`o${++seq}`, dst, at - 1000, at);
    const tempTables = () => db.prepare(
      "SELECT name FROM sqlite_temp_master WHERE type = 'table' AND name LIKE 'agent_only_flows_%'"
    ).all().map(row => row.name);
    return { db, queries, observe, tempTables, advance: ms => { clock += ms; }, now: () => clock };
  }
  const scope = { sourceKind: 'agent', sourceId: 'agent-a' };

  it('同じ分の中の要求は、まとめ直しを1回だけ行い、1回ずつ作った場合と同じ結果を返す', () => {
    const { db, queries, observe, tempTables } = setup();
    observe('203.0.113.1', base - 10 * minute);
    observe('203.0.113.2', base - 30 * minute);
    observe('203.0.113.2', base - 2 * minute);
    observe('203.0.113.3', base - 3 * 60 * minute);
    const from = base - 60 * minute + 1234;

    const groups = queries.groupDstByTimeRange(from, null, { sourceScope: scope });
    const count = queries.countByTimeRange(from + 20, null, { sourceScope: scope });
    assert.equal(tempTables().length, 1, '4つの要求でも一時表は1つ');

    const exact = connectionSource(scope, 'c', { from });
    const expected = db.prepare(
      `${exact.cte} SELECT dst, COUNT(*) AS cnt FROM ${exact.from} WHERE c.lastSeen >= ? GROUP BY dst`
    ).all(...exact.params, from);
    assert.deepEqual(
      groups.map(({ dst, cnt }) => ({ dst, cnt })).sort((a, b) => a.dst.localeCompare(b.dst)),
      expected.sort((a, b) => a.dst.localeCompare(b.dst)),
    );
    assert.deepEqual(new Set(groups.map(row => row.dst)), new Set(['203.0.113.1', '203.0.113.2']));
    assert.equal(count, 2);
    db.close();
  });

  it('1分を過ぎたら作り直し、その間に届いた観測も数える。古い表は消す', () => {
    const { db, queries, observe, tempTables, advance, now } = setup();
    observe('203.0.113.1', base - minute);
    const first = queries.countByTimeRange(now() - 60 * minute, null, { sourceScope: scope });
    assert.equal(first, 1);
    observe('203.0.113.9', base);
    assert.equal(queries.countByTimeRange(now() - 60 * minute, null, { sourceScope: scope }), 1,
      '1分以内は同じ表を使う');
    const before = tempTables();
    advance(minute);
    assert.equal(queries.countByTimeRange(now() - 60 * minute, null, { sourceScope: scope }), 2);
    const after = tempTables();
    assert.equal(after.length, 1);
    assert.notDeepEqual(after, before);
    db.close();
  });

  it('終わりの時刻がある要求は、同じ期間どうしだけで共有し、1回ずつ作った場合と同じ結果を返す', () => {
    const { db, queries, observe, tempTables } = setup();
    const [from, to] = [base - 60 * minute + 1234, base - 5 * minute + 567];
    for (let n = 1; n <= 5; n += 1) observe(`203.0.113.${n}`, base - (n + 9) * minute);
    // On both sides of the end: listed under its last time inside the period.
    observe('203.0.113.6', base - 8 * minute);
    observe('203.0.113.6', base - minute);
    observe('203.0.113.7', from - 1);
    observe('203.0.113.8', to + 1);
    // A window without an end, read first, must not lend its wider table.
    queries.countByTimeRange(from, null, { sourceScope: scope });

    const paged = [];
    for (let offset = 0; offset < 8; offset += 2) {
      paged.push(...queries.queryByTimeRangePaged(from, to, 2, offset, { sourceScope: scope }));
    }
    assert.equal(queries.countByTimeRange(from, to, { sourceScope: scope }), 6);
    assert.equal(tempTables().length, 2, '何回に分けて読んでも、期間ごとに一時表は1つ');

    const exact = connectionSource(scope, 'c', { from, to });
    const expected = db.prepare(`${exact.cte} SELECT c.* FROM ${exact.from}
      WHERE c.lastSeen >= ? AND c.lastSeen <= ? ORDER BY c.lastSeen DESC`).all(...exact.params, from, to);
    assert.deepEqual(paged, expected);
    assert.equal(paged[0].dst, '203.0.113.6');
    assert.equal(paged[0].lastSeen, base - 8 * minute);

    queries.countByTimeRange(from, to + 1, { sourceScope: scope });
    assert.equal(tempTables().length, 3, '終わりが違えば別の表');
    db.close();
  });

  it('書き出しは別の接続で読むので、共有の表に頼らない', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egressview-export-'));
    const { db, queries, observe } = setup(path.join(dir, 'history.db'));
    try {
      observe('203.0.113.1', base - minute);
      const [from, to] = [base - 60 * minute, base];
      assert.equal(queries.countByTimeRange(from, to, { sourceScope: scope }), 1);
      const reader = queries.createConnectionExportReader(from, to, { sourceScope: scope });
      try {
        assert.equal(reader.countByTimeRange(), 1);
        assert.deepEqual(reader.queryByTimeRangePaged(from, to, 10, 0).map(row => row.dst), ['203.0.113.1']);
      } finally { reader.close(); }
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('一時表は8つまで。古いものから消す', () => {
    const { db, queries, observe, tempTables } = setup();
    observe('203.0.113.1', base - minute);
    for (let i = 0; i < 10; i += 1) {
      queries.countByTimeRange(base - (i + 2) * minute, null, { sourceScope: scope });
    }
    assert.equal(tempTables().length, 8);
    db.close();
  });

  const rowsOf = (db, source, from) => db.prepare(`${source.cte} SELECT c.* FROM ${source.from}
    WHERE c.lastSeen >= ? ORDER BY c.src, c.dst, c.dport, c.proto`).all(...source.params, from);

  it('増えた分だけを足した結果は、届き方・閉じ方・結び付きがどう混ざっても、はじめから数えた結果と同じ', () => {
    let seed = 7;
    // The high bits: the low ones of such a generator repeat after a few draws.
    const random = max => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return Math.floor((seed / 2 ** 32) * max); };
    const { db, queries, advance, now } = setup();
    const insert = db.prepare(`INSERT INTO agent_observations VALUES ('agent-a', @id, @proto, @src, @port, @dst, 443, @pid, @app, @first, @last)`);
    const close = db.prepare('UPDATE agent_observations SET lastObservedAt = MAX(lastObservedAt, @last), localAddress = @src, localPort = @port WHERE observationId = @id');
    const link = db.prepare(`INSERT INTO connection_agent_observations SELECT localAddress, remoteAddress, remotePort, UPPER(networkProtocol), agentId, observationId
      FROM agent_observations WHERE observationId = ?`);
    let n = 0;
    const open = [];
    const all = [];
    const add = lateBy => {
      const id = `r${++n}`;
      const last = now() - lateBy - random(minute);
      insert.run({
        id, proto: random(4) ? 'tcp' : 'udp', src: random(5) ? `192.0.2.${random(3)}` : ['0.0.0.0', '::'][random(2)],
        port: random(3) * 1000, dst: `203.0.113.${random(12)}`, pid: random(50), app: `app-${random(4)}`, first: last - random(minute), last,
      });
      open.push(id); all.push(id);
    };
    for (let i = 0; i < 300; i += 1) add(random(7 * 24 * 60) * minute);
    let bases = new Set();
    for (let step = 0; step < 90; step += 1) {
      advance(minute);
      for (let i = random(6); i > 0; i -= 1) add(random(4) ? 0 : random(5 * 24 * 60) * minute);
      for (let i = random(4); i > 0 && open.length; i -= 1) {
        const [id] = open.splice(random(open.length), 1);
        const { localAddress } = db.prepare('SELECT localAddress FROM agent_observations WHERE observationId = ?').get(id);
        close.run({ id, last: now() - random(5 * minute), src: localAddress.startsWith('192') ? localAddress : '192.0.2.9', port: 1 + random(9000) });
      }
      if (random(2)) link.run(all[random(all.length)]);
      if (random(9) === 0) db.prepare("INSERT OR REPLACE INTO connections (src, dst, dport, proto, dstHost, org, firstSeen, lastSeen) VALUES ('192.0.2.1', ?, 443, 'TCP', ?, 'Example', 1, 2)")
        .run(`203.0.113.${random(12)}`, `host-${step}.example`);
      const from = now() - 7 * 24 * 60 * minute;
      const got = queries.queryByTimeRange(from, null, { sourceScope: scope })
        .sort((a, b) => (a.src === b.src ? (a.dst === b.dst ? (a.proto < b.proto ? -1 : 1) : a.dst < b.dst ? -1 : 1) : a.src < b.src ? -1 : 1));
      const base = db.prepare("SELECT name FROM sqlite_temp_master WHERE type = 'table' AND name LIKE 'agent_flow_base_%'").all();
      assert.equal(base.length, 1);
      bases.add(base[0].name);
      // Counted from scratch, from where the base began.
      const began = Math.floor(from / minute) * minute;
      const start = Math.max(began - 60 * minute, 0);
      const exact = connectionSource(scope, 'c', { from: start, to: null });
      const expected = rowsOf(db, exact, from);
      const key = row => [row.src, row.dst, row.proto, row.lastSeen, row.dstHost, row.org, row.agentHost].join('|');
      assert.deepEqual(got.map(key).sort(), expected.map(key).sort(), `step ${step}`);
    }
    assert.equal(bases.size, 2, '1時間ごとに1回だけ、はじめから数える');
    db.close();
  });

  it('短い期間は、開始が期間の24分の1ずれたら数え直す。別の期間の土台は使わない', () => {
    const { db, queries, observe, advance, now } = setup();
    const bases = () => db.prepare("SELECT name FROM sqlite_temp_master WHERE type = 'table' AND name LIKE 'agent_flow_base_%' ORDER BY name").all().map(row => row.name);
    observe('203.0.113.1', base - minute);
    const hour = () => queries.countByTimeRange(now() - 60 * minute, null, { sourceScope: scope });
    queries.countByTimeRange(now() - 7 * 24 * 60 * minute, null, { sourceScope: scope });
    hour();
    const [week, first] = bases();
    assert.ok(first, '1時間の表示は、7日の土台を使わない');
    advance(2 * minute); observe('203.0.113.2', now());
    assert.equal(hour(), 2);
    assert.ok(bases().includes(first));
    advance(2 * minute);
    hour();
    assert.equal(bases().length, 3);
    assert.ok(bases().includes(week));
    db.close();
  });

  it('記録がその時刻までさかのぼれるかを、Agentごとに答える', () => {
    const { db, queries, observe } = setup();
    const reach = (from, sourceScope) => queries.recordsReachBackTo(from, null, { sourceScope });
    assert.equal(reach(base, scope), false);
    assert.equal(reach(base, null), false);
    observe('203.0.113.1', base - 60 * minute);
    db.prepare("INSERT INTO connections (src, dst, dport, proto, firstSeen, lastSeen) VALUES ('a', 'b', 1, 'TCP', 1, ?)").run(base - 90 * minute);
    assert.deepEqual([reach(base - 60 * minute, scope), reach(base - 61 * minute, scope)], [true, false]);
    assert.deepEqual([reach(base - 90 * minute, null), reach(base - 91 * minute, null)], [true, false]);
    assert.equal(reach(base, { sourceKind: 'agent', sourceId: 'agent-b' }), false);
    db.close();
  });
});

describe('groupLocationsForDsts', () => {
  const history = require('../../src/history');
  const now = Date.now();
  const row = (dst, org, lat, src = '192.0.2.10', lastSeen = now) => ({
    src, dst, dport: 443, proto: 'TCP', org, country: 'US', lat, lon: 10, firstSeen: lastSeen - 1000, lastSeen, ttl: 60,
  });

  it('names places as the map summary does, for the period and device asked for', () => {
    history._initForTest(':memory:');
    history.seedConnections([
      row('203.0.113.1', 'Example Hosting', 1),
      row('203.0.113.2', 'Example Hosting', 2),
      row('203.0.113.3', '', 3, '192.0.2.11'),
      row('203.0.113.4', 'Old', 4, '192.0.2.10', now - 10 * 86_400_000),
    ]);
    const from = now - 86_400_000;
    const dsts = ['203.0.113.2', '203.0.113.3', '203.0.113.4'];
    const places = history.groupLocationsForDsts(from, null, dsts);
    assert.deepEqual(places.sort((a, b) => a.lat - b.lat), [
      { key: 'Example Hosting', lat: 2, lon: 10 }, { key: '203.0.113.3', lat: 3, lon: 10 },
    ]);
    const drawn = history.summarizeByTimeRange(from, null).byLocation.map(p => `${p.key} ${p.lat} ${p.lon}`);
    for (const p of places) assert.ok(drawn.includes(`${p.key} ${p.lat} ${p.lon}`));
    assert.deepEqual(history.groupLocationsForDsts(from, null, dsts, { src: '192.0.2.11' }).map(p => p.lat), [3]);
    assert.deepEqual(history.groupLocationsForDsts(from, null, []), []);
  });
});
