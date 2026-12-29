'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const http = require('node:http');
const { Readable, Writable } = require('node:stream');
const { describe, it } = require('node:test');
const express = require('express');
const aiRoutes = require('../../src/routes/ai');
const { createAiProvider } = require('../../src/ai-provider');
const historyStore = require('../../src/history');

const requireAdmin = (_req, _res, next) => next();

function request(app, method, url, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = new Readable({ read() { if (payload) this.push(payload); this.push(null); } });
    req.method = method;
    req.url = url;
    req.headers = payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {};
    const res = new http.ServerResponse(req);
    const chunks = [];
    const socket = new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
    socket.cork = () => {};
    socket.uncork = () => {};
    socket.setTimeout = () => {};
    socket.destroy = () => {};
    // Express grafts http.IncomingMessage.prototype onto this object, so destroying
    // the stream would run IncomingMessage._destroy against a request that has none
    // of the internal fields that method assumes. Since Node 26.7.0 its abort path
    // detaches a listener from an undefined socket and throws. This is a plain
    // Readable standing in for a request, so give it a plain teardown.
    req._destroy = (error, done) => done(error);
    res.assignSocket(socket);
    res.on('finish', () => {
      const raw = Buffer.concat(chunks).toString();
      const text = raw.split('\r\n\r\n').slice(1).join('\r\n\r\n');
      resolve({ status: res.statusCode, body: JSON.parse(text || 'null') });
    });
    app.handle(req, res, reject);
  });
}

function appFor(aiProvider, saveConfig = () => {}, overrides = {}) {
  const app = express();
  app.use(express.json());
  const aiBudget = overrides.aiBudget || {
    begin: () => ({ eventId: randomUUID() }),
    finish: () => true,
  };
  app.use('/api', aiRoutes({ requireAdmin, aiProvider, saveConfig, ...overrides, aiBudget }));
  return app;
}

describe('AI configuration routes', () => {
  it('returns 429 before generation when the durable AI budget is exhausted', async () => {
    let generated = false;
    const provider = createAiProvider({ fetchImpl: async () => {
      generated = true;
      return new Response(JSON.stringify({ response: 'must not run' }), { status: 200 });
    } });
    provider.configure({ provider: 'ollama', models: { ollama: 'm' } });
    const exhausted = new Error('Daily AI usage limit reached');
    exhausted.code = 'AI_BUDGET_EXCEEDED';
    const app = appFor(provider, undefined, {
      aiBudget: { begin: () => { throw exhausted; }, finish: () => true },
      history: {
        recordsReachBackTo: () => true, countFactsByTimeRange: () => ({}), groupDstByTimeRange: () => [], groupServiceByTimeRange: () => [], groupSrcByTimeRange: () => [], groupSrcForDstsByTimeRange: () => [],
      },
      routerManager: { list: () => [] },
    });

    const result = await request(app, 'POST', '/api/ai/analyze', { from: 1, to: 2 });
    assert.equal(result.status, 429);
    assert.equal(result.body.code, 'AI_BUDGET_EXCEEDED');
    assert.equal(generated, false);
  });

  it('stores provider settings without returning secret values', async () => {
    const aiProvider = createAiProvider();
    const app = appFor(aiProvider);
    const saved = await request(app, 'POST', '/api/config/ai', {
      provider: 'anthropic',
      models: { anthropic: 'claude-test' },
      keys: { anthropic: 'secret-key' },
      cloudConsent: { anthropic: true },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.provider, 'anthropic');
    assert.equal(saved.body.providers.anthropic.keySet, true);
    assert.equal(JSON.stringify(saved.body).includes('secret-key'), false);

    const loaded = await request(app, 'GET', '/api/config/ai');
    assert.equal(loaded.status, 200);
    assert.equal(JSON.stringify(loaded.body).includes('secret-key'), false);
  });

  it('requires cloud consent when saving and again when analyzing', async () => {
    const provider = createAiProvider({ fetchImpl: async () =>
      new Response(JSON.stringify({ output_text: 'ok' }), { status: 200 }) });
    const app = appFor(provider, undefined, {
      history: {
        recordsReachBackTo: () => true, countFactsByTimeRange: () => ({}), groupDstByTimeRange: () => [], groupServiceByTimeRange: () => [], groupSrcByTimeRange: () => [], groupSrcForDstsByTimeRange: () => [],
      },
      threatIntel: null,
      routerManager: { list: () => [] },
    });
    const deniedSave = await request(app, 'POST', '/api/config/ai', {
      provider: 'openai', models: { openai: 'gpt-test' }, keys: { openai: 'secret-key' },
    });
    assert.equal(deniedSave.status, 400);
    const saved = await request(app, 'POST', '/api/config/ai', {
      provider: 'openai', models: { openai: 'gpt-test' }, keys: { openai: 'secret-key' },
      cloudConsent: { openai: true },
    });
    assert.equal(saved.status, 200);
    assert.equal((await request(app, 'POST', '/api/ai/analyze', { from: 1, to: 2 })).status, 403);
    assert.equal((await request(app, 'POST', '/api/ai/analyze', {
      from: 1, to: 2, cloudConsentConfirmed: true,
    })).status, 200);
  });

  it('rolls runtime configuration back when persistence fails', async () => {
    const aiProvider = createAiProvider();
    aiProvider.configure({ provider: 'ollama', models: { ollama: 'old-model' } });
    const app = appFor(aiProvider, () => { throw new Error('disk full'); });
    const result = await request(app, 'POST', '/api/config/ai', {
      provider: 'openai', keys: { openai: 'new-secret' }, models: { openai: 'new-model' },
      cloudConsent: { openai: true },
    });
    assert.equal(result.status, 500);
    assert.equal(aiProvider.exportConfig().provider, 'ollama');
    assert.equal(aiProvider.exportConfig().models.ollama, 'old-model');
    assert.equal(aiProvider.exportConfig().keys.openai, '');
  });

  it('rejects unknown fields and unsafe endpoints without persisting', async () => {
    let saves = 0;
    const aiProvider = createAiProvider();
    const app = appFor(aiProvider, () => { saves++; });
    const unknown = await request(app, 'POST', '/api/config/ai', { provider: 'disabled', surprise: true });
    const endpoint = await request(app, 'POST', '/api/config/ai', {
      provider: 'ollama', ollamaEndpoint: 'file:///tmp/socket',
    });
    assert.equal(unknown.status, 400);
    assert.equal(endpoint.status, 400);
    assert.equal(saves, 0);
    assert.equal(aiProvider.exportConfig().provider, 'disabled');
  });

  it('tests only the saved provider and returns bounded model IDs', async () => {
    let calls = 0;
    const aiProvider = createAiProvider({
      fetchImpl: async () => {
        calls++;
        return new Response(JSON.stringify({ models: [{ name: 'qwen3:8b' }] }), { status: 200 });
      },
    });
    aiProvider.configure({ provider: 'ollama' });
    const result = await request(appFor(aiProvider), 'POST', '/api/ai/test', {});
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.models, ['qwen3:8b']);
    assert.equal(result.body.modelPricing.priced, 1);
    assert.equal(calls, 1);
  });

  it('discovers Bedrock models for a selected region without running inference', async () => {
    const calls = [];
    const aiProvider = createAiProvider({ bedrock: {
      listModels: async args => { calls.push(args); return ['jp.anthropic.claude-test']; },
      converse: async () => { throw new Error('must not run inference'); },
    } });
    const result = await request(appFor(aiProvider), 'POST', '/api/ai/models', {
      region: 'ap-northeast-1',
    });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.models, ['jp.anthropic.claude-test']);
    assert.equal(result.body.modelPricing.unpriced, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].region, 'ap-northeast-1');
    assert.equal(aiProvider.getPublicConfig().provider, 'disabled');
  });

  it('discovers Bedrock guardrails for a region without saving config', async () => {
    const calls = [];
    const aiProvider = createAiProvider({ bedrock: {
      listGuardrails: async args => { calls.push(args); return [{ id: 'gr-1', arn: 'arn:...', name: 'PII', versions: ['DRAFT'] }]; },
      converse: async () => { throw new Error('must not run inference'); },
    } });
    const result = await request(appFor(aiProvider), 'POST', '/api/ai/guardrails', {
      region: 'ap-northeast-1',
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.guardrails[0].id, 'gr-1');
    assert.deepEqual(result.body.guardrails[0].versions, ['DRAFT']);
    assert.equal(calls[0].region, 'ap-northeast-1');
    assert.equal(aiProvider.getPublicConfig().provider, 'disabled');
  });

  it('rejects test payload fields and disabled providers before fetching', async () => {
    let calls = 0;
    const aiProvider = createAiProvider({ fetchImpl: async () => { calls++; throw new Error('unexpected'); } });
    const app = appFor(aiProvider);
    const forbiddenCredential = ['must', 'not', 'be', 'accepted'].join('-');
    const fields = await request(app, 'POST', '/api/ai/test', { apiKey: forbiddenCredential });
    const disabled = await request(app, 'POST', '/api/ai/test', {});
    assert.equal(fields.status, 400);
    assert.equal(disabled.status, 400);
    assert.equal(calls, 0);
  });

  it('returns a bounded facts snapshot for the requested period', async () => {
    const ranges = [];
    const history = {
      recordsReachBackTo: () => true, countFactsByTimeRange(from, to) { ranges.push([from, to]); return { connections: 1, devices: 1, destinations: 1 }; },
      groupDstByTimeRange: () => [],
    };
    const routerManager = { list: () => [{ id: 'r1', kind: 'yamaha', enabled: true, ready: true }] };
    const result = await request(appFor(createAiProvider(), undefined, {
      history, threatIntel: null, routerManager,
    }), 'GET', '/api/ai/facts?from=1000&to=2000');
    assert.equal(result.status, 200);
    assert.equal(result.body.collection.health, 'ok');
    assert.deepEqual(ranges, [[1000, 2000], [0, 1000]]);
  });

  // The panel always sends to = Date.now(), so an open-ended read keyed on an
  // absent `to` never applied to it (P3-184).
  it('今に近い終わりの時刻は、今の期間を終わりなしで読む。古い期間は区切ったまま', async () => {
    const ranges = [];
    const history = {
      recordsReachBackTo: () => true, countFactsByTimeRange(from, to) { ranges.push([from, to]); return { connections: 1, devices: 1, destinations: 1 }; },
      groupDstByTimeRange: () => [],
    };
    const routerManager = { list: () => [] };
    const app = appFor(createAiProvider(), undefined, { history, threatIntel: null, routerManager });
    const now = Date.now();
    const from = now - 7 * 86_400_000;
    const result = await request(app, 'GET', `/api/ai/facts?from=${from}&to=${now - 2000}`);
    assert.equal(result.status, 200);
    assert.deepEqual(ranges, [[from, null], [from - (now - 2000 - from), from]]);
    assert.equal(result.body.range.to, now - 2000, 'the answer still names the range that was asked for');

    assert.equal(aiRoutes._endsAboutNow(undefined, now), true);
    assert.equal(aiRoutes._endsAboutNow(now - 5 * 60_000, now), true);
    assert.equal(aiRoutes._endsAboutNow(now - 5 * 60_000 - 1, now), false);
    assert.equal(aiRoutes._endsAboutNow(now + 60_000, now), true);
  });

  it('uses the selected source for AI facts and rejects unavailable IDs', async () => {
    const scopes = [];
    const history = {
      recordsReachBackTo: () => true, countFactsByTimeRange(_from, _to, options) {
        scopes.push(options.sourceScope);
        return { connections: 0, devices: 0, destinations: 0 };
      },
      groupDstByTimeRange: () => [],
    };
    const routerManager = { list: () => [{ id: 'r1', kind: 'yamaha', enabled: true, ready: true }] };
    const app = appFor(createAiProvider(), undefined, { history, threatIntel: null, routerManager });
    const accepted = await request(app, 'GET', '/api/ai/facts?from=1000&to=2000&sourceKind=router&sourceId=r1');
    assert.equal(accepted.status, 200);
    assert.deepEqual(scopes, [
      { sourceKind: 'router', sourceId: 'r1' },
      { sourceKind: 'router', sourceId: 'r1' },
    ]);
    assert.equal((await request(
      app, 'GET', '/api/ai/facts?from=1000&to=2000&sourceKind=router&sourceId=missing'
    )).status, 400);
  });

  it('Macを選んだときの収集状況が、routerではなくAgentの実績から出る', async () => {
    // The strip read lastSuccessAt and sessionCount while the agent supplied
    // lastPollAt, so a Mac that was delivering normally showed "0" with no
    // collection time -- the first number a new user sees after installing.
    const history = {
      recordsReachBackTo: () => true, countFactsByTimeRange: () => ({ connections: 0, devices: 0, destinations: 0 }),
      groupDstByTimeRange: () => [],
    };
    const agentId = '11111111-2222-4333-8444-555555555555';
    const lastSeenAt = Date.now() - 60_000;
    const agentIdentities = {
      listAgents: () => [{ agentId, hostName: 'Quartermaster', lastSeenAt, revokedAt: null }],
    };
    const agentIngest = {
      getAgentCollectionStatus: () => ({ lastReceivedAt: lastSeenAt, observationCount: 7 }),
    };
    const result = await request(appFor(createAiProvider(), undefined, {
      history, threatIntel: null, routerManager: { list: () => [] }, agentIdentities, agentIngest,
    }), 'GET', `/api/ai/facts?from=${Date.now() - 3_600_000}&to=${Date.now()}&sourceKind=agent&sourceId=${agentId}`);

    assert.equal(result.status, 200);
    assert.equal(result.body.collection.health, 'ok');
    assert.equal(result.body.collection.reportedSessions, 7);
    assert.equal(result.body.collection.lastUpdatedAt, lastSeenAt);
    assert.equal(result.body.collection.routers[0].displayName, 'Quartermaster');
  });

  it('収集状況の取得が失敗しても、届いているAgentを停止扱いにしない', async () => {
    const history = {
      recordsReachBackTo: () => true, countFactsByTimeRange: () => ({ connections: 0, devices: 0, destinations: 0 }),
      groupDstByTimeRange: () => [],
    };
    const agentId = '11111111-2222-4333-8444-555555555556';
    const lastSeenAt = Date.now() - 60_000;
    const result = await request(appFor(createAiProvider(), undefined, {
      history,
      threatIntel: null,
      routerManager: { list: () => [] },
      agentIdentities: {
        listAgents: () => [{ agentId, hostName: 'Quartermaster', lastSeenAt, revokedAt: null }],
      },
      agentIngest: { getAgentCollectionStatus: () => { throw new Error('database is closed'); } },
    }), 'GET', `/api/ai/facts?from=${Date.now() - 3_600_000}&to=${Date.now()}&sourceKind=agent&sourceId=${agentId}`);

    assert.equal(result.status, 200);
    assert.equal(result.body.collection.health, 'ok', '届いているAgentはokのまま');
    assert.equal(result.body.collection.lastUpdatedAt, lastSeenAt, 'lastSeenAtへ退避する');
  });

  it('rejects invalid or excessive facts ranges before querying history', async () => {
    let calls = 0;
    const context = {
      history: { recordsReachBackTo: () => true, countFactsByTimeRange: () => { calls++; return {}; }, groupDstByTimeRange: () => [] },
      routerManager: { list: () => [] },
    };
    const app = appFor(createAiProvider(), undefined, context);
    assert.equal((await request(app, 'GET', '/api/ai/facts?from=2000&to=1000')).status, 400);
    assert.equal((await request(app, 'GET', '/api/ai/facts?from=0&to=9999999999999')).status, 400);
    assert.equal((await request(app, 'GET', '/api/ai/facts')).status, 400);
    assert.equal(calls, 0);
  });

  it('returns current and previous local-calendar-month usage', async () => {
    const ranges = [];
    const history = {
      summarizeAiUsage(from, to) {
        ranges.push([from, to]);
        return { requests: 2, inputTokens: 10, outputTokens: 5, totalTokens: 15, pricedRequests: 2, estimatedCostUsd: 0.001 };
      },
      summarizeUnpricedAiUsage: () => [{ provider: 'openai', model: 'future-model', requests: 1, totalTokens: 15 }],
    };
    const result = await request(appFor(createAiProvider(), undefined, { history }), 'GET', '/api/ai/usage/monthly?timezoneOffset=-540');
    assert.equal(result.status, 200);
    assert.equal(result.body.current.requests, 2);
    assert.equal(result.body.pricing.approximate, true);
    assert.equal(result.body.pricing.catalogVersion, '2026-12-12');
    assert.equal(result.body.pricing.effectiveFrom, '2026-12-12');
    assert.equal(result.body.current.unpricedModels[0].model, 'future-model');
    assert.ok(result.body.pricing.sourceUrls.includes('https://aws.amazon.com/bedrock/pricing/'));
    assert.equal(ranges.length, 2);
    assert.equal(ranges[1][1], ranges[0][0]);
  });

  it('checks model pricing and returns current pricing diagnostics', async () => {
    const aiProvider = createAiProvider();
    aiProvider.configure({ provider: 'openai', models: { openai: 'gpt-5.5' } });
    const history = {
      summarizeUnpricedAiUsage: () => [{
        provider: 'openai', model: 'future-model', requests: 2, totalTokens: 30,
      }],
    };
    const app = appFor(aiProvider, undefined, { history });
    const known = await request(app, 'POST', '/api/ai/pricing/check', {
      provider: 'openai', model: 'gpt-5.5',
    });
    const unknown = await request(app, 'POST', '/api/ai/pricing/check', {
      provider: 'openai', model: 'future-model',
    });
    const diagnostics = await request(app, 'GET', '/api/ai/pricing/diagnostics?timezoneOffset=-540');
    assert.equal(known.status, 200);
    assert.equal(known.body.priced, true);
    assert.equal(unknown.body.priced, false);
    assert.equal(diagnostics.body.selectedModel.priced, true);
    assert.equal(diagnostics.body.currentUnpricedModels[0].totalTokens, 30);
    assert.equal((await request(app, 'POST', '/api/ai/pricing/check', {
      provider: 'disabled', model: 'x',
    })).status, 400);
  });

  it('records a successful generation when the provider omits token usage', async () => {
    let usage;
    const provider = createAiProvider({ fetchImpl: async () =>
      new Response(JSON.stringify({ response: 'answer without usage' }), { status: 200 }) });
    provider.configure({ provider: 'ollama', models: { ollama: 'local-model' } });
    const result = await request(appFor(provider, undefined, {
      history: {
        recordsReachBackTo: () => true, countFactsByTimeRange: () => ({}), groupDstByTimeRange: () => [], groupServiceByTimeRange: () => [], groupSrcByTimeRange: () => [], groupSrcForDstsByTimeRange: () => [],
        appendAiUsage: row => { usage = row; },
      },
      threatIntel: null,
      routerManager: { list: () => [] },
    }), 'POST', '/api/ai/analyze', { from: 1000, to: 2000 });
    assert.equal(result.status, 200);
    assert.equal(usage.totalTokens, 0);
    assert.equal(usage.estimatedCostUsd, null);
    assert.equal(usage.pricingVersion, null);
  });

  it('generates an Ollama insight from anonymized aggregates', async () => {
    let context;
    let usage;
    const provider = createAiProvider({ fetchImpl: async (_url, options) => {
      const prompt = JSON.parse(options.body).prompt;
      context = JSON.parse(prompt.match(/BEGIN_UNTRUSTED_NETWORK_DATA\n(.+)\nEND_UNTRUSTED_NETWORK_DATA/)[1]).facts;
      return new Response(JSON.stringify({ response: '確認結果', prompt_eval_count: 40, eval_count: 10 }), { status: 200 });
    } });
    provider.configure({ provider: 'ollama', models: { ollama: 'local-model' } });
    const result = await request(appFor(provider, undefined, {
      history: {
        recordsReachBackTo: () => true, countFactsByTimeRange: () => ({ connections: 1, devices: 1, destinations: 1 }),
        groupDstByTimeRange: () => [],
        groupServiceByTimeRange: () => [{ dport: 443, proto: 'tcp', count: 1 }],
        groupSrcByTimeRange: () => [{ src: '192.168.1.20', srcMac: 'AA:BB:CC:DD:EE:FF', count: 1 }],
        appendAiUsage: row => { usage = row; },
      },
      devices: { getAll: () => [{
        ip: '192.168.1.20', mac: 'AA:BB:CC:DD:EE:FF', asusName: 'workstation',
        vendor: 'Example Vendor', firstSeen: 900, lastSeen: 2000, sources: 'asus',
      }] },
      asus: {
        getMeshNodes: () => [{ mac: '00:11:22:33:44:55', alias: 'office', model: 'RT-Test', online: true }],
        getClients: () => [{
          ip: '192.168.1.20', mac: 'AA:BB:CC:DD:EE:FF', name: 'workstation',
          amesh_papMac: '00:11:22:33:44:55', rssi: -45,
        }],
      },
      threatIntel: null,
      routerManager: { list: () => [{ id: 'secret-id', displayName: 'secret-name', kind: 'cisco', enabled: true, ready: true }] },
    }), 'POST', '/api/ai/analyze', { from: 1000, to: 2000 });
    assert.equal(result.status, 200);
    assert.equal(result.body.text, '確認結果');
    assert.equal(JSON.stringify(context).includes('secret-name'), false);
    assert.deepEqual(context.topServices, [{ port: 443, protocol: 'tcp', connections: 1 }]);
    assert.equal(context.deviceInventory.devices[0].name, 'workstation');
    assert.equal(context.deviceInventory.devices[0].mac, 'AA:BB:CC:DD:EE:FF');
    assert.equal(context.networkTopology.nodes[0].name, 'office');
    assert.equal(context.networkTopology.nodes[0].connectedDevices, 1);
    assert.equal(usage.kind, 'analysis');
    assert.equal(usage.totalTokens, 50);
    assert.equal(usage.estimatedCostUsd, 0);
  });

  it('does not discard a generated answer when usage logging fails', async () => {
    const provider = createAiProvider({ fetchImpl: async () => new Response(JSON.stringify({
      response: 'generated answer', prompt_eval_count: 10, eval_count: 2,
    }), { status: 200 }) });
    provider.configure({ provider: 'ollama', models: { ollama: 'local-model' } });
    const result = await request(appFor(provider, undefined, {
      history: {
        recordsReachBackTo: () => true, countFactsByTimeRange: () => ({}), groupDstByTimeRange: () => [], groupServiceByTimeRange: () => [], groupSrcByTimeRange: () => [], groupSrcForDstsByTimeRange: () => [],
        appendAiUsage: () => { throw new Error('disk full'); },
      },
      threatIntel: null,
      routerManager: { list: () => [] },
    }), 'POST', '/api/ai/analyze', { from: 1000, to: 2000 });
    assert.equal(result.status, 200);
    assert.equal(result.body.text, 'generated answer');
  });

  it('persists chat messages, restores them through the API, and deduplicates retries', async () => {
    historyStore._initForTest();
    const provider = createAiProvider({ fetchImpl: async () =>
      new Response(JSON.stringify({ response: 'persisted answer' }), { status: 200 }) });
    provider.configure({ provider: 'ollama', models: { ollama: 'local-model' } });
    const app = appFor(provider, undefined, {
      history: historyStore,
      threatIntel: null,
      routerManager: { list: () => [
        { id: 'router-1', kind: 'yamaha', enabled: true, ready: true },
        { id: 'router-2', kind: 'cisco', enabled: true, ready: true },
      ] },
    });
    const requestId = '11111111-1111-4111-8111-111111111111';
    const sent = await request(app, 'POST', '/api/ai/chat', {
      requestId, message: 'What changed?', from: 1000, to: 2000,
      sourceKind: 'router', sourceId: 'router-1',
    });
    assert.equal(sent.status, 200);
    const conversationId = sent.body.conversationId;
    const loaded = await request(app, 'GET', `/api/ai/conversations/${conversationId}`);
    assert.deepEqual(loaded.body.messages.map(message => message.body), ['What changed?', 'persisted answer']);
    assert.deepEqual(loaded.body.messages.map(message => message.sourceId), ['router-1', 'router-1']);

    const retried = await request(app, 'POST', '/api/ai/chat', {
      conversationId, requestId, message: 'replacement', from: 1000, to: 2000,
      sourceKind: 'router', sourceId: 'router-1',
    });
    assert.equal(retried.status, 200);
    const afterRetry = await request(app, 'GET', `/api/ai/conversations/${conversationId}`);
    assert.equal(afterRetry.body.messages.length, 2);
    assert.equal(afterRetry.body.messages[0].body, 'What changed?');

    const switched = await request(app, 'POST', '/api/ai/chat', {
      conversationId, requestId: randomUUID(), message: 'Use Cisco only', from: 1000, to: 2000,
      sourceKind: 'router', sourceId: 'router-2',
    });
    assert.equal(switched.status, 200);
    assert.equal(switched.body.startedNewConversation, true);
    assert.notEqual(switched.body.conversationId, conversationId);
    assert.deepEqual(
      historyStore.getMessages(switched.body.conversationId).map(message => message.sourceId),
      ['router-2', 'router-2']
    );
    assert.equal((await request(app, 'DELETE', `/api/ai/conversations/${conversationId}`)).status, 200);
    assert.equal((await request(app, 'GET', `/api/ai/conversations/${conversationId}`)).status, 404);
  });

  it('送信量は、許可があるときだけAIに渡し、回答の量をそれと比べる', async () => {
    const agentId = '33333333-3333-4333-8333-333333333333';
    const bodies = [];
    const provider = createAiProvider({ fetchImpl: async (url, options) => {
      bodies.push(options.body);
      const text = 'work-macの送信量は855.3 MBです。';
      return new Response(JSON.stringify(url.includes('anthropic') ? { content: [{ type: 'text', text }] } : { response: text }), { status: 200 });
    } });
    const reads = [];
    const app = appFor(provider, undefined, {
      history: historyStore, threatIntel: null, routerManager: { list: () => [{ id: 'router-1', kind: 'yamaha', enabled: true }] },
      agentIdentities: { listAgents: () => [{ agentId, hostName: 'work-mac' }, { agentId: 'gone', hostName: 'old', revokedAt: 1 }] },
      agentIngest: { readAppTraffic: options => {
        reads.push(options.agents.map(agent => agent.agentId));
        return { omittedComputers: 0, computers: [{
          name: 'work-mac', recordedFrom: 0, sentToInternet: '855.3 MB', sentToPrivateNetwork: '0 B',
          previousSentToInternet: null, previousSentToPrivateNetwork: null, connectionsWithoutSize: 0,
          topApps: [{ name: 'Example Sync', sentToInternet: '512.0 MB', sentToPrivateNetwork: '0 B', previousSentToInternet: null }],
        }] };
      } },
    });
    historyStore._initForTest();
    const ask = (rest = {}) => request(app, 'POST', '/api/ai/analyze', { from: 1000, to: 2000, cloudConsentConfirmed: true, ...rest });
    const configure = body => request(app, 'POST', '/api/config/ai', body);

    const saved = await configure({ provider: 'anthropic', models: { anthropic: 'claude-x' }, keys: { anthropic: 'k' }, cloudConsent: { anthropic: true } });
    assert.equal(saved.body.providers.anthropic.appTraffic, false, '以前の同意だけでは渡さない');
    assert.equal((await ask()).body.verdict.numbers.items[0].status, 'notGiven');
    assert.deepEqual([reads.length, bodies.at(-1).includes('Example Sync')], [0, false]);

    await configure({ cloudAppTraffic: { anthropic: true } });
    const [item] = (await ask()).body.verdict.numbers.items;
    assert.deepEqual([item.status, item.facts[0].agentId], ['match', agentId]);
    assert.deepEqual(reads, [[agentId]]);
    assert.ok(bodies.at(-1).includes('Example Sync'));

    await ask({ sourceKind: 'router', sourceId: 'router-1' });
    assert.equal(reads.length, 1, 'ルーターだけの表示では読まない');

    await configure({ provider: 'ollama', models: { ollama: 'm' } });
    await ask();
    assert.ok(bodies.at(-1).includes('Example Sync'), '手元のAIには渡す');
  });

  it('見立てを本文から分けて返し、AIに送っていないAgentの記録と比べ、保存する', async () => {
    historyStore._initForTest();
    const agentId = '22222222-2222-4222-8222-222222222222';
    const prompts = [];
    const provider = createAiProvider({ fetchImpl: async (_url, options) => {
      const { system, prompt } = JSON.parse(options.body);
      prompts.push(`${system}\n${prompt}`);
      return new Response(JSON.stringify({ response: '[verdict:check] 気になる点。\n本文です。通信量は5GBです。' }), { status: 200 });
    } });
    provider.configure({ provider: 'ollama', models: { ollama: 'local-model' } });
    const asked = [];
    const app = appFor(provider, undefined, {
      history: historyStore,
      threatIntel: null,
      routerManager: { list: () => [{ id: 'router-1', kind: 'yamaha', enabled: true, ready: true }] },
      agentIdentities: { listAgents: () => [{ agentId, hostName: 'work-pc' }] },
      agentIngest: {
        listDecoyAttempts: options => {
          asked.push(options);
          return [
            { agentId, sourceAddress: '192.0.2.77', ports: [3389], lastAt: 1500 },
            { agentId: 'revoked', sourceAddress: '192.0.2.78', ports: [23], lastAt: 1500 },
          ];
        },
        listOutboundCandidates: () => [{ agentId, entries: [
          { candidateId: 'a', day: 0, application: 'secret-sync', destination: 'x.example', bytesOut: 5, answer: 'investigate' },
          { candidateId: 'b', day: 0, application: 'other', destination: 'y.example', bytesOut: 5, answer: 'expected' },
        ] }],
      },
    });
    const analyzed = await request(app, 'POST', '/api/ai/analyze', { from: 1000, to: 2000 });
    assert.equal(analyzed.status, 200);
    assert.equal(analyzed.body.text, '本文です。通信量は5GBです。');
    const { numbers } = analyzed.body.verdict;
    assert.deepEqual([numbers.total, numbers.open, numbers.items[0].said, numbers.items[0].status], [1, 1, '5GB', 'notGiven']);
    assert.deepEqual(numbers.range, { from: 1000, to: 2000 });
    assert.deepEqual(asked, [{ from: 1000, to: 2000 }]);
    assert.deepEqual([analyzed.body.verdict.level, analyzed.body.verdict.from, analyzed.body.verdict.reason],
      ['check', 'ai', '気になる点。']);
    assert.deepEqual(analyzed.body.verdict.counts, { listed: 0, decoys: 1, investigating: 1 });
    assert.equal(analyzed.body.verdict.threatsChecked, false);

    const sent = await request(app, 'POST', '/api/ai/chat', { message: 'どう？', from: 1000, to: 2000 });
    const loaded = await request(app, 'GET', `/api/ai/conversations/${sent.body.conversationId}`);
    assert.deepEqual(loaded.body.messages.map(message => [message.body, message.verdict?.level || null]),
      [['どう？', null], ['本文です。通信量は5GBです。', 'check']]);
    assert.equal(loaded.body.messages[1].verdict.numbers.items[0].status, 'notGiven', '照合の結果も保存する');

    const router = await request(app, 'POST', '/api/ai/analyze', {
      from: 1000, to: 2000, sourceKind: 'router', sourceId: 'router-1',
    });
    assert.equal(router.body.verdict.counts.decoys, 0, 'ルーターを選んだときはAgentの記録を使わない');

    for (const prompt of prompts) {
      assert.match(prompt, /\[verdict:normal\]/);
      assert.doesNotMatch(prompt, /192\.0\.2\.77|secret-sync|decoy/i);
    }
  });

  it('starts a new conversation after switching to OpenAI, Anthropic, or Ollama', async () => {
    const providers = [
      { name: 'openai', model: 'gpt-test', key: 'openai-key', response: { output_text: 'OpenAI answer' } },
      {
        name: 'anthropic', model: 'claude-test', key: 'anthropic-key',
        response: { content: [{ type: 'text', text: 'Anthropic answer' }] },
      },
      { name: 'ollama', model: 'local-test', response: { response: 'Ollama answer' } },
    ];

    for (const selected of providers) {
      historyStore._initForTest();
      const oldConversationId = randomUUID();
      historyStore.createConversation({
        conversationId: oldConversationId,
        createdAt: 1,
        provider: 'bedrock',
        model: 'old-bedrock-model',
        rangeFrom: 1000,
        rangeTo: 2000,
      });
      historyStore.appendMessage({
        messageId: randomUUID(),
        conversationId: oldConversationId,
        requestId: randomUUID(),
        role: 'user',
        body: 'Preserved Bedrock question',
        createdAt: 2,
        provider: 'bedrock',
        model: 'old-bedrock-model',
        rangeFrom: 1000,
        rangeTo: 2000,
        status: 'complete',
        errorCode: null,
      });

      const provider = createAiProvider({ fetchImpl: async () =>
        new Response(JSON.stringify(selected.response), { status: 200 }) });
      provider.configure({
        provider: selected.name,
        models: { [selected.name]: selected.model },
        keys: selected.key ? { [selected.name]: selected.key } : undefined,
        cloudConsent: selected.key ? { [selected.name]: true } : undefined,
      });
      const app = appFor(provider, undefined, {
        history: historyStore,
        threatIntel: null,
        routerManager: { list: () => [] },
      });
      const sent = await request(app, 'POST', '/api/ai/chat', {
        conversationId: oldConversationId,
        requestId: randomUUID(),
        message: `Question for ${selected.name}`,
        from: 1000,
        to: 2000,
        cloudConsentConfirmed: true,
      });

      assert.equal(sent.status, 200, selected.name);
      assert.equal(sent.body.startedNewConversation, true, selected.name);
      assert.notEqual(sent.body.conversationId, oldConversationId, selected.name);
      assert.equal(sent.body.message.provider, selected.name);
      assert.equal(historyStore.getMessages(oldConversationId).length, 1, selected.name);
      assert.deepEqual(
        historyStore.getMessages(sent.body.conversationId).map(message => message.role),
        ['user', 'assistant'],
        selected.name
      );
    }
  });
});
