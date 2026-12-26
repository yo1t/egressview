'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const express = require('express');
const { findRecentAppTraffic } = require('../../src/recent-app-traffic');
const recentAppTrafficRoutes = require('../../src/routes/recent-app-traffic');

const MIN = 60 * 1000;
const NOW = Date.parse('2026-12-27T03:00:00Z');

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE agent_observations (
    agentId TEXT, processName TEXT, remoteAddress TEXT, lastObservedAt INTEGER, bytesIn TEXT, bytesOut TEXT
  );
  CREATE INDEX idx_agent_observations_time ON agent_observations(agentId, lastObservedAt DESC);`);
  const insert = db.prepare('INSERT INTO agent_observations VALUES (@agentId, @processName, @remoteAddress, @at, @bytesIn, @bytesOut)');
  const add = row => insert.run({ agentId: 'a', processName: 'app', remoteAddress: '8.8.8.8', at: NOW - MIN, bytesIn: '100', bytesOut: '10', ...row });
  return { db, add };
}

describe('recent-app-traffic', () => {
  it('Agentとアプリの組ごとに合計し、多い順に並べ、LAN内の量を分けて数える', () => {
    const { db, add } = makeDb();
    add(); add();
    add({ agentId: 'b', bytesIn: '5000' });
    add({ processName: 'files', remoteAddress: '192.168.1.5', bytesIn: '0', bytesOut: '900' });
    const { apps, from, to } = findRecentAppTraffic(db, { agentIds: ['a', 'b'], now: NOW });
    assert.equal(to - from, 30 * MIN);
    assert.deepEqual(apps.map(app => [app.agentId, app.processName, app.bytesIn, app.bytesOut, app.privateBytes]),
      [['b', 'app', 5000, 10, 0], ['a', 'files', 0, 900, 900], ['a', 'app', 200, 20, 0]]);
  });

  it('30分より前の記録と、渡していないAgentは数えない', () => {
    const { db, add } = makeDb();
    add({ at: NOW - 31 * MIN });
    add({ agentId: 'revoked' });
    assert.deepEqual(findRecentAppTraffic(db, { agentIds: ['a'], now: NOW }).apps, []);
  });

  it('量の届いていない接続は、0ではなく未着として数える', () => {
    const { db, add } = makeDb();
    add();
    add({ bytesIn: null, bytesOut: null });
    add({ processName: 'open', bytesIn: null, bytesOut: null });
    const { apps } = findRecentAppTraffic(db, { agentIds: ['a'], now: NOW });
    assert.deepEqual(apps.map(app => [app.processName, app.flows, app.flowsWithBytes]), [['app', 2, 1]]);
  });

  it('64ビットいっぱいの値があっても失敗せず、10件までにする', () => {
    const { db, add } = makeDb();
    add({ processName: 'huge', bytesIn: '18446744073709551615' });
    add({ processName: 'huge', bytesIn: '18446744073709551615' });
    for (let n = 0; n < 12; n += 1) add({ processName: `app-${n}` });
    const result = findRecentAppTraffic(db, { agentIds: ['a'], now: NOW });
    assert.equal(result.apps[0].processName, 'huge');
    assert.equal(result.apps.length, 10);
    assert.equal(result.totalApps, 13);
  });
});

describe('recent-app-traffic route', () => {
  async function get(run) {
    const app = express();
    app.use('/api', recentAppTrafficRoutes({
      requireAdmin: (_req, _res, next) => next(), clock: () => NOW, dbReadWorker: { run },
      agentIdentities: { listAgents: () => [
        { agentId: 'a', hostName: 'office-mac', revokedAt: null }, { agentId: 'old', hostName: 'old', revokedAt: 5 },
      ] },
    }));
    const server = app.listen(0);
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/agents/recent-traffic`);
      return { status: response.status, body: await response.json() };
    } finally {
      server.close();
    }
  }

  it('登録中のAgentだけを読み、パソコンの名前を付ける', async () => {
    const { db, add } = makeDb();
    add();
    const { status, body } = await get(async (op, args) => {
      assert.equal(op, 'recentAppTraffic.find');
      assert.deepEqual(args.agentIds, ['a']);
      return findRecentAppTraffic(db, args);
    });
    assert.equal(status, 200);
    assert.equal(body.apps[0].hostName, 'office-mac');
  });

  it('読み取りに失敗したら500を返す', async () => {
    assert.equal((await get(async () => { throw new Error('closed'); })).status, 500);
  });
});
