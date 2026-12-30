'use strict';

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const store = require('../../src/agent-ingest-store');

const fixture = JSON.parse(fs.readFileSync(
  path.join(__dirname, '../../protocol/agent-ingest/v1/golden.json'),
  'utf8'
));
const agentId = '00000000-0000-4000-8000-000000000001';
const observedAt = Date.parse('2026-08-11T12:00:00Z');

function copy() {
  return structuredClone(fixture);
}

// Ingest no longer correlates as a side effect: it stores, and the periodic
// runner reconciles. These are the two steps a delivered batch goes through, so
// a test that cares about links has to ask for both.
async function deliver(envelope = copy(), receivedAt = observedAt + 1_000) {
  const ack = await store.storeBatch(agentId, envelope, { receivedAt });
  store.reconcileCorrelations({ agentId });
  return ack;
}

function addAgent(database, id = agentId) {
  database.prepare(`
    INSERT INTO agents (
      agentId, platform, hostName, osVersion, agentVersion, tokenHash,
      createdAt, updatedAt, lastSeenAt, revokedAt
    ) VALUES (?, 'macos', 'macbook-air', '26.5.2', '0.1.13', ?, ?, ?, NULL, NULL)
  `).run(id, `hash-${id}`, observedAt, observedAt);
}

function addConnection(database, overrides = {}) {
  database.prepare(`
    INSERT INTO connections (src, dst, dport, proto, sport, firstSeen, lastSeen)
    VALUES (@src, @dst, @dport, @proto, @sport, @firstSeen, @lastSeen)
  `).run({
    src: '192.0.2.10',
    dst: '198.51.100.20',
    dport: 443,
    proto: 'TCP',
    sport: 49152,
    firstSeen: observedAt - 2_000,
    lastSeen: observedAt,
    ...overrides,
  });
}

beforeEach(() => {
  store._initForTest();
  addAgent(store._dbForTest());
});
after(() => store.closeDb());

describe('Agent/router correlation read model', () => {
  it('links an exact five-tuple with overlapping time and exposes router-backed metadata', async () => {
    const database = store._dbForTest();
    addConnection(database);

    await deliver();

    const link = database.prepare('SELECT * FROM connection_agent_observations').get();
    assert.equal(link.matchKind, 'exact-5tuple');
    assert.equal(link.timeDeltaMs, 0);
    assert.deepEqual(store.getCorrelationDiagnostics(), {
      observations: 1,
      correlated: 1,
      exact: 1,
      uniqueMatch: 0,
      ambiguous: 0,
      unmatched: 0,
    });
    const [row] = store.queryCorrelationReadModel({ agentId });
    assert.equal(row.sourceKind, 'agent');
    assert.equal(row.sourceName, 'macbook-air');
    assert.equal(row.agentOnly, false);
    assert.equal(row.matchKind, 'exact-5tuple');
    assert.equal(row.connectionSrc, '192.0.2.10');
  });

  it('uses the weaker four-tuple match only for one candidate with unknown router sport', async () => {
    const database = store._dbForTest();
    addConnection(database, { sport: null, firstSeen: observedAt + 30_000, lastSeen: observedAt + 30_000 });

    await deliver();

    const link = database.prepare('SELECT * FROM connection_agent_observations').get();
    assert.equal(link.matchKind, 'unique-4tuple-time');
    assert.equal(link.timeDeltaMs, 30_000);
  });

  it('uses an overlapping unique four-tuple when the Agent local port is unknown', async () => {
    const database = store._dbForTest();
    addConnection(database);
    const envelope = copy();
    envelope.observations[0].localPort = 0;

    await deliver(envelope);

    const link = database.prepare('SELECT * FROM connection_agent_observations').get();
    assert.equal(link.matchKind, 'unique-4tuple-time');
    assert.equal(store.queryCorrelationReadModel({ agentId })[0].sport, null);
  });

  it('does not guess between router sessions when the Agent local port is unknown', async () => {
    const database = store._dbForTest();
    addConnection(database, { sport: 49152 });
    addConnection(database, { sport: 49153, proto: 'tcp' });
    const envelope = copy();
    envelope.observations[0].localPort = 0;

    await deliver(envelope);

    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM connection_agent_observations').get().n, 0);
    assert.equal(store.getCorrelationDiagnostics().ambiguous, 1);
  });

  it('ignores a non-overlapping candidate when one four-tuple match overlaps', async () => {
    const database = store._dbForTest();
    addConnection(database, { sport: 49152 });
    addConnection(database, {
      sport: 49153,
      proto: 'tcp',
      firstSeen: observedAt + 30_000,
      lastSeen: observedAt + 30_000,
    });
    const envelope = copy();
    envelope.observations[0].localPort = 0;

    await deliver(envelope);

    const link = database.prepare('SELECT * FROM connection_agent_observations').get();
    assert.equal(link.matchKind, 'unique-4tuple-time');
    assert.equal(link.timeDeltaMs, 0);
  });

  it('does not label a same-port candidate exact unless observation periods overlap', async () => {
    const database = store._dbForTest();
    addConnection(database, { firstSeen: observedAt + 30_000, lastSeen: observedAt + 30_000 });

    await deliver();

    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM connection_agent_observations').get().n, 0);
    assert.equal(store.queryCorrelationReadModel({ agentId })[0].agentOnly, true);
  });

  it('does not guess when protocol-normalized candidates are ambiguous', async () => {
    const database = store._dbForTest();
    addConnection(database, { proto: 'TCP', sport: null });
    addConnection(database, { proto: 'tcp', sport: null });

    const envelope = copy();
    await store.storeBatch(agentId, envelope, { receivedAt: observedAt + 1_000 });
    const result = store.reconcileCorrelations({ agentId });

    assert.equal(result.ambiguous, 1);
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM connection_agent_observations').get().n, 0);
    assert.deepEqual(store.getCorrelationDiagnostics(), {
      observations: 1,
      correlated: 0,
      exact: 0,
      uniqueMatch: 0,
      ambiguous: 1,
      unmatched: 0,
    });
  });

  it('keeps known sport mismatches and observations outside the time window Agent-only', async () => {
    const database = store._dbForTest();
    addConnection(database, { sport: 60000 });
    const envelope = copy();
    envelope.observations.push({
      ...structuredClone(envelope.observations[0]),
      observationId: '00000000-0000-4000-8000-000000000088',
      remotePort: 8443,
    });
    addConnection(database, {
      dport: 8443,
      firstSeen: observedAt + 90_001,
      lastSeen: observedAt + 90_001,
    });

    await deliver(envelope);

    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM connection_agent_observations').get().n, 0);
    const rows = store.queryCorrelationReadModel({ agentId });
    assert.equal(rows.length, 2);
    assert.ok(rows.every(row => row.agentOnly));
  });

  it('reconciles Agent-first data after router data arrives and retains multiple processes', async () => {
    const database = store._dbForTest();
    const envelope = copy();
    envelope.observations.push({
      ...structuredClone(envelope.observations[0]),
      observationId: '00000000-0000-4000-8000-000000000077',
      processID: 84,
      processName: 'SecondExample',
      bundleID: 'com.example.second',
    });
    await store.storeBatch(agentId, envelope, { receivedAt: observedAt + 1_000 });
    addConnection(database);

    const result = store.reconcileCorrelations({ agentId });

    assert.equal(result.exact, 2);
    const rows = store.queryCorrelationReadModel({ agentId });
    assert.deepEqual(new Set(rows.map(row => row.processName)), new Set(['Example', 'SecondExample']));
    assert.ok(rows.every(row => !row.agentOnly));
  });

  it('unions only Agent-only flows while attaching every correlated process to one router row', async () => {
    const database = store._dbForTest();
    addConnection(database);
    const envelope = copy();
    envelope.observations.push({
      ...structuredClone(envelope.observations[0]),
      observationId: '00000000-0000-4000-8000-000000000066',
      processID: 84,
      processName: 'SecondExample',
    });
    envelope.observations.push({
      ...structuredClone(envelope.observations[0]),
      observationId: '00000000-0000-4000-8000-000000000055',
      remoteAddress: '203.0.113.50',
      processID: 126,
      processName: 'AgentOnlyExample',
    });
    await deliver(envelope);

    const rows = store.queryUnifiedReadModel([{
      src: '192.0.2.10', dst: '198.51.100.20', dport: 443, proto: 'TCP',
      srcMac: '00:11:22:33:44:55', observedBy: ['yamaha1'],
    }], { agentId });

    assert.equal(rows.length, 2);
    const router = rows.find(row => !row.agentOnly);
    const agentOnly = rows.find(row => row.agentOnly);
    assert.equal(router.srcMac, '00:11:22:33:44:55');
    assert.deepEqual(router.sourceIds, ['yamaha1']);
    assert.deepEqual(
      new Set(router.agentAttributions.map(row => row.processName)),
      new Set(['Example', 'SecondExample'])
    );
    assert.equal(agentOnly.sourceKind, 'agent');
    assert.equal(agentOnly.processName, 'AgentOnlyExample');
  });

  it('can bound periodic retries to recent observations', async () => {
    const database = store._dbForTest();
    await store.storeBatch(agentId, copy(), { receivedAt: observedAt + 1_000 });
    addConnection(database);

    const result = store.reconcileCorrelations({ agentId, since: observedAt + 1 });

    assert.equal(result.examined, 0);
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM connection_agent_observations').get().n, 0);
  });

  it('removes correlation links before pruning their observations', async () => {
    const database = store._dbForTest();
    addConnection(database);
    await deliver();

    const result = store.pruneObservations({ before: observedAt + 1 });

    const { timings: _timings, ...counts } = result;
    assert.deepEqual(counts, { correlations: 1, observations: 1, hourly: 1, batches: 0, more: false, inboundProbes: 0, outboundCandidates: 0, notificationMutes: 0, appBytes: 0, deliveryVolume: 0 });
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM connection_agent_observations').get().n, 0);
  });
});

// P3-190, measured on production 2026-10-13: with an index on (dst, firstSeen)
// present, SQLite answered the candidate lookup from it -- every row for that
// destination -- and 500 lookups took 500 ms instead of about 7 ms.
describe('agent correlation candidate lookup', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const Database = require('better-sqlite3');
  const { ensureHistoryIndexes } = require('../../src/history-indexes');

  it('送信元・宛先・ポートの主キーで引き、(dst, firstSeen)の索引を使わない', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'agent-correlation.js'), 'utf8');
    const sql = /candidateStatement = db\.prepare\(`([\s\S]*?)`\)/.exec(source)[1];
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE connections (
      src TEXT NOT NULL, dst TEXT NOT NULL, dport INTEGER NOT NULL, proto TEXT NOT NULL,
      sport INTEGER, firstSeen INTEGER NOT NULL, lastSeen INTEGER NOT NULL,
      PRIMARY KEY (src, dst, dport, proto));
      CREATE INDEX idx_src ON connections(src); CREATE INDEX idx_dst ON connections(dst);
      CREATE INDEX idx_lastSeen ON connections(lastSeen);`);
    ensureHistoryIndexes(db);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('a', 'b', 1, 'tcp', 1, 2).map(row => row.detail).join(' ');
    assert.match(plan, /sqlite_autoindex_connections_1 \(src=\? AND dst=\? AND dport=\?\)/);
    assert.doesNotMatch(plan, /firstseen/i);
  });
});
