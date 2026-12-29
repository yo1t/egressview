'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it } = require('node:test');

// The AI panel is several modules (P2-97). They are concatenated in
// dependency order and run as one script, because the assertions below are
// about what the panel renders, not about how it is filed. Import and export
// lines are stripped, so every function lands in the shared context exactly as
// it did when this was one file.
const MODULES = [
  'ai-format.js',
  'ai-providers.js',
  'ai-usage.js',
  'ai-notification-settings.js',
  'ai-question-range.js',
  'ai-inline-format.js',
  'ai-verdict.js',
  'ai-numbers.js',
  'ai-insights.js',
];

const source = MODULES
  .map(name => fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', name), 'utf8'))
  .join('\n')
  .replace(/^import\s[^;]+;?\s*$/gm, '')
  .replace(/^import\s*\{[\s\S]*?\}\s*from\s*'[^']+';?\s*$/gm, '')
  .replace(/^export\s+\{[^}]*\};?\s*$/gm, '')
  .replace(/initAiInsights\(\);/, '');

class FakeElement {
  constructor() {
    this.textContent = '';
    this.value = '';
    this.disabled = false;
    this.scrollTop = 0;
    this.scrollHeight = 100;
    this.children = [];
    this._classes = new Set();
    this.classList = {
      add: (...names) => names.forEach(name => this._classes.add(name)),
      remove: (...names) => names.forEach(name => this._classes.delete(name)),
      toggle: (name, force) => force ? this._classes.add(name) : this._classes.delete(name),
      contains: name => this._classes.has(name),
    };
  }
  set className(value) { this._classes = new Set(value.split(/\s+/).filter(Boolean)); }
  get className() { return [...this._classes].join(' '); }
  replaceChildren(...children) { this.children = children; }
  append(...children) { this.children.push(...children); }
  get ownerDocument() { return fakeDocument; }
}

// What renderInlineFormatted builds an answer from. Text nodes carry their
// text in textContent, as in the DOM.
const fakeDocument = {
  createElement: tag => Object.assign(new FakeElement(), { tag }),
  createTextNode: text => ({ textContent: text }),
};
// The text a rendered answer shows, across its text nodes and <strong>s.
const shownText = element => element.children.length
  ? element.children.map(child => child.textContent).join('')
  : element.textContent;

function harness({ apiFetch = async () => { throw new Error('Unexpected request'); } } = {}) {
  const ids = new Map();
  const cards = new Map();
  const get = id => {
    if (!ids.has(id)) ids.set(id, new FakeElement());
    return ids.get(id);
  };
  const context = {
    Intl, URLSearchParams, Date, AbortController, Uint8Array, Math, currentLang: 'en', _BASE: '',
    t: key => key,
    tVars: (key, values) => `${key}:${JSON.stringify(values)}`,
    apiFetch,
    appendDisplayScope: params => params,
    getDisplayScope: () => null,
    getDisplayScopeLabel: scope => scope ? `${scope.sourceKind}:${scope.sourceId}` : 'All sources',
    withDisplayScope: body => ({ ...body }),
    getTimeRange: () => ({ from: 1, to: 2 }),
    crypto: { randomUUID: () => '11111111-1111-4111-8111-111111111111' },
    document: {
      getElementById: get,
      createElement: () => new FakeElement(),
      querySelector(selector) {
        if (!cards.has(selector)) cards.set(selector, new FakeElement());
        return cards.get(selector);
      },
      querySelectorAll: () => [],
    },
    setInterval, clearInterval, setTimeout, clearTimeout,
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'public/js/ai-insights.js' });
  return { context, get, cards };
}

describe('AI insights view', () => {
  it('formats USD estimates as dollars in English and explicit USD in Japanese', () => {
    const { context } = harness();
    assert.equal(context.formatUsd(0.0012), '$0.0012');
    context.currentLang = 'ja';
    assert.match(context.formatUsd(0.0012), /^USD\s*0\.0012$/);
  });

  it('calculates percentage deltas without dividing by zero', () => {
    const { context } = harness();
    assert.deepEqual({ ...context.deltaSummary(15, 10) }, { delta: 5, percent: 50 });
    assert.deepEqual({ ...context.deltaSummary(3, 0) }, { delta: 3, percent: null });
  });

  it('renders safe text and highlights nonzero findings', () => {
    const { context, get, cards } = harness();
    context.renderFacts({
      collection: {
        health: 'ok', enabledCount: 1, readyCount: 1, lastUpdatedAt: 100,
        routers: [{ displayName: '<b>Router</b>', enabled: true, ready: true, sessionCount: 7 }],
      },
      current: { connections: 5, devices: 2, destinations: 3, warn: 0, danger: 1 },
      previous: { connections: 4, devices: 2, destinations: 2, warn: 0, danger: 0 },
    });
    assert.equal(get('ai-value-connections').textContent, '5');
    assert.equal(get('ai-router-list').children[0].textContent, '<b>Router</b> · 7');
    assert.equal(cards.get('[data-ai-metric="danger"]').classList.contains('has-findings'), true);
    assert.equal(cards.get('[data-ai-metric="warn"]').classList.contains('has-findings'), false);
  });

  it('shows only the explicit cancel control while analysis is running', () => {
    const { context, get } = harness();
    context.setAnalysisRunning(true);
    assert.equal(get('ai-analyze-btn').disabled, true);
    assert.equal(get('ai-cancel-btn').classList.contains('is-hidden'), false);
    context.setAnalysisRunning(false);
    assert.equal(get('ai-analyze-btn').disabled, false);
    assert.equal(get('ai-cancel-btn').classList.contains('is-hidden'), true);
  });

  it('renders monthly tokens, estimated cost, and an unpriced-model warning', () => {
    const { context, get } = harness();
    context.renderAiUsage({
      pricing: { catalogVersion: '2026-05-27', effectiveFrom: '2026-05-27' },
      current: { requests: 3, pricedRequests: 2, unknownPriceRequests: 1, usageMissingRequests: 0, inputTokens: 1200, outputTokens: 300, totalTokens: 1500, unpricedTokens: 450, estimatedCostUsd: 0.0084, unpricedModels: [{ provider: 'openai', model: 'future-model' }] },
      previous: { requests: 1, pricedRequests: 1, unknownPriceRequests: 0, usageMissingRequests: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150, estimatedCostUsd: 0.0004 },
    });
    assert.equal(get('ai-usage-current-tokens').textContent, 'ai.usage.tokens:{"tokens":"1,500"}');
    assert.equal(get('ai-usage-current-detail').textContent, 'ai.usage.detail:{"input":"1,200","output":"300"}');
    assert.equal(get('ai-usage-current-cost').textContent, 'ai.usage.costPartial:{"cost":"$0.0084"}');
    assert.equal(get('ai-usage-current-unpriced').textContent,
      'ai.usage.unpricedDetail:{"tokens":"450","requests":"1"}');
    assert.equal(get('ai-usage-caveat').textContent,
      'ai.usage.unpriced ai.usage.unpricedModels:{"models":"openai/future-model","remaining":""} ' +
      'ai.usage.missing ai.usage.catalog:{"version":"2026-05-27","effective":"2026-05-27"}');
  });

  it('renders persisted conversation messages as untrusted text', () => {
    const { context, get } = harness();
    context.renderChatMessages([
      { role: 'user', status: 'complete', body: '<img src=x onerror=alert(1)>' },
      {
        role: 'assistant', status: 'complete', body: '<script>alert(1)</script>',
        provider: 'anthropic', model: 'claude-sonnet-4-5', usageTotalTokens: 150,
        estimatedCostUsd: 0.0012,
      },
      { role: 'assistant', status: 'failed', body: null, provider: 'openai', model: 'gpt-5.4' },
    ]);
    const children = get('ai-chat-messages').children;
    assert.equal(children[0].children[0].textContent, '<img src=x onerror=alert(1)>');
    assert.equal(shownText(children[1].children[0]), '<script>alert(1)</script>');
    assert.equal(children[1].children[1].textContent,
      'ai.chat.responseMeta:{"provider":"Anthropic","model":"claude-sonnet-4-5"} · ' +
      'ai.chat.usagePriced:{"tokens":"150","cost":"$0.0012"} · ' +
      'ai.chat.scopeMeta:{"source":"All sources"}');
    assert.equal(children[2].children[0].textContent, 'ai.chat.failed');
    assert.equal(children[2].children[1].textContent,
      'ai.chat.responseMeta:{"provider":"OpenAI","model":"gpt-5.4"} · ai.chat.usageUnavailable · ' +
      'ai.chat.scopeMeta:{"source":"All sources"}');
    assert.equal(children[2].classList.contains('is-failed'), true);
  });

  it('shows the **bold** runs of an answer as bold, and leaves the question as typed', () => {
    const { context, get } = harness();
    context.renderChatMessages([
      { role: 'user', status: 'complete', body: '**そのまま**' },
      { role: 'assistant', status: 'complete', body: '今週は **warn 62** です', provider: 'anthropic', model: 'm' },
    ]);
    const [question, answer] = get('ai-chat-messages').children;
    assert.equal(question.children[0].textContent, '**そのまま**');
    const body = answer.children[0];
    assert.deepEqual(body.children.map(child => [child.tag || 'text', child.textContent]),
      [['text', '今週は '], ['strong', 'warn 62'], ['text', ' です']]);
  });

  it('shows zeroed usage sentinel rows as provider usage unavailable', () => {
    const { context, get } = harness();
    context.renderChatMessages([{
      role: 'assistant', body: 'answer', provider: 'anthropic', model: 'claude-test',
      usageInputTokens: 0, usageOutputTokens: 0, usageTotalTokens: 0, estimatedCostUsd: null,
    }]);
    assert.match(get('ai-chat-messages').children[0].children[1].textContent, /ai\.chat\.usageUnavailable/);
  });

  it('renders AI notification configuration and event bodies as untrusted text', () => {
    const { context, get } = harness();
    context.fillNotificationConfig({
      frequency: 'weekly',
      weekday: 2,
      time: '08:30',
      timezone: 'Asia/Tokyo',
      rangeHours: 168,
      destinations: { ui: true, slack: false },
      threat: {
        enabled: true,
        dangerThreshold: 1,
        newDestinationsThreshold: 2,
        increaseThreshold: 3,
      },
      dailyLimit: 3,
      cooldownMinutes: 60,
      automationConsent: true,
    });
    assert.equal(get('ai-notification-frequency').value, 'weekly');
    assert.equal(get('ai-notification-time').value, '08:30');
    assert.equal(get('ai-notification-consent').checked, true);

    context.renderNotificationEvents([{
      triggerType: 'threat',
      status: 'complete',
      createdAt: 1000,
      provider: 'openai',
      model: 'gpt-test',
      slackSent: 1,
      body: '<img src=x onerror=alert(1)>',
    }]);
    const event = get('ai-notification-events').children[0];
    assert.equal(event.children[2].textContent, '<img src=x onerror=alert(1)>');
  });

  it('previews AI notification settings before persisting and closes only after confirmation', async () => {
    const calls = [];
    const config = {
      frequency: 'weekly',
      weekday: 2,
      time: '08:30',
      timezone: 'Asia/Tokyo',
      rangeHours: 168,
      destinations: { ui: true, slack: true },
      rules: { scheduled: true, danger: true, newDestination: false, increase: true },
      threat: {
        enabled: true,
        dangerThreshold: 1,
        newDestinationsThreshold: 2,
        increaseThreshold: 3,
      },
      dailyLimit: 3,
      cooldownMinutes: 60,
      automationConsent: true,
    };
    const { context, get } = harness({
      apiFetch: async (url, options) => {
        calls.push({ url, options });
        return { ok: true, json: async () => ({ config }) };
      },
    });
    get('ai-notification-confirm-modal').classList.add('is-hidden');
    context.fillNotificationConfig(config);

    context.saveNotificationConfig();

    assert.equal(calls.length, 0);
    assert.equal(get('ai-notification-confirm-modal').classList.contains('is-hidden'), false);
    assert.equal(get('ai-notification-summary').children.length, 10);
    assert.match(get('ai-notification-summary').children[0].children[1].textContent, /scheduled/);

    await context.confirmNotificationConfig();

    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, '/api/ai/notification-config');
    assert.equal(calls[0].options.method, 'POST');
    assert.equal(calls[1].url, '/api/ai/notification-config');
    assert.equal(get('ai-notification-confirm-modal').classList.contains('is-hidden'), true);
    assert.equal(get('ai-notification-status').textContent, 'ai.notification.saved');
  });

  it('keeps the AI notification confirmation open when persistence fails', async () => {
    const config = {
      frequency: 'off',
      weekday: 0,
      time: '09:00',
      timezone: 'UTC',
      rangeHours: 24,
      destinations: { ui: true, slack: false },
      rules: { scheduled: false, danger: false, newDestination: false, increase: false },
      threat: {
        enabled: false,
        dangerThreshold: 1,
        newDestinationsThreshold: 1,
        increaseThreshold: 1,
      },
      dailyLimit: 3,
      cooldownMinutes: 60,
      automationConsent: false,
    };
    const { context, get } = harness({
      apiFetch: async () => ({
        ok: false,
        json: async () => ({ error: 'disk full' }),
      }),
    });
    get('ai-notification-confirm-modal').classList.add('is-hidden');
    context.fillNotificationConfig(config);
    context.saveNotificationConfig();

    await context.confirmNotificationConfig();

    assert.equal(get('ai-notification-confirm-modal').classList.contains('is-hidden'), false);
    assert.equal(get('ai-notification-confirm-status').textContent, 'disk full');
    assert.equal(get('ai-notification-confirm-status').classList.contains('err'), true);
  });

  it('keeps a server-persisted question visible when provider inference fails', async () => {
    const calls = [];
    const apiFetch = async (url, options = {}) => {
      calls.push({ url, options });
      if (url.endsWith('/api/ai/chat')) {
        return {
          ok: false,
          json: async () => ({ conversationId: 'conversation-1', error: 'Provider request failed (400)' }),
        };
      }
      if (url.endsWith('/api/ai/conversations')) {
        return {
          ok: true,
          json: async () => ({
            conversations: [{ conversationId: 'conversation-1', createdAt: 1, messageCount: 2 }],
            storage: { conversations: 1, messages: 2, bodyBytes: 12 },
          }),
        };
      }
      if (url.endsWith('/api/ai/conversations/conversation-1')) {
        return {
          ok: true,
          json: async () => ({ messages: [
            { role: 'user', status: 'complete', body: 'What changed?' },
            { role: 'assistant', status: 'failed', body: null, provider: 'openai', model: 'gpt-test' },
          ] }),
        };
      }
      throw new Error(`Unexpected request: ${url}`);
    };
    const { context, get } = harness({ apiFetch });
    get('ai-chat-input').value = 'What changed?';

    await context.sendChatMessage();

    assert.equal(get('ai-chat-input').value, '');
    assert.equal(get('ai-conversation-select').value, 'conversation-1');
    assert.equal(get('ai-chat-messages').children[0].children[0].textContent, 'What changed?');
    assert.equal(get('ai-chat-messages').children[1].children[0].textContent, 'ai.chat.failed');
    assert.equal(get('ai-error').textContent, 'Provider request failed (400)');
    assert.equal(calls.length, 3);
  });

  it('AI分析のエラーは、通信が来るたびの再計算では消えない', async () => {
    const FACTS = {
      collection: { health: 'ok', enabledCount: 1, readyCount: 1, lastUpdatedAt: 100, routers: [] },
      current: { connections: 5, devices: 2, destinations: 3, warn: 0, danger: 0 },
      previous: { connections: 4, devices: 2, destinations: 2, warn: 0, danger: 0 },
    };
    let factsOk = true;
    const apiFetch = async url => {
      if (url.endsWith('/api/config/ai')) return { ok: true, json: async () => ({ provider: 'bedrock' }) };
      if (url.endsWith('/api/ai/analyze')) {
        return { ok: false, json: async () => ({ error: 'Bedrock rejected the model or region: on-demand throughput isn\'t supported' }) };
      }
      if (url.includes('/api/ai/facts')) {
        return factsOk
          ? { ok: true, json: async () => FACTS }
          : { ok: false, json: async () => ({ error: 'facts failed' }) };
      }
      if (url.includes('/api/ai/usage/monthly')) return { ok: true, json: async () => ({ months: [] }) };
      throw new Error(`Unexpected request: ${url}`);
    };
    const { context, get } = harness({ apiFetch });
    vm.runInContext("globalThis.confirm = () => true;", context);

    await context.analyzeCurrentRange();
    assert.match(get('ai-error').textContent, /on-demand throughput/);
    assert.equal(get('ai-error').classList.contains('is-visible'), true);

    // A live refresh that succeeds leaves the analysis error alone.
    await context.refreshAiInsights({ live: true });
    assert.equal(get('ai-error').classList.contains('is-visible'), true);
    assert.match(get('ai-error').textContent, /on-demand throughput/);

    // A refresh that fails does not cover it either.
    factsOk = false;
    await context.refreshAiInsights({ live: true });
    assert.match(get('ai-error').textContent, /on-demand throughput/);
  });

  it('カードの再計算のエラーは、次に再計算が通れば消える', async () => {
    let factsOk = false;
    const apiFetch = async url => {
      if (url.includes('/api/ai/facts')) {
        return factsOk
          ? { ok: true, json: async () => ({
            collection: { health: 'ok', enabledCount: 1, readyCount: 1, lastUpdatedAt: 100, routers: [] },
            current: { connections: 1, devices: 1, destinations: 1, warn: 0, danger: 0 },
            previous: { connections: 1, devices: 1, destinations: 1, warn: 0, danger: 0 },
          }) }
          : { ok: false, json: async () => ({ error: 'facts failed' }) };
      }
      if (url.includes('/api/ai/usage/monthly')) return { ok: true, json: async () => ({ months: [] }) };
      throw new Error(`Unexpected request: ${url}`);
    };
    const { context, get } = harness({ apiFetch });
    await context.refreshAiInsights();
    assert.equal(get('ai-error').textContent, 'facts failed');
    assert.equal(get('ai-error').classList.contains('is-visible'), true);
    factsOk = true;
    await context.refreshAiInsights({ live: true });
    assert.equal(get('ai-error').classList.contains('is-visible'), false);
  });

  it('質問に期間があればその期間で聞き、吹き出しに期間を出す', async () => {
    let sent;
    const apiFetch = async (url, options = {}) => {
      if (url.endsWith('/api/ai/chat')) {
        sent = JSON.parse(options.body);
        return { ok: false, json: async () => ({ error: 'stop here' }) };
      }
      throw new Error(`Unexpected request: ${url}`);
    };
    const { context, get } = harness({ apiFetch });
    get('ai-chat-input').value = '過去1週間の状況と脅威について教えて';
    const before = Date.now();
    await context.sendChatMessage();
    assert.equal(sent.to - sent.from, 7 * 24 * 60 * 60 * 1000);
    assert.ok(sent.to >= before);
    // The dashboard range in the harness is { from: 1, to: 2 }; it must not be used.
    assert.notEqual(sent.from, 1);
  });

  it('質問に期間がなければ画面で選んだ期間で聞く', async () => {
    let sent;
    const apiFetch = async (url, options = {}) => {
      if (url.endsWith('/api/ai/chat')) {
        sent = JSON.parse(options.body);
        return { ok: false, json: async () => ({ error: 'stop here' }) };
      }
      throw new Error(`Unexpected request: ${url}`);
    };
    const { context, get } = harness({ apiFetch });
    get('ai-chat-input').value = 'What changed?';
    await context.sendChatMessage();
    assert.equal(sent.from, 1);
    assert.equal(sent.to, 2);
  });

  it('保存済みの吹き出しには、答えに使った期間を出す', () => {
    const { context, get } = harness();
    const from = new Date(2026, 10, 29, 15, 2).getTime();
    const to = new Date(2026, 11, 6, 15, 2).getTime();
    context.renderChatMessages([{ role: 'user', status: 'complete', body: 'q', rangeFrom: from, rangeTo: to }]);
    assert.equal(
      get('ai-chat-messages').children[0].children[1].textContent,
      'ai.chat.scopeMeta:{"source":"All sources"} · (2026/11/29 15:02 - 2026/12/6 15:02)',
    );
  });

  it('restores the question when the request fails before server persistence', async () => {
    const { context, get } = harness({ apiFetch: async () => { throw new Error('network unavailable'); } });
    get('ai-chat-input').value = 'Can I retry this?';

    await context.sendChatMessage();

    assert.equal(get('ai-chat-input').value, 'Can I retry this?');
    assert.equal(get('ai-chat-messages').children.length, 0);
    assert.equal(get('ai-error').textContent, 'network unavailable');
  });
});

// ─── P3-142: 期間に応じた更新間隔 ─────────────────────────────────────────────
//
// One refresh runs two aggregates over the selected window and two more over
// the window before it, synchronously on the loop that also serves the device
// list and the connection log. Measured on one Hub 2026-09-19 against 473,806
// connections: 68 ms for an hour, 885 ms for two weeks. A two-week view
// refreshed every two seconds would spend nearly half the loop on five cards.

describe('AI洞察カードの更新間隔', () => {
  const HOUR = 3600_000;
  const DAY = 86400_000;

  function withSpan(context, span) {
    const now = Date.now();
    context.getTimeRange = () => ({ from: now - span, to: now });
  }

  it('期間が短いほど速く、長いほど遅くなる', () => {
    const { context } = harness();
    withSpan(context, HOUR);
    assert.equal(context.liveIntervalMs(), 2_000, '1時間: 68 ms なので2秒でよい');
    withSpan(context, DAY);
    assert.equal(context.liveIntervalMs(), 5_000, '24時間: 328 ms');
    withSpan(context, 3 * DAY);
    assert.equal(context.liveIntervalMs(), 60_000, '3日: 1分ごと');
    withSpan(context, 14 * DAY);
    assert.equal(context.liveIntervalMs(), 120_000, '2週間: 2分ごと。Macで絞った1週間は1回3.5秒かかる');
  });

  it('期間がわずかに長く測れても、同じ間隔のままでいる', () => {
    // An open-ended period is measured against a clock that has already moved
    // on. Without slack the one-hour view paced itself at five seconds -- found
    // in a browser, not here, because these spans used to be exact.
    const { context } = harness();
    withSpan(context, HOUR + 12);
    assert.equal(context.liveIntervalMs(), 2_000, '1時間ちょうどを数ミリ秒超えても2秒のまま');
    withSpan(context, DAY + 12);
    assert.equal(context.liveIntervalMs(), 5_000, '24時間も同じ');
  });

  it('隣の期間まで引きずられはしない', () => {
    const { context } = harness();
    withSpan(context, 3 * HOUR);
    assert.equal(context.liveIntervalMs(), 5_000, '3時間は1時間の枠には入らない');
    withSpan(context, 7 * DAY);
    assert.equal(context.liveIntervalMs(), 120_000, '1週間は3日の枠には入らない');
  });

  it('2週間表示でも、APIが受け付ける幅を超えない', () => {
    // getTimeRange measures from the server's clock and the caller from the
    // browser's, so this came out a few milliseconds over fourteen days and the
    // endpoint answered 400 -- five cards showing an error instead of numbers.
    const { context } = harness();
    const now = Date.now();
    const FOURTEEN_DAYS = 14 * DAY;
    context.getTimeRange = () => ({ from: now - FOURTEEN_DAYS - 3, to: null });
    const range = context.selectedFactsRange(now);
    assert.ok(range.to - range.from <= FOURTEEN_DAYS,
      `幅が上限を超えている: ${range.to - range.from}`);
  });

  it('上限より狭い期間はそのまま渡す', () => {
    const { context } = harness();
    const now = Date.now();
    context.getTimeRange = () => ({ from: now - HOUR, to: null });
    const range = context.selectedFactsRange(now);
    assert.equal(range.from, now - HOUR, '狭い期間は切り詰めない');
    assert.equal(range.to, now);
  });

  it('期間の下限が無い場合も、最も遅い間隔に落ちる', () => {
    const { context } = harness();
    context.getTimeRange = () => ({ from: null, to: null });
    assert.equal(context.liveIntervalMs(), 120_000);
  });

  it('タブを開いていなければ、通信が来ても何もしない', () => {
    const { context } = harness();
    let scheduled = 0;
    context.setTimeout = () => { scheduled++; return 1; };
    withSpan(context, HOUR);
    context.aiInsightsLiveTick();
    assert.equal(scheduled, 0, '閉じているタブのために集計は走らせない');
  });

  // The heartbeat refreshed a long view every 15 s whatever the period
  // allowed: 1,312 refreshes over three seconds on 2026-10-02 (P3-184).
  it('通信が無い時の定期の再計算も、期間の間隔より早くは走らない', async () => {
    let factsRequests = 0;
    const { context } = harness({
      apiFetch: async (url) => {
        if (String(url).includes('/api/ai/facts')) factsRequests += 1;
        return { ok: false, status: 503, json: async () => ({}) };
      },
    });
    let heartbeat = null;
    context.setInterval = fn => { heartbeat = fn; return 1; };
    context.setTimeout = () => 1;
    withSpan(context, 7 * DAY);
    context.startAiInsights();
    assert.equal(factsRequests, 1, '開いた時に1回');
    heartbeat();
    assert.equal(factsRequests, 1, '直後の定期実行では再計算しない');

    // The panel's clock is Date.now(); move it past the one-hour interval.
    const realNow = Date.now;
    const later = realNow() + 3_000;
    context.Date.now = () => later;
    try {
      withSpan(context, HOUR);
      heartbeat();
    } finally {
      context.Date.now = realNow;
    }
    assert.equal(factsRequests, 2, '短い期間なら、間隔が過ぎた定期実行で再計算する');
  });

  it('間隔より早くは再計算しない', () => {
    const { context } = harness();
    const delays = [];
    context.setTimeout = (_fn, delay) => { delays.push(delay); return delays.length; };
    context.setInterval = () => 1;
    withSpan(context, HOUR);
    // startAiInsights marks the tab as open; its first refresh sets the clock.
    context.startAiInsights();

    context.aiInsightsLiveTick();
    assert.equal(delays.length, 1, '1回だけ予約される');
    assert.ok(delays[0] > 0 && delays[0] <= 2_000, `直後の更新は待たされる: ${delays[0]}`);

    context.aiInsightsLiveTick();
    assert.equal(delays.length, 1, '予約が残っている間は重ねて予約しない');
  });
});
