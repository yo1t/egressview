'use strict';

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');

const store = require('../../src/agent-ingest-store');
const identities = require('../../src/agent-identities');
const agentRoutes = require('../../src/routes/agents');
const muteRoutes = require('../../src/routes/notification-mutes');
const { createNotificationMutes, normalizeSubject } = require('../../src/notification-mutes');
const { createRegistry } = require('../../src/response-contracts');
const {
  DAY_MS, notificationMutesSchema, subjectKey, admit, decide, createAgentNotificationMutes, pruneNotificationMutes,
} = require('../../src/agent-notification-mutes');

const samples = name => JSON.parse(fs.readFileSync(
  path.join(__dirname, '../../protocol/agent-notification-mutes/v1', name), 'utf8'
));
const golden = samples('golden.json');
const subjects = samples('subjects-golden.json');
const merge = samples('merge-golden.json');

const PC = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const NOW = Date.parse('2023-11-14T12:00:00Z');
const iso = ms => new Date(ms).toISOString();
const curl = { kind: 'threat', application: 'curl', destination: 'blocked.example.net' };

let now;
let agents;
let config;
let hub;
let shared;
let requestNumber;

function build() {
  hub = createNotificationMutes({ now: () => now, onChange: () => { config = JSON.stringify(hub.exportConfig()); } });
  hub.load(JSON.parse(config));
  shared = createAgentNotificationMutes({
    getDb: () => store.currentDb(), hubMutes: hub, agents: () => agents, now: () => now,
    logger: { error: (...args) => assert.fail(args.join(' ')) },
  });
  hub.connect(shared);
}

beforeEach(() => {
  now = NOW;
  requestNumber = 0;
  config = '[]';
  agents = [{ agentId: PC, hostName: 'study-pc' }, { agentId: OTHER, hostName: 'other-pc' }];
  store._initForTest();
  build();
});
after(() => { store.closeDb(); identities.closeDb(); });

const muteChange = (subject = curl, days = 7, more = {}) => ({
  changeId: randomUUID(), subject, state: 'muted', changedAt: iso(now), expiresAt: iso(now + days * DAY_MS), baseRevision: 0, ...more,
});
const removeChange = (subject = curl, more = {}) => ({
  changeId: randomUUID(), subject, state: 'removed', changedAt: iso(now), expiresAt: null, baseRevision: 0, ...more,
});
const send = (changes = [], more = {}) => shared.take(more.agentId || PC, notificationMutesSchema.parse({
  schemaVersion: 1, requestNumber: ++requestNumber, sharing: true, sentAt: iso(now), changes, ...more.body,
}));

let observed = 0;
function observe(more = {}) {
  const row = {
    agentId: PC, localAddress: '192.0.2.10', localPort: 50_000, remoteAddress: '198.51.100.7', remotePort: 443,
    processName: 'curl', remoteHostname: 'blocked.example.net', at: now - 60_000, ...more,
  };
  store._dbForTest().prepare(`
    INSERT INTO agent_observations (agentId, observationId, batchId, networkProtocol, localAddress, localPort,
      remoteAddress, remotePort, processId, processName, firstObservedAt, lastObservedAt, collector, confidence, receivedAt, remoteHostname)
    VALUES (@agentId, @observationId, 'b', 'tcp', @localAddress, @localPort, @remoteAddress, @remotePort, 1, @processName,
      @at, @at, 'network-extension', 'exact', @at, @remoteHostname)
  `).run({ ...row, observationId: `o${++observed}` });
}
// The Hub knows the address by another name than the computer saw.
const connection = (more = {}) => ({ src: '192.0.2.10', sport: null, dst: '198.51.100.7', dport: 443, proto: 'tcp', dstHost: 'edge-7.example.org', ...more });
const seenAsThreat = (more = {}) => normalizeSubject({ kind: 'threat', address: '192.0.2.10', destination: 'edge-7.example.org', ...more });

describe('agent-notification-mutes: 共通の見本', () => {
  it('対象が同じかどうかと、共有しない対象', () => {
    for (const { name, left, right, same } of subjects.compared) {
      assert.ok(subjectKey(left) && subjectKey(right), name);
      assert.equal(subjectKey(left) === subjectKey(right), same, name);
    }
    for (const { name, subject } of subjects.notShared) assert.equal(subjectKey(subject), null, name);
  });

  it('要求の順番', () => {
    for (const { name, last, requestNumber: number, status, lastAfter } of merge.requests) {
      const outcome = admit(last, number);
      assert.equal(outcome.status, status, name);
      assert.equal(outcome.last ?? last, lastAfter, name);
    }
  });

  it('Hubが1件を受け取ったときの答え', () => {
    const ms = value => value && { ...value, changedAt: Date.parse(value.changedAt), expiresAt: value.expiresAt && Date.parse(value.expiresAt) };
    assert.ok(merge.hub.length >= 21);
    for (const item of merge.hub) {
      const outcome = decide(ms(item.held), ms(item.change), {
        sentAt: Date.parse(item.sentAt), receivedAt: Date.parse(item.receivedAt), othersMuted: item.othersMuted,
      });
      assert.equal(outcome.result, item.result, item.name);
      assert.equal(outcome.reason, item.reason, item.name);
      assert.deepEqual(outcome.entry ?? null, ms(item.entry), item.name);
    }
  });

  it('見本の要求を受け付け、応答の形は契約に合う', () => {
    assert.ok(notificationMutesSchema.safeParse(golden.request).success);
    assert.ok(notificationMutesSchema.safeParse(golden.requestOff).success);
    const { schema } = createRegistry().lookup('PUT /api/agent/notification-mutes', 200);
    for (const body of [golden.response, golden.responseOff]) schema.parse(body);
  });
});

describe('agent-notification-mutes: PCで止めたとき', () => {
  it('Hubが別の名前で知っている宛先でも、そのPCの記録から同じ接続と分かれば止める', () => {
    observe();
    const { results, entries } = send([muteChange()]);
    assert.deepEqual(results.map(item => item.result), ['taken']);
    assert.equal(entries[0].origin, 'agent');
    // A router's sighting names no program; the Agent's own does.
    assert.equal(hub.isMuted(seenAsThreat(), connection()), true);
    assert.equal(hub.isMuted(seenAsThreat({ program: 'curl' }), connection()), true);
    assert.equal(hub.isMuted(seenAsThreat({ program: 'wget' }), connection()), false);
    assert.equal(hub.isNewsBesideMute(seenAsThreat({ program: 'wget' }), connection()), true);
    // Another computer, another port, and a record too old to go by.
    assert.equal(hub.isMuted(seenAsThreat({ address: '192.0.2.11' }), connection({ src: '192.0.2.11' })), false);
    assert.equal(hub.isMuted(seenAsThreat(), connection({ dport: 80 })), false);
    now += 2 * DAY_MS;
    assert.equal(hub.isMuted(seenAsThreat(), connection()), false);
  });

  it('同じ宛先へ別のアプリもつないでいて、どちらか分からないときは知らせる', () => {
    observe();
    observe({ processName: 'wget', localPort: 50_001 });
    send([muteChange()]);
    assert.equal(hub.isMuted(seenAsThreat(), connection()), false);
    assert.equal(hub.isMuted(seenAsThreat(), connection({ sport: 50_000 })), true);
    assert.equal(hub.isMuted(seenAsThreat(), connection({ sport: 50_001 })), false);
  });

  it('おとりポートは、そのPCの、止めたポートだけ', () => {
    send([muteChange({ kind: 'decoyPort', device: '192.0.2.20', ports: [23, 3389] })]);
    const tried = more => normalizeSubject({ kind: 'decoy_port', address: '192.0.2.20', agentId: PC, ports: [23], ...more });
    assert.equal(hub.isMuted(tried()), true);
    assert.equal(hub.isMuted(tried({ ports: [23, 5985] })), false);
    assert.equal(hub.isNewsBesideMute(tried({ ports: [5985] })), true);
    assert.equal(hub.isMuted(tried({ agentId: OTHER })), false);
  });

  it('止めた回数を数え、期限が来たら止まらなくなる', () => {
    observe();
    send([muteChange(curl, 1)]);
    hub.countHeld(seenAsThreat(), connection());
    assert.equal(shared.listMadeByAgents()[0].held, 1);
    now += DAY_MS;
    observe({ at: now });
    assert.equal(hub.isMuted(seenAsThreat(), connection()), false);
    assert.equal(pruneNotificationMutes(store.currentDb(), { now }), 1);
  });

  it('遅れて届いた古い要求では何も変えない', () => {
    send([muteChange()]);
    send([], { body: { sharing: false } });
    const before = shared.read(PC);
    const late = send([muteChange()], { body: { requestNumber: 1 } });
    assert.deepEqual(late, { stale: true, lastRequestNumber: 2 });
    assert.deepEqual(shared.read(PC), before);
    assert.equal(before.sharing, false);
  });

  it('1台のPCから50件まで。解除は数えず、ほかのPCとは別に数える', () => {
    const many = Array.from({ length: 51 }, (_, n) => muteChange({ ...curl, destination: `h${n}.example.net` }));
    assert.deepEqual(send(many).results.at(-1), { changeId: many[50].changeId, result: 'rejected', reason: 'full' });
    assert.equal(send([muteChange()], { agentId: OTHER }).results[0].result, 'taken');
    send([removeChange(many[0].subject)]);
    assert.equal(send([muteChange()]).results[0].result, 'taken');
  });
});

describe('agent-notification-mutes: Hubで止めたとき', () => {
  const row = (more = {}) => ({ ...connection(), detectedAt: now, ...more });
  const muteHere = (subject = seenAsThreat(), days = 7) => {
    const { mute } = hub.add(subject, { days, agent: shared.counterpart(subject, row()) });
    if (mute.agent) shared.changedHere(mute.agent.agentId, mute.id);
    return mute;
  };

  it('PCの記録で1つに決まれば、PCから見えた名前で渡す', () => {
    observe();
    send();
    const before = shared.version(PC);
    const mute = muteHere();
    assert.ok(shared.version(PC) > before);
    const [entry] = shared.read(PC).entries;
    assert.deepEqual([entry.subject, entry.origin, entry.state, entry.expiresAt], [curl, 'hub', 'muted', iso(mute.expiresAt)]);
    hub.remove(mute.id);
    shared.changedHere(PC);
    assert.equal(shared.read(PC).entries[0].state, 'removed');
  });

  it('複数の候補があるとき、名前が分からないときは渡さない', () => {
    observe();
    observe({ processName: 'wget' });
    assert.equal(shared.counterpart(seenAsThreat(), row()), null);
    assert.deepEqual(shared.counterpart(seenAsThreat({ program: 'wget' }), row()).subject.application, 'wget');
    store._initForTest();
    observe({ processName: 'pid-321' });
    assert.equal(shared.counterpart(seenAsThreat(), row()), null);
  });

  it('PCで解除すると、Hubで止めた方も終わる', () => {
    observe();
    send();
    muteHere();
    const [{ revision }] = shared.read(PC).entries;
    now += 1000;
    const answer = send([removeChange(curl, { baseRevision: revision })]);
    assert.equal(answer.results[0].result, 'taken');
    assert.equal(answer.entries[0].state, 'removed');
    assert.equal(hub.list().active.length, 0);
    assert.equal(hub.isMuted(seenAsThreat(), connection()), false);
    // Muted once more on the Hub, it is on again there and here.
    now += 1000;
    muteHere();
    assert.deepEqual(shared.read(PC).entries.map(entry => [entry.state, entry.origin]), [['muted', 'hub']]);
  });

  it('PCで止めたものをHubで解除すると、PCへ解除が渡る', () => {
    observe();
    send([muteChange()]);
    const [made] = shared.listMadeByAgents();
    now += 1000;
    assert.equal(shared.remove(made.entryId), true);
    assert.equal(shared.remove(made.entryId), false);
    assert.equal(hub.isMuted(seenAsThreat(), connection()), false);
    const [entry] = shared.read(PC).entries;
    assert.deepEqual([entry.state, entry.origin, entry.expiresAt], ['removed', 'hub', null]);
    assert.notEqual(entry.changeId, made.changeId);
  });

  it('共有をオフにすると、PCで止めたものは消え、Hubで止めたものはHubに残る。オンに戻すと渡し直す', () => {
    observe();
    send([muteChange({ ...curl, application: 'wget' })]);
    muteHere();
    assert.equal(shared.read(PC).entries.length, 2);
    const off = send([], { body: { sharing: false } });
    assert.deepEqual([off.sharing, off.entries, off.results], [false, [], []]);
    assert.equal(shared.listMadeByAgents().length, 0);
    assert.equal(hub.list().active.length, 1);
    assert.deepEqual(shared.read(PC).entries, []);
    assert.deepEqual(send().entries.map(entry => entry.origin), ['hub']);
  });

  it('設定ファイルだけ書けて止まっても、再起動の後の最初の問い合わせでそろう', () => {
    observe();
    send();
    const before = shared.version(PC);
    hub.add(seenAsThreat(), { days: 7, agent: shared.counterpart(seenAsThreat(), row()) });
    build();
    assert.ok(shared.version(PC) > before);
    assert.equal(shared.read(PC).entries[0].state, 'muted');
    // And the other way round: the config file lost the mute.
    config = '[]';
    now += 1000;
    build();
    assert.equal(shared.read(PC).entries[0].state, 'removed');
  });

  it('Hubから外したPCの記録は残さず、止める対象にも数えない', () => {
    observe();
    send([muteChange()]);
    agents = agents.filter(agent => agent.agentId !== PC);
    assert.equal(hub.isMuted(seenAsThreat(), connection()), false);
    shared.forgetRemoved();
    const left = table => store.currentDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    assert.equal(left('agent_notification_mute_entries') + left('agent_notification_mute_state'), 0);
  });
});

describe('agent-notification-mutes: API', () => {
  async function withServer(run) {
    identities._initForTest();
    const audits = [];
    const app = express();
    app.use(express.json());
    const logRow = { id: 1, type: 'threat', src: '192.0.2.10', dst: '198.51.100.7', dstHost: 'edge-7.example.org', dport: 443, proto: 'tcp', detectedAt: now };
    app.use('/api', agentRoutes({
      requireAdmin: (_req, _res, next) => next(),
      requireAgent: (req, _res, next) => { req.agentIdentity = { agentId: PC }; next(); },
      agentIdentities: identities, agentIngest: store, authAudit: { append: event => audits.push(event) },
      isPlaintextAllowed: () => true, agentNotificationMutes: shared,
    }));
    app.use('/api', muteRoutes({
      requireAdmin: (_req, _res, next) => next(), notificationMutes: hub, agentNotificationMutes: shared,
      history: { getNotification: id => (id === 1 ? logRow : null) },
    }));
    const server = app.listen(0);
    const call = async (method, url, body) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api${url}`, {
        method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    try { await run(call, audits); } finally { await new Promise(resolve => server.close(resolve)); }
  }
  const body = (changes = [], more = {}) => ({ schemaVersion: 1, requestNumber: ++requestNumber, sharing: true, sentAt: iso(now), changes, ...more });

  it('できることを伝え、受け取り、古い要求は409、形の違う要求は400', () => withServer(async (call, audits) => {
    const { body: capabilities } = await call('GET', '/agent/capabilities');
    for (const [key, value] of Object.entries(golden.capabilities)) assert.equal(capabilities[key], value, key);
    const taken = await call('PUT', '/agent/notification-mutes', body([muteChange()]));
    assert.equal(taken.status, 200);
    assert.deepEqual(Object.keys(taken.body).sort(), Object.keys(golden.response).sort());
    assert.deepEqual(Object.keys(taken.body.entries[0]).sort(), Object.keys(golden.response.entries[0]).sort());
    const stale = await call('PUT', '/agent/notification-mutes', body([], { requestNumber: 1 }));
    assert.equal(stale.status, 409);
    assert.deepEqual(stale.body, { ...golden.responseStale, lastRequestNumber: 1 });
    for (const wrong of [{ requestNumber: 0 }, { sharing: false, changes: [muteChange()] }, { changes: [muteChange(curl, 7, { expiresAt: null })] }, { schemaVersion: 2 }]) {
      assert.equal((await call('PUT', '/agent/notification-mutes', body([], wrong))).status, 400);
    }
    // A subject this Hub cannot take does not cost the others.
    const mixed = await call('PUT', '/agent/notification-mutes', body([
      muteChange({ kind: 'outboundAnomaly', application: 'curl', destination: 'example.net' }), muteChange({ ...curl, application: 'wget' }),
    ]));
    assert.deepEqual(mixed.body.results.map(item => item.reason || item.result), ['invalidSubject', 'taken']);
    const read = await call('GET', '/agent/notification-mutes');
    assert.deepEqual(Object.keys(read.body).sort(), ['entries', 'hubTime', 'sharing', 'version']);
    assert.doesNotMatch(JSON.stringify(audits), /blocked\.example\.net|curl/);
  }));

  it('Hubの一覧に、どのPCで止めたかと、PCの通知も止まるかを出す', () => withServer(async call => {
    observe();
    const registry = createRegistry();
    const check = (route, answer) => registry.lookup(route, 200).schema.parse(answer.body);
    assert.equal(check('GET /api/notification-mutes/candidate', await call('GET', '/notification-mutes/candidate?notificationId=1')).computer, null);
    await call('PUT', '/agent/notification-mutes', body());
    assert.deepEqual((await call('GET', '/notification-mutes/candidate?notificationId=1')).body.computer, { name: 'study-pc', stops: true });
    const made = await call('POST', '/notification-mutes', { notificationId: 1, days: 7 });
    assert.deepEqual([made.body.active[0].madeOn, made.body.active[0].computer], ['hub', { name: 'study-pc', stops: true }]);
    check('GET /api/notification-mutes', await call('GET', '/notification-mutes'));
    await call('DELETE', `/notification-mutes/${made.body.active[0].id}`);
    assert.equal(shared.read(PC).entries[0].state, 'removed');

    now += 1000;
    await call('PUT', '/agent/notification-mutes', body([muteChange()]));
    const [there] = check('GET /api/notification-mutes', await call('GET', '/notification-mutes')).active;
    assert.deepEqual([there.madeOn, there.subject.label, there.subject.program, there.computer.name], ['agent', 'study-pc', 'curl', 'study-pc']);
    assert.ok((await call('GET', '/notification-mutes/candidate?notificationId=1')).body.mutedUntil);
    assert.deepEqual((await call('DELETE', `/notification-mutes/${there.id}`)).body.active, []);
    assert.equal((await call('DELETE', `/notification-mutes/${there.id}`)).status, 404);
  }));

  it('宛先に、PCから見えた名前を添える。同じ名前や、アドレスしか分からないときは添えない', () => withServer(async call => {
    const seenAs = async () => (await call('GET', '/notification-mutes/candidate?notificationId=1')).body.destinationSeenAs;
    assert.equal(await seenAs(), null, 'no record of the computer');
    observe({ remoteHostname: null });
    assert.equal(await seenAs(), null, 'only the address');
    store._dbForTest().prepare('UPDATE agent_observations SET remoteHostname = ?').run('EDGE-7.example.org.');
    assert.equal(await seenAs(), null, 'the name the Hub shows already');
    store._dbForTest().prepare('UPDATE agent_observations SET remoteHostname = ?').run('blocked.example.net.');
    assert.equal(await seenAs(), 'blocked.example.net');

    const made = (await call('POST', '/notification-mutes', { notificationId: 1, days: 7 })).body.active[0];
    assert.deepEqual([made.subject.destination, made.destinationSeenAs], ['edge-7.example.org', 'blocked.example.net']);
    const { body: { ended } } = await call('DELETE', `/notification-mutes/${made.id}`);
    assert.equal(ended[0].destinationSeenAs, 'blocked.example.net', 'and once it has ended');
  }));

  it('PCの記録で1つに決まらないときは、PCの通知は止まらないと伝える', () => withServer(async call => {
    observe();
    observe({ processName: 'wget' });
    store.currentDb().prepare(`
      INSERT INTO agent_app_hourly VALUES (?, ?, 'curl', 'curl', '192.0.2.10', '198.51.100.7', 443, 'tcp', ?, ?)
    `).run(now - 3_600_000, PC, now - 3_600_000, now);
    await call('PUT', '/agent/notification-mutes', body());
    const made = await call('POST', '/notification-mutes', { notificationId: 1, days: 1 });
    assert.deepEqual(made.body.active[0].computer, { name: 'study-pc', stops: false });
    assert.deepEqual(shared.read(PC).entries, []);
  }));
});
