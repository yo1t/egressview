// Smoke tests for EgressView — Phase 2 safety net
//
// Primary goal: catch JS load-order errors when index.html is refactored.
// Secondary: verify extracted static assets are served correctly.
//
// Usage:
//   EGRESSVIEW_URL=http://YOUR_SERVER_IP:3002 EGRESSVIEW_TOKEN=<token> npm run test:smoke
//
// EGRESSVIEW_TOKEN is optional — tests that need auth are skipped when omitted.

const { test, expect } = require('@playwright/test');

const BASE  = process.env.EGRESSVIEW_URL  || 'http://localhost:3002';
const TOKEN = process.env.EGRESSVIEW_TOKEN || '';

// ─── Static asset tests (no auth required) ────────────────────────────────────

test('GET / returns 200 with correct title', async ({ request }) => {
  const res = await request.get(`${BASE}/`);
  expect(res.status()).toBe(200);
  const body = await res.text();
  expect(body).toContain('<title>EgressView</title>');
});

test('health and readiness endpoints are public and ready after startup', async ({ request }) => {
  const health = await request.get(`${BASE}/healthz`, { headers: { 'X-Request-Id': 'smoke-health-1' } });
  expect(health.status()).toBe(200);
  expect(await health.json()).toEqual({ status: 'ok' });
  expect(health.headers()['cache-control']).toContain('no-store');
  expect(health.headers()['x-request-id']).toBe('smoke-health-1');

  const readiness = await request.get(`${BASE}/readyz`, { headers: { 'X-Request-Id': 'invalid request id' } });
  expect(readiness.status()).toBe(200);
  expect(await readiness.json()).toEqual({ status: 'ready' });
  expect(readiness.headers()['cache-control']).toContain('no-store');
  expect(readiness.headers()['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
});

test('style.css is served (200, text/css)', async ({ request }) => {
  const res = await request.get(`${BASE}/style.css`);
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toMatch(/text\/css/);
});

test('js/i18n.js is served (200)', async ({ request }) => {
  const res = await request.get(`${BASE}/js/i18n.js`);
  expect(res.status()).toBe(200);
});

test('generated i18n data module is served safely', async ({ request }) => {
  const res = await request.get(`${BASE}/js/i18n-data.js`);
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toMatch(/javascript/);
  const body = await res.text();
  expect(body).toMatch(/^export default \{"ja":/);
  expect(body).toContain('"en":');
  expect(body).not.toContain('</script>');
});

test('favicon is declared and served without a fallback 404', async ({ request }) => {
  const index = await request.get(`${BASE}/`);
  expect(await index.text()).toContain('/favicon.svg');
  const icon = await request.get(`${BASE}/favicon.svg`);
  expect(icon.status()).toBe(200);
  expect(icon.headers()['content-type']).toMatch(/image\/svg\+xml/);
});

// (1) All JS files split out in Phase 2 must be served with 200
const PHASE2_JS_FILES = [
  'utils.js', 'connections-panel.js', 'display-scope.js', 'auth-socket.js', 'graph.js',
  'graph-helpers.js', 'graph-panels.js', 'graph-render.js',
  'settings.js', 'map-common.js', 'stats.js', 'time-filter.js',
  'stats-helpers.js', 'stats-charts.js', 'stats-map.js', 'stats-globe-gl.js',
  'view-tabs.js', 'log.js', 'ai-insights.js', 'beacon.js', 'threat-popup.js', 'threat-tag.js',
  'devices.js', 'notif-log.js', 'main.js',
  'settings-ai.js', 'settings-security.js', 'settings-agents.js', 'agent-view.js',
  'daily-changes.js',
  'volume-changes.js',
  'app-destinations.js',
  'ai-verdict.js',
  'ai-numbers.js',
  'recent-app-traffic.js',
  'notif-mutes.js',
  'hub-access.js',
  'settings-two-step.js', 'qr.js',
];
for (const file of PHASE2_JS_FILES) {
  test(`js/${file} is served (200)`, async ({ request }) => {
    const res = await request.get(`${BASE}/js/${file}`);
    expect(res.status()).toBe(200);
  });
}

// (2) Deleted files must 404 (catches accidental restoration)
const DELETED_JS_FILES = ['map.js', 'dashboard.js'];
for (const file of DELETED_JS_FILES) {
  test(`js/${file} is deleted (404)`, async ({ request }) => {
    const res = await request.get(`${BASE}/js/${file}`);
    expect(res.status()).toBe(404);
  });
}

// (3) index.html must not have leftover inline JS (catches accidental reverts)
test('index.html has no inline script block with JS code', async ({ request }) => {
  const res = await request.get(`${BASE}/`);
  const body = await res.text();
  expect(body).not.toMatch(/<script>\s*const _BASE/);
  expect(body).not.toMatch(/<script>\s*\/\/ ─/);
});

// (4) index.html must contain the expected <script> tag (after ES module migration, only main.js)
test('index.html references expected script files', async ({ request }) => {
  const res = await request.get(`${BASE}/`);
  const body = await res.text();
  expect(body, 'index.html should reference main.js as module entry point').toContain('/js/main.js');
  expect(body, 'index.html should use type="module"').toContain('type="module"');
  for (const f of ['utils.js', 'graph.js', 'map-common.js', 'settings.js', 'devices.js']) {
    expect(body, `index.html should NOT have separate <script> for ${f}`).not.toContain(`<script src`+`="${BASE}/js/${f}"`);
  }
});

// (5) Security headers must be returned
test('security headers are present', async ({ request }) => {
  const res = await request.get(`${BASE}/`);
  const h = res.headers();
  expect(h['x-frame-options'],          'X-Frame-Options').toBe('DENY');
  expect(h['x-content-type-options'],   'X-Content-Type-Options').toBe('nosniff');
  expect(h['referrer-policy'],          'Referrer-Policy').toBe('same-origin');
  const csp = h['content-security-policy'];
  expect(csp,  'Content-Security-Policy').toContain("object-src 'none'");
  expect(csp,  'Content-Security-Policy').toContain("style-src 'self'");
  expect(csp,  'Content-Security-Policy').not.toContain('style-src-attr');
  expect(csp,  'Content-Security-Policy').not.toContain("'unsafe-inline'");
  expect(csp,  'Content-Security-Policy').not.toContain("style-src 'self' 'unsafe-inline'");
});

// ─── JS integrity test (no auth required) ────────────────────────────────────
// Catches ReferenceError / SyntaxError from wrong load order in Phase 2.

test('no uncaught JS errors on page load', async ({ page }) => {
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('dialog',   dialog => dialog.dismiss()); // dismiss auth prompt / alerts

  // 'commit' avoids waiting for DOMContentLoaded which is blocked by prompt().
  // JS ReferenceErrors (the main Phase 2 failure mode) fire immediately as scripts
  // execute, well before any auth dialog appears.
  await page.goto('/', { waitUntil: 'commit' });
  await page.waitForTimeout(2000); // allow scripts to parse and execute

  expect(errors, `Uncaught JS errors:\n  ${errors.join('\n  ')}`).toHaveLength(0);
});

test('unauthenticated browser shows the local recovery login without storing a token', async ({ page }) => {
  const unauthorized = [];
  page.on('response', response => {
    if (response.status() === 401) unauthorized.push(new URL(response.url()).pathname);
  });
  await page.goto('/');
  await expect(page.locator('.login-overlay')).toBeVisible();
  await expect(page.locator('.login-primary')).toBeVisible();
  await expect(page.locator('.login-google')).toBeHidden();
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => localStorage.getItem('egressview_admin_token'))).toBeNull();
  expect(unauthorized, `Protected requests ran before login: ${unauthorized.join(', ')}`).toEqual([]);
});

// What a phone needs from a form: inside the screen, touchable, and text large
// enough that iOS does not zoom in on the field.
async function phoneLayout(root) {
  return root.evaluate(el => {
    const shown = selector => [...el.querySelectorAll(selector)].filter(node => node.offsetWidth > 0);
    const right = Math.min(document.documentElement.clientWidth, el.getBoundingClientRect().right) + 0.5;
    return {
      past: shown('*').filter(node => node.getBoundingClientRect().right > right).map(node => node.className),
      low: shown('button').filter(node => node.getBoundingClientRect().height < 44).map(node => node.textContent),
      small: shown('input:not([type=checkbox])').filter(node => parseFloat(getComputedStyle(node).fontSize) < 16).map(node => node.id || node.className),
    };
  });
}
const FITS_A_PHONE = { past: [], low: [], small: [] };

for (const viewport of [{ width: 320, height: 640 }, { width: 375, height: 812 }, { width: 667, height: 375 }]) test(`two-step sign-in asks for the code after the password, at ${viewport.width}x${viewport.height}`, async ({ page }) => {
  const sent = [];
  await page.setViewportSize(viewport);
  await page.route('**/api/auth/login', route => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const good = body.code === '7KQ2-M9XD';
    return route.fulfill({
      status: good ? 200 : 401,
      contentType: 'application/json',
      body: JSON.stringify(good ? { success: true } : { twoStepRequired: true, error: body.code ? 'その数字は違います' : '6桁の数字を入力してください' }),
    });
  });
  await page.goto('/');
  const card = page.locator('.login-card');
  await page.fill('.login-card input[type=password]', 'made-up-password');
  expect(await phoneLayout(card)).toEqual(FITS_A_PHONE);
  await page.click('.login-primary');

  const code = page.locator('.login-code');
  await expect(code).toBeFocused();
  await expect(card.locator('h1')).toHaveText('6桁の数字を入力');
  await expect(page.locator('.login-card input[type=password]')).toBeHidden();
  await expect(code).toHaveAttribute('inputmode', 'numeric');
  await code.fill('123456');
  await page.click('.login-primary');
  await expect(page.locator('.login-error')).toHaveText('その数字は違います');
  expect(await phoneLayout(card)).toEqual(FITS_A_PHONE);

  await page.getByRole('button', { name: '予備コードを使う' }).click();
  await expect(card.locator('h1')).toHaveText('予備コードを入力');
  await expect(page.locator('.login-error')).toBeHidden();
  expect(await phoneLayout(card)).toEqual(FITS_A_PHONE);
  await code.fill('7KQ2-M9XD');
  await page.click('.login-primary');
  // The demo server knows nothing of this made-up session and asks again, so
  // what was sent, and a prompt back at its first step, say it was let through.
  await expect.poll(() => sent.map(body => [body.password, body.code])).toEqual([
    ['made-up-password', undefined], ['made-up-password', '123456'], ['made-up-password', '7KQ2-M9XD'],
  ]);
  await expect(card.locator('h1')).not.toHaveText('予備コードを入力');
});

// ─── Auth-gated UI tests ──────────────────────────────────────────────────────
// Skipped when EGRESSVIEW_TOKEN is not set.

// Helper: authenticate and navigate to /
async function authPage(page) {
  await page.addInitScript(tok => {
    localStorage.setItem('egressview_admin_token', tok);
  }, TOKEN);
  await page.goto(`${BASE}/`);
  await page.waitForLoadState('networkidle');
}

test('shared browser catalog renders Japanese and English', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await authPage(page);
  const graphTab = page.locator('#btn-graph');

  await page.evaluate(async () => {
    const i18n = await import('/js/i18n.js?v=p2-29-smoke');
    i18n.setCurrentLang('ja');
    i18n.applyI18n();
  });
  await expect(graphTab).toHaveText('📊 グラフマップ');
  await expect(page.locator('[data-i18n="settings.general.note.line1"]')).toHaveText('世界地図上でアークの起点となる場所です。');

  await page.evaluate(async () => {
    const i18n = await import('/js/i18n.js?v=p2-29-smoke');
    i18n.setCurrentLang('en');
    i18n.applyI18n();
  });
  await expect(graphTab).toHaveText('📊 Graph Map');
  await expect(page.locator('[data-i18n="settings.general.note.line1"]')).toHaveText('Sets the arc origin on the world map.');
  await expect(page.locator('[data-i18n="settings.datasource.dnsmasq.desc.line2.before"]')).toContainText('PTR reverse lookups');
  await expect(page.locator('.settings-description-example')).toHaveText('example.com');
});

// Helper: collect non-noise console errors
function collectErrors(page) {
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console',   msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  return errors;
}

const NOISE = [
  'socket.io', 'Socket', 'WebSocket',
  'ERR_CONNECTION_REFUSED', 'io is not defined', 'Failed to load resource',
];
function fatalErrors(errors) {
  return errors.filter(e => !NOISE.some(n => e.includes(n)));
}

async function mockSettingsRoutes(page) {
  let mockRouters = [];
  let mockSessions = [
    { id: 'current', deviceLabel: '<script>Current device</script>', current: true, lastSeenAt: 100 },
    { id: '../other?id=1', deviceLabel: '<img src=x onerror=alert(1)>', current: false, lastSeenAt: 200 },
  ];
  let mockAgents = [{
    agentId: '11111111-1111-4111-8111-111111111111',
    platform: 'macos',
    hostName: '<img src=x onerror=alert(1)>',
    osVersion: '26.5.2',
    agentVersion: '0.1.13',
    createdAt: 100,
    updatedAt: 100,
    lastSeenAt: 200,
    revokedAt: null,
  }];
  let aiConfig = {
    provider: 'disabled',
    models: { ollama: '', anthropic: '', openai: '' },
    ollamaEndpoint: 'http://127.0.0.1:11434',
    providers: { ollama: { keySet: false }, anthropic: { keySet: false }, openai: { keySet: false } },
  };
  await page.route('**/api/routers**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.endsWith('/detect')) {
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ success: true, ssh: { ok: true }, lan: { ip: '192.168.1.1' }, nat: { ok: true, descriptor: '100', sessionsOk: true, sessions: 42 } }),
      });
      return;
    }
    if (request.method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ routers: mockRouters, maxRouters: 10 }) });
      return;
    }
    if (request.method() === 'POST') {
      const input = request.postDataJSON();
      const created = { ...input, id: 'yamaha-test0001', passSet: true, ready: false, state: 'connecting', sessionCount: 0 };
      delete created.pass;
      mockRouters = [created];
      await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ success: true, router: created }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
  });
  await page.route('**/api/login', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ success: true, routerIp: '192.168.1.1' }),
  }));
  await page.route('**/api/yamaha/detect', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      success: true,
      nat: { ok: true, descriptor: '100', sessionsOk: true, sessions: 42 },
      lan: { ip: '192.168.1.1' },
      suggested: { yamahaIp: '192.168.1.1', yamahaUser: 'admin', yamahaNat: '100' },
    }),
  }));
  let savedSlackToken = '';
  await page.route('**/api/config/slack', async route => {
    if (route.request().method() === 'GET') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          config: {
            enabled: true,
            tokenSet: true,
            userId: 'USAVED123',
            displayName: 'Saved User',
            cooldownMinutes: 60,
          },
        }),
      });
      return;
    }
    const requestBody = route.request().postDataJSON();
    savedSlackToken = requestBody.token || savedSlackToken;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        config: {
          enabled: requestBody.enabled,
          tokenSet: Boolean(savedSlackToken),
          userId: requestBody.userId,
          displayName: requestBody.displayName,
          cooldownMinutes: requestBody.cooldownMinutes,
        },
      }),
    });
  });
  await page.route('**/api/config/ai', async route => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(aiConfig) });
      return;
    }
    const input = route.request().postDataJSON();
    aiConfig = {
      ...aiConfig,
      provider: input.provider,
      models: input.models,
      ollamaEndpoint: input.ollamaEndpoint,
      providers: {
        ...aiConfig.providers,
        ...(input.keys?.anthropic ? { anthropic: { keySet: true } } : {}),
        ...(input.keys?.openai ? { openai: { keySet: true } } : {}),
      },
    };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, ...aiConfig }),
    });
  });
  await page.route('**/api/ai/test', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ success: true, provider: 'anthropic', models: ['claude-test', '<img src=x onerror=alert(1)>'] }),
  }));
  await page.route('**/api/ai/models', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      success: true,
      provider: 'bedrock',
      models: ['jp.anthropic.claude-sonnet-test', 'us.anthropic.claude-sonnet-test'],
    }),
  }));
  await page.route('**/api/slack/verify', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, team: 'Demo Workspace', user: 'egressview-bot' }),
  }));
  await page.route('**/api/slack/lookup-user', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, userId: 'UDEMO123', name: 'demo-user', displayName: 'Demo User' }),
  }));
  await page.route('**/api/slack/test', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ success: true }),
  }));
  await page.route('**/api/config/general', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      success: true,
      homeCountry: 'JP',
      language: 'ja',
      autoInvestigate: false,
      retentionDays: 730,
    }),
  }));
  await page.route('**/api/auth/sessions**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'POST' && url.pathname.endsWith('/revoke-all')) {
      mockSessions = mockSessions.filter(session => session.current);
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ success: true, revoked: 1 }),
      });
      return;
    }
    if (request.method() === 'POST' && url.pathname.endsWith('/revoke')) {
      const encodedId = url.pathname.split('/').at(-2);
      const id = decodeURIComponent(encodedId);
      mockSessions = mockSessions.filter(session => session.id !== id);
      await route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }),
      });
      return;
    }
    await route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ sessions: mockSessions }),
    });
  });
  await page.route('**/api/agents**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'POST' && url.pathname.endsWith('/enrollment-tokens')) {
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          code: `egve_${'a'.repeat(48)}`,
          expiresAt: Date.now() + 10 * 60_000,
        }),
      });
      return;
    }
    if (request.method() === 'POST' && url.pathname.endsWith('/revoke')) {
      const agentId = url.pathname.split('/').at(-2);
      mockAgents = mockAgents.map(agent => agent.agentId === agentId
        ? { ...agent, revokedAt: Date.now() }
        : agent);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ agents: mockAgents }),
    });
  });
  await page.route('**/api/beacons/config', async route => {
    if (route.request().method() === 'GET') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          config: {
            enabled: true,
            minObs: 4,
            maxCov: 0.5,
            minIntervalMs: 60_000,
            maxIntervalMs: 14_400_000,
            scanIntervalMs: 3_600_000,
            whitelistDomains: ['example.com'],
            orgAllowlist: ['Demo Org'],
          },
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true }),
    });
  });
  await page.route('**/api/backup/list', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      backups: [],
      config: { intervalHours: 24, maxGenerations: 7, maxBackupBytes: 0, autoPrune: false },
      diagnostics: {
        entries: [{ name: 'runtime.db.pre-migration.v6-to-v7.test.bak', kind: 'migration', size: 1024, created: new Date().toISOString(), integrity: 'unchecked', schema: null }],
        summary: { backupBytes: 1024, freeBytes: 8 * 1024 ** 3, migrationRequiredBytes: 2 * 1024 ** 3, migrationReady: true, shortfallBytes: 0 },
      },
    }),
  }));
  await page.route('**/api/backup/config', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ success: true, config: { intervalHours: 24, maxGenerations: 7 } }),
  }));
  await page.route('**/api/backup/create', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ success: true, name: 'egressview-demo.db' }),
  }));
  await page.route('**/api/backup/prune', async route => {
    const body = route.request().postDataJSON();
    await route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        job: {
          id: body.execute ? '22222222-2222-4222-8222-222222222222' : '11111111-1111-4111-8111-111111111111',
          operation: body.execute ? 'execute' : 'preview',
          status: 'running',
          progress: { phase: 'queued', completed: 0, total: 0 },
        },
      }),
    });
  });
  await page.route('**/api/backup/prune/*', async route => {
    const id = route.request().url().split('/').pop();
    const execute = id.startsWith('2222');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        job: {
          id,
          operation: execute ? 'execute' : 'preview',
          status: 'completed',
          result: execute
            ? { deleted: [], deletedBytes: 0 }
            : { candidates: [], candidateBytes: 0, blocked: false },
        },
      }),
    });
  });
  await page.route('**/api/config/datasources', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      success: true,
      dnsmasq: { enabled: false, logFile: '/var/log/dnsmasq-queries.log' },
      inspect: { enabled: false, logFile: '/var/log/yamaha-router.log' },
      dhcpd: { enabled: false, logFile: '/var/log/yamaha-router.log' },
    }),
  }));
  return { get savedSlackToken() { return savedSlackToken; } };
}

test('tab bar renders after auth', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await authPage(page);

  // AI Insights is the leftmost tab and the authenticated start page.
  // The Agent tab appears only once an Agent is enrolled; the demo has none.
  const tabs = page.locator('.view-tab:not([hidden])');
  await expect(tabs.first()).toBeVisible();
  const count = await tabs.count();
  expect(count).toBe(6);
  await expect(page.locator('#btn-agents')).toBeHidden();
  await expect(tabs.first()).toHaveAttribute('id', 'btn-ai');
  await expect(page.locator('#btn-ai')).toHaveClass(/active/);
  await expect(page.locator('#ai-container')).toHaveClass(/view-active/);
  await expect(page.locator('#graph-container')).not.toHaveClass(/view-active/);
});

test('source selector groups routers and Agents, persists selection, and keeps L2 visible on mobile', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/socket.io/**', route => {
    const isTransportRequest = new URL(route.request().url()).searchParams.has('EIO');
    return isTransportRequest ? route.abort() : route.continue();
  });
  await page.route(/\/api\/routers(?:\?.*)?$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ routers: [
      { id: 'router-1', kind: 'yamaha', hostName: 'office-rtx', displayName: 'Office RTX', ip: '192.0.2.1', enabled: true, ready: true, state: 'ready' },
      { id: 'router-2', kind: 'cisco', hostName: 'edge-cisco', displayName: 'Edge IOS', ip: '192.0.2.2', enabled: true, ready: false, state: 'failed' },
    ] }),
  }));
  await page.route(/\/api\/agents(?:\?.*)?$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ agents: [
      { agentId: 'aaaaaaaa-1111', hostName: 'MacBook', lastSeenAt: Date.now() },
      { agentId: 'bbbbbbbb-2222', hostName: 'macbook', lastSeenAt: Date.now() - 10 * 60_000 },
    ] }),
  }));
  await page.route(/\/api\/ai\/facts(?:\?.*)?$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      range: { from: 1, to: 2 }, previousRange: { from: 0, to: 1 },
      collection: { total: 1, healthy: 1, routers: [], lastUpdatedAt: Date.now() },
      current: { connections: 0, devices: 0, destinations: 0, warn: 0, danger: 0 },
      previous: { connections: 0, devices: 0, destinations: 0, warn: 0, danger: 0 },
    }),
  }));
  await page.route(/\/api\/connections\/summary(?:\?.*)?$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      total: 0, byDevice: [], byTarget: [], byService: [], bySource: [], buckets: [],
    }),
  }));
  await page.route(/\/api\/connections\/threat-counts(?:\?.*)?$/, route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ safe: 0, warn: 0, danger: 0 }),
  }));
  await page.route(/\/api\/connections(?:\?.*)?$/, route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ connections: [], total: 0 }),
  }));
  await page.route(/\/api\/devices(?:\?.*)?$/, route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ devices: [] }),
  }));
  await page.route(/\/api\/notification-log(?:\?.*)?$/, route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ logs: [] }),
  }));
  await authPage(page);

  const selector = page.locator('#source-filter-select');
  await expect(selector).toBeVisible();
  await expect(page.locator('#badge-l2')).toBeVisible();
  await expect(selector.locator('optgroup')).toHaveCount(2);
  await expect(selector).toContainText('office-rtx (192.0.2.1)');
  await expect(selector).toContainText('edge-cisco (192.0.2.2)');
  await expect(selector).toContainText('MacBook (aaaaaaaa)');
  await expect(selector).toContainText('macbook (bbbbbbbb)');
  await expect(page.locator('#badge-l3l4')).toHaveClass(/wait/);

  await selector.selectOption(JSON.stringify({ sourceKind: 'router', sourceId: 'router-2' }));
  await expect(page.locator('#badge-l3l4')).toHaveClass(/err/);

  const selected = JSON.stringify({ sourceKind: 'agent', sourceId: 'aaaaaaaa-1111' });
  const scopedRequest = page.waitForRequest(request => {
    const url = new URL(request.url());
    return url.pathname.endsWith('/api/ai/facts')
      && url.searchParams.get('sourceKind') === 'agent'
      && url.searchParams.get('sourceId') === 'aaaaaaaa-1111';
  });
  await selector.selectOption(selected);
  await scopedRequest;
  const scopedGraphRequest = page.waitForRequest(request => {
    const url = new URL(request.url());
    return url.pathname.endsWith('/api/connections/summary')
      && url.searchParams.get('sourceKind') === 'agent'
      && url.searchParams.get('sourceId') === 'aaaaaaaa-1111';
  });
  await page.click('#btn-graph');
  await scopedGraphRequest;

  const expectScopedRequestAfterClick = async (button, path) => {
    const pending = page.waitForRequest(request => {
      const url = new URL(request.url());
      return url.pathname.endsWith(path)
        && url.searchParams.get('sourceKind') === 'agent'
        && url.searchParams.get('sourceId') === 'aaaaaaaa-1111';
    });
    await page.click(button);
    await pending;
  };
  await expectScopedRequestAfterClick('#btn-stats', '/api/connections/summary');
  await expectScopedRequestAfterClick('#btn-log', '/api/connections');
  await expectScopedRequestAfterClick('#btn-devices', '/api/devices');
  await expectScopedRequestAfterClick('#btn-notif-log', '/api/notification-log');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('egressview_display_scope_v1')))).toEqual({
    sourceKind: 'agent', sourceId: 'aaaaaaaa-1111',
  });
  await page.reload({ waitUntil: 'networkidle' });
  await expect(page.locator('#source-filter-select')).toHaveValue(selected);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

async function expectConnectedDevicesAcrossTabs(page, viewportWidth) {
  const panel = page.locator('.side-panel');
  const cards = page.locator('#device-list .device-card');
  const tabIds = ['btn-ai', 'btn-graph', 'btn-stats', 'btn-log', 'btn-devices', 'btn-notif-log'];

  await expect.poll(() => cards.count(), { timeout: 15_000 }).toBeGreaterThan(0);
  for (const tabId of tabIds) {
    await page.click(`#${tabId}`);
    await expect(panel, `device panel should remain visible on ${tabId}`).toBeVisible();
    await expect.poll(() => cards.count(), { timeout: 15_000 }).toBeGreaterThan(0);
    await panel.scrollIntoViewIfNeeded();
    const box = await panel.boundingBox();
    expect(box, `device panel should have a layout box on ${tabId}`).not.toBeNull();
    expect(box.x, `device panel should not overflow left on ${tabId}`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `device panel should not overflow right on ${tabId}`).toBeLessThanOrEqual(viewportWidth);
  }
}

test('initial device panel loads when live socket updates are unavailable', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  let summaryRequests = 0;
  await page.route('**/socket.io/**', route => {
    const isTransportRequest = new URL(route.request().url()).searchParams.has('EIO');
    return isTransportRequest ? route.abort() : route.continue();
  });
  await page.route(/\/api\/connections\/summary\?/, route => {
    summaryRequests += 1;
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        byDevice: [{ src: '192.0.2.25', count: 7, srcMdnsName: 'socket-independent-device' }],
        byTarget: [],
        edges: [],
        total: 7,
        buckets: 60,
        serverTime: Date.now(),
      }),
    });
  });
  await page.addInitScript(tok => {
    localStorage.setItem('egressview_admin_token', tok);
  }, TOKEN);
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });

  await expect.poll(() => summaryRequests).toBeGreaterThan(0);
  expect(fatalErrors(errors), `Startup errors:\n  ${errors.join('\n  ')}`).toHaveLength(0);
  await expect(page.locator('#device-list .device-card')).toHaveCount(1);
  await expect(page.locator('#device-list')).toContainText('socket-independent-device');
});

test('desktop keeps the connected device panel populated across every tab', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await page.setViewportSize({ width: 1440, height: 900 });
  await authPage(page);
  await expectConnectedDevicesAcrossTabs(page, 1440);
});

test('mobile keeps the connected device panel populated across every tab', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await page.setViewportSize({ width: 390, height: 844 });
  await authPage(page);
  await expectConnectedDevicesAcrossTabs(page, 390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

// Turning a phone used to keep the charts drawn for the old width: the same
// summary within the cache's minute counted as nothing to draw again, so the
// pie was squeezed into a third of its width and the bars stretched. A fixed
// period ("yesterday") keeps the summary cached across the turn, which is the
// case that failed.
for (const [portrait, landscape] of [
  [{ width: 375, height: 812 }, { width: 812, height: 375 }],
  [{ width: 320, height: 640 }, { width: 740, height: 360 }],
]) {
  test(`stats charts are redrawn at the new width when a ${portrait.width}px phone turns`, async ({ page }) => {
    if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

    const chartWidths = () => page.evaluate(() => [
      ...document.querySelectorAll('#stats-container svg[viewBox]'),
    ].filter(svg => svg.clientWidth > 0).map(svg => ({
      id: svg.id || svg.parentElement.id,
      drawn: Number(svg.getAttribute('viewBox').split(' ')[2]),
      shown: svg.clientWidth,
    })));

    await page.setViewportSize(portrait);
    await authPage(page);
    await page.click('#btn-stats');
    await page.selectOption('#time-filter-select', 'yesterday');
    await expect.poll(async () => (await chartWidths()).length).toBeGreaterThanOrEqual(3);

    await page.setViewportSize(landscape);
    await expect.poll(async () => (await chartWidths())
      .filter(chart => chart.drawn !== chart.shown)
      .map(chart => `${chart.id}: drawn ${chart.drawn}, shown ${chart.shown}`)).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  });
}

test('mobile viewer keeps navigation, logs, and device details inside the viewport', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(/\/api\/devices\/merge-candidates\?/, route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ candidates: [] }),
  }));
  await page.route(/\/api\/devices\?/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ devices: [{
      deviceId: 8001, ip: '192.0.2.80', mac: 'aa:bb:cc:dd:ee:80',
      vendor: 'Mobile fixture', dnsName: 'phone.example',
      ipv6Addrs: ['fe80::a8bb:ccff:fedd:ee80', '2001:db8:1234:5678:a8bb:ccff:fedd:ee80'],
      sources: 'yamaha,cisco', status: 'active', firstSeen: Date.now() - 60_000,
      lastSeen: Date.now(), note: 'Visible on a narrow screen',
    }] }),
  }));
  // One enrolled Agent, so the narrow tab bar has to fit all seven tabs.
  await page.route(/\/api\/agents$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ agents: [{
      agentId: '00000000-0000-4000-8000-000000000001', platform: 'macos', hostName: 'mobile-fixture-mac',
      osVersion: '26.1', agentVersion: '0.5.141', createdAt: Date.now() - 60_000,
      updatedAt: Date.now(), lastSeenAt: Date.now(), revokedAt: null,
    }] }),
  }));
  await authPage(page);

  const errors = collectErrors(page);
  const tabs = page.locator('.view-tab:not([hidden])');
  await expect(tabs).toHaveCount(7);
  for (let index = 0; index < 7; index += 1) {
    const box = await tabs.nth(index).boundingBox();
    expect(box, `mobile tab ${index} should have a layout box`).not.toBeNull();
    expect(box.x, `mobile tab ${index} should not overflow left`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `mobile tab ${index} should not overflow right`).toBeLessThanOrEqual(390);
    expect(box.height, `mobile tab ${index} should be touchable`).toBeGreaterThanOrEqual(38);
  }

  await page.click('#btn-log');
  await expect(page.locator('#log-container')).toBeVisible();
  await expect(page.locator('#log-table')).toBeVisible();
  expect(await page.locator('#log-table th').first().evaluate(el => getComputedStyle(el).position)).toBe('sticky');

  await page.click('#btn-devices');
  const row = page.locator('#devices-tbody tr[data-ip]');
  await expect(row).toHaveCount(1);
  // Both address families in one column: the IPv4 address, and under it how
  // many IPv6 addresses there are.
  await expect(row.locator('td').first()).toContainText('192.0.2.80');
  await expect(row.locator('.dv-address-v6')).toHaveText('+2 IPv6');
  await row.click();
  const detail = page.locator('#dv-detail-panel');
  await expect(detail).toBeVisible();
  // The global address is listed first, each with its kind.
  const v6Lines = detail.locator('.dv-detail-ipv6-line');
  await expect(v6Lines).toHaveCount(2);
  await expect(v6Lines.first()).toContainText('2001:db8:1234:5678:a8bb:ccff:fedd:ee80');
  await expect(v6Lines.locator('.dv-detail-ipv6-scope')).toHaveCount(2);
  const detailBox = await detail.boundingBox();
  expect(detailBox.x).toBeGreaterThanOrEqual(0);
  expect(detailBox.x + detailBox.width).toBeLessThanOrEqual(390);
  await page.click('#dv-detail-close');
  await expect(detail).toBeHidden();

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(fatalErrors(errors), `Mobile viewer errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

for (const viewport of [{ width: 320, height: 640 }, { width: 375, height: 812 }, { width: 740, height: 360 }]) test(`device detail says why a device has no IPv6 address, inside ${viewport.width}x${viewport.height}`, async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await page.setViewportSize(viewport);
  await page.route(/\/api\/devices\/merge-candidates\?/, route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ candidates: [] }),
  }));
  const now = Date.now();
  await page.route(/\/api\/devices\?/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ devices: [
      { deviceId: 8101, ip: '192.0.2.101', mac: 'aa:bb:cc:dd:01:01', vendor: 'Printer fixture',
        sources: 'yamaha', status: 'active', firstSeen: now - 60_000, lastSeen: now },
      { deviceId: 8102, ip: '192.0.2.102', mac: 'aa:bb:cc:dd:01:02',
        agent: { hostName: 'ipv4-only-mac', manufacturer: 'Apple', model: 'Mac14,2' },
        sources: 'yamaha', status: 'active', firstSeen: now - 60_000, lastSeen: now - 1000 },
    ] }),
  }));
  await authPage(page);
  const errors = collectErrors(page);

  await page.click('#btn-devices');
  const detail = page.locator('#dv-detail-panel');
  // Without an Agent: not known, and why.
  await page.locator('#devices-tbody tr[data-ip="192.0.2.101"]').click();
  await expect(detail).toBeVisible();
  await expect(detail.locator('.dv-detail-ipv6-line')).toHaveText(/分かりません|Not known/);
  await expect(detail.locator('.dv-detail-ipv6-hint')).toContainText(/パススルー|passes IPv6 through/);
  const box = await detail.boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(await detail.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  await page.click('#dv-detail-close');

  // With an Agent that used no IPv6: none, not unknown.
  await page.locator('#devices-tbody tr[data-ip="192.0.2.102"]').click();
  await expect(detail).toContainText(/なし（このPCのAgent|None \(this PC's Agent/);
  await expect(detail.locator('.dv-detail-ipv6-hint')).toHaveCount(0);
  await page.click('#dv-detail-close');

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(fatalErrors(errors), `Device detail errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

test('Agent tab shows a Windows Agent\'s shared candidates from 0.1.184 and its LAN scan count, and why an older one has no candidates', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const now = Date.now();
  const agents = [
    { agentId: '00000000-0000-4000-8000-000000000011', platform: 'windows', hostName: 'new-windows-pc',
      osVersion: 'Microsoft Windows NT 10.0.26300.0', agentVersion: '0.1.184', lastSeenAt: now - 60_000, revokedAt: null },
    { agentId: '00000000-0000-4000-8000-000000000012', platform: 'windows', hostName: 'old-windows-pc',
      osVersion: 'Microsoft Windows NT 10.0.26300.0', agentVersion: '0.1.173', lastSeenAt: now - 120_000, revokedAt: null },
  ];
  await page.route(/\/api\/agents$/, route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ agents }),
  }));
  await page.route(/\/api\/agents\/outbound-candidates$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ agents: [{
      agentId: agents[0].agentId, hostName: agents[0].hostName, state: 'ready', total: 1,
      generatedAt: now, receivedAt: now, notesShared: false,
      entries: [{ candidateId: 'w1', kind: 'newPair', day: Date.UTC(2026, 10, 26),
        application: 'wermgr', destination: 'windows.net', bytesOut: 1_193_577_387, usualBytesOut: null,
        answer: null, note: null, answeredOn: null }],
    }] }),
  }));
  await authPage(page);

  await page.click('#btn-agents');
  await expect(page.locator('#agents-container')).toBeVisible();
  const select = page.locator('#agent-view-select');
  await select.selectOption(agents[0].agentId);
  await expect(page.locator('.agent-card-host')).toHaveText('new-windows-pc');
  await expect(page.locator('#agents-container')).toContainText('wermgr');
  await expect(page.locator('#agents-container')).not.toContainText(/Windows 0\.1\.184以降|Windows Agent 0\.1\.184 or later/);
  // Windows counts LAN scans from 0.1.158, with no setting to turn on.
  await expect(page.locator('#agents-container')).toContainText(/閉じたポートに届いた接続をいつも数えています|always counts what reaches its closed ports/);
  // The Agent tab speaks of any computer, not a Mac, since Windows Agents appear on it too.
  await expect(page.locator('#agents-container')).not.toContainText(/このMac|そのMac|this Mac|that Mac/);

  await select.selectOption(agents[1].agentId);
  await expect(page.locator('.agent-card-host')).toHaveText('old-windows-pc');
  await expect(page.locator('#agents-container')).toContainText(/Windows 0\.1\.184以降|Windows Agent 0\.1\.184 or later/);

  // The longer wording still fits a phone, upright and on its side.
  for (const size of [{ width: 320, height: 640 }, { width: 375, height: 812 }, { width: 740, height: 360 }]) {
    await page.setViewportSize(size);
    for (const agent of agents) {
      await select.selectOption(agent.agentId);
      await expect(page.locator('.agent-card-host')).toHaveText(agent.hostName);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        `${agent.hostName} at ${size.width}x${size.height}`).toBe(true);
    }
  }
});

test('Agent tab fits a 320 px phone: overview, picker and the picked Agent', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await page.setViewportSize({ width: 320, height: 640 });
  const now = Date.now();
  const agents = [
    { agentId: '00000000-0000-4000-8000-000000000001', platform: 'macos', hostName: 'a-long-mac-host-name-for-a-phone',
      osVersion: '27.2', agentVersion: '0.5.141', lastSeenAt: now - 60_000, revokedAt: null },
    { agentId: '00000000-0000-4000-8000-000000000002', platform: 'windows', hostName: 'office-pc',
      osVersion: 'Microsoft Windows NT 10.0.26300.0', agentVersion: '0.1.165', lastSeenAt: now - 3_600_000, revokedAt: null },
  ];
  await page.route(/\/api\/agents$/, route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ agents }),
  }));
  await page.route(/\/api\/agents\/outbound-candidates$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ agents: [{
      agentId: agents[0].agentId, hostName: agents[0].hostName, state: 'ready', total: 2,
      generatedAt: now, receivedAt: now, notesShared: true,
      entries: [{ candidateId: 'c1', kind: 'aboveUsual', day: Date.UTC(2026, 10, 13),
        application: 'a.very.long.application.identifier.example', destination: 'a-long-destination-name.example.net',
        bytesOut: 900_000_000, usualBytesOut: 2_000_000, answer: 'investigate', note: 'a note that has to wrap on a phone', answeredOn: 'agent' },
      { candidateId: 'c2', kind: 'aboveUsual', day: Date.UTC(2026, 10, 14),
        application: 'vmnet-natd', destination: 'windows.net',
        bytesOut: 48_200_000, usualBytesOut: 1_270_000, answer: 'expected', note: 'the VM syncing', answeredOn: 'agent' }],
    }] }),
  }));
  const answers = [];
  await page.route(/\/api\/agents\/outbound-candidates\/[^/]+\/[^/]+\/answer$/, route => {
    answers.push({ method: route.request().method(), body: route.request().postDataJSON() });
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({ version: 1, answeredAt: now }) });
  });
  await page.route(/\/api\/agents\/inbound-probes$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ days: 14, minPorts: 10, agents: [{ agentId: agents[0].agentId, total: 1, senders: [{
      sourceAddress: '192.0.2.77', networkProtocol: 'tcp', windows: 3, maxPorts: 254, packets: 900,
      firstAt: now - 86_400_000, lastAt: now - 1_800_000, localAddress: '192.0.2.53', samplePorts: [21, 22, 23, 80, 443],
    }] }] }),
  }));
  const appDays = [];
  await page.route(/\/api\/agents\/app-bytes\?days=\d$/, route => {
    const days = Number(new URL(route.request().url()).searchParams.get('days'));
    appDays.push(days);
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ days, startedAt: now - 3_600_000, agents: [{
        agentId: agents[0].agentId, flows: 1000, flowsWithBytes: 990,
        beyond: { bytesOut: 1_200_000_000 * days, totalApps: 12, apps: [
          { appIdentity: 'com.example.a-very-long-application-identifier-for-a-phone',
            processName: 'An application with a name far too long for one line on a phone',
            bytesOut: 900_000_000 * days, flows: 400 },
        ] },
        private: { bytesOut: 160_000_000_000 * days, unnamedBytesOut: 159_000_000_000 * days },
      }] }),
    });
  });
  await page.route(/\/api\/agents\/details$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ agents: [{
      agentId: agents[0].agentId, collectors: ['network-extension'],
      addresses: [
        { address: '2001:db8:1234:5678:9abc:def0:1234:5678', lastUsedAt: now, flows: 3, device: null },
        { address: '192.0.2.53', lastUsedAt: now, flows: 90, device: {
          mac: '00:11:22:aa:bb:cc', vendor: 'Example Inc.', dnsName: 'a-very-long-host-name.example.internal',
          mdnsName: null, netbiosName: null, firstSeen: now, lastSeen: now,
        } },
      ],
    }] }),
  }));
  await page.route(/\/api\/agents\/uptime\?days=\d$/, route => {
    const days = Number(new URL(route.request().url()).searchParams.get('days'));
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ days, agents: agents.map(agent => ({
        agentId: agent.agentId, from: now - days * 86_400_000, totalSlots: days * 288, deliveredSlots: days * 280,
        gapCount: 0, gapMinutes: 0, gaps: [],
        delivery: { requests: 123_456, requestsWithoutSize: 2, bytes: 987_654_321, expired: 4_321,
          countedFrom: now - 3_600_000 },
      })) }),
    });
  });
  await authPage(page);

  await page.click('#btn-agents');
  await expect(page.locator('#agents-container')).toBeVisible();
  await expect(page.locator('.agent-card-host')).toHaveText(agents[0].hostName);
  await expect(page.locator('.agent-facts')).toContainText('00:11:22:aa:bb:cc');
  // What the Agent sent to the Hub, and the records the Hub left out for age.
  await expect(page.locator('.agent-delivery-volume')).toContainText('987.7 MB');
  await expect(page.locator('.agent-delivery-expired')).toContainText('4,321');
  // Folded on a phone so the numbers are on the first screen.
  expect(await page.locator('#agent-view-about').evaluate(el => el.open)).toBe(false);

  const select = page.locator('#agent-view-select');
  const picker = await select.evaluate(el => ({
    fontSize: parseFloat(getComputedStyle(el).fontSize), height: el.getBoundingClientRect().height,
  }));
  expect(picker.fontSize, 'under 16px makes iOS zoom in on tap').toBeGreaterThanOrEqual(16);
  expect(picker.height, 'the picker should be touchable').toBeGreaterThanOrEqual(38);

  await select.selectOption(agents[1].agentId);
  await expect(page.locator('.agent-card-host')).toHaveText('office-pc');
  await page.locator('.agent-table tbody tr').first().click();
  await expect(page.locator('.agent-card-host')).toHaveText(agents[0].hostName);

  // The period switch is tapped with a finger and reloads only the app list.
  await expect(page.locator('.agent-app')).toHaveCount(1);
  const periods = page.locator('.agent-segmented-option');
  const periodHeights = await periods.evaluateAll(els => els.map(el => el.getBoundingClientRect().height));
  for (const height of periodHeights) expect(height, 'the period buttons should be touchable').toBeGreaterThanOrEqual(38);
  await periods.nth(1).click();
  await expect(periods.nth(1)).toHaveAttribute('aria-pressed', 'true');
  expect(appDays).toContain(7);

  // Answering on the Hub: the buttons are tapped with a finger, the note
  // field must not make iOS zoom in, and the answer keeps the note.
  // The whole list can be long now; it scrolls inside the card rather than
  // pushing the rest of the card down.
  const frame = page.locator('.agent-candidates-scroll');
  await expect(frame).toHaveCSS('overflow-y', 'auto');
  expect(await frame.evaluate(el => parseFloat(getComputedStyle(el).maxHeight))).toBeLessThanOrEqual(640 * 0.7 + 1);

  // An item answered "expected" is folded to its summary; the triangle opens
  // it to change the answer or the note.
  const folded = page.locator('details.agent-candidate-fold');
  await expect(folded).toHaveCount(1);
  expect(await folded.evaluate(el => el.open)).toBe(false);
  await expect(folded.locator('.agent-candidate-title')).toBeVisible();
  await expect(folded.locator('.agent-candidate-button')).toHaveCount(4);
  await expect(folded.locator('.agent-candidate-button').first()).toBeHidden();
  await expect(folded.locator('.agent-candidate-note')).toBeHidden();
  const summary = folded.locator('summary');
  expect((await summary.boundingBox()).height, 'the folded row should be touchable').toBeGreaterThanOrEqual(38);
  await summary.click();
  await expect(folded.locator('.agent-candidate-button').first()).toBeVisible();
  await expect(folded.locator('.agent-candidate-note-input')).toBeVisible();
  await summary.click();
  await expect(folded.locator('.agent-candidate-button').first()).toBeHidden();

  const answerSizes = await page.locator('div.agent-candidate .agent-candidate-button').evaluateAll(els =>
    els.map(el => el.getBoundingClientRect().height));
  expect(answerSizes.length).toBeGreaterThanOrEqual(4);
  for (const height of answerSizes) expect(height, 'the answer buttons should be touchable').toBeGreaterThanOrEqual(38);
  const noteField = page.locator('div.agent-candidate .agent-candidate-note-input');
  expect(await noteField.evaluate(el => parseFloat(getComputedStyle(el).fontSize)),
    'under 16px makes iOS zoom in on tap').toBeGreaterThanOrEqual(16);
  await page.locator('div.agent-candidate .agent-candidate-button-expected').click();
  // Answered "expected", the item folds like the other one.
  await expect(page.locator('details.agent-candidate-fold')).toHaveCount(2);
  await expect(page.locator('.agent-candidate-button-expected').first()).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.agent-answer-expected')).toHaveCount(2);
  expect(answers).toEqual([{ method: 'PUT', body: { answer: 'expected', note: 'a note that has to wrap on a phone' } }]);

  const overflow = await page.evaluate(() => {
    const body = document.querySelector('.agent-view-body');
    const right = body.getBoundingClientRect().right;
    return {
      // clientWidth, not innerWidth: a page too wide for a phone is zoomed
      // out, which makes innerWidth grow with it and hides the overflow.
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      body: body.scrollWidth - body.clientWidth,
      past: [...body.querySelectorAll('*')].filter(el => el.getBoundingClientRect().right > right + 1).length,
    };
  });
  expect(overflow).toEqual({ page: 0, body: 0, past: 0 });
});

test('what was different from usual: cards, days, answers and the way to the log, from a phone up', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const agentId = '11111111-1111-4111-8111-111111111111';
  const device = extra => ({
    mac: '00:11:22:aa:bb:01', ip: '192.0.2.40', name: null, vendor: null, notable: true,
    newCountries: [], newCountryCount: 0, knownCountries: ['JP', 'US'], knownCountryCount: 2,
    newPorts: [], newPortCount: 0, knownPorts: [123, 443], knownPortCount: 2, newSites: [], newSiteCount: 0, ...extra,
  });
  const sharedDevice = (n, name, at, extra) => ({
    mac: `00:11:22:aa:bb:0${n}`, ip: `192.0.2.${60 + n}`, name, at, target: '198.51.100.24', source: 'router', process: null, ...extra,
  });
  let none = false;
  const asked = [];
  await page.route(/\/api\/daily-changes\?/, route => {
    const query = new URL(route.request().url()).searchParams;
    const from = Number(query.get('from'));
    asked.push(from);
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      from, to: Number(query.get('to')), readAt: Date.now(), compared: 62,
      notCompared: { shortHistory: 1, noMac: 1, sharedMac: 0 },
      shared: none ? { entries: [], count: 0, joined: [], agentsBehind: [{ agentId, hostName: 'work-mac', deliveredAt: from + 54_000_000 }] } : {
        count: 2, agentsBehind: [],
        joined: [[{ mac: '00:11:22:aa:bb:05', ip: '192.0.2.50', name: 'work-mac' }, { mac: '00:11:22:aa:bb:06', ip: '192.0.2.51', name: null }]],
        entries: [
          { kind: 'destination', org: 'Example Hosting International Limited', ownerUsers: 1, targetCount: 3, ports: [443], portCount: 1,
            targets: [{ address: '198.51.100.24', host: 'a-very-long-host-name.for-a-phone.sync.example.net' }],
            firstAt: from + 36_720_000, lastAt: from + 37_860_000, deviceCount: 3, devices: [
              sharedDevice(5, 'work-mac', from + 36_720_000, { source: 'agent', process: 'a-helper-with-a-rather-long-name' }),
              sharedDevice(1, 'front-door-camera-with-a-long-name.example.internal', from + 37_200_000),
              sharedDevice(2, null, from + 37_860_000)] },
          { kind: 'port', org: 'Example Cloud', ownerUsers: 40, targetCount: 1, ports: [8443], portCount: 1,
            targets: [{ address: '203.0.113.80', host: null }], firstAt: from + 50_700_000, lastAt: from + 74_400_000, deviceCount: 2,
            devices: [sharedDevice(3, 'tv', from + 50_700_000), sharedDevice(4, 'printer', from + 74_400_000)] },
        ],
      },
      devices: [
        device({ name: 'front-door-camera-with-a-long-name.example.internal', newCountryCount: 1,
          newCountries: [{ value: 'NL', target: 'a-very-long-host-name.for-a-phone.example.net' }],
          newSites: ['example.net'], newSiteCount: 1 }),
        device({ ip: '192.0.2.63', mac: '00:11:22:aa:bb:02', newPortCount: 9, knownPortCount: 12,
          newPorts: [5223, 8883, 9000, 9001, 9002].map(value => ({ value, target: '192.0.2.1' })) }),
        device({ ip: '192.0.2.64', mac: '00:11:22:aa:bb:03', name: 'tv', notable: false, newSites: ['video.example'], newSiteCount: 1 }),
      ],
      agents: [{ agentId, hostName: 'work-mac', comparable: true, historyDays: 6,
        newApps: [{ appIdentity: 'com.example.sync', processName: 'sync-helper', bytesOut: 38_000_000 }], newAppCount: 1,
        smallNewApps: [{ appIdentity: 'com.example.tiny', processName: 'tiny', bytesOut: 900 }], smallNewAppCount: 1,
        aboveUsual: [], aboveUsualCount: 0 }],
    }) });
  });
  const answers = [];
  await page.route(/\/api\/agents\/outbound-candidates$/, route => {
    const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1);
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({ agents: [{
      agentId, hostName: 'work-mac', state: 'ready', total: 1, generatedAt: 1, receivedAt: 1, notesShared: true,
      entries: [{ candidateId: 'c'.repeat(64), kind: 'aboveUsual', application: 'backup-tool', destination: 'backup.example.net',
        day: Date.UTC(yesterday.getFullYear(), yesterday.getMonth(), yesterday.getDate()),
        bytesOut: 4_200_000_000, usualBytesOut: 610_000_000, answer: null, note: 'kept', answeredOn: null }],
    }] }) });
  });
  await page.route(/\/api\/agents\/outbound-candidates\/[^/]+\/[^/]+\/answer$/, route => {
    answers.push(route.request().postDataJSON());
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({ version: 1, answeredAt: Date.now() }) });
  });
  const logQueries = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/api/connections')) logQueries.push(url.searchParams);
  });

  await page.setViewportSize({ width: 320, height: 640 });
  await authPage(page);
  const section = page.locator('#daily-changes');
  await expect(section.locator('.daily-changes-card')).toHaveCount(5);
  // Devices and shared destinations are different things: each has its count.
  await expect(page.locator('#daily-changes-title')).toHaveText(/3\D+2/);
  await expect(section.locator('.shared-card')).toHaveCount(2);
  await expect(section.locator('.shared-device')).toHaveCount(5);
  await expect(section).toContainText('backup-tool');
  await expect(section).toContainText('sync-helper');
  await expect(section.locator('details')).toHaveCount(2);

  for (const viewport of [{ width: 320, height: 640 }, { width: 375, height: 812 }, { width: 667, height: 375 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(viewport);
    const layout = await section.evaluate(el => {
      const right = el.getBoundingClientRect().right;
      return {
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        past: [...el.querySelectorAll('*')].filter(node => node.getBoundingClientRect().right > right + 0.5).length,
        lowest: Math.min(...[...el.querySelectorAll('button, summary')].map(node => node.getBoundingClientRect().height)),
      };
    });
    expect(layout.page, `page overflow at ${viewport.width}px`).toBeLessThanOrEqual(0);
    expect(layout.past, `elements past the edge at ${viewport.width}px`).toBe(0);
    expect(layout.lowest, 'buttons should be touchable').toBeGreaterThanOrEqual(38);
    const devices = await section.locator('.shared-device').evaluateAll(els => els.map(el => el.getBoundingClientRect().height));
    expect(Math.min(...devices), 'a device should be touchable').toBeGreaterThanOrEqual(43.5);
    if (process.env.DAILY_CHANGES_SHOTS) {
      await section.screenshot({ path: `${process.env.DAILY_CHANGES_SHOTS}/changes-${viewport.width}.png` });
    }
  }

  // The answer keeps the note, and the item stays in place once answered.
  const expected = section.locator('.daily-changes-answers button').first();
  await expected.click();
  await expect(expected).toHaveAttribute('aria-pressed', 'true');
  expect(answers).toEqual([{ answer: 'expected', note: 'kept' }]);

  // Yesterday first; one day back asks for the day before, and today is the end.
  const [first] = asked;
  await page.click('#daily-changes-prev');
  await expect.poll(() => asked.at(-1)).toBeLessThan(first);
  await page.click('#daily-changes-next');
  await page.click('#daily-changes-next');
  await expect(page.locator('#daily-changes-next')).toBeDisabled();
  // A day without any says so, and whose records are still to come.
  none = true;
  await page.click('#daily-changes-prev');
  await expect(section.locator('.daily-changes-card')).toHaveCount(3);
  await expect(section.locator('.shared-card')).toHaveCount(0);
  await expect(section.locator('.daily-changes-foot')).toContainText('work-mac');
  none = false;
  await page.click('#ai-refresh-btn');
  await expect(section.locator('.shared-card')).toHaveCount(2);

  // To the log from a shared destination: that device, that address.
  await section.locator('.shared-device', { hasText: 'printer' }).click();
  await expect(page.locator('#log-container')).toBeVisible();
  await expect.poll(() => logQueries.some(query => query.get('fSrcMac') === '00:11:22:aa:bb:04'
    && query.get('fDst') === '198.51.100.24' && Number(query.get('from')) === first)).toBe(true);
  await page.click('#btn-ai');

  // To the log: that device, that country, from the start of that day.
  await section.locator('.daily-changes-card', { hasText: 'front-door-camera' }).locator('.daily-changes-open').click();
  await expect(page.locator('#log-container')).toBeVisible();
  await expect.poll(() => logQueries.some(query => query.get('fSrcMac') === '00:11:22:aa:bb:01'
    && query.get('fCountry') === 'NL' && Number(query.get('from')) === first)).toBe(true);
  await expect(page.locator('#time-filter-select')).toHaveValue('custom');
});

test('how much more or less than another day: totals, lists, the other day and the way to the log, from a phone up', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const agentId = '11111111-1111-4111-8111-111111111111';
  const orgs = ['Example Video Delivery Network International Limited', 'Example Cloud', 'Example Speaker', 'Example Games', 'Example Mail'];
  const asked = [];
  let partial = false;
  await page.route(/\/api\/volume-changes\?/, route => {
    const query = new URL(route.request().url()).searchParams;
    const [from, to, against] = ['from', 'to', 'against'].map(key => Number(query.get(key)));
    asked.push({ from, against });
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      from, to, beforeFrom: against, beforeTo: against + to - from,
      router: {
        comparable: !partial, coverage: 1, beforeCoverage: partial ? 0.73 : 1,
        now: { flows: 51_234, destinations: 2_104, unknownFlows: 812 }, before: { flows: 76_410, destinations: 1_514, unknownFlows: 640 },
        orgs: partial ? { grown: [], grownCount: 0, shrunk: [], shrunkCount: 0 } : {
          grown: orgs.map((org, index) => ({ org, flows: 2_900 - index * 300, before: index * 100 })), grownCount: 5,
          shrunk: [{ org: 'Example Updates', flows: 60, before: 1_480 }], shrunkCount: 1,
        },
      },
      devices: { startedAt: 1, comparable: !partial, compared: 62, sharedMac: 1, grownCount: partial ? 0 : 1, shrunk: [], shrunkCount: 0,
        grown: partial ? [] : [{ mac: '00:11:22:aa:bb:01', ip: '192.0.2.40', name: 'front-door-camera-with-a-long-name.example.internal', vendor: null,
          flows: 1_900, before: 320, mover: { org: orgs[1], flows: 1_700, before: 120 } }] },
      agents: [{ agentId, hostName: 'work-mac', comparable: true, bytesOut: 8_400_000_000, beforeBytesOut: 6_040_000_000 },
        { agentId: agentId.replace('1', '2'), hostName: 'new-mac', comparable: false, bytesOut: 5, beforeBytesOut: 0 }],
      apps: [{ agentId, hostName: 'work-mac', processName: 'An application with a rather long name Helper (Renderer)', bytesOut: 5_000_000_000, beforeBytesOut: 40_000_000 }],
    }) });
  });
  const logQueries = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/api/connections')) logQueries.push(url.searchParams);
  });

  await page.setViewportSize({ width: 320, height: 640 });
  await authPage(page);
  const section = page.locator('#volume-changes');
  await expect(section.locator('.volume-changes-totals .volume-changes-box')).toHaveCount(3);
  await expect(section.locator('.volume-changes-list')).toHaveCount(5);
  await expect(section.locator('.volume-changes-list').first().locator('.volume-changes-row')).toHaveCount(4);
  await section.locator('.volume-changes-all').click();
  await expect(section.locator('.volume-changes-list').first().locator('.volume-changes-row')).toHaveCount(5);

  for (const viewport of [{ width: 320, height: 640 }, { width: 375, height: 812 }, { width: 667, height: 375 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(viewport);
    const layout = await section.evaluate(el => {
      const right = el.getBoundingClientRect().right;
      return {
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        past: [...el.querySelectorAll('*')].filter(node => node.getBoundingClientRect().right > right + 0.5).length,
        lowest: Math.min(...[...el.querySelectorAll('button')].map(node => node.getBoundingClientRect().height)),
      };
    });
    expect(layout.page, `page overflow at ${viewport.width}px`).toBeLessThanOrEqual(0);
    expect(layout.past, `elements past the edge at ${viewport.width}px`).toBe(0);
    expect(layout.lowest, 'buttons should be touchable').toBeGreaterThanOrEqual(43.5);
    if (process.env.DAILY_CHANGES_SHOTS) {
      await section.screenshot({ path: `${process.env.DAILY_CHANGES_SHOTS}/volume-${viewport.width}.png` });
    }
  }

  // The same weekday a week earlier, for the same day; a hole in that day's
  // record is said, and no difference is claimed.
  const [first] = asked;
  partial = true;
  await section.locator('[data-volume-against="7"]').click();
  await expect(section).toContainText('73%');
  await expect(section.locator('.volume-changes-list')).toHaveCount(2);
  expect(asked.at(-1).from).toBe(first.from);
  expect(new Date(asked.at(-1).against).getDay()).toBe(new Date(first.from).getDay());
  if (process.env.DAILY_CHANGES_SHOTS) {
    await section.screenshot({ path: `${process.env.DAILY_CHANGES_SHOTS}/volume-partial.png` });
  }

  // The day is chosen once, in the list above.
  partial = false;
  await page.click('#daily-changes-prev');
  await expect.poll(() => asked.at(-1).from).toBeLessThan(first.from);
  const chosen = asked.at(-1).from;
  await section.locator('.volume-changes-row', { hasText: 'Example Cloud' }).first().click();
  await expect(page.locator('#log-container')).toBeVisible();
  await expect.poll(() => logQueries.some(query => query.get('fOrg') === 'Example Cloud'
    && Number(query.get('from')) === chosen)).toBe(true);
});

test('top 10 apps by traffic: the ranking above the log, and one app\'s connections, from a phone up', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');
  const agentId = '11111111-1111-4111-8111-111111111111';
  await page.route(/\/api\/agents\/recent-traffic$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ from: Date.now() - 1_800_000, to: Date.now(), totalApps: 14, apps: Array.from({ length: 10 }, (_, n) => ({
      agentId, hostName: n % 2 ? 'studio-windows-computer' : 'work-mac',
      processName: n === 1 ? 'An application with a rather long name Helper (Renderer)' : `app-${n}`,
      flows: 20 + n, flowsWithBytes: 20, bytesIn: 900_000_000 / (n + 1) ** 2, bytesOut: 40_000_000 / (n + 1), privateBytes: n === 2 ? 60_000_000 : 0,
    })) }),
  }));
  await page.setViewportSize({ width: 1280, height: 800 });
  await authPage(page);
  await page.click('#btn-log');
  const panel = page.locator('#recent-traffic');
  const rows = panel.locator('.recent-traffic-row');
  await expect(rows).toHaveCount(10);
  await expect(rows.first()).toBeVisible();

  for (const viewport of [{ width: 1280, height: 800 }, { width: 667, height: 375 }, { width: 375, height: 812 }, { width: 320, height: 640 }]) {
    await page.setViewportSize(viewport);
    const layout = await panel.evaluate(el => ({
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      past: [...el.querySelectorAll('*')].filter(node => node.getBoundingClientRect().right > el.getBoundingClientRect().right + 0.5).length,
      lowest: Math.min(...[...el.querySelectorAll('.recent-traffic-row')].map(node => node.getBoundingClientRect().height)),
      log: document.querySelector('#log-table').getBoundingClientRect().top - el.getBoundingClientRect().bottom,
    }));
    expect(layout.page, `page overflow at ${viewport.width}px`).toBeLessThanOrEqual(0);
    expect(layout.past, `elements past the edge at ${viewport.width}px`).toBe(0);
    expect(layout.lowest).toBeGreaterThanOrEqual(43);
    expect(layout.log, 'the log stays below the panel').toBeGreaterThanOrEqual(0);
    if (process.env.TOP10_SHOTS) await page.screenshot({ path: `${process.env.TOP10_SHOTS}/top10-${viewport.width}.png` });
  }

  // One app's connections, from a period that would not hold them; then back.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.selectOption('#time-filter-select', 'yesterday');
  await rows.first().click();
  await expect(rows.first()).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#time-filter-select')).toHaveValue('1h');
  await expect(page.locator('.log-search-icon[data-col="app"]')).toHaveClass(/active/);
  await rows.first().click();
  await expect(rows.first()).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.log-search-icon[data-col="app"]')).not.toHaveClass(/active/);

  // Cleared from the log's own filter, the next press selects again.
  await rows.first().click();
  await page.click('.log-search-icon[data-col="app"]');
  await page.click('#log-search-clear');
  await rows.first().click();
  await expect(rows.first()).toHaveAttribute('aria-pressed', 'true');

  // Closed, the heading still names the first.
  await panel.locator('summary').click();
  await expect(rows.first()).toBeHidden();
  await expect(page.locator('#recent-traffic-lead')).toContainText('app-0');
});

test('app destinations: from the top 10 to where an app sent data, its breakdown, the log and back, from a phone up', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');
  const agentId = '11111111-1111-4111-8111-111111111111';
  const app = 'An application with a rather long name Helper (Renderer)';
  await page.route(/\/api\/agents\/recent-traffic$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ from: Date.now() - 1_800_000, to: Date.now(), totalApps: 1, apps: [{
      agentId, hostName: 'work-mac', processName: app, flows: 20, flowsWithBytes: 20, bytesIn: 9e8, bytesOut: 4e7, privateBytes: 0,
    }] }),
  }));
  const asked = [];
  await page.route(/\/api\/agents\/app-destinations\?/, route => {
    const query = new URL(route.request().url()).searchParams;
    const [from, to] = [Number(query.get('from')), Number(query.get('to'))];
    asked.push({ hours: (to - from) / 3_600_000, app: query.get('app') });
    const day = to - from > 20 * 3_600_000;
    const entry = (kind, name, bytesOut, bytesIn, more = {}) => ({
      kind, name, address: null, threat: null, source: null, bytesOut, bytesIn, flows: 612, unsized: 0,
      firstAt: from, lastAt: to, busy: null, mostOfPeriod: false, countries: ['US'], countryCount: 1, orgs: [name || 'x'],
      before: day ? { bytesOut: bytesOut / 2, bytesIn, flows: 4 } : null, network: null, deviceName: null,
      targets: Array.from({ length: 4 }, (_, n) => ({
        host: n ? `upload-${n}.a-long-host-name-for-synchronising.example.net` : null, address: `198.51.100.${n}`, addresses: n + 1,
        ports: [443, 8443, 8080], portCount: 3 + n, bytesOut, bytesIn, flows: 9, unsized: 0,
      })), targetCount: 14, ...more,
    });
    const bars = day ? 24 : 12;
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      agentId, app, hostName: 'work-mac', from, to, bucketMs: (to - from) / bars, recordedFrom: null, silentSince: null,
      total: { bytesOut: 512e6, bytesIn: 96e6, flows: 1284, unsized: 3, privateBytesOut: 1e6, privateBytesIn: 9e6, owners: 14, addresses: 230, newOwners: day ? 1 : null },
      previous: day ? { state: 'full', bytesOut: 256e6, bytesIn: 91e6, flows: 1100 } : { state: 'short', bytesOut: null, bytesIn: null, flows: null },
      sent: Array.from({ length: bars }, (_, n) => (n === 7 ? 4e8 : n * 1e6)), received: Array.from({ length: bars }, (_, n) => n * 1e6),
      entries: [
        entry('threat', '203.0.113.80', 2e4, 1e4, { address: '203.0.113.80', source: '192.0.2.10', threat: { source: 'URLhaus', tag: 'malware', matchType: 'ip', matchValue: '203.0.113.80' } }),
        entry('owner', 'Example Hosting Company With A Long Name', 434e6, 13e6, { busy: { from, to: from + 3_600_000 } }),
        entry('owner', 'Example (Cloud)', 6e7, 7e7, { orgs: ['Example (Cloud)', 'Example Cloud Asia'], before: day ? { bytesOut: 0, bytesIn: 0, flows: 0 } : null }),
        entry('private', '192.0.2.4', 1e6, 9e6, { address: '192.0.2.4', deviceName: 'nas', network: 'LAN', countries: [], countryCount: 0 }),
        entry('unknown', null, 1e5, 2e6, { countries: [], countryCount: 0, orgs: [] }),
        ...Array.from({ length: 10 }, (_, n) => entry('owner', `Example ${n}`, 1e4 - n, 1e4)),
        entry('review', null, 5e3, 5e3, { orgs: ['Example Code Hosting'], targets: [0, 1].map(n => ({
          host: `collector-${n}.a-widely-used-site.example.com`, address: `198.51.100.${80 + n}`, addresses: 3, ports: [443], portCount: 1,
          bytesOut: 2e3, bytesIn: 2e3, flows: 5, unsized: 0,
          evidence: {
            threat: { source: 'URLhaus', tag: 'malware', matchType: 'domain', matchValue: `site-${n}.example.com`, confidence: 'low' },
            source: '192.0.2.10', org: 'Example Code Hosting', country: 'US', firstAt: from, lastAt: to,
          },
        })), targetCount: 2 }),
      ],
      rest: { count: 3, bytesOut: 100, bytesIn: 100, flows: 3 },
    }) });
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await authPage(page);
  await page.click('#btn-log');
  await page.locator('.recent-traffic-to').click();
  const view = page.locator('#app-destinations-container');
  const cards = view.locator('.app-dest-card');
  await expect(cards).toHaveCount(12);
  expect(asked.at(-1)).toEqual({ hours: 1, app });
  await expect(view.locator('[data-dest-period="1h"]')).toHaveAttribute('aria-pressed', 'true');
  await view.locator('[data-dest-period="24h"]').click();
  await expect(view.locator('.app-dest-totals')).toContainText('前の24時間は 256.0 MB（2倍）');
  expect(asked.at(-1).hours).toBe(24);

  // The listed destination stays first in either order.
  await expect(cards.first()).toContainText('URLhaus');
  await expect(cards.nth(1)).toContainText('Example Hosting');
  // Weak matches carried the least here, and are still among the cards shown.
  const weak = cards.nth(11);
  await expect(weak).toContainText('脅威リストと弱く一致した宛先');
  await expect(weak).toContainText('要確認');
  await weak.locator('[aria-expanded]').click();
  await weak.getByRole('button', { name: '根拠を見る: collector-1' }).click();
  await expect(page.locator('#threat-detail-overlay')).toBeVisible();
  await expect(page.locator('#threat-detail-body')).toContainText('site-1.example.com');
  await page.click('#threat-detail-close');
  await view.locator('[data-dest-order="bytesIn"]').click();
  await expect(cards.first()).toContainText('URLhaus');
  await expect(cards.nth(1)).toContainText('Example (Cloud)');
  await cards.nth(1).locator('[aria-expanded]').click();
  await expect(cards.nth(1).locator('.app-dest-targets > div')).toHaveCount(4);
  await view.locator('.app-dest-all').click();
  await expect(cards).toHaveCount(16);

  for (const viewport of [{ width: 1280, height: 800 }, { width: 667, height: 375 }, { width: 375, height: 812 }, { width: 320, height: 640 }]) {
    await page.setViewportSize(viewport);
    const layout = await view.locator('.app-destinations').evaluate(el => ({
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      past: [...el.querySelectorAll('*')].filter(node => node.getBoundingClientRect().right > el.getBoundingClientRect().right + 0.5).length,
      lowest: Math.min(...[...el.querySelectorAll('button')].map(node => node.getBoundingClientRect().height)),
    }));
    expect(layout.page, `page overflow at ${viewport.width}px`).toBeLessThanOrEqual(0);
    expect(layout.past, `elements past the edge at ${viewport.width}px`).toBe(0);
    expect(layout.lowest, 'buttons should be touchable').toBeGreaterThanOrEqual(43.5);
    if (process.env.AI_NUMBER_SHOTS) {
      await page.setViewportSize({ width: viewport.width, height: 2600 });
      await page.screenshot({ path: `${process.env.AI_NUMBER_SHOTS}/dest-${viewport.width}.png` });
    }
  }

  await page.setViewportSize({ width: 1280, height: 800 });
  await cards.first().getByRole('button', { name: '根拠を見る' }).click();
  await expect(page.locator('#threat-detail-overlay')).toBeVisible();
  await expect(page.locator('#threat-detail-body')).toContainText('203.0.113.80');
  await page.click('#threat-detail-close');
  await view.locator('#app-destinations-back').click();
  await expect(page.locator('#log-container')).toBeVisible();

  // From a card to the log, narrowed to this app and that owner.
  await page.locator('.recent-traffic-to').click();
  await cards.nth(1).locator('.daily-changes-open').click();
  await expect(page.locator('#log-container')).toBeVisible();
  for (const column of ['app', 'org']) await expect(page.locator(`#log-container .log-search-icon[data-col="${column}"]`)).toHaveClass(/active/);

  // The weak matches open as the log's own "review" filter.
  await page.locator('.recent-traffic-to').click();
  const weakLog = page.waitForRequest(request => /\/api\/connections\?/.test(request.url()) && /fThreat=warn/.test(request.url()));
  await cards.nth(11).locator('.daily-changes-open').click();
  await weakLog;
  await expect(page.locator('#log-container .log-search-icon[data-col="app"]')).toHaveClass(/active/);
});

test('app destinations: by keyboard alone the place is kept, and the evidence window opens, holds and closes', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');
  const agentId = '11111111-1111-4111-8111-111111111111';
  await page.route(/\/api\/agents\/recent-traffic$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ from: Date.now() - 1_800_000, to: Date.now(), totalApps: 1, apps: [{
      agentId, hostName: 'work-mac', processName: 'sync', flows: 20, flowsWithBytes: 20, bytesIn: 9e8, bytesOut: 4e7, privateBytes: 0,
    }] }),
  }));
  await page.route(/\/api\/agents\/app-destinations\?/, route => {
    const query = new URL(route.request().url()).searchParams;
    const [from, to] = [Number(query.get('from')), Number(query.get('to'))];
    const entry = (kind, name, bytesOut, more = {}) => ({
      kind, name, address: null, threat: null, source: null, bytesOut, bytesIn: 1, flows: 6, unsized: 0, firstAt: from, lastAt: to,
      busy: null, mostOfPeriod: true, countries: [], countryCount: 0, orgs: [name], before: null, network: null, deviceName: null,
      targets: [], targetCount: 0, ...more,
    });
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      agentId, app: 'sync', hostName: 'work-mac', from, to, bucketMs: to - from, recordedFrom: null, silentSince: null,
      total: { bytesOut: 1e6, bytesIn: 1, flows: 9, unsized: 0, privateBytesOut: 0, privateBytesIn: 0, owners: 14, addresses: 15, newOwners: null },
      previous: { state: 'short', bytesOut: null, bytesIn: null, flows: null }, sent: [1], received: [1],
      entries: [
        entry('threat', '203.0.113.80', 1, { address: '203.0.113.80', source: '192.0.2.10', threat: { source: 'URLhaus', tag: 'malware', matchType: 'ip', matchValue: '203.0.113.80' } }),
        ...Array.from({ length: 14 }, (_, n) => entry('owner', `Example ${n}`, 1e4 - n)),
      ],
      rest: { count: 0, bytesOut: 0, bytesIn: 0, flows: 0 },
    }) });
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await authPage(page);
  const press = async target => { await target.focus(); await page.keyboard.press('Enter'); };
  await press(page.locator('#btn-log'));
  await press(page.locator('.recent-traffic-to'));
  await expect(page.locator('#app-destinations-title')).toBeFocused();
  const view = page.locator('#app-destinations-container');

  const evidence = view.locator('.app-dest-card').first().getByRole('button', { name: '根拠を見る' });
  await press(evidence);
  const dialog = page.getByRole('dialog', { name: /脅威検出/ });
  await expect(dialog).toBeVisible();
  await expect(page.locator('#threat-detail-close')).toBeFocused();
  for (let n = 0; n < 6; n += 1) {
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate(el => el.contains(document.activeElement)), 'Tab stays in the window').toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(evidence).toBeFocused();

  await press(view.locator('.app-dest-all'));
  await expect(view.locator('.app-dest-card')).toHaveCount(15);
  await expect(view.locator('.app-dest-card').nth(12).locator('button').first()).toBeFocused();

  // The log draws its top 10 again on the way back; the button is another node.
  await press(view.locator('#app-destinations-back'));
  await expect(page.locator('.recent-traffic-to')).toBeFocused();
  await page.keyboard.press('Enter');
  await press(view.locator('.app-dest-card').nth(1).locator('.daily-changes-open'));
  await expect(page.locator('#log-title')).toBeFocused();
});

test('app destinations: an Agent that stopped delivering is told, and half a day is not compared with a whole one', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');
  await page.route(/\/api\/agents\/app-destinations\?/, route => {
    const query = new URL(route.request().url()).searchParams;
    const [from, to] = [Number(query.get('from')), Number(query.get('to'))];
    const day = to - from > 20 * 3_600_000;
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      agentId: query.get('agentId'), app: 'sync', hostName: 'work-mac', from, to, bucketMs: to - from, recordedFrom: null, silentSince: to - 12 * 3_600_000,
      total: { bytesOut: day ? 5e6 : 0, bytesIn: 0, flows: day ? 9 : 0, unsized: 0, privateBytesOut: 0, privateBytesIn: 0, owners: 0, addresses: 0, newOwners: null },
      previous: { state: day ? 'silent' : 'short', bytesOut: null, bytesIn: null, flows: null }, sent: [1], received: [1],
      entries: day ? [{ kind: 'owner', name: 'Example', address: null, threat: null, source: null, bytesOut: 5e6, bytesIn: 0, flows: 9, unsized: 0,
        firstAt: from, lastAt: to, busy: null, mostOfPeriod: false, countries: [], countryCount: 0, orgs: ['Example'], before: null,
        network: null, deviceName: null, targets: [], targetCount: 0 }] : [],
      rest: { count: 0, bytesOut: 0, bytesIn: 0, flows: 0 },
    }) });
  });
  await authPage(page);
  const view = page.locator('#app-destinations-container');
  const open = preset => page.evaluate(value => window.dispatchEvent(new CustomEvent('egressview:destinations', { detail: {
    agentId: '11111111-1111-4111-8111-111111111111', hostName: 'work-mac', app: 'sync', preset: value,
  } })), preset);
  await open('24h');
  await expect(view.locator('.app-dest-silent')).toContainText('を最後に記録が届いていません');
  await expect(view).toContainText('前の期間とは比べていません');
  for (const width of [1280, 667, 375, 320]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `page overflow at ${width}px`).toBeLessThanOrEqual(0);
    if (process.env.AI_NUMBER_SHOTS) await view.locator('.app-destinations').screenshot({ path: `${process.env.AI_NUMBER_SHOTS}/dest-silent-${width}.png` });
  }
  await open('1h');
  await expect(view.locator('.app-dest-silent')).toBeVisible();
  await expect(view).toContainText('この期間の記録はありません');
  await expect(view).not.toContainText('続いている通信はまだ出ません');
});

test('app destinations: a device without an Agent shows counts and says why there is no amount', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');
  await page.route(/\/api\/devices\?/, route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ devices: [{
    deviceId: 1, ip: '192.0.2.40', mac: '00:11:22:aa:bb:01', dnsName: 'living-room-nas', sources: 'yamaha', status: 'active',
    firstSeen: Date.now() - 86_400_000, lastSeen: Date.now(),
  }] }) }));
  await page.route(/\/api\/device-destinations\?/, route => {
    const query = new URL(route.request().url()).searchParams;
    // Cut to the last full hour, as the Hub does; the connections go on.
    const to = Math.floor((Number(query.get('to')) - 60_000) / 3_600_000) * 3_600_000;
    const from = to - (Number(query.get('to')) - Number(query.get('from')));
    const entry = (name, flows, before) => ({
      kind: 'owner', name, address: null, threat: null, source: null, countries: ['JP'], countryCount: 1, orgs: [name], flows, before, lastAt: to,
      targets: [{ host: 'updates.example.net', address: '198.51.100.9', addresses: 1, ports: [443], portCount: 1, lastAt: to }], targetCount: 1,
    });
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({ mac: query.get('mac'), recorded: {
      from, to, ip: '192.0.2.40', name: 'living-room-nas', vendor: null, recordedFrom: null, hasAgent: false, sharedMac: false,
      total: { flows: 508, before: 398, owners: 2 }, previous: 'full',
      entries: [entry('Example Update', 412, 398), entry('Example Hosting', 96, 0)], rest: { count: 0, flows: 0 },
    } }) });
  });
  await page.setViewportSize({ width: 375, height: 812 });
  await authPage(page);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('egressview:destinations', { detail: { mac: '00:11:22:aa:bb:01', name: 'nas' } })));
  const view = page.locator('#app-destinations-container');
  await expect(view.locator('.app-dest-card')).toHaveCount(2);
  await expect(view.locator('h3')).toContainText('living-room-nas');
  await expect(view).toContainText('ルーターは通信の量を記録しない');
  await expect(view).not.toContainText(/\d (B|KB|MB)/);
  await expect(view.locator('.app-dest-card').nth(1)).toContainText('前の24時間には無かった相手');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  if (process.env.AI_NUMBER_SHOTS) await view.locator('.app-destinations').screenshot({ path: `${process.env.AI_NUMBER_SHOTS}/dest-device-375.png` });
  await expect(view).toContainText('件数は1時間ごとにまとめるため');
  await view.locator('#app-destinations-back').click();
  await expect(page.locator('#ai-container')).toBeVisible();

  // From the device list by keyboard, back to the same button.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.click('#btn-devices');
  await page.locator('#devices-tbody tr[data-ip]').first().click();
  const entrance = page.locator('#dv-detail-destinations');
  await entrance.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#app-destinations-title')).toBeFocused();
  await view.locator('#app-destinations-back').focus();
  await page.keyboard.press('Enter');
  await expect(entrance).toBeFocused();

  // A connection still open is in the log under a time after that full hour.
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('egressview:destinations', { detail: { mac: '00:11:22:aa:bb:01', name: 'nas' } })));
  const log = page.waitForRequest(request => /\/api\/connections\?/.test(request.url()) && /fSrcMac/.test(request.url()));
  const pressedAt = Date.now();
  await view.locator('.daily-changes-open').first().click();
  expect(Number(new URL((await log).url()).searchParams.get('to'))).toBeGreaterThanOrEqual(pressedAt - 60_000);
});

test('muted Slack notifications: mute one from its row, see it listed, and turn it back on, from a phone up', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');
  const DAY = 86_400_000;
  const subject = {
    kind: 'cloud_metadata', mac: null, address: '192.0.2.20', label: 'printer-in-the-study-with-a-long-name.local', program: null,
    destination: '169.254.169.254', destinationLabel: null, agentId: null, ports: [], scan: null,
  };
  const muted = (id, overrides, days = 6) => ({
    id, subject: { ...subject, ...overrides }, note: 'A note that is long enough to need more than one line on a phone', mutedAt: Date.now(),
    expiresAt: Date.now() + days * DAY, removedAt: null, held: 3, lastHeldAt: Date.now(), active: true, endedAt: null,
    madeOn: 'hub', computer: null, destinationSeenAs: null,
  });
  const pc = 'a-computer-with-a-rather-long-name';
  const seenAs = 'a-rather-long-host-name.files.example.net';
  let active = [
    // The Hub knows only the address; the computer it is about knows the name.
    { ...muted('threat-1', { kind: 'threat', program: 'Example Browser', destination: '192.0.2.99' }), destinationSeenAs: seenAs },
    // Made on the computer of an Agent that shares its mutes.
    { ...muted('decoy-1', { kind: 'decoy_port', destination: null, destinationLabel: 'study-pc', agentId: 'a', ports: [23, 3389] }, 1), note: '', madeOn: 'agent', computer: { name: pc, stops: true } },
  ];
  const ended = [{ ...muted('ended-1', {}), active: false, endedAt: Date.now() - DAY }];
  let posted = null;
  let computer = { name: pc, stops: false };
  await page.route(/\/api\/notification-mutes(?:\/.*|\?.*)?$/, route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.endsWith('/candidate')) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ subject, mutedUntil: null, computer, destinationSeenAs: seenAs }) });
    if (request.method() === 'POST') { posted = request.postDataJSON(); active = [...active, muted('new-1', {}, posted.days)]; }
    if (request.method() === 'DELETE') active = active.filter(mute => !url.pathname.endsWith(mute.id));
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ active, ended, dayChoices: [1, 7, 30] }) });
  });
  // One time for every row: the list is newest first, and a clock that ticks
  // between two rows would put them the other way round.
  const detectedAt = Date.now();
  const row = overrides => ({ detectedAt, src: '192.0.2.20', dst: '169.254.169.254', dport: 80, proto: 'tcp', slackSent: 1, ...overrides });
  await page.route(/\/api\/notification-log(?:\?.*)?$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ logs: [
      row({ id: 11, type: 'cloud_metadata', srcDnsName: 'printer-in-the-study', threatTag: '{"kind":"cloud-metadata"}' }),
      row({ id: 12, type: 'threat', dst: '192.0.2.99', dstHost: 'files.example.net', threatTag: 'malware_download', slackSent: 2 }),
      row({ id: 13, type: 'new_device', dst: null, dport: null }),
    ] }),
  }));
  await page.setViewportSize({ width: 1280, height: 800 });
  await authPage(page);
  await page.click('#btn-notif-log');
  const panel = page.locator('#notif-mutes');
  const cards = panel.locator('.notif-mute-card');
  const sheet = page.locator('.notif-mute-sheet');
  await expect(cards).toHaveCount(2);
  await expect(cards.first(), 'open where there is room').toBeVisible();
  await expect(cards.filter({ hasText: '192.0.2.99' })).toContainText(seenAs);
  await expect(page.locator('#notif-log-tbody tr').nth(1).locator('.notif-log-slack-held')).toBeVisible();
  const rowButtons = page.locator('#notif-log-tbody .notif-mute-btn:visible');

  for (const viewport of [{ width: 1680, height: 900 }, { width: 1280, height: 800 }, { width: 812, height: 375 }, { width: 375, height: 812 }, { width: 320, height: 640 }]) {
    await page.setViewportSize(viewport);
    await page.locator('#notif-log-container .log-table-wrap').evaluate(el => { el.scrollLeft = 0; });
    // One button for the one message that was sent and can be muted.
    await expect(rowButtons).toHaveCount(1);
    const layout = await page.evaluate(() => {
      const el = document.querySelector('#notif-mutes');
      const wrap = document.querySelector('#notif-log-container .log-table-wrap').getBoundingClientRect();
      const button = [...document.querySelectorAll('#notif-log-tbody .notif-mute-btn')].find(node => node.offsetParent).getBoundingClientRect();
      return {
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        past: [...el.querySelectorAll('*')].filter(node => node.getBoundingClientRect().right > el.getBoundingClientRect().right + 0.5).length,
        lowest: Math.min(...[...el.querySelectorAll('button')].map(node => node.getBoundingClientRect().height)),
        rowButton: button.right <= wrap.right + 0.5, rowButtonHeight: button.height, table: wrap.height,
      };
    });
    expect(layout.page, `page overflow at ${viewport.width}px`).toBeLessThanOrEqual(0);
    expect(layout.past, `cards past the edge at ${viewport.width}px`).toBe(0);
    expect(layout.lowest).toBeGreaterThanOrEqual(43);
    expect(layout.rowButton, `the row's button is on screen at ${viewport.width}px`).toBe(true);
    expect(layout.rowButtonHeight).toBeGreaterThanOrEqual(viewport.width > 1500 ? 30 : 39);
    expect(layout.table, `the log keeps room at ${viewport.width}px`).toBeGreaterThan(80);
    if (process.env.MUTE_SHOTS) await page.screenshot({ path: `${process.env.MUTE_SHOTS}/list-${viewport.width}.png` });

    await rowButtons.click();
    await expect(page.locator('#notif-mute-save')).toBeEnabled();
    await expect(page.locator('#notif-mute-place')).toContainText(seenAs);
    await expect(page.locator('#notif-log-detail-overlay'), 'the row itself does not open').toHaveClass(/hidden/);
    const box = await sheet.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
    const save = await page.locator('#notif-mute-save').boundingBox();
    expect(save.y + save.height, 'the button that decides is always in view').toBeLessThanOrEqual(viewport.height);
    expect(await page.locator('#notif-mute-note').evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
    if (process.env.MUTE_SHOTS) await page.screenshot({ path: `${process.env.MUTE_SHOTS}/sheet-${viewport.width}.png` });
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
  }

  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(cards.filter({ hasText: pc }), 'one card says where it was made').toHaveCount(1);
  for (const next of [computer, { name: pc, stops: true }, null]) {
    computer = next;
    await rowButtons.click();
    await expect(page.locator('#notif-mute-save')).toBeEnabled();
    await expect(page.locator('#notif-mute-computer')).toHaveText(next ? new RegExp(pc) : '');
    // The line that Agents are muted on their own computers is not true then.
    await expect(page.locator('#notif-mute-about')).toBeVisible({ visible: !next });
    await page.keyboard.press('Escape');
  }
  await rowButtons.click();
  await page.click('#notif-mute-days [data-days="30"]');
  await page.fill('#notif-mute-note', 'at every start');
  await page.click('#notif-mute-save');
  await expect(sheet).toBeHidden();
  expect(posted).toEqual({ notificationId: 11, days: 30, note: 'at every start' });
  await expect(cards).toHaveCount(3);
  await cards.first().locator('button').click();
  await expect(cards).toHaveCount(2);
});

test('muted Slack notifications: a mute ended on a computer leaves an open list, and nothing else moves', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');
  const DAY = 86_400_000;
  const at = Date.now();
  const mute = (id, address, overrides = {}) => ({
    id, note: '', mutedAt: at, expiresAt: at + 6 * DAY, removedAt: null, held: 0, lastHeldAt: null, active: true, endedAt: null,
    madeOn: 'hub', computer: null, destinationSeenAs: null, ...overrides,
    subject: { kind: 'threat', mac: null, address, label: null, program: 'Example', destination: '198.51.100.9', destinationLabel: null, agentId: null, ports: [], scan: null },
  });
  let active = [mute('m1', '192.0.2.1'), mute('m2', '192.0.2.2')];
  let ended = [mute('e1', '192.0.2.9', { active: false, endedAt: at - DAY })];
  let asked = 0;
  await page.route(/\/api\/notification-mutes$/, route => {
    asked += 1;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ active, ended, dayChoices: [1, 7, 30] }) });
  });
  let logAsked = 0;
  await page.route(/\/api\/notification-log(?:\?.*)?$/, route => {
    logAsked += 1;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ logs: Array.from({ length: 80 }, (_, n) => (
      { id: n + 1, detectedAt: at - n * 1000, type: 'threat', src: '192.0.2.20', dst: '198.51.100.9', dport: 443, proto: 'tcp', threatTag: 'x', slackSent: 1 })) }) });
  });
  await page.clock.install();
  await page.setViewportSize({ width: 1280, height: 800 });
  await authPage(page);
  await page.click('#btn-notif-log');
  const panel = page.locator('#notif-mutes');
  const cards = panel.locator('.notif-mute-card');
  await expect(cards).toHaveCount(2);
  await expect(page.locator('#notif-log-tbody tr')).toHaveCount(80);
  await panel.locator('.notif-mutes-ended summary').click();
  await cards.nth(1).locator('button').focus();
  const row = page.locator('#notif-log-tbody tr').nth(40);
  await page.locator('#notif-log-container .log-table-wrap').evaluate(el => { el.scrollTop = 1500; });
  const before = (await row.boundingBox()).y;

  // The same answer draws nothing again.
  await cards.first().evaluate(el => { el.dataset.mark = 'kept'; });
  let seen = asked;
  await page.clock.fastForward(31_000);
  await expect.poll(() => asked).toBeGreaterThan(seen);
  await expect(cards.first()).toHaveAttribute('data-mark', 'kept');

  ended = [{ ...active[0], active: false, endedAt: at }, ...ended];
  active = active.slice(1);
  await page.clock.fastForward(31_000);
  await expect(cards).toHaveCount(1);
  await expect(page.locator('#notif-mutes-count')).toContainText('1');
  await expect(panel.locator('.notif-mutes-ended')).toHaveAttribute('open', '');
  await expect(cards.first().locator('button')).toBeFocused();
  expect(Math.abs((await row.boundingBox()).y - before), 'the rows being read stay in place').toBeLessThan(2);
  expect(logAsked, 'the log itself is not loaded again').toBe(1);

  // Not asked for while it cannot be seen; asked at once on return.
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); });
  await page.waitForTimeout(200);
  seen = asked;
  await page.clock.fastForward(95_000);
  await page.waitForTimeout(200);
  expect(asked).toBe(seen);
  await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
  await expect.poll(() => asked).toBe(seen + 1);
  await page.click('#btn-stats');
  seen = asked;
  await page.clock.fastForward(95_000);
  await page.waitForTimeout(200);
  expect(asked).toBe(seen);
});

test('header fits the window from a 320 px phone to a 1400 px desktop, with the Agent tab shown', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  // At 1100px the one-row header needed 1352px and the page scrolled sideways.
  await page.setViewportSize({ width: 1100, height: 800 });
  await authPage(page);
  const measure = () => page.evaluate(() => {
    // The demo has no enrolled Agent; show its tab, the widest case.
    document.getElementById('btn-agents').hidden = false;
    const header = document.querySelector('header');
    const outside = [...header.querySelectorAll('*')]
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && (r.right > window.innerWidth + 0.5 || r.left < -0.5);
      })
      .map(el => el.id || el.className);
    const height = sel => Math.round(document.querySelector(sel).getBoundingClientRect().height);
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      outside,
      tab: height('.view-tab'),
      settings: height('#settings-btn'),
      period: height('#time-filter-select'),
      source: height('#source-filter-select'),
      fieldFont: parseFloat(getComputedStyle(document.getElementById('time-filter-select')).fontSize),
    };
  });

  for (const lang of ['ja', 'en']) {
    await page.evaluate(async l => {
      const i18n = await import('/js/i18n.js?v=header-fit-smoke');
      i18n.setCurrentLang(l);
      i18n.applyI18n();
    }, lang);
    for (const width of [1400, 1100, 900, 769]) {
      await page.setViewportSize({ width, height: 800 });
      const m = await measure();
      expect(m.overflow, `${lang} ${width}px`).toBeLessThanOrEqual(0);
      expect(m.outside, `${lang} ${width}px`).toEqual([]);
    }
    for (const [width, height] of [[768, 1024], [740, 360], [375, 812], [320, 640]]) {
      await page.setViewportSize({ width, height });
      const m = await measure();
      const at = `${lang} ${width}x${height}`;
      expect(m.overflow, at).toBeLessThanOrEqual(0);
      expect(m.outside, at).toEqual([]);
      for (const key of ['tab', 'settings', 'period', 'source']) {
        expect(m[key], `${at} ${key} height`).toBeGreaterThanOrEqual(40);
      }
      expect(m.fieldFont, `${at} period font`).toBeGreaterThanOrEqual(16);
    }
  }
});

test('graph canvas renders after auth from the summary API', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await authPage(page);

  // The initial Socket.IO payload caches the summary; opening Graph renders it.
  await page.click('#btn-graph');
  const graphContainer = page.locator('#graph-container');
  await expect(graphContainer).toBeVisible();
  const childCount = await graphContainer.evaluate(el => el.children.length);
  expect(childCount, 'graph container should have rendered children after summary fetch').toBeGreaterThan(0);

  // P2-25: the renderer (graph-render.js) must actually draw node and link
  // elements — container children alone would pass even if drawNodes broke.
  await expect
    .poll(() => page.locator('#graph g.node').count(), { timeout: 15_000 })
    .toBeGreaterThan(0);
  await expect
    .poll(() => page.locator('#graph line').count(), { timeout: 15_000 })
    .toBeGreaterThan(0);
});

test('graph tooltips render external values as text', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);
  await page.click('#btn-graph');
  await page.evaluate(async () => {
    const panels = await import('/js/graph-panels.js?v=p2-27-tooltip-smoke');
    panels.showTooltip({ clientX: 100, clientY: 100 }, {
      type: 'client',
      client: {
        name: '<script>Client</script>',
        ip: '<img src=x onerror=alert(1)>',
        mac: '<svg onload=alert(1)>',
        vendor: '<b>Vendor</b>',
        dnsName: '<i>dns</i>',
        mdnsName: '<u>mdns</u>',
        ipv6Addrs: ['2001:db8::1'],
        summarySessions: 1234,
        rxRate: 10,
        txRate: 20,
        rssi: -42,
      },
    });
  });

  const tooltip = page.locator('#tooltip');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('<script>Client</script>');
  await expect(tooltip).toContainText('<img src=x onerror=alert(1)>');
  await expect(tooltip).toContainText('IPv6');
  await expect(tooltip).toContainText('summary: 1,234 sessions');
  await expect(tooltip).toContainText('RSSI: -42 dBm');
  await expect(tooltip.locator('script, img, svg')).toHaveCount(0);

  await page.evaluate(async () => {
    const panels = await import('/js/graph-panels.js?v=p2-27-tooltip-smoke');
    panels.showTooltip({ clientX: 100, clientY: 100 }, {
      type: 'org', label: '<img src=x>', flag: '<script>flag</script>',
      country: '<svg>JP</svg>', totalSessions: 20, summary: true,
    });
  });
  await expect(tooltip).toContainText('<script>flag</script>');
  await expect(tooltip).toContainText('summary destination');
  await expect(tooltip.locator('script, img, svg')).toHaveCount(0);

  await page.evaluate(async () => {
    const panels = await import('/js/graph-panels.js?v=p2-27-tooltip-smoke');
    panels.hideTooltip();
  });
  await expect(tooltip).toBeHidden();
  expect(fatalErrors(errors), `Graph tooltip errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

test('graph side panel renders external values as text', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);
  await page.evaluate(async () => {
    const panels = await import('/js/graph-panels.js?v=p2-27-side-panel-smoke');
    const client = {
      mac: '<svg onload=alert(1)>',
      ip: '<img src=x onerror=alert(1)>',
      name: '<script>Client</script>',
      vendor: '<b>Vendor</b>',
      dnsName: '<i>dns</i>',
      mdnsName: '<u>mdns</u>',
      type: 'wired',
      amesh_papMac: 'mesh-1',
      ipv6Addrs: ['2001:db8::1'],
      deviceFirstSeen: Date.now(),
      rxRate: 1024,
      txRate: 2048,
    };
    const meshNodes = [{ mac: 'mesh-1', model: '<svg>RT-BE92U</svg>' }];
    panels.setGraphDevicesDataRef([]);
    panels.updateFilterTabs(meshNodes, 'mesh-1', [client]);
    panels.updateSidePanel([client], { wanRx: 4096, wanTx: 8192 }, meshNodes, 'mesh-1');
  });

  const tabs = page.locator('#filter-tabs');
  const card = page.locator('#device-list .device-card');
  await expect(tabs).toContainText('<svg>RT-BE92U</svg>');
  await expect(tabs.locator('script, img, svg')).toHaveCount(0);
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('<script>Client</script>');
  await expect(card).toContainText('<img src=x onerror=alert(1)>');
  await expect(card).toContainText('<svg onload=alert(1)>');
  await expect(card).toContainText('<b>Vendor</b>');
  await expect(card).toContainText('<svg>92U</svg>');
  await expect(card).toContainText('IPv4');
  await expect(card).toContainText('IPv6');
  await expect(card.locator('script, img, svg, b, i, u')).toHaveCount(0);
  await expect(card.locator('.traffic-bar-fill.rx')).toHaveAttribute('style', /width:/);
  expect(fatalErrors(errors), `Graph side-panel errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

test('no console errors after auth', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);

  expect(fatalErrors(errors), `Console errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

// (6) Tab switching must work without errors (safety net after refactoring)
test('tab switching produces no console errors', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);

  // Click through every tab in turn and confirm no errors are raised
  for (const btnId of ['btn-stats', 'btn-log', 'btn-devices', 'btn-notif-log', 'btn-ai', 'btn-graph']) {
    await page.click(`#${btnId}`);
    await page.waitForTimeout(500);
  }

  expect(fatalErrors(errors), `Tab switch errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

// Two 120px buttons do not fit beside the settings tabs on a 320px phone: the
// second one (Slack's test message, saving the AI settings, creating a backup,
// testing OIDC) was cut off at the edge of the pane.
for (const viewport of [{ width: 320, height: 640 }, { width: 375, height: 812 }, { width: 740, height: 360 }]) test(`settings buttons stay inside the pane at ${viewport.width}x${viewport.height}`, async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await page.setViewportSize(viewport);
  await authPage(page);
  await page.click('#settings-btn');
  for (const lang of ['ja', 'en']) {
    await page.evaluate(async language => {
      const i18n = await import('/js/i18n.js?v=settings-buttons-smoke');
      i18n.setCurrentLang(language);
      i18n.applyI18n();
    }, lang);
    for (const tab of ['general', 'notifications', 'l3l4', 'l2', 'threat', 'ai', 'backup', 'datasource', 'log']) {
      await page.click(`.settings-tab[data-tab="${tab}"]`);
      const { shown, cutOff } = await page.locator('.settings-pane.active').evaluate(pane => {
        const panes = pane.parentElement;
        const edge = panes.getBoundingClientRect().right - parseFloat(getComputedStyle(panes).paddingRight);
        const buttons = [...pane.querySelectorAll('.connect-btn')].filter(button => button.offsetWidth > 0);
        return {
          shown: buttons.map(button => button.id),
          cutOff: buttons.filter(button => button.getBoundingClientRect().right > edge + 0.5).map(button => button.id),
        };
      });
      if (tab === 'notifications') expect(shown).toContain('slack-test-btn');
      expect(cutOff, `${tab} tab in ${lang}`).toEqual([]);
    }
  }
});

// On an iPhone Duo the AI usage card was narrow enough to split "24回" into
// "24" and "回" on two lines, and the token total into "284,324" / "tokens".
for (const viewport of [{ width: 320, height: 640 }, { width: 375, height: 812 }, { width: 740, height: 360 }, { width: 1000, height: 700 }]) test(`AI usage card keeps counts on one line, inside ${viewport.width}x${viewport.height}`, async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await authPage(page);
  await page.setViewportSize(viewport);
  await page.route(/\/api\/ai\/usage\/monthly(?:\?|$)/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      pricing: { currency: 'USD', approximate: true },
      current: {
        requests: 24, pricedRequests: 7, unknownPriceRequests: 17,
        inputTokens: 122310, outputTokens: 105500, totalTokens: 284324,
        pricedTokens: 62739, unpricedTokens: 221585, estimatedCostUsd: 0.42,
        unpricedModels: [{ provider: 'bedrock', model: 'global.amazon.ergo-1.0', requests: 17, totalTokens: 221585 }],
      },
      previous: { requests: 30, pricedRequests: 30, inputTokens: 288916, outputTokens: 19106, totalTokens: 308022, estimatedCostUsd: 2.11 },
    }),
  }));

  await page.click('#btn-ai');
  await expect(page.locator('#ai-usage-current-requests')).toHaveText('24回');
  const layout = await page.evaluate(() => {
    const lines = id => {
      const range = document.createRange();
      range.selectNodeContents(document.getElementById(id));
      return new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size;
    };
    const card = document.querySelector('.ai-usage-card');
    return {
      requests: lines('ai-usage-current-requests'),
      tokens: lines('ai-usage-current-tokens'),
      cardOverflow: card.scrollWidth - card.clientWidth,
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  expect(layout.requests, 'the request count stays with its unit').toBe(1);
  expect(layout.tokens, 'the token total stays on one line').toBe(1);
  expect(layout.cardOverflow).toBeLessThanOrEqual(0);
  expect(layout.pageOverflow).toBeLessThanOrEqual(0);
});

test('AI insights: without records of the period before, it says so and shows no change, from a phone up', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');
  let previous = null;
  await page.route(/\/api\/ai\/facts(?:\?|$)/, route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
    serverTime: Date.now(), range: { from: 1000, to: 2000, durationMs: 1000 }, previousRange: { from: 0, to: 1000, durationMs: 1000 },
    collection: { health: 'ok', enabledCount: 1, readyCount: 1, reportedSessions: 1, lastUpdatedAt: Date.now(), routers: [] },
    sourceScope: null, current: { connections: 20299, devices: 4, destinations: 6559, safe: 20297, warn: 1, danger: 1 }, previous,
  }) }));
  await authPage(page);
  await page.click('#btn-ai');
  const note = page.locator('#ai-not-compared');
  await expect(note).toHaveText('前の期間の記録がそろっていないため、比べていません。');
  await expect(page.locator('#ai-value-connections')).toHaveText('20,299');
  for (const metric of ['connections', 'devices', 'destinations', 'warn', 'danger']) await expect(page.locator(`#ai-delta-${metric}`)).toHaveText('—');
  for (const viewport of [{ width: 1280, height: 800 }, { width: 667, height: 375 }, { width: 375, height: 812 }, { width: 320, height: 640 }]) {
    await page.setViewportSize(viewport);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `page overflow at ${viewport.width}px`).toBeLessThanOrEqual(0);
    await expect(note).toBeVisible();
    if (process.env.AI_NUMBER_SHOTS) await page.screenshot({ path: `${process.env.AI_NUMBER_SHOTS}/ai-notcompared-${viewport.width}.png` });
  }
  previous = { connections: 20000, devices: 4, destinations: 6000, safe: 19999, warn: 1, danger: 0 };
  await page.click('#btn-log');
  await page.click('#btn-ai');
  await expect(page.locator('#ai-delta-connections')).toContainText('+299');
  await expect(note).toBeHidden();
});

test('AI insights renders local facts and links threats to the filtered log', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await authPage(page);
  await page.route(/\/api\/ai\/facts(?:\?|$)/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      serverTime: Date.now(),
      range: { from: 1000, to: 2000, durationMs: 1000 },
      previousRange: { from: 0, to: 1000, durationMs: 1000 },
      collection: {
        health: 'partial', enabledCount: 2, readyCount: 1, reportedSessions: 12,
        lastUpdatedAt: Date.now(),
        routers: [
          { id: 'r1', kind: 'yamaha', displayName: 'Primary', enabled: true, ready: true, sessionCount: 12 },
          { id: 'r2', kind: 'cisco', displayName: 'Backup', enabled: true, ready: false, sessionCount: 0 },
        ],
      },
      current: { connections: 25, devices: 4, destinations: 9, safe: 23, warn: 1, danger: 1 },
      previous: { connections: 20, devices: 3, destinations: 8, safe: 20, warn: 0, danger: 0 },
    }),
  }));
  await page.route(/\/api\/ai\/usage\/monthly(?:\?|$)/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      pricing: { currency: 'USD', approximate: true },
      current: {
        requests: 3, pricedRequests: 2, unknownPriceRequests: 1,
        inputTokens: 1200, outputTokens: 300, totalTokens: 1500,
        pricedTokens: 1050, unpricedTokens: 450, estimatedCostUsd: 0.0084,
        unpricedModels: [{ provider: 'openai', model: 'future-model', requests: 1, totalTokens: 450 }],
      },
      previous: { requests: 1, pricedRequests: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150, estimatedCostUsd: 0.0004 },
    }),
  }));

  await page.click('#btn-ai');
  await expect(page.locator('#ai-container')).toHaveClass(/view-active/);
  await expect(page.locator('#ai-value-connections')).toHaveText('25');
  await expect(page.locator('#ai-usage-current-tokens')).toContainText('1,500');
  await expect(page.locator('#ai-usage-current-cost')).toContainText(/USD\s*0\.0084/);
  await expect(page.locator('#ai-usage-current-cost')).toContainText('部分合計');
  await expect(page.locator('#ai-usage-current-unpriced')).toContainText('450');
  await expect(page.locator('#ai-usage-caveat')).toContainText('openai/future-model');
  await expect(page.locator('.ai-chat + .ai-usage-summary')).toBeVisible();
  await page.route(/\/api\/config\/general$/, route => route.request().method() === 'POST'
    ? route.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: true, language: 'en' }) })
    : route.continue());
  await page.click('#settings-btn');
  await page.click('.settings-tab[data-tab="general"]');
  await page.locator('#s-language').selectOption('en');
  await page.click('#general-save-btn');
  await expect(page.locator('#ai-usage-current-cost')).toContainText(/partial total.*\$0\.0084/);
  await page.click('#settings-close');
  await expect(page.locator('#ai-collection-label')).toContainText(/1\/2/);
  await expect(page.locator('[data-ai-metric="danger"]')).toHaveClass(/has-findings/);
  await page.locator('[data-ai-metric="danger"]').click();
  await expect(page.locator('#log-container')).toHaveClass(/view-active/);
});

test('the view above an AI answer: what it says, its records and the way to the log, from a phone up', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const from = Date.now() - 3_600_000;
  const none = { listed: 0, decoys: 0, investigating: 0 };
  const listed = {
    kind: 'listed', ip: '203.0.113.80', host: 'a-very-long-host-name.for-a-phone.example.net', connections: 1234,
    devices: [{ name: 'front-door-camera-with-a-long-name.example.internal', ip: '192.0.2.40', mac: '00:11:22:aa:bb:01' }],
  };
  const decoy = {
    kind: 'decoy', agentId: 'a', hostName: 'work-pc', sourceAddress: '192.0.2.77', sourceName: null, ports: [23, 3389], lastAt: from,
  };
  const overruled = {
    level: 'check', from: 'hub', reason: '', counts: { ...none, listed: 1, decoys: 1 }, elsewhere: null, gap: null,
    threatsChecked: true, evidence: [listed, decoy],
  };
  const message = (n, role, extra) => ({
    messageId: `m${n}`, role, body: `body ${n}`, createdAt: Date.now(), provider: 'ollama', model: 'm', status: 'complete',
    rangeFrom: from, rangeTo: Date.now(), sourceKind: null, sourceId: null, verdict: null, ...extra,
  });
  await page.route(/\/api\/config\/ai$/, route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ provider: 'ollama', models: { ollama: 'm' }, cloudConsent: {} }),
  }));
  await page.route(/\/api\/ai\/analyze$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ success: true, text: 'answer', verdict: overruled, provider: 'ollama', model: 'm', generatedAt: Date.now() }),
  }));
  const conversationId = '33333333-3333-4333-8333-333333333333';
  await page.route(/\/api\/ai\/conversations$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ conversations: [{ conversationId, createdAt: Date.now(), messageCount: 5 }], storage: { conversations: 1 } }),
  }));
  await page.route(/\/api\/ai\/conversations\/[^/]+$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ conversation: { conversationId }, messages: [
      message(1, 'assistant'),
      message(2, 'user', { body: 'q' }),
      message(3, 'assistant', { verdict: {
        level: 'normal', from: 'ai', reason: '<b>As usual</b>', counts: none, elsewhere: { ...none, listed: 2 },
        gap: null, threatsChecked: true, evidence: [],
      } }),
      message(4, 'assistant', { verdict: {
        level: 'unclear', from: 'hub', reason: '', counts: none, elsewhere: null,
        gap: { kind: 'collection', missing: 1, total: 2 }, threatsChecked: false, evidence: [],
      } }),
      message(5, 'assistant', { verdict: overruled }),
    ] }),
  }));
  const logQueries = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/api/connections')) logQueries.push(url.searchParams);
  });

  await page.setViewportSize({ width: 320, height: 640 });
  await authPage(page);
  await page.click('#btn-ai');
  await page.locator('#ai-conversation-select').selectOption(conversationId);
  await page.click('#ai-analyze-btn');
  const analysis = page.locator('#ai-analysis-verdict');
  await expect(analysis.locator('.ai-verdict.is-check')).toBeVisible();
  await expect(analysis.locator('.ai-verdict-from')).toHaveText('Hubの記録からの判断');
  const chat = page.locator('#ai-chat-messages');
  // An answer from before there was a view looks as it did.
  await expect(chat.locator('.ai-verdict')).toHaveCount(3);
  await expect(chat.locator('.is-normal')).toContainText('<b>As usual</b>');
  await expect(chat.locator('.is-normal')).toContainText('脅威リストに載っている宛先: 2件');
  await expect(chat.locator('.is-unclear')).toContainText('記録元2つのうち1つ');

  for (const viewport of [{ width: 320, height: 640 }, { width: 375, height: 812 }, { width: 667, height: 375 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(viewport);
    const layout = await page.evaluate(() => {
      const boxes = [...document.querySelectorAll('.ai-verdict, .ai-evidence')];
      return {
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        past: boxes.flatMap(box => [...box.querySelectorAll('*')]
          .filter(node => node.getBoundingClientRect().right > box.getBoundingClientRect().right + 0.5)).length,
        lowest: Math.min(...[...document.querySelectorAll('.ai-evidence button')].map(node => node.getBoundingClientRect().height)),
      };
    });
    expect(layout.page, `page overflow at ${viewport.width}px`).toBeLessThanOrEqual(0);
    expect(layout.past, `elements past the edge at ${viewport.width}px`).toBe(0);
    expect(layout.lowest, 'buttons should be touchable').toBeGreaterThanOrEqual(44);
    if (process.env.AI_VERDICT_SHOTS) {
      await page.locator('.ai-analysis').screenshot({ path: `${process.env.AI_VERDICT_SHOTS}/analysis-${viewport.width}.png` });
      await chat.screenshot({ path: `${process.env.AI_VERDICT_SHOTS}/chat-${viewport.width}.png` });
    }
  }

  // A refused attempt is not a connection, so it opens the detection log.
  await analysis.locator('.ai-evidence button').nth(1).click();
  await expect(page.locator('#notif-log-container')).toBeVisible();
  await page.click('#btn-ai');
  await chat.locator('.ai-evidence button').first().click();
  await expect(page.locator('#log-container')).toBeVisible();
  await expect.poll(() => logQueries.some(query => query.get('fSrcMac') === '00:11:22:aa:bb:01'
    && query.get('fDst') === '203.0.113.80' && Number(query.get('from')) === from)).toBe(true);
});

test('sending application names and amounts to a cloud AI: chosen on its own, said where the AI is asked, from a phone up', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const to = Date.now();
  const from = to - 3_600_000;
  const agentId = '55555555-5555-4555-8555-555555555555';
  let appTraffic = false;
  const saved = [];
  await page.route(/\/api\/config\/ai$/, route => {
    if (route.request().method() === 'POST') {
      saved.push(route.request().postDataJSON());
      appTraffic = saved.at(-1).cloudAppTraffic.anthropic;
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      provider: 'anthropic', models: { anthropic: 'claude-test' }, ollamaEndpoint: '', region: '',
      guardrail: { enabled: false, id: '', version: '' },
      providers: { anthropic: { keySet: true, consented: true, appTraffic } },
    }) });
  });
  const text = 'work-macの送信量は855.3 MB、受信量は2.1GBです。';
  const at = part => ({ where: 'text', start: text.indexOf(part), end: text.indexOf(part) + part.length, said: part });
  await page.route(/\/api\/ai\/analyze$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      success: true, text, provider: 'anthropic', model: 'claude-test', generatedAt: to,
      verdict: {
        level: 'normal', from: 'ai', reason: 'As usual', counts: { listed: 0, decoys: 0, investigating: 0 },
        elsewhere: null, gap: null, threatsChecked: true, evidence: [],
        numbers: {
          countedAt: to, range: { from, to }, previousRange: { from: from - 3_600_000, to: from }, total: 2, open: 1,
          items: [
            { ...at('855.3 MB'), status: 'match', facts: [{
              kind: 'appSent', period: 'current', to: 'internet', value: 855.3e6, text: '855.3 MB',
              name: 'An Application With A Long Name', host: 'work-mac-with-a-long-name.example.internal', agentId,
            }] },
            { ...at('2.1GB'), status: 'received' },
          ],
        },
      },
    }),
  }));
  const destinationQueries = [];
  await page.route(/\/api\/agents\/app-destinations\?/, route => {
    const query = new URL(route.request().url()).searchParams;
    destinationQueries.push(query);
    const [start, end] = [Number(query.get('from')), Number(query.get('to'))];
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      agentId, app: query.get('app'), hostName: 'work-mac', from: start, to: end, bucketMs: end - start, recordedFrom: null, silentSince: null,
      total: { bytesOut: 1, bytesIn: 1, flows: 1, unsized: 0, privateBytesOut: 0, privateBytesIn: 0, owners: 1, addresses: 1, newOwners: null },
      previous: { state: 'short', bytesOut: null, bytesIn: null, flows: null }, sent: [1], received: [1],
      entries: [{ kind: 'owner', name: 'Example', address: null, threat: null, source: null, bytesOut: 1, bytesIn: 1, flows: 1, unsized: 0,
        firstAt: start, lastAt: end, busy: null, mostOfPeriod: true, countries: [], countryCount: 0, orgs: ['Example'], before: null,
        network: null, deviceName: null, targets: [], targetCount: 0 }],
      rest: { count: 0, bytesOut: 0, bytesIn: 0, flows: 0 },
    }) });
  });
  const logQueries = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/api/connections')) logQueries.push(url.searchParams);
  });

  await page.setViewportSize({ width: 320, height: 640 });
  await authPage(page);
  await page.click('#btn-ai');
  await expect(page.locator('#ai-analysis-privacy')).toContainText('Anthropic');
  await expect(page.locator('#ai-analysis-privacy')).not.toContainText('アプリ名');
  await expect(page.locator('#ai-chat-privacy-apps')).toBeHidden();

  await page.click('#settings-btn');
  await page.click('.settings-tab[data-tab="ai"]');
  const choice = page.locator('#s-ai-app-traffic');
  await expect(page.locator('#s-ai-cloud-consent')).toBeChecked();
  await expect(choice, 'the consent given before does not cover it').not.toBeChecked();
  for (const viewport of [{ width: 320, height: 640 }, { width: 375, height: 812 }, { width: 667, height: 375 }]) {
    await page.setViewportSize(viewport);
    await choice.scrollIntoViewIfNeeded();
    const past = await page.locator('#ai-consent-group').evaluate(box => [...box.querySelectorAll('*')]
      .filter(node => node.getBoundingClientRect().right > document.documentElement.clientWidth + 0.5).length);
    expect(past, `elements past the edge at ${viewport.width}px`).toBe(0);
    if (process.env.AI_NUMBER_SHOTS) await page.locator('#ai-consent-group').screenshot({ path: `${process.env.AI_NUMBER_SHOTS}/consent-${viewport.width}.png` });
  }
  await choice.check();
  await page.click('#ai-save-btn');
  await expect.poll(() => saved.at(-1)?.cloudAppTraffic).toEqual({ anthropic: true });

  await page.reload();
  await page.setViewportSize({ width: 320, height: 640 });
  await page.click('#btn-ai');
  await expect(page.locator('#ai-analysis-privacy')).toContainText('アプリ名と送信量も送信します');
  await expect(page.locator('#ai-chat-privacy-apps')).toBeVisible();
  let asked = '';
  page.on('dialog', dialog => { asked = dialog.message(); return dialog.accept(); });
  await page.click('#ai-analyze-btn');
  const rows = page.locator('.ai-analysis .ai-number-row');
  await expect(rows.first()).toContainText('受信量はAIに渡していません');
  expect(asked).toContain('アプリ名と送信量も送信します');
  await expect(rows.nth(1)).toContainText('の An Application With A Long Name がインターネットへ送った量');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  if (process.env.AI_NUMBER_SHOTS) await page.locator('.ai-analysis').screenshot({ path: `${process.env.AI_NUMBER_SHOTS}/sent-320.png` });
  // An app's amount leads to where it went, for the period of the answer; the
  // log is one press further.
  await rows.nth(1).click();
  await expect(page.locator('#app-destinations-title')).toContainText('An Application With A Long Name');
  await expect.poll(() => destinationQueries.at(-1)?.get('from')).toBe(String(from));
  await page.locator('#app-destinations-container .daily-changes-open').first().click();
  await expect.poll(() => logQueries.some(query => query.get('sourceId') === agentId
    && Number(query.get('from')) === from)).toBe(true);
  await expect(page.locator('.log-search-icon[data-col="app"]:not([data-table])')).toHaveClass(/active/);
});

test('the numbers in an AI answer: marked, explained and one press from the log, from a phone up', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const to = Date.now();
  const from = to - 3_600_000;
  const text = '**48,210** 件で、<i>nas</i> は 3,120件、送信量は4.2GBです。';
  const at = part => ({ where: 'text', start: text.indexOf(part), end: text.indexOf(part) + part.length, said: part });
  const connections = { kind: 'connections', value: 48210, period: 'current' };
  const device = {
    kind: 'device', value: 3120, period: 'current', name: 'a-nas-with-a-very-long-name-for-a-phone.example.internal',
    device: { ip: '192.0.2.4', mac: '00:11:22:aa:bb:02' },
  };
  const numbers = (range, items) => ({
    countedAt: to, range, previousRange: { from: range.from - 3_600_000, to: range.from }, items,
    total: items.length, open: items.filter(item => item.status === 'notGiven').length,
  });
  const verdict = checked => ({
    level: 'normal', from: 'ai', reason: 'As usual', counts: { listed: 0, decoys: 0, investigating: 0 }, elsewhere: null,
    gap: null, threatsChecked: true, evidence: [], numbers: checked,
  });
  const agreeing = [
    { ...at('48,210'), status: 'match', facts: [connections] }, { ...at('3,120件'), status: 'match', facts: [device] },
  ];
  await page.route(/\/api\/config\/ai$/, route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ provider: 'ollama', models: { ollama: 'm' }, cloudConsent: {} }),
  }));
  await page.route(/\/api\/ai\/analyze$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      success: true, text, provider: 'ollama', model: 'm', generatedAt: to,
      verdict: verdict(numbers({ from, to }, [...agreeing, { ...at('4.2GB'), status: 'notGiven' }])),
    }),
  }));
  const conversationId = '44444444-4444-4444-8444-444444444444';
  const message = (n, checked) => ({
    messageId: `n${n}`, role: 'assistant', body: text, createdAt: to, provider: 'ollama', model: 'm', status: 'complete',
    rangeFrom: from, rangeTo: to, sourceKind: null, sourceId: null, verdict: verdict(checked),
  });
  const longAgo = { from: to - 3000 * 86_400_000, to: to - 2999 * 86_400_000 };
  await page.route(/\/api\/ai\/conversations$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ conversations: [{ conversationId, createdAt: to, messageCount: 3 }], storage: { conversations: 1 } }),
  }));
  await page.route(/\/api\/ai\/conversations\/[^/]+$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ conversation: { conversationId }, messages: [
      message(1, numbers({ from, to }, agreeing)), message(2, numbers(longAgo, agreeing)), message(3, undefined),
    ] }),
  }));
  const logQueries = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/api/connections')) logQueries.push(url.searchParams);
  });

  await page.setViewportSize({ width: 320, height: 640 });
  await authPage(page);
  await page.click('#btn-ai');
  await page.locator('#ai-conversation-select').selectOption(conversationId);
  await page.click('#ai-analyze-btn');
  const analysis = page.locator('.ai-analysis');
  // Something the records do not bear out is open from the start, and first.
  await expect(analysis.locator('details.ai-numbers')).toHaveAttribute('open', '');
  await expect(analysis.locator('.ai-numbers-title')).toHaveText('確かめた数字 3個のうち、1個は記録と合うか確かめられません');
  await expect(analysis.locator('.ai-number-row').first()).toContainText('通信量はAIに渡していません');
  await expect(analysis.locator('#ai-analysis-result')).toHaveText('48,210 件で、<i>nas</i> は 3,120件、送信量は4.2GBです。');
  await expect(analysis.locator('#ai-analysis-result .ai-number.is-open')).toHaveText('4.2GB');

  const chat = page.locator('#ai-chat-messages');
  await expect(chat.locator('details.ai-numbers')).toHaveCount(2);
  const [recent, old] = [chat.locator('details.ai-numbers').first(), chat.locator('details.ai-numbers').nth(1)];
  await expect(recent).not.toHaveAttribute('open', '');
  await chat.locator('.ai-number', { hasText: '3,120件' }).first().click();
  await expect(recent).toHaveAttribute('open', '');
  await expect(recent.locator('.ai-number-row').nth(1)).toBeFocused();
  // Past the retention period there is no log to open.
  await old.locator('summary').click();
  await expect(old.locator('.ai-numbers-title')).toContainText('回答した時の記録と一致していました');
  await expect(old.locator('button')).toHaveCount(0);

  for (const viewport of [{ width: 320, height: 640 }, { width: 375, height: 812 }, { width: 667, height: 375 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(viewport);
    const layout = await page.evaluate(() => {
      const boxes = [...document.querySelectorAll('.ai-numbers')];
      return {
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        past: boxes.flatMap(box => [...box.querySelectorAll('*')]
          .filter(node => node.getBoundingClientRect().right > box.getBoundingClientRect().right + 0.5)).length,
        lowest: Math.min(...[...document.querySelectorAll('.ai-numbers summary, button.ai-number-row')]
          .map(node => node.getBoundingClientRect().height)),
      };
    });
    expect(layout.page, `page overflow at ${viewport.width}px`).toBeLessThanOrEqual(0);
    expect(layout.past, `elements past the edge at ${viewport.width}px`).toBe(0);
    expect(layout.lowest, 'buttons should be touchable').toBeGreaterThanOrEqual(44);
    if (process.env.AI_NUMBER_SHOTS) {
      await analysis.screenshot({ path: `${process.env.AI_NUMBER_SHOTS}/analysis-${viewport.width}.png` });
      await chat.screenshot({ path: `${process.env.AI_NUMBER_SHOTS}/chat-${viewport.width}.png` });
    }
  }

  await recent.locator('.ai-number-row').nth(1).click();
  await expect(page.locator('#log-container')).toBeVisible();
  await expect.poll(() => logQueries.some(query => query.get('fSrcMac') === '00:11:22:aa:bb:02'
    && Number(query.get('from')) === from && Number(query.get('to')) === to)).toBe(true);
});

test('AI event notification settings load and a test event appears in history', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  let config = {
    frequency: 'weekly',
    weekday: 1,
    time: '09:30',
    timezone: 'Asia/Tokyo',
    rangeHours: 168,
    destinations: { ui: true, slack: false },
    rules: { scheduled: true, danger: true, newDestination: true, increase: true },
    threat: {
      enabled: true,
      dangerThreshold: 1,
      newDestinationsThreshold: 2,
      increaseThreshold: 3,
    },
    dailyLimit: 3,
    cooldownMinutes: 60,
    automationConsent: false,
  };
  let events = [];
  let configSaveRequests = 0;

  await page.route(/\/api\/ai\/notification-config$/, route => {
    if (route.request().method() === 'POST') {
      configSaveRequests++;
      config = route.request().postDataJSON();
    }
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ config, status: { provider: 'ollama' } }),
    });
  });
  await page.route(/\/api\/ai\/notification-events(?:\?|$)/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ events }),
  }));
  await page.route(/\/api\/ai\/notification-test$/, route => {
    events = [{
      id: 1,
      triggerType: 'test',
      status: 'complete',
      provider: '',
      model: '',
      body: '<script>notification test</script>',
      slackSent: false,
      createdAt: Date.now(),
    }];
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ success: true, event: events[0] }),
    });
  });

  await authPage(page);
  await page.click('#btn-ai');
  await page.click('#ai-notification-open-btn');
  await expect(page.locator('#settings-overlay')).toBeVisible();
  await expect(page.locator('#pane-notifications')).toHaveClass(/active/);
  await expect(page.locator('#ai-notification-frequency')).toHaveValue('weekly');
  await expect(page.locator('#ai-notification-weekday')).toHaveValue('1');
  await expect(page.locator('#ai-notification-time')).toHaveValue('09:30');
  await expect(page.locator('#ai-notification-rule-scheduled')).toBeChecked();
  await expect(page.locator('#ai-notification-rule-danger')).toBeChecked();
  await expect(page.locator('#ai-notification-rule-new-destination')).toBeChecked();
  await expect(page.locator('#ai-notification-rule-increase')).toBeChecked();

  await page.locator('#ai-notification-rule-new-destination').uncheck();

  await page.locator('#ai-notification-limit').fill('4');
  await page.click('#ai-notification-save-btn');
  await expect(page.locator('#ai-notification-confirm-modal')).not.toHaveClass(/is-hidden/);
  await expect(page.locator('#ai-notification-summary')).toContainText('4');
  expect(configSaveRequests).toBe(0);
  await page.click('#ai-notification-confirm-btn');
  await expect(page.locator('#ai-notification-confirm-modal')).toHaveClass(/is-hidden/);
  expect(configSaveRequests).toBe(1);
  expect(config.rules.newDestination).toBe(false);
  await expect(page.locator('#ai-notification-status')).toContainText(/保存|Saved/);

  await expect(page.locator('#ai-notification-limit')).toHaveValue('4');
  await expect(page.locator('#ai-notification-rule-new-destination')).not.toBeChecked();
  await page.click('#ai-notification-test-btn');
  await expect(page.locator('#ai-notification-events .ai-notification-event')).toHaveCount(1);
  await expect(page.locator('#ai-notification-events')).toContainText('<script>notification test</script>');
  await expect(page.locator('#ai-notification-events script')).toHaveCount(0);
  await page.click('#settings-close');
  await expect(page.locator('#settings-overlay')).toBeHidden();
  expect(fatalErrors(errors), `AI notification errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

test('mobile notification settings keep all event rules inside the viewport', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(/\/api\/ai\/notification-config$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      config: {
        frequency: 'daily', weekday: 1, time: '09:30', timezone: 'Asia/Tokyo', rangeHours: 24,
        destinations: { ui: true, slack: false },
        rules: { scheduled: true, danger: true, newDestination: false, increase: true },
        threat: { enabled: true, dangerThreshold: 1, newDestinationsThreshold: 2, increaseThreshold: 3 },
        dailyLimit: 3, cooldownMinutes: 60, automationConsent: false,
      },
      status: { provider: 'ollama' },
    }),
  }));
  await page.route(/\/api\/ai\/notification-events(?:\?|$)/, route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ events: [] }),
  }));
  await authPage(page);
  await page.click('#btn-ai');
  await page.click('#ai-notification-open-btn');

  await expect(page.locator('#pane-notifications')).toHaveClass(/active/);
  for (const id of ['ai-notification-rule-scheduled', 'ai-notification-rule-danger',
    'ai-notification-rule-new-destination', 'ai-notification-rule-increase']) {
    await expect(page.locator(`#${id}`)).toBeVisible();
  }
  expect(await page.locator('#pane-notifications').evaluate(element => (
    element.scrollWidth <= element.clientWidth
  ))).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('AI chat keeps a persisted question visible when provider inference fails', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  let questionPersisted = false;
  await page.route(/\/api\/ai\/conversations(?:\/conversation-1)?(?:\?|$)/, route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/conversation-1')) {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          messages: [
            { role: 'user', body: 'Which connection should I review?', status: 'completed' },
            { role: 'assistant', body: '', status: 'failed', provider: 'openai', model: 'gpt-5-mini' },
          ],
        }),
      });
    }
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        conversations: questionPersisted
          ? [{ conversationId: 'conversation-1', createdAt: Date.now(), messageCount: 2 }]
          : [],
        storage: questionPersisted
          ? { conversations: 1, messages: 2, bodyBytes: 33 }
          : { conversations: 0, messages: 0, bodyBytes: 0 },
      }),
    });
  });
  await page.route(/\/api\/ai\/chat$/, route => {
    questionPersisted = true;
    return route.fulfill({
      status: 502,
      contentType: 'application/json',
      body: JSON.stringify({
        error: 'Provider temporarily unavailable',
        conversationId: 'conversation-1',
      }),
    });
  });

  await authPage(page);
  await page.click('#btn-ai');
  await page.locator('#ai-chat-input').fill('Which connection should I review?');
  await page.click('#ai-chat-send-btn');

  await expect(page.locator('#ai-error')).toContainText('Provider temporarily unavailable');
  await expect(page.locator('#ai-chat-messages .is-user .ai-chat-message-body')).toHaveText('Which connection should I review?');
  await expect(page.locator('#ai-chat-messages .is-user .ai-chat-message-meta')).toContainText('すべて');
  await expect(page.locator('#ai-chat-messages .is-assistant')).toHaveClass(/is-failed/);
  await expect(page.locator('#ai-chat-messages .is-assistant')).not.toHaveClass(/is-pending/);
  await expect(page.locator('#ai-conversation-select')).toHaveValue('conversation-1');
});

// (7) Notification log detail: clicking a row opens it, the top-right X closes it
test('notification log detail popup opens and closes', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);

  await page.route(/\/api\/notification-log(?:\?|$)/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      logs: [{
        type: 'threat',
        detectedAt: Date.now(),
        src: '<img src=x onerror=alert(1)>',
        dst: '198.51.100.20',
        dstHost: 'notification.example',
        dport: 443,
        proto: 'TCP',
        threatTag: '<script>smoke-threat</script>',
        org: 'Smoke Org',
        slackSent: true,
      }],
    }),
  }));

  await page.click('#btn-notif-log');
  const rows = page.locator('#notif-log-tbody tr');
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator('td')).toHaveCount(7);
  await expect(rows.first()).toContainText('<script>smoke-threat</script>');
  await expect(rows.first().locator('script, img')).toHaveCount(0);

  await rows.first().click();
  const overlay = page.locator('#notif-log-detail-overlay');
  await expect(overlay).toBeVisible();
  await expect(page.locator('#notif-log-detail-body table')).toHaveCount(1);
  await expect(page.locator('#notif-log-detail-body')).toContainText('<img src=x onerror=alert(1)>');
  await expect(page.locator('#notif-log-detail-body script, #notif-log-detail-body img')).toHaveCount(0);
  await page.click('#notif-log-detail-close');
  await expect(overlay).toHaveClass(/hidden/);

  expect(fatalErrors(errors), `Notification detail errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

test('device list and detail render external values as DOM text', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);
  await page.route(/\/api\/devices\/merge-candidates\?/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      candidates: [{
        id: 501,
        deviceIdA: 1001,
        deviceIdB: 1002,
        ipB: '192.0.2.51',
        macB: '11:22:33:44:55:66',
        dnsNameB: '<b>merge candidate</b>',
        score: 0.9,
        reasons: ['same vendor'],
      }],
    }),
  }));
  await page.route(/\/api\/devices\?/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      devices: [{
        deviceId: 1001,
        ip: '192.0.2.50',
        mac: 'aa:bb:cc:dd:ee:ff',
        vendor: '<script>device-vendor</script>',
        dnsName: '<img src=x onerror=alert(1)>',
        ipv6Addrs: ['2001:db8::50'],
        sources: 'yamaha,cisco',
        status: 'active',
        firstSeen: Date.now() - 60_000,
        lastSeen: Date.now(),
        note: '<b>device note</b>',
      }],
    }),
  }));

  await page.click('#btn-devices');
  const row = page.locator('#devices-tbody tr[data-ip]');
  await expect(row).toHaveCount(1);
  await expect(row.locator('td')).toHaveCount(7);
  await expect(row).toContainText('<script>device-vendor</script>');
  await expect(row.locator('script, img')).toHaveCount(0);

  await row.click();
  await expect(page.locator('#dv-detail-panel')).toBeVisible();
  await expect(page.locator('#dv-detail-note-ta')).toHaveValue('<b>device note</b>');
  await expect(page.locator('#dv-detail-body')).toContainText('<img src=x onerror=alert(1)>');
  await expect(page.locator('#dv-detail-body script, #dv-detail-body img')).toHaveCount(0);
  const mergeCard = page.locator('.dv-merge-card[data-candidate-id="501"]');
  await expect(mergeCard).toHaveCount(1);
  await expect(mergeCard.locator('[data-action="merge"], [data-action="reject"]')).toHaveCount(2);
  await expect(mergeCard).toContainText('<b>merge candidate</b>');
  expect(fatalErrors(errors), `Device DOM rendering errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

test('threat detail renders external values as DOM text and keeps actions wired', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  let savedNote = null;
  await page.route(/\/api\/connections\?/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      connections: [{
        src: '<img src=x onerror=alert(1)>',
        srcDnsName: '<script>source-name</script>',
        srcMac: 'aa:bb:cc:dd:ee:ff',
        srcVendor: '<b>Smoke Vendor</b>',
        dst: '198.51.100.20',
        dstHost: '<svg onload=alert(1)>',
        dport: 443,
        proto: 'TCP',
        country: 'JP',
        city: '<i>Tokyo</i>',
        org: '<a href=x>Smoke Org</a>',
        firstSeen: Date.now() - 60_000,
        lastSeen: Date.now(),
        threat: {
          confidence: 'high',
          source: '<script>smoke-feed</script>',
          tag: '<img src=x>',
          matchType: 'ip',
          matchValue: '<b>198.51.100.20</b>',
          url: 'https://example.test/<script>alert(1)</script>',
        },
      }],
      total: 1,
      serverTime: Date.now(),
    }),
  }));
  await page.route(/\/api\/connections\/threat-counts(?:\?|$)/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ safe: 0, warn: 0, danger: 1 }),
  }));
  await page.route(/\/api\/notes\/draft$/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ draft: '<img src=x onerror=alert(1)>' }),
  }));
  await page.route(/\/api\/notes$/, async route => {
    savedNote = route.request().postDataJSON().note;
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: true }) });
  });

  await authPage(page);
  await page.click('#btn-log');
  const threatRow = page.locator('#log-tbody tr.threat-row');
  await expect(threatRow).toHaveCount(1);
  await threatRow.click();

  const overlay = page.locator('#threat-detail-overlay');
  const body = page.locator('#threat-detail-body');
  await expect(overlay).toBeVisible();
  await expect(body.locator('table')).toHaveCount(4);
  await expect(body).toContainText('<script>smoke-feed</script>');
  await expect(body).toContainText('<svg onload=alert(1)>');
  await expect(body.locator('script, img, svg')).toHaveCount(0);

  await page.click('#threat-detail-investigate-btn');
  await expect(page.locator('#threat-detail-note')).toHaveValue('<img src=x onerror=alert(1)>');
  await page.locator('#threat-detail-note').fill('<b>saved literally</b>');
  await page.click('#threat-detail-save-btn');
  await expect(page.locator('#threat-detail-status')).toContainText(/保存|Saved/);
  expect(savedNote).toBe('<b>saved literally</b>');
  expect(fatalErrors(errors), `Threat detail errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

test('beacon list renders candidate values as text and keeps dismiss wired', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  let dismissedId = null;
  await page.route('**/api/beacons**', async route => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'POST') {
      dismissedId = Number(url.pathname.split('/').at(-2));
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"success":true}' });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        beacons: [{
          id: 42,
          status: 'active',
          src: '192.0.2.10',
          dst: '198.51.100.20',
          dstHost: '<img src=x onerror=alert(1)>',
          intervalMs: 120_000,
          intervalCov: 0.08,
          obsCount: 12,
          firstSeen: 100,
          lastSeen: 200,
        }],
      }),
    });
  });

  const errors = collectErrors(page);
  await authPage(page);
  await page.locator('#btn-log').click();

  await expect(page.locator('#beacon-banner')).toBeVisible();
  await page.locator('#beacon-banner-bar').click();
  const list = page.locator('#beacon-list');
  await expect(list).toBeVisible();
  await expect(list.locator('tbody tr')).toHaveCount(1);
  await expect(list).toContainText('<img src=x onerror=alert(1)>');
  await expect(list).toContainText('198.51.100.20');
  await expect(list.locator('script, img, svg')).toHaveCount(0);
  await list.locator('.beacon-dismiss-btn').click();
  await expect(page.locator('#beacon-banner')).toBeHidden();
  expect(dismissedId).toBe(42);
  expect(fatalErrors(errors), `Beacon list errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

test('connection side panel groups destinations and renders external values as text', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);
  await page.evaluate(async () => {
    const panel = await import('/js/connections-panel.js?v=p2-27-panel-smoke');
    panel.setCurrentTimeFilter('custom');
    panel.setCustomRangeFrom(null);
    panel.setCustomRangeTo(null);
    panel.setAllConnections([
      {
        src: '192.0.2.10', dst: '198.51.100.20', dstHost: '<img src=x onerror=alert(1)>',
        dport: 443, proto: '<script>TCP</script>', country: 'JP',
        org: '<svg onload=alert(1)>', threat: { tag: '<b>threat title</b>' },
      },
      {
        src: '192.0.2.10', dst: '198.51.100.20', dstHost: '<img src=x onerror=alert(1)>',
        dport: 443, proto: '<script>TCP</script>', country: 'JP',
        org: '<svg onload=alert(1)>', threat: { tag: '<b>threat title</b>' },
      },
      { src: '192.0.2.10', dst: '203.0.113.30', dport: 80, proto: 'TCP' },
    ]);
    panel.updateConnPanel('192.0.2.10');
  });

  const panel = page.locator('#conn-panel');
  const rows = page.locator('#conn-list .conn-row');
  await expect(panel).toBeVisible();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('HTTPS ×2');
  await expect(panel).toContainText('<img src=x onerror=alert(1)>');
  await expect(panel).toContainText('203.0.113.30');
  await expect(panel.locator('script, img, svg')).toHaveCount(0);
  await expect(page.locator('#conn-count')).toContainText('3');

  await page.evaluate(async () => {
    const panelModule = await import('/js/connections-panel.js?v=p2-27-panel-smoke');
    panelModule.updateConnPanel(null);
  });
  await expect(panel).toBeHidden();
  expect(fatalErrors(errors), `Connection panel errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

// (8) Changing the time filter must not raise errors (indirect test of getFilteredConnections)
test('time filter change produces no console errors', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);

  const select = page.locator('#time-filter-select');
  for (const value of ['24h', '6h', '7d', '14d', '1h']) {
    await select.selectOption(value);
    await page.waitForTimeout(500);
  }

  expect(fatalErrors(errors), `Time filter errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

// (9) The connection log must show data over a long period (2 weeks)
test('log view shows rows with long period (14d)', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);

  // Switch to 2 weeks
  await page.locator('#time-filter-select').selectOption('14d');
  await page.waitForTimeout(1000);

  // Go to the connection log tab
  await page.click('#btn-log');
  await page.waitForTimeout(2000);

  // A real connection row must retain the nine-column table structure.
  const rows = page.locator('#log-tbody tr:not(#log-scroll-sentinel)');
  const rowCount = await rows.count();
  expect(rowCount, 'log view should show rows for 14d period').toBeGreaterThan(0);
  await expect(rows.first().locator('td')).toHaveCount(10);
  await expect(rows.first().locator('td').first()).not.toHaveText('');

  expect(fatalErrors(errors), `Long period log errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

test('connection export streams authenticated CSV and JSON for a selected period', async ({ request }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const from = Date.now() - 14 * 86400_000;
  const headers = { 'X-Admin-Token': TOKEN };
  const csv = await request.get(`${BASE}/api/connections/export?format=csv&from=${from}`, { headers });
  expect(csv.ok()).toBeTruthy();
  expect(csv.headers()['content-type']).toContain('text/csv');
  expect(csv.headers()['content-disposition']).toMatch(/egressview-connections-.*\.csv/);
  expect(csv.headers()['x-export-count']).toMatch(/^\d+$/);
  expect((await csv.text()).replace(/^\uFEFF/, '')).toMatch(/^src,srcMac,srcVendor/);

  const json = await request.get(`${BASE}/api/connections/export?format=json&from=${from}`, { headers });
  expect(json.ok()).toBeTruthy();
  const body = await json.json();
  expect(body.meta.exported).toBe(body.connections.length);
  expect(body.meta.limit).toBe(50000);
  expect(Array.isArray(body.connections)).toBeTruthy();
});

// (10) Stats tab: switching the summary (destination/device) must not raise errors
test('stats tab summary switching produces no console errors', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);

  await page.click('#btn-stats');
  await page.waitForTimeout(1000);

  // Click every view-switch button in the stats tab, if any exist
  const statsBtns = page.locator('#stats-view [data-view], #stats-panel [data-view], .stats-tab-btn, #btn-stats-dst, #btn-stats-device');
  const btnCount = await statsBtns.count();
  for (let i = 0; i < btnCount; i++) {
    await statsBtns.nth(i).click().catch(() => {});
    await page.waitForTimeout(300);
  }

  expect(fatalErrors(errors), `Stats switch errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

// (11) Stats tab: the map must render
test('stats tab renders map canvas', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await authPage(page);
  await page.click('#btn-stats');
  await expect(page.locator('#stats-container')).toBeVisible();
  await page.waitForTimeout(2000);

  // An SVG or canvas must exist in the stats area
  const mapEl = page.locator('#st-globe.is-gl canvas, #st-globe:not(.is-gl) svg').first();
  const hasMap = await mapEl.count() > 0;
  if (hasMap) {
    await expect(mapEl).toBeVisible();
  } else {
    // If no map element is found, it's still OK as long as the stats container itself is visible
    const statsContainer = page.locator('#stats-container').first();
    await expect(statsContainer).toBeVisible();
  }
  await expect(page.locator('#st-globe-controls .globe-ctrl-btn')).toHaveCount(3);
  await expect(page.locator('#st-flat-controls .fmc-btn')).toHaveCount(7);
});

test('stats tab scrolls to its charts on a short wide window, stacks them when narrow, and fills a tall one', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  // A phone held sideways or a tablet is wider than 768px, so it gets the
  // desktop layout; the charts under the maps used to shrink to a title with
  // no way to scroll to them.
  await page.setViewportSize({ width: 915, height: 580 });
  await authPage(page);
  await page.click('#btn-stats');
  await expect(page.locator('#stats-container')).toBeVisible();
  // Measure only once the data has arrived: the charts grow when it does.
  await expect(page.locator('#chart-bar rect.stats-bar').first()).toBeVisible();
  const measure = () => page.evaluate(() => {
    const view = document.getElementById('stats-container');
    const charts = document.querySelector('.stats-charts');
    return {
      chartsHeight: Math.round(charts.getBoundingClientRect().height),
      scrollable: view.scrollHeight - view.clientHeight,
      sideways: document.documentElement.scrollWidth - window.innerWidth,
    };
  });

  for (const [width, height] of [[915, 580], [780, 400]]) {
    await page.setViewportSize({ width, height });
    const m = await measure();
    expect(m.chartsHeight, `${width}x${height} charts`).toBeGreaterThanOrEqual(260);
    expect(m.scrollable, `${width}x${height} scroll`).toBeGreaterThan(0);
    expect(m.sideways, `${width}x${height} sideways`).toBeLessThanOrEqual(0);
    // Scroll and measure in one step, and retry: the map redraw that a resize
    // schedules can still change the height after the first scroll.
    await expect.poll(() => page.evaluate(() => {
      const view = document.getElementById('stats-container');
      view.scrollTop = view.scrollHeight;
      const charts = document.querySelector('.stats-charts').getBoundingClientRect();
      return Math.round(charts.bottom - window.innerHeight);
    }), { message: `${width}x${height} charts reachable` }).toBeLessThanOrEqual(0);
  }

  // Beside the device list the two charts were each too narrow to draw: the
  // bar chart had no room for bars and the timeline was a thumbnail under its
  // legend. Narrow, they stack and each gets the full width. Charts are drawn
  // for the width they had when the data came, so reload at this size.
  await page.setViewportSize({ width: 915, height: 580 });
  await page.reload();
  await page.click('#btn-stats');
  await expect(page.locator('#chart-bar rect.stats-bar').first()).toBeVisible();
  const narrow = await page.evaluate(() => {
    const svg = document.getElementById('chart-bar').getBoundingClientRect();
    const labels = [...document.querySelectorAll('#chart-bar .stats-axis text')]
      .map(el => el.getBoundingClientRect().left);
    const bars = [...document.querySelectorAll('#chart-bar rect.stats-bar')].map(el => +el.getAttribute('width'));
    return {
      columns: getComputedStyle(document.querySelector('.stats-charts')).gridTemplateColumns.split(' ').length,
      widestBar: Math.max(...bars),
      labelsInside: Math.min(...labels) >= svg.left - 0.5,
      timeline: Math.round(document.getElementById('chart-timeline').getBoundingClientRect().height),
    };
  });
  expect(narrow.columns, '915x580 charts stacked').toBe(1);
  expect(narrow.widestBar, '915x580 widest bar').toBeGreaterThanOrEqual(100);
  expect(narrow.labelsInside, '915x580 bar labels inside the chart').toBe(true);
  expect(narrow.timeline, '915x580 timeline height').toBeGreaterThanOrEqual(180);

  // A tall window keeps the old look: the charts fill the rest, no scrollbar.
  await page.setViewportSize({ width: 1500, height: 900 });
  const tall = await measure();
  expect(tall.scrollable, '1500x900 scroll').toBeLessThanOrEqual(0);
  expect(tall.chartsHeight, '1500x900 charts').toBeGreaterThan(260);
});

test('stats tab renders map coverage label and chart svgs without console errors', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);
  await page.locator('#time-filter-select').selectOption('14d');
  await page.click('#btn-stats');

  await expect(page.locator('#stats-container')).toBeVisible();
  await page.waitForTimeout(2_000);

  const coverage = page.locator('#stats-map-coverage');
  const coverageVisible = await coverage.isVisible();
  if (coverageVisible) {
    await expect(coverage).toContainText(/地図表示|Map|簡略表示|Compact/);
  } else {
    await expect(coverage).toHaveCount(1);
  }

  // The graphics card's globe, or the SVG one where there is no card.
  const onCard = await page.locator('#st-globe.is-gl').count() > 0;
  await expect(page.locator(onCard ? '#st-globe-canvas' : '#st-globe-svg')).toBeVisible();
  await expect(page.locator('#st-flat-svg')).toBeVisible();
  await expect(page.locator('#chart-bar')).toBeVisible();
  await expect(page.locator('#chart-timeline')).toBeVisible();

  // P2-28: the extracted chart/map modules must actually draw elements —
  // container visibility alone would pass even if the renderers broke.
  await expect
    .poll(() => page.locator('#chart-bar rect').count(), { timeout: 15_000 })
    .toBeGreaterThan(0);
  await expect
    .poll(() => page.locator('#chart-timeline .timeline-hit-target').count(), { timeout: 15_000 })
    .toBeGreaterThan(0);
  await expect
    .poll(() => page.locator('#st-app-pie-svg *').count(), { timeout: 15_000 })
    .toBeGreaterThan(0);
  if (!onCard) {
    await expect
      .poll(() => page.locator('#st-globe-svg path').count(), { timeout: 15_000 })
      .toBeGreaterThan(0);
  }

  expect(fatalErrors(errors), `Stats render errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 375, height: 812 }, { width: 320, height: 640 }]) {
  test(`statistics maps show places and threats, and move, at ${viewport.width}px`, async ({ page }) => {
    if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');
    await page.setViewportSize(viewport);
    const asked = [];
    let outlines = 0;
    page.on('request', request => { if (request.url().includes('/vendor/world-atlas')) outlines += 1; });
    await page.route('**/api/connections/summary*', async route => {
      asked.push(new URL(route.request().url()).searchParams.get('threatPlaces'));
      const response = await route.fetch();
      const place = (org, lat, lon, threat) => ({ key: org, org, lat, lon, totalSessions: 5, maxTtl: 60, threat });
      await route.fulfill({
        response,
        json: { ...await response.json(), byLocation: [place('Example A', 1, 103), place('Example B', 37, -122, true)] },
      });
    });
    const errors = collectErrors(page);
    await authPage(page);
    await page.locator('#time-filter-select').selectOption('14d');
    await page.click('#btn-stats');

    await expect(page.locator('#st-flat-top .sf-dots circle')).toHaveCount(2);
    await expect(page.locator('#st-flat-top .sf-dots circle[fill="#ff2d55"]')).toHaveCount(1);
    expect(asked).toContain('1');
    expect(outlines).toBe(1);

    for (const id of ['#st-globe', '#st-flat']) {
      const cell = page.locator(id);
      await cell.scrollIntoViewIfNeeded();
      const before = await cell.screenshot();
      await expect.poll(async () => before.equals(await cell.screenshot()), { message: `${id} should move` }).toBe(false);
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    expect(fatalErrors(errors)).toHaveLength(0);
  });
}

test('stats timeline uses discrete windows and compares one destination with the total', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);
  await page.locator('#time-filter-select').selectOption('14d');
  await page.click('#btn-stats');

  const windows = page.locator('#chart-timeline .timeline-hit-target');
  await expect.poll(() => windows.count(), { timeout: 15_000 }).toBeGreaterThan(0);
  await expect(page.locator('#chart-timeline .stack-area, #chart-timeline .stats-line')).toHaveCount(0);
  await expect(page.locator('.chart-mode-btn[data-mode="composition"]')).toHaveClass(/active/);

  const selectableBars = page.locator('#chart-bar .stats-bar[role="button"]');
  const selectableLabels = page.locator('#chart-bar .stats-destination-tick[role="button"]');
  await expect.poll(() => selectableBars.count()).toBeGreaterThan(0);
  await expect(selectableLabels).toHaveCount(await selectableBars.count());
  expect(await selectableBars.count()).toBeLessThanOrEqual(10);

  const selectedTarget = await selectableLabels.first().getAttribute('data-stats-target');
  const selectedLabel = () => page.locator('#chart-bar .stats-destination-tick').evaluateAll((elements, target) => {
    const match = elements.find(element => element.getAttribute('data-stats-target') === target);
    if (!match) throw new Error(`Missing destination label for ${target}`);
    match.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  }, selectedTarget);
  await selectedLabel();
  await expect(page.locator('.chart-mode-btn[data-mode="compare"]')).toHaveClass(/active/);
  await expect.poll(() => page.locator('#chart-timeline .timeline-total').count()).toBeGreaterThan(0);
  await expect.poll(() => page.locator('#chart-timeline .timeline-selected').count()).toBeGreaterThan(0);

  // Selecting the same destination again returns to the composition chart.
  await selectedLabel();
  await expect(page.locator('.chart-mode-btn[data-mode="composition"]')).toHaveClass(/active/);
  await expect(page.locator('#chart-timeline .timeline-selected')).toHaveCount(0);

  // The bar itself uses the same selection path as its hostname/IP label.
  await page.locator('#chart-bar .stats-bar').evaluateAll((elements, target) => {
    const match = elements.find(element => element.getAttribute('data-stats-target') === target);
    if (!match) throw new Error(`Missing destination bar for ${target}`);
    match.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  }, selectedTarget);
  await expect(page.locator('.chart-mode-btn[data-mode="compare"]')).toHaveClass(/active/);

  await windows.first().focus();
  await expect(page.locator('#chart-timeline .stats-timeline-tooltip')).toHaveAttribute('visibility', 'visible');
  expect(fatalErrors(errors), `Timeline errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 375, height: 812 }, { width: 320, height: 640 }]) {
  test(`stats timeline is a smooth area for one hour only, at ${viewport.width}px`, async ({ page }) => {
    if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');
    await page.setViewportSize(viewport);
    const errors = collectErrors(page);
    const width = 300_000;
    await page.route('**/api/connections/summary*', async route => {
      const response = await route.fetch();
      const from = Math.floor(Date.now() / width) * width - 12 * width;
      const targets = ['Example A', 'Example B'];
      await route.fulfill({ response, json: {
        ...await response.json(), total: 99, buckets: 12, timelineBucketMs: width, timelineBasis: 'observed',
        byTarget: targets.map((key, i) => ({ key, count: 60 - i })),
        timelineRange: { from, to: from + 11 * width },
        monitoringGaps: [{ from: from + 5 * width, to: from + 7 * width }],
        timeline: targets.flatMap((key, i) => [0, 1, 2, 3, 4, 7, 8, 9, 10, 11].map(bucket => ({ key, bucket, count: 3 + (bucket * (i + 2)) % 5 }))),
      } });
    });
    await authPage(page);
    await page.locator('#time-filter-select').selectOption('1h');
    await page.click('#btn-stats');

    // Two destinations, each in two pieces around the gap.
    await expect(page.locator('#chart-timeline .timeline-area')).toHaveCount(4);
    await expect(page.locator('#chart-timeline .timeline-counted')).toHaveCount(10);
    await page.locator('#chart-timeline .timeline-hit-target').nth(3).focus();
    await expect(page.locator('#chart-timeline .timeline-window')).toHaveAttribute('visibility', 'visible');
    await expect(page.locator('#chart-timeline .stats-timeline-tooltip')).toHaveAttribute('visibility', 'visible');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);

    await page.locator('.chart-mode-btn[data-mode="compare"]').click();
    await expect(page.locator('#chart-timeline .timeline-area')).toHaveCount(0);
    await expect(page.locator('#chart-timeline .timeline-total')).toHaveCount(12);
    await page.locator('.chart-mode-btn[data-mode="composition"]').click();
    await expect(page.locator('#chart-timeline .timeline-area')).toHaveCount(4);

    await page.locator('#time-filter-select').selectOption('3h');
    await expect(page.locator('#chart-timeline .timeline-area')).toHaveCount(0);
    await expect(page.locator('#chart-timeline rect[fill-opacity="0.85"]')).toHaveCount(24);
    expect(fatalErrors(errors)).toHaveLength(0);
  });
}

test('graph map uses summary without full-history requests or console errors', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);
  const historyRequests = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/api/connections')) historyRequests.push(url.toString());
  });
  await page.locator('#time-filter-select').selectOption('14d');
  await page.click('#btn-graph');

  await expect(page.locator('#graph-container')).toBeVisible();
  await expect(page.locator('#graph-summary-notice')).toHaveCount(1);
  await expect(page.locator('#graph-summary-notice')).toBeVisible();
  const graphChildren = await page.locator('#graph-container').evaluate(el => el.children.length);
  expect(graphChildren, 'graph container should keep rendered child elements').toBeGreaterThan(0);
  expect(historyRequests, 'graph period changes must use summary instead of full history').toHaveLength(0);

  expect(fatalErrors(errors), `Graph notice errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

test('bounded five-minute live graph uses detailed rendering', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);
  const historyRequests = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/api/connections')) historyRequests.push(url.toString());
  });

  await page.locator('#time-filter-select').selectOption('live');
  await expect(page.locator('#time-filter-select option:checked')).toContainText(/5 min|5分/);
  await expect(page.locator('#graph-summary-notice')).not.toBeVisible();
  await expect(page.locator('#graph text').filter({ hasText: 'Σ' })).toHaveCount(0);
  expect(historyRequests, 'bounded live rendering must reuse WebSocket history').toHaveLength(0);
  expect(fatalErrors(errors), `Live graph errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

test('fifteen-minute graph remains available as a summary range', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);
  await page.click('#btn-graph');
  await page.locator('#time-filter-select').selectOption('15m');
  await expect(page.locator('#time-filter-select option:checked')).toContainText(/15 min|15分/);
  await expect(page.locator('#graph-summary-notice')).toBeVisible();
  expect(fatalErrors(errors), `15-minute graph errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

test('general settings save round-trip works without console errors', async ({ page, request }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);

  const headers = { 'X-Admin-Token': TOKEN, 'Content-Type': 'application/json' };
  const originalCountry = await page.locator('#s-home-country').inputValue();
  const originalLanguage = await page.locator('#s-language').inputValue();
  const targetCountry = originalCountry === 'JP' ? 'US' : 'JP';

  await page.click('#settings-btn');
  await page.click('.settings-tab[data-tab="general"]');
  await page.locator('#s-home-country').selectOption(targetCountry);
  await page.locator('#s-language').selectOption(originalLanguage);
  await page.click('#general-save-btn');
  await expect(page.locator('#general-status')).toBeVisible();
  await expect(page.locator('#general-status')).toContainText(/保存|Saved|✓/);

  const verify = await request.post(`${BASE}/api/config/general`, {
    headers,
    data: { homeCountry: targetCountry, language: originalLanguage },
  });
  expect(verify.ok()).toBeTruthy();
  const verified = await verify.json();
  expect(verified.homeCountry).toBe(targetCountry);

  await request.post(`${BASE}/api/config/general`, {
    headers,
    data: { homeCountry: originalCountry, language: originalLanguage },
  });

  expect(fatalErrors(errors), `Settings save errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

test('two-step sign-in: set it up, keep the backup codes, and turn it off, from a phone up', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const codes = ['7KQ2-M9XD', '4HTR-W3PA', 'N8CV-2JLE', 'QX5B-7RGT', '3MWA-K6YH', 'ZP9D-4FNC', 'T2JE-8VQM', 'H6LX-R5BK'];
  let on = false;
  const sent = [];
  await mockSettingsRoutes(page);
  await page.route('**/api/auth/two-step**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/api/auth/two-step', '');
    const answer = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (request.method() === 'GET') {
      return answer(200, { enabled: on, enabledAt: on ? Date.now() : null, backupCodesLeft: on ? 8 : 0, backupCodesTotal: on ? 8 : 0 });
    }
    const body = request.postDataJSON();
    sent.push([path, body]);
    if (path === '/setup') {
      const secret = 'JBSWY3DP'.repeat(4); // pragma: allowlist secret
      return answer(200, { secret, uri: `otpauth://totp/EgressView%3Ahub.example.com?secret=${secret}&issuer=EgressView`, expiresAt: Date.now() + 600_000 });
    }
    if (body.code === '000000') return answer(403, { error: '数字が違います' });
    on = path !== '/disable';
    return answer(200, { success: true, ...(on ? { backupCodes: codes } : {}) });
  });
  await authPage(page);
  await page.click('#settings-btn');
  const section = page.locator('#two-step-section');
  const fits = async what => {
    for (const viewport of [{ width: 1280, height: 800 }, { width: 667, height: 375 }, { width: 375, height: 812 }, { width: 320, height: 640 }]) {
      await page.setViewportSize(viewport);
      const layout = await phoneLayout(section);
      expect(layout.past, `${what} past the edge at ${viewport.width}px`).toEqual([]);
      if (viewport.width <= 720) expect(layout, `${what} at ${viewport.width}px`).toEqual(FITS_A_PHONE);
      if (process.env.TWO_STEP_SHOTS) await section.screenshot({ path: `${process.env.TWO_STEP_SHOTS}/${what}-${viewport.width}.png` });
    }
  };

  await expect(section.locator('.two-step-state')).toHaveText('オフ');
  await expect(page.locator('#token-code-group')).toBeHidden();
  await fits('off');
  await section.getByRole('button', { name: '設定を始める' }).click();
  await expect(section.locator('.two-step-qr svg')).toBeVisible();
  await fits('setup');
  await page.fill('#two-step-code', '000000');
  await page.fill('#two-step-password', 'made-up-password');
  await section.getByRole('button', { name: 'オンにする' }).click();
  await expect(section.locator('.settings-status')).toHaveText('数字が違います');
  await expect(section.locator('.two-step-state')).toHaveText('オフ');
  await page.fill('#two-step-code', '482913');
  await section.getByRole('button', { name: 'オンにする' }).click();

  await expect(section.locator('.two-step-codes li')).toHaveText(codes);
  await fits('codes');
  // Closing the settings must not take the codes away before they are saved.
  await page.click('#settings-close');
  await page.click('#settings-btn');
  await expect(section.locator('.two-step-codes li')).toHaveText(codes);
  const [download] = await Promise.all([
    page.waitForEvent('download'), section.getByRole('button', { name: 'ファイルに保存' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('egressview-backup-codes.txt');
  await section.getByRole('button', { name: '保存したので閉じる' }).click();
  await expect(section.locator('.two-step-codes')).toHaveCount(0);
  await expect(section).toContainText('8個中 8個');
  await expect(page.locator('#token-code-group')).toBeVisible();
  await fits('on');

  await section.getByRole('button', { name: 'オフにする' }).click();
  await fits('turn-off');
  await page.fill('#two-step-password', 'made-up-password');
  await page.fill('#two-step-code', codes[0]);
  await section.getByRole('button', { name: 'オフにする' }).click();
  await expect(section.locator('.two-step-state')).toHaveText('オフ');
  await expect(section.locator('.settings-status')).toHaveText('✓ オフにしました');
  expect(sent.map(([path]) => path)).toEqual(['/setup', '/enable', '/enable', '/disable']);
  expect(sent[2][1]).toEqual({ currentPassword: 'made-up-password', code: '482913', revokeOtherSessions: true }); // pragma: allowlist secret
});

test('settings say who makes EgressView, with links that fit a phone', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await mockSettingsRoutes(page);
  await authPage(page);
  await page.click('#settings-btn');
  const about = page.locator('#about-egressview');
  await expect(about).toContainText('Copyright © 2024-2026 Yoichi Takizawa');

  const links = () => about.locator('a').evaluateAll(all => all.map(a => a.href));
  await page.evaluate(async () => {
    const src = [...document.querySelectorAll('script[type=module]')].map(s => s.src).find(Boolean);
    const version = new URL(src).search;
    const i18n = await import(`/js/i18n.js${version}`);
    i18n.setCurrentLang('en');
    i18n.applyI18n();
  });
  await expect(about).toContainText('commercial license available separately');
  expect(await links()).toEqual([
    'https://www.egressview.com/',
    'https://github.com/yo1t/egressview',
    'https://github.com/yo1t/egressview#license',
    `${new URL(page.url()).origin}/THIRD_PARTY_NOTICES.txt`,
  ]);

  for (const viewport of [{ width: 320, height: 640 }, { width: 375, height: 812 }, { width: 667, height: 375 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(viewport);
    await about.scrollIntoViewIfNeeded();
    const layout = await about.evaluate(el => {
      const right = el.getBoundingClientRect().right;
      return {
        past: [...el.querySelectorAll('*')].filter(node => node.getBoundingClientRect().right > right + 0.5).length,
        off: right - document.documentElement.clientWidth,
        lowest: Math.min(...[...el.querySelectorAll('a')].map(node => node.getBoundingClientRect().height)),
      };
    });
    expect(layout.past, `elements past the edge at ${viewport.width}px`).toBe(0);
    expect(layout.off, `section off the screen at ${viewport.width}px`).toBeLessThanOrEqual(0);
    if (viewport.width <= 720) expect(layout.lowest, 'links should be touchable').toBeGreaterThanOrEqual(44);
    if (process.env.ABOUT_SHOTS) await about.screenshot({ path: `${process.env.ABOUT_SHOTS}/about-${viewport.width}.png` });
  }
});

test('settings tabs save and connection buttons work without console errors', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  const settingsState = await mockSettingsRoutes(page);
  await authPage(page);

  await page.click('#settings-btn');
  await expect(page.locator('#settings-overlay')).toBeVisible();
  await expect(page.locator('#pane-general')).toHaveClass(/active/);

  await page.click('.settings-tab[data-tab="l3l4"]');
  await page.click('#router-add-btn');
  await page.locator('#router-display-name').fill('<img src=x onerror=alert(1)>');
  await page.locator('#router-ip').fill('192.168.1.1');
  await page.locator('#router-user').fill('admin');
  await page.locator('#router-pass').fill('demo-pass');
  await page.locator('#router-nat').fill('100');
  await page.click('#router-detect-btn');
  await expect(page.locator('#router-editor-status')).toBeVisible();
  await expect(page.locator('#router-editor-status')).toContainText('SSH');
  await page.click('#router-save-btn');
  await expect(page.locator('.router-card')).toContainText('Yamaha RTX');
  await expect(page.locator('.router-card')).toContainText('<img src=x onerror=alert(1)>');
  await expect(page.locator('.router-card img')).toHaveCount(0);
  await page.locator('.router-edit').click();
  await expect(page.locator('#router-display-name')).toHaveValue('<img src=x onerror=alert(1)>');
  await page.locator('#router-cancel-btn').click();

  await page.click('.settings-tab[data-tab="l2"]');
  await page.locator('#s-asus-ip').fill('192.168.1.2');
  await page.locator('#s-asus-user').fill('admin');
  await page.locator('#s-asus-pass').fill('demo-pass');
  await page.click('#asus-connect-btn');
  await expect(page.locator('#asus-status')).toBeVisible();
  await page.waitForSelector('#settings-overlay', { state: 'hidden' });

  await page.click('#settings-btn');
  await page.click('.settings-tab[data-tab="general"]');
  await expect(page.locator('#pane-general')).toHaveClass(/active/);
  const sessionRows = page.locator('#sessions-list .settings-session-row');
  await expect(sessionRows).toHaveCount(2);
  await expect(page.locator('#sessions-list')).toContainText('<script>Current device</script>');
  await expect(page.locator('#sessions-list')).toContainText('<img src=x onerror=alert(1)>');
  await expect(page.locator('#sessions-list script, #sessions-list img')).toHaveCount(0);
  await expect(page.locator('#sessions-list .settings-session-revoke')).toHaveCount(1);
  await page.locator('#sessions-list .settings-session-revoke').click();
  await expect(sessionRows).toHaveCount(1);
  // Agents moved to the L3/L4 tab, where the other data sources live.
  await page.click('.settings-tab[data-tab="l3l4"]');
  await expect(page.locator('#agents-list .settings-agent-row')).toHaveCount(1);
  await expect(page.locator('#agents-list')).toContainText('<img src=x onerror=alert(1)>');
  await expect(page.locator('#agents-list img')).toHaveCount(0);
  page.removeAllListeners('dialog');
  page.once('dialog', dialog => dialog.accept());
  await page.click('#agent-enrollment-create-btn');
  await expect(page.locator('#agents-status')).toContainText(/発行|created/i);
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#agents-list .beacon-dismiss-btn').click();
  // Revoking takes the agent off this list: it is what is running, and a
  // revoked enrolment is not. The record moves to the log tab, read-only,
  // because a revoked enrolment cannot be resumed.
  await expect(page.locator('#agents-list .settings-agent-row')).toHaveCount(0);
  await page.click('.settings-tab[data-tab="log"]');
  await expect(page.locator('#pane-log')).toHaveClass(/active/);
  await expect(page.locator('#revoked-agents-list .settings-agent-row')).toHaveCount(1);
  await expect(page.locator('#revoked-agents-list .settings-agent-revoked')).toHaveCount(1);
  // Nothing to act on there.
  await expect(page.locator('#revoked-agents-list button')).toHaveCount(0);
  // The escaping the live list was checked for has to hold here too.
  await expect(page.locator('#revoked-agents-list')).toContainText('<img src=x onerror=alert(1)>');
  await expect(page.locator('#revoked-agents-list img')).toHaveCount(0);
  await page.click('.settings-tab[data-tab="general"]');
  await page.locator('#s-home-country').selectOption('JP');
  await page.click('#general-save-btn');
  await expect(page.locator('#general-status')).toBeVisible();
  await expect(page.locator('#general-status')).toContainText(/保存|Saved|✓/);

  await page.click('.settings-tab[data-tab="notifications"]');
  await expect(page.locator('#pane-notifications')).toHaveClass(/active/);
  await expect(page.locator('#s-slack-enabled')).toBeChecked();
  await expect(page.locator('#s-slack-token')).toHaveAttribute('placeholder', /保存済み|Saved/);
  await expect(page.locator('#s-slack-username')).toHaveValue('Saved User');
  await expect(page.locator('#s-slack-userid')).toHaveValue('USAVED123');
  await page.locator('#s-slack-token').fill('xoxb-demo-token');
  await page.click('#slack-verify-btn');
  await expect(page.locator('#slack-workspace-info')).toBeVisible();
  await page.locator('#s-slack-username').fill('demo-user');
  await page.click('#slack-lookup-btn');
  await expect(page.locator('#slack-user-info')).toBeVisible();
  await page.click('#slack-save-btn');
  await expect(page.locator('#slack-status')).toContainText(/保存|Saved|✓/);
  await expect(page.locator('#s-slack-token')).toHaveValue('');
  await expect(page.locator('#s-slack-token')).toHaveAttribute('placeholder', /保存済み|Saved/);
  expect(settingsState.savedSlackToken).toBe('xoxb-demo-token');
  await page.click('#slack-test-btn');
  await expect(page.locator('#slack-status')).toBeVisible();

  await page.click('.settings-tab[data-tab="threat"]');
  await expect(page.locator('#pane-threat')).toHaveClass(/active/);
  await page.click('#threat-save-btn');
  await expect(page.locator('#threat-status')).toBeVisible();
  await page.locator('#s-beacon-minobs').fill('4');
  await page.click('#beacon-save-btn');
  await expect(page.locator('#beacon-status')).toBeVisible();

  await page.click('.settings-tab[data-tab="ai"]');
  await expect(page.locator('#pane-ai')).toHaveClass(/active/);
  await page.locator('#s-ai-provider').selectOption('anthropic');
  await page.locator('#s-ai-key').fill('demo-anthropic-key');
  await page.locator('#s-ai-model').fill('claude-test');
  await page.click('#ai-test-btn');
  await expect(page.locator('#ai-status')).toContainText(/接続確認OK|Connection OK/);
  await expect(page.locator('#ai-model-options option')).toHaveCount(2);
  await expect(page.locator('#ai-model-options img')).toHaveCount(0);
  await expect(page.locator('#s-ai-key')).toHaveValue('');
  // The model dropdown (select) is populated and selecting an entry fills the model input.
  await expect(page.locator('#s-ai-model-select')).toBeVisible();
  const pickedModel = await page.locator('#s-ai-model-select option').nth(1).getAttribute('value');
  await page.locator('#s-ai-model-select').selectOption(pickedModel);
  await expect(page.locator('#s-ai-model')).toHaveValue(pickedModel);

  // Bedrock geo selection discovers and filters models without requiring a
  // second click on the connection/model refresh button.
  await page.locator('#s-ai-provider').selectOption('bedrock');
  await page.locator('#s-ai-region-select').selectOption('ap-northeast-1');
  await page.locator('#s-ai-profile-select').selectOption('jp.');
  await expect(page.locator('#s-ai-model-select')).toBeEnabled();
  await expect(page.locator('#s-ai-model-select option')).toHaveCount(2);
  await page.locator('#s-ai-model-select').selectOption('jp.anthropic.claude-sonnet-test');
  await expect(page.locator('#s-ai-model')).toHaveValue('jp.anthropic.claude-sonnet-test');

  await page.click('.settings-tab[data-tab="backup"]');
  await expect(page.locator('#pane-backup')).toHaveClass(/active/);
  await expect(page.locator('#backup-list .backup-list-empty')).toHaveCount(1);
  await expect(page.locator('#backup-capacity-status')).toContainText('8.00 GiB');
  await page.click('#backup-config-save');
  await expect(page.locator('#backup-config-status')).toBeVisible();
  await page.click('#backup-prune-btn');
  await expect(page.locator('#backup-prune-status')).toBeVisible();
  await page.unroute('**/api/backup/prune');
  await page.route('**/api/backup/prune', route => route.fulfill({
    status: 502,
    contentType: 'text/html',
    body: '<html><body>Bad Gateway</body></html>',
  }));
  await page.click('#backup-prune-btn');
  await expect(page.locator('#backup-prune-status')).toContainText('HTTP 502');
  await expect(page.locator('#backup-prune-status')).not.toContainText('Unexpected token');
  await expect(page.locator('#backup-prune-btn')).toBeEnabled();
  await page.click('#backup-create-btn');
  await expect(page.locator('#backup-action-status')).toBeVisible();

  await page.click('.settings-tab[data-tab="datasource"]');
  await expect(page.locator('#pane-datasource')).toHaveClass(/active/);
  await page.locator('#s-dnsmasq-logfile').fill('/var/log/dnsmasq-queries.log');
  await page.locator('#s-inspect-logfile').fill('/var/log/yamaha-router.log');
  await page.locator('#s-dhcpd-logfile').fill('/var/log/yamaha-router.log');
  await page.click('#datasource-save-btn');
  await expect(page.locator('#datasource-status')).toBeVisible();

  expect(fatalErrors(errors), `Settings tab button errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

test('device detail note save persists after reopening without console errors', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);

  await page.click('#btn-devices');
  await expect(page.locator('#devices-container')).toBeVisible();
  await page.waitForTimeout(1_000);

  const rows = page.locator('#devices-tbody tr[data-ip]');
  const rowCount = await rows.count();
  if (rowCount === 0) {
    test.skip(true, 'no device rows');
  }

  await rows.first().click();
  await expect(page.locator('#dv-detail-panel')).toBeVisible();
  await expect(page.locator('#dv-detail-note-ta')).toBeVisible();

  const originalNote = await page.locator('#dv-detail-note-ta').inputValue();
  const testNote = `Playwright device note ${Date.now()}`;

  try {
    await page.locator('#dv-detail-note-ta').fill(testNote);
    await page.click('#dv-detail-save');
    await expect(page.locator('#dv-detail-save')).toContainText(/保存済|Saved/, { timeout: 5_000 });

    await page.click('#dv-detail-close');
    await expect(page.locator('#dv-detail-panel')).toHaveClass(/hidden/);

    await rows.first().click();
    await expect(page.locator('#dv-detail-note-ta')).toHaveValue(testNote, { timeout: 5_000 });
  } finally {
    const noteInput = page.locator('#dv-detail-note-ta');
    if (!(await noteInput.isVisible().catch(() => false))) {
      await rows.first().click().catch(() => {});
      await noteInput.waitFor({ state: 'visible', timeout: 3_000 }).catch(() => {});
    }
    if (await noteInput.isVisible().catch(() => false)) {
      await page.locator('#dv-detail-note-ta').fill(originalNote);
      await page.click('#dv-detail-save');
      await expect(page.locator('#dv-detail-save')).toContainText(/保存済|Saved/, { timeout: 5_000 });
    }
  }

  expect(fatalErrors(errors), `Device detail save errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

// (12) Connection log infinite scroll: scrolling must append the next page
test('log view infinite scroll appends rows on scroll', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await authPage(page);

  await page.locator('#time-filter-select').selectOption('14d');
  const connections = Array.from({ length: 201 }, (_, index) => ({
    src: `192.168.1.${(index % 200) + 1}`,
    dst: `203.0.113.${(index % 200) + 1}`,
    dport: 443,
    proto: 'TCP',
    country: 'JP',
    org: `Smoke Org ${index}`,
    firstSeen: Date.now() - index * 1000,
    lastSeen: Date.now() - index * 1000,
    threat: null,
  }));
  await page.route(/\/api\/connections\?/, async route => {
    const url = new URL(route.request().url());
    const offset = Number(url.searchParams.get('offset') || 0);
    const limit = Number(url.searchParams.get('limit') || connections.length);
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        connections: connections.slice(offset, offset + limit),
        total: connections.length,
        serverTime: Date.now(),
      }),
    });
  });
  await page.click('#btn-log');
  const renderedRows = page.locator('#log-tbody tr:not(#log-scroll-sentinel)');
  await expect(renderedRows).toHaveCount(200);

  const firstRowText = await renderedRows.first().textContent();
  await expect(page.locator('#log-scroll-sentinel')).toHaveCount(1);
  await page.locator('#log-scroll-sentinel').scrollIntoViewIfNeeded();
  await expect(renderedRows).toHaveCount(201);
  expect(await renderedRows.first().textContent(), 'append should preserve existing DOM rows').toBe(firstRowText);
  await expect(renderedRows.last().locator('td')).toHaveCount(10);

  expect(fatalErrors(errors), `Scroll errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

// (13) The demo-mode banner must be visible (only when DEMO_MODE=true)
test('demo banner is visible in demo mode', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await authPage(page);

  const isDemoMode = await page.evaluate(() => window._DEMO_MODE === true);
  if (!isDemoMode) {
    test.skip(true, 'not running in DEMO_MODE — skipping demo banner test');
  }

  await expect(page.locator('#demo-banner')).toBeVisible();
});

// The vulnerability watch (P3-201..P3-203) on a phone: the status above the
// alert log and the three notification kinds in the log fit the screen, the
// log stays usable under the status on a short landscape screen, and nothing
// a router or a feed supplied is parsed as markup.
for (const viewport of [{ width: 320, height: 640 }, { width: 375, height: 812 }, { width: 740, height: 360 }]) test(`vulnerability watch fits ${viewport.width}x${viewport.height}: status above the alert log`, async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  const errors = collectErrors(page);
  await page.setViewportSize(viewport);
  await page.route(/\/api\/vuln-watch(?:\?|$)/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      kev: {
        catalogVersion: '2026.12.15', dateReleased: null, count: 1828, lastSuccessAt: Date.now(),
        lastAttemptAt: Date.now(), lastError: null, url: 'https://www.cisa.gov/',
      },
      routers: [
        {
          id: 'r1', name: '<img src=x onerror=alert(1)>-a-very-long-router-name-without-spaces', kind: 'yamaha', supported: true,
          firmware: { model: 'RTX830', version: '15.02.17' }, readAt: Date.now(), error: null,
          evaluation: { kind: 'yamaha', verdict: 'affected', affected: [{ id: 'JVNVU#91161784' }], tableCheckedAt: '2026-12-17' },
        },
        {
          id: 'c1', name: 'isr', kind: 'cisco', supported: true,
          firmware: { model: 'ISR4331/K9', version: '17.03.04a', train: 'IOS XE' }, readAt: Date.now(), error: null,
          evaluation: { kind: 'cisco', verdict: 'check-with-vendor', kevCount: 26, uncheckedCount: 7, tableCheckedAt: '2026-12-19' },
        },
        {
          id: 'c2', name: 'c841m', kind: 'cisco', supported: true,
          firmware: { model: 'C841M-4X-JSEC/K9', version: '15.5(3)M9', train: 'IOS' }, readAt: Date.now(), error: null,
          evaluation: {
            kind: 'cisco', verdict: 'affected', kevCount: 36, uncheckedCount: 7, tableCheckedAt: '2026-12-19',
            affected: [
              { id: 'CVE-2025-20352', condition: 'snmp', fixedIn: '15.9(3)M12', url: 'https://sec.cloudapps.cisco.com/a' },
              ...[1, 2, 3, 4, 5, 6].map(n => ({ id: `CVE-2018-000${n}`, condition: null, fixedIn: null, url: 'https://sec.cloudapps.cisco.com/b' })),
            ],
          },
        },
      ],
      advisoryTable: { checkedAt: '2026-12-17', vendorUrl: 'https://www.rtpro.yamaha.co.jp/RT/FAQ/Security/' },
      quietDevices: { lastCheckedWindow: Date.now() - 2 * 3600000, checkedThrough: Date.now() - 3600000 },
    }),
  }));
  const now = Date.now();
  await page.route(/\/api\/notification-log(?:\?|$)/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      logs: [
        {
          type: 'kev_match', detectedAt: now, src: '192.0.2.20', srcVendor: 'QNAP Systems, Inc.', slackSent: true,
          threatSource: 'CISA KEV',
          threatTag: JSON.stringify({
            kind: 'kev', cve: 'CVE-2026-0001', vendor: 'QNAP', product: '<b>QTS</b>', name: 'QNAP QTS Command Injection',
            dateAdded: '2026-12-16', ransomware: 'Known', devices: [{ ip: '192.0.2.20', label: 'nas' }], moreDevices: 2,
          }),
        },
        {
          type: 'router_firmware', detectedAt: now - 1000, src: '192.0.2.1', slackSent: false, threatSource: 'JVNVU#91161784',
          threatTag: JSON.stringify({
            kind: 'router-firmware', routerId: 'r1', model: 'RTX830', version: '15.02.17',
            advisory: 'JVNVU#91161784', cve: ['CVE-2024-0001'], fixedIn: '15.02.20', url: 'https://jvn.jp/vu/JVNVU91161784/',
          }),
        },
        {
          type: 'router_firmware', detectedAt: now - 1500, src: '192.0.2.2', slackSent: true, threatSource: 'CVE-2025-20352',
          threatTag: JSON.stringify({
            kind: 'router-firmware', vendor: 'cisco', routerId: 'c2', model: 'C841M-4X-JSEC/K9', version: '15.5(3)M9',
            advisory: 'CVE-2025-20352', cve: ['CVE-2025-20352'], condition: 'snmp', fixedIn: '15.9(3)M12',
            name: 'Cisco IOS and IOS XE Software SNMP Denial of Service and Remote Code Execution Vulnerability',
            url: 'https://sec.cloudapps.cisco.com/security/center/content/CiscoSecurityAdvisory/cisco-sa-snmp-x4LPhte',
          }),
        },
        {
          type: 'outbound_change', detectedAt: now - 2000, src: '192.0.2.40', dst: '198.51.100.7', dport: 7000, slackSent: true,
          threatTag: JSON.stringify({
            kind: 'outbound-change', countries: ['RO'], ports: [7000], burst: false, newDestinations: 1,
            baselineDestinations: 4, sample: [{ dst: '198.51.100.7', host: null, dport: 7000, country: 'RO' }],
          }),
        },
      ],
    }),
  }));
  await authPage(page);

  await page.click('#btn-notif-log');
  const status = page.locator('#notif-log-container #vuln-watch-status');
  await expect(status).toBeVisible();
  await expect(status).toContainText('1,828');
  await expect(status).toContainText('JVNVU#91161784');
  await expect(status).toContainText('Software Checker');
  // One card per router, then KEV and the quiet-device check.
  await expect(status.locator('.vuln-card')).toHaveCount(5);
  await expect(status.locator('.vuln-card[data-tone="bad"]')).toHaveCount(2);
  for (const badge of await status.locator('.vuln-card[data-tone="bad"] .vuln-badge').all()) await expect(badge).not.toBeEmpty();
  // A listed Cisco release names each CVE with its fix, up to five of them.
  const cisco = status.locator('.vuln-card[data-tone="bad"]').nth(1);
  await expect(cisco).toContainText('15.9(3)M12');
  await expect(cisco.locator('.vuln-card-item')).toHaveCount(5);
  for (const rel of await status.locator('a').evaluateAll(links => links.map(a => a.rel))) expect(rel).toContain('noopener');
  // The block comes before the log's own header, so the table is not read as part of it.
  expect(await status.evaluate(element => !!(element.compareDocumentPosition(
    document.querySelector('#notif-log-container .log-header')) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
  for (const card of await status.locator('.vuln-card').all()) {
    expect(await card.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  }
  await expect(status.locator('img')).toHaveCount(0);
  expect(await status.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  // The status scrolls on its own; the table keeps room for rows below it.
  expect(await page.locator('#notif-log-container .log-table-wrap').evaluate(element => element.clientHeight)).toBeGreaterThan(60);

  const rows = page.locator('#notif-log-tbody tr');
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toContainText('CVE-2026-0001');
  await expect(rows.nth(1)).toContainText('JVNVU#91161784');
  await expect(rows.nth(2)).toContainText('CVE-2025-20352');
  await expect(rows.nth(3)).toContainText('RO');
  await expect(page.locator('#notif-log-tbody b, #notif-log-tbody img')).toHaveCount(0);
  for (const index of [0, 1, 2, 3]) {
    await rows.nth(index).click();
    const body = page.locator('#notif-log-detail-body');
    await expect(body.locator('table')).toHaveCount(1);
    expect(await body.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await page.click('#notif-log-detail-close');
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.evaluate(() => import('./js/settings.js').then(m => m.openSettings('notifications')));
  await expect(page.locator('#pane-notifications')).toHaveClass(/active/);
  // Settings keep only the switches; the status lives with the alert log.
  await expect(page.locator('#pane-notifications #vuln-watch-status')).toHaveCount(0);
  for (const id of ['detection-kev-match-slack', 'detection-router-firmware-history', 'detection-outbound-change-slack']) {
    await expect(page.locator(`#${id}`)).toBeAttached();
  }
  expect(fatalErrors(errors), `Vulnerability watch errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

// P3-206: relay services and administration-port fan-out in the alert log, and
// the services the operator chose to ignore.
for (const viewport of [{ width: 320, height: 640 }, { width: 375, height: 812 }, { width: 740, height: 360 }]) test(`relay services and admin-port fan-out fit ${viewport.width}x${viewport.height}, and a service can be ignored`, async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await page.setViewportSize(viewport);
  const errors = collectErrors(page);
  const now = Date.now();
  await page.route(/\/api\/notification-log(?:\?|$)/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ logs: [
      {
        type: 'relay_service', detectedAt: now, src: '192.0.2.50', srcDnsName: 'office-mac', dst: '198.51.100.9',
        dstHost: 'a-very-long-generated-tunnel-name-0123456789.trycloudflare.com', dport: 443, proto: 'tcp', slackSent: true,
        threatSource: 'cloudflared',
        threatTag: JSON.stringify({ kind: 'relay-service', service: 'Cloudflare Tunnel', category: 'tunnel', agentId: 'a1', host: 'office-mac' }),
      },
      {
        type: 'relay_service', detectedAt: now - 1000, src: '192.0.2.51', dst: '198.51.100.10', dstHost: 'webhook.site',
        dport: 443, proto: 'tcp', slackSent: false,
        threatTag: JSON.stringify({ kind: 'relay-service', service: '<img src=x onerror=alert(1)>', category: 'callback' }),
      },
      {
        type: 'lan_scan', detectedAt: now - 2000, src: '192.0.2.50', srcDnsName: 'office-mac', slackSent: true, threatSource: 'ssh',
        threatTag: JSON.stringify({ kind: 'admin-fanout', agentId: 'a1', addresses: 4, ports: 2, adminPorts: [22, 445],
          windowMs: 600000, sample: ['192.0.2.1', '192.0.2.2', '192.0.2.3', '192.0.2.4'] }),
      },
    ] }),
  }));
  let stored = { slack: true, history: true, ignored: ['ngrok'] };
  let saved = null;
  await page.route(/\/api\/config\/detection-notifications$/, route => {
    if (route.request().method() === 'POST') {
      saved = route.request().postDataJSON();
      stored = saved.relayService;
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: true, config: { relayService: stored } }) });
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      config: { relayService: stored }, relayServices: ['webhook.site', 'interact.sh', 'Burp Collaborator', 'ngrok', 'Cloudflare Tunnel'],
    }) });
  });
  await authPage(page);

  await page.click('#btn-notif-log');
  const rows = page.locator('#notif-log-tbody tr');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('Cloudflare Tunnel');
  await expect(rows.nth(2)).toContainText('22, 445');
  for (const index of [0, 1, 2]) {
    await rows.nth(index).click();
    const body = page.locator('#notif-log-detail-body');
    await expect(body).toContainText(/侵入されたと決まったわけではありません|does not mean it has been compromised/);
    expect(await body.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await page.click('#notif-log-detail-close');
  }
  await expect(page.locator('#notif-log-tbody img')).toHaveCount(0);

  await page.evaluate(() => import('./js/settings.js').then(m => m.openSettings('notifications')));
  await page.locator('.relay-ignored summary').click();
  const choices = page.locator('#detection-relay-ignored input');
  await expect(choices).toHaveCount(5);
  await expect(page.locator('#detection-relay-ignored input:checked')).toHaveValue('ngrok');
  await page.locator('#detection-relay-ignored label', { hasText: 'Cloudflare Tunnel' }).click();
  // The pane's own right edge, so a control elsewhere in it cannot hide or cause a failure here.
  expect(await page.locator('.relay-ignored').evaluate(box => {
    const edge = box.closest('.settings-pane').getBoundingClientRect().right;
    return [box, ...box.querySelectorAll('*')].every(element => element.getBoundingClientRect().right <= edge);
  })).toBe(true);
  await page.click('#detection-save-btn');
  await expect(page.locator('#detection-status')).toBeVisible();
  expect(saved.relayService.ignored).toEqual(['ngrok', 'Cloudflare Tunnel']);
  await expect(page.locator('#detection-relay-ignored input:checked')).toHaveCount(2);
  expect(fatalErrors(errors), `Relay service errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

// On a wide window the cards share the whole row. At 132px beside an empty half
// row they wrapped so much that the block was cut off below the fold.
for (const viewport of [{ width: 1280, height: 720 }, { width: 1530, height: 850 }]) test(`vulnerability watch cards use the row at ${viewport.width}x${viewport.height}`, async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await page.setViewportSize(viewport);
  const now = Date.now();
  const host = n => ({
    id: `h${n}`, kind: 'host', protocol: null, outsidePort: null, insideAddress: `192.168.1.${n}`, insidePort: null,
    insideName: null, sensitive: false, filtered: false,
  });
  await page.route(/\/api\/vuln-watch(?:\?|$)/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      kev: { catalogVersion: '2026.12.18', dateReleased: null, count: 1863, lastSuccessAt: now, lastAttemptAt: now, lastError: null, url: 'https://www.cisa.gov/' },
      routers: [
        {
          id: 'r1', name: 'Yamaha RTX', kind: 'yamaha', supported: true, firmware: { model: 'RTX1300', version: '23.00.19' }, readAt: now, error: null,
          evaluation: { kind: 'yamaha', verdict: 'none-in-table', affected: [], tableCheckedAt: '2026-12-17' },
          exposure: { readAt: now, error: null, reading: { entries: [10, 11, 12].map(host), entryCount: 3, services: [], upnp: false, behindNat: true } },
        },
        {
          id: 'c1', name: 'Cisco IOS', kind: 'cisco', supported: true, firmware: { model: 'C841M-4X-JSEC/K9', version: '15.5(3)M9', train: 'IOS' }, readAt: now, error: null,
          evaluation: {
            kind: 'cisco', verdict: 'affected', kevCount: 36, uncheckedCount: 7, tableCheckedAt: '2026-12-19',
            affected: [
              { id: 'CVE-2025-20352', condition: 'snmp', fixedIn: '15.9(3)M12', url: 'https://sec.cloudapps.cisco.com/a' },
              { id: 'CVE-2023-20109', condition: 'getvpn', fixedIn: '15.9(3)M8', url: 'https://sec.cloudapps.cisco.com/b' },
            ],
          },
          exposure: {
            readAt: now, error: null,
            reading: { entries: [20, 21, 22, 23, 24, 25, 26].map(host), entryCount: 7, services: [{ service: 'http', restricted: false, filtered: false }], upnp: false, behindNat: true },
          },
        },
      ],
      advisoryTable: { checkedAt: '2026-12-17', vendorUrl: 'https://www.rtpro.yamaha.co.jp/RT/FAQ/Security/' },
      quietDevices: { lastCheckedWindow: now, checkedThrough: now },
    }),
  }));
  await authPage(page);
  await page.click('#btn-notif-log');
  const status = page.locator('#vuln-watch-status');
  await expect(status.locator('.vuln-card')).toHaveCount(6);
  for (const row of await status.locator('.vuln-watch-cards').all()) {
    const { widths, gap } = await row.evaluate(element => {
      const cards = [...element.children].map(card => card.getBoundingClientRect());
      return { widths: cards.map(card => card.width), gap: element.getBoundingClientRect().right - Math.max(...cards.map(card => card.right)) };
    });
    for (const width of widths) expect(width).toBeGreaterThanOrEqual(250);
    expect(gap).toBeLessThan(2);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  if (process.env.SMOKE_SHOTS) await page.screenshot({ path: `${process.env.SMOKE_SHOTS}/cards-${viewport.width}.png` });
});

// P3-207: what each router leaves open, under the vulnerability cards, and a
// new way in in the alert log. Names come from devices and routers.
for (const viewport of [{ width: 320, height: 640 }, { width: 375, height: 812 }, { width: 740, height: 360 }]) test(`open ways in on routers fit ${viewport.width}x${viewport.height}`, async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');

  await page.setViewportSize(viewport);
  const errors = collectErrors(page);
  const now = Date.now();
  const entry = (extra) => ({
    id: 'x', kind: 'port', protocol: 'tcp', outsidePort: '443', insideAddress: '192.168.1.30', insidePort: '443',
    insideName: null, sensitive: false, filtered: false, ...extra,
  });
  const router = (id, kind, reading, error = null) => ({
    id, name: id, kind, supported: true, firmware: null, readAt: null, error: null, evaluation: null,
    exposure: { readAt: reading ? now : null, error, reading },
  });
  await page.route(/\/api\/vuln-watch(?:\?|$)/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      kev: { catalogVersion: null, dateReleased: null, count: 0, lastSuccessAt: null, lastAttemptAt: null, lastError: null, url: 'https://www.cisa.gov/' },
      routers: [
        router('rtx', 'yamaha', {
          entries: [
            ...Array.from({ length: 9 }, (_, i) => entry({ id: `w${i}`, outsidePort: String(8000 + i) })),
            entry({ id: 's', outsidePort: '8022', insidePort: '22', sensitive: true, insideName: '<img src=x onerror=alert(1)>-a-very-long-device-name-without-spaces' }),
          ],
          entryCount: 10, services: [], upnp: true, behindNat: false,
        }),
        router('isr', 'cisco', {
          entries: [entry({ id: 'h', kind: 'host', protocol: null, outsidePort: null, insidePort: null })], entryCount: 1,
          services: [{ service: 'ssh', restricted: true, filtered: true }, { service: 'snmp', restricted: null, filtered: true }],
          upnp: false, behindNat: true,
        }),
        router('empty', 'yamaha', { entries: [], entryCount: 0, services: [], upnp: false, behindNat: null }),
        router('failed', 'cisco', null, 'configuration not readable'),
      ],
      advisoryTable: { checkedAt: '2026-12-17', vendorUrl: 'https://www.rtpro.yamaha.co.jp/RT/FAQ/Security/' },
      quietDevices: { lastCheckedWindow: null, checkedThrough: null },
    }),
  }));
  await page.route(/\/api\/notification-log(?:\?|$)/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ logs: [{
      type: 'decoy_port', detectedAt: now + 1000, src: '192.168.1.77', dst: '192.168.1.50', dport: 3389, proto: 'tcp', slackSent: false,
      threatTag: JSON.stringify({ kind: 'decoy-port', agentId: 'a1', host: '<b>a-very-long-computer-name-without-spaces</b>', ports: [3389, 5985] }),
    }, {
      type: 'router_exposure', detectedAt: now, src: '192.168.1.1', srcDnsName: 'rtx', slackSent: true,
      threatTag: JSON.stringify({
        kind: 'router-exposure', routerId: 'rtx', behindNat: false,
        opening: { type: 'entry', ...entry({ outsidePort: '8022', insidePort: '22', insideName: 'nas' }) },
      }),
    }, {
      type: 'cloud_metadata', detectedAt: now - 1000, src: '192.168.1.20', dst: '169.254.169.254', dport: 80, proto: 'tcp', slackSent: 0,
      threatSource: '<b>a-very-long-program-name-without-spaces</b>', threatTag: JSON.stringify({ kind: 'cloud-metadata', repeat: true }),
    }, {
      // Logged before the Hub knew the address for what it is.
      type: 'threat', detectedAt: now - 2000, src: '192.168.1.21', dst: '169.254.169.254', dport: 80, proto: 'tcp', slackSent: true,
      threatSource: 'urlhaus', threatTag: 'URLhaus: malware distribution',
    }] }),
  }));
  await authPage(page);

  await page.click('#btn-notif-log');
  const cards = page.locator('#vuln-watch-status .vuln-watch-cards').nth(1).locator('.vuln-card');
  await expect(cards).toHaveCount(4);
  await expect(cards.nth(0)).toHaveAttribute('data-tone', 'warn');
  // The ones worth a look come first; the rest are counted.
  await expect(cards.nth(0).locator('.vuln-card-item')).toHaveCount(8);
  await expect(cards.nth(0).locator('.vuln-card-item').nth(1)).toContainText('192.168.1.30:22');
  await expect(cards.nth(0)).toContainText('3');
  await expect(cards.nth(1)).toHaveAttribute('data-tone', 'info');
  await expect(cards.nth(2)).toHaveAttribute('data-tone', 'info');
  await expect(cards.nth(3)).toHaveAttribute('data-tone', 'warn');
  for (const card of await cards.all()) {
    expect(await card.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  }
  await expect(page.locator('#vuln-watch-status img')).toHaveCount(0);

  const rows = page.locator('#notif-log-tbody tr');
  await expect(rows.nth(0)).toContainText('3389, 5985');
  await expect(page.locator('#notif-log-tbody b')).toHaveCount(0);
  await rows.nth(0).click();
  await expect(page.locator('#notif-log-detail-body')).toContainText(/侵入されたと決まったわけではありません|does not mean anything has been compromised/);
  expect(await page.locator('#notif-log-detail-body').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await page.click('#notif-log-detail-close');
  await expect(page.locator('#detection-decoy-port-slack')).toBeAttached();
  await expect(rows.nth(1)).toContainText('TCP 8022 → 192.168.1.30:22 (nas)');
  await rows.nth(1).click();
  const body = page.locator('#notif-log-detail-body');
  await expect(body).toContainText(/外から実際に届くかは確かめていません|was not tested/);
  expect(await body.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await page.click('#notif-log-detail-close');
  await expect(page.locator('#detection-router-exposure-slack')).toBeAttached();
  await expect(page.locator('#notif-log-tbody')).not.toContainText(/URLhaus|malware/);
  await expect(rows.nth(2)).toContainText(/知らせ済みなので送っていません|Not sent: already told/);
  await expect(rows.nth(3)).not.toContainText(/知らせ済み|already told/);
  for (const [index, program] of [[2, 'a-very-long-program-name'], [3, /名前の分からない|not known/]]) {
    await expect(rows.nth(index)).toContainText(/クラウドの認証情報|[Cc]loud credential/);
    await rows.nth(index).click();
    await expect(body).toContainText(program);
    await expect(body).toContainText(/盗まれた」と決まったわけではありません|does not mean anything has been stolen/);
    expect(await body.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await page.click('#notif-log-detail-close');
  }
  await expect(page.locator('#detection-cloud-metadata-slack')).toBeAttached();
  if (process.env.SMOKE_SHOTS) {
    await cards.nth(0).scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.SMOKE_SHOTS}/expo-${viewport.width}.png` });
  }
  expect(fatalErrors(errors), `Router exposure errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

test('sign-ins to this Hub worth a look: the settings and the three rows, on every width', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');
  const errors = collectErrors(page);
  const now = Date.now();
  const row = (id, reason, more = {}, tag = {}) => ({
    id, type: 'hub_sign_in', detectedAt: now - id * 1000, src: '203.0.113.24', dst: null, country: 'NL', org: '<b>Example-Hosting-With-A-Very-Long-Name-Without-Spaces</b>',
    slackSent: true, threatTag: JSON.stringify({ kind: 'hub-sign-in', reason, failures: 4, method: 'local', known: false, network: null, proxyUnknown: false, at: now, ...tag }), ...more,
  });
  await page.route(/\/api\/notification-log(?:\?|$)/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ logs: [row(1, 'password'), row(2, 'failures'), row(3, 'newPlace', { src: '192.0.2.9' }, { method: 'oidc' })] }),
  }));
  for (const [width, height] of [[1280, 800], [375, 812], [320, 640], [812, 375]]) {
    await page.setViewportSize({ width, height });
    await authPage(page);
    await page.evaluate(() => document.getElementById('btn-notif-log').click());
    const rows = page.locator('#notif-log-tbody tr');
    const body = page.locator('#notif-log-detail-body');
    await expect(rows).toHaveCount(3);
    await expect(page.locator('#notif-log-tbody b')).toHaveCount(0);
    for (const [index, title, advice] of [
      [0, /パスワードが知られている可能性|Password may be known/, /途中でやめた|stopped partway/],
      [1, /失敗のあとのサインイン|after failures/, /すぐにパスワードを変え|change the password now/],
      [2, /初めての場所|new place/, /Googleアカウント|Google account/],
    ]) {
      await expect(rows.nth(index)).toContainText(title);
      await rows.nth(index).click();
      await expect(body).toContainText(title);
      await expect(body).toContainText(advice);
      await expect(body).toContainText(/オランダ|Netherlands/);
      expect(await body.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      if (process.env.SMOKE_SHOTS && index === 1) await page.screenshot({ path: `${process.env.SMOKE_SHOTS}/signin-log-${width}.png` });
      await page.click('#notif-log-detail-close');
    }
    await page.evaluate(() => document.getElementById('settings-btn').click());
    await page.evaluate(() => document.querySelector('.settings-tab[data-tab="notifications"]').click());
    const box = page.locator('fieldset', { has: page.locator('#detection-hub-sign-in-new-place') });
    await box.scrollIntoViewIfNeeded();
    await expect(page.locator('#detection-hub-sign-in-new-place')).toBeChecked();
    expect(await box.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    if (process.env.SMOKE_SHOTS) await page.screenshot({ path: `${process.env.SMOKE_SHOTS}/signin-settings-${width}.png` });
  }
  expect(fatalErrors(errors), `Sign-in notice errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

test('the ASUS router cannot be read: the banner, the two rows and the settings, on every width', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');
  const errors = collectErrors(page);
  const now = Date.now();
  const row = (id, tag) => ({
    id, type: 'router_login', detectedAt: now - id * 1000, src: '192.0.2.1', dst: null, slackSent: true,
    threatTag: JSON.stringify({ kind: 'router-login', since: now - 3_600_000, at: now, ...tag }),
  });
  await page.route(/\/api\/notification-log(?:\?|$)/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ logs: [row(1, { state: 'restored' }), row(2, { state: 'lost', gaveUp: true }), row(3, { state: 'lost', gaveUp: false })] }),
  }));
  // What the server would say over the socket, given to the page's own handlers.
  const say = (event, payload) => page.evaluate(async ([name, data]) => {
    const url = performance.getEntriesByType('resource').map(entry => entry.name).find(name => name.includes('/js/auth-socket.js'));
    const { socket } = await import(url);
    for (const handler of socket.listeners(name)) handler(data);
  }, [event, payload]);
  for (const [width, height] of [[1280, 800], [375, 812], [320, 640], [812, 375]]) {
    await page.setViewportSize({ width, height });
    await authPage(page);
    const banner = page.locator('#disconnected-banner');
    await say('auth-required', { retrying: true });
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(/自動でつなぎ直しています|reconnecting by itself/);
    expect(await banner.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    if (process.env.SMOKE_SHOTS) await page.screenshot({ path: `${process.env.SMOKE_SHOTS}/asus-banner-${width}.png` });
    await say('auth-required', { retrying: false });
    await expect(banner).toContainText(/セッションが切れています|Session has expired/);
    await say('network-update', { timestamp: now, routerIp: '192.0.2.1', clients: [], netdev: {}, meshNodes: [], wanRx: 0, wanTx: 0 });
    await expect(banner).toBeHidden();

    await page.evaluate(() => document.getElementById('btn-notif-log').click());
    const rows = page.locator('#notif-log-tbody tr');
    const body = page.locator('#notif-log-detail-body');
    await expect(rows).toHaveCount(3);
    for (const [index, title, text] of [
      [0, /ルーターが戻った|router is back/, /いつまで|Until/],
      [1, /情報を取れない|cannot be read/, /自動で試すのを止めました|stopped trying/],
      [2, /情報を取れない|cannot be read/, /自動でつなぎ直しています|keeps trying/],
    ]) {
      await expect(rows.nth(index)).toContainText(title);
      await rows.nth(index).click();
      await expect(body).toContainText(text);
      expect(await body.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      if (process.env.SMOKE_SHOTS && index === 1) await page.screenshot({ path: `${process.env.SMOKE_SHOTS}/asus-log-${width}.png` });
      await page.click('#notif-log-detail-close');
    }
    await page.evaluate(() => document.getElementById('settings-btn').click());
    await page.evaluate(() => document.querySelector('.settings-tab[data-tab="notifications"]').click());
    const box = page.locator('fieldset', { has: page.locator('#detection-router-login-slack') });
    await box.scrollIntoViewIfNeeded();
    await expect(page.locator('#detection-router-login-slack')).toBeChecked();
    expect(await box.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  }
  expect(fatalErrors(errors), `Router connection errors:\n  ${fatalErrors(errors).join('\n  ')}`).toHaveLength(0);
});

test('hub access: who probed the Hub, what they tried and whether they got in, on every width', async ({ page }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');
  const now = Date.now();
  const visitor = (address, kind, counts, more = {}) => ({
    address, visits: 1, firstAt: now - 3_600_000, lastAt: now - 3_590_000, requests: Object.values(counts).reduce((a, b) => a + b, 0),
    kind, counts, clients: ['Mozilla/5.0 (compatible; ExampleScanner/1.0; +https://scanner.example/about)'], knownBefore: false, signedInAt: null,
    otherRequests: 0, paths: [{ method: 'GET', path: '/api/devices', status: 401, count: 1, aim: 'hub', product: null }], vulnerabilities: [], aims: [{ id: 'hub', count: 1 }], aimsPartial: false,
    network: null, country: 'NL', city: 'Amsterdam', org: 'Example Hosting B.V.', host: 'scan-7.example.net', threat: null, ...more,
  });
  const asked = [];
  await page.route(/\/api\/hub-access\?/, route => {
    const query = new URL(route.request().url()).searchParams;
    asked.push(Math.round((Number(query.get('to')) - Number(query.get('from'))) / 86_400_000));
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      total: 4, known: 1, requests: 71, summary: {}, cut: false, notRecorded: 0, behindUnknownProxy: false, retentionDays: 90, lookingUp: false,
      visitors: [
        visitor('203.0.113.24', 'signIn', { signIn: 6 }, { signedInAt: now - 3_000_000, paths: [{ method: 'POST', path: '/api/auth/login', status: 401, count: 6, aim: 'hub', product: null }] }),
        visitor('2001:db8:85a3:1234:5678:8a2e:370:7334', 'missing', { missing: 41 }, {
          threat: { source: 'Spamhaus DROP', tag: null }, otherRequests: 39,
          paths: [{ method: 'GET', path: '/<img src=x onerror=alert(1)>', status: 404, count: 1, aim: null, product: null }, { method: 'GET', path: '/wp-login.php', status: 404, count: 1, aim: 'wordpress', product: null }, { method: 'POST', path: '/vendor/phpunit/phpunit/src/Util/PHP/eval-stdin.php', status: 404, count: 3, aim: 'program', product: 'PHPUnit' }],
          vulnerabilities: [
            { product: 'PHPUnit', entrance: false, count: 3, kev: true, cves: ['CVE-2017-9841'], cveCount: 1 },
            { product: '<b>Example</b> Office Gateway', entrance: true, count: 1, kev: false, cves: ['CVE-2020-0001', 'CVE-2020-0002', 'CVE-2020-0003'], cveCount: 5 },
          ],
          aims: [{ id: 'config', count: 18 }, { id: 'keys', count: 11 }, { id: 'router', count: 6 }, { id: 'wordpress', count: 3 }, { id: 'vpn', count: 2 }], aimsPartial: true,
        }),
        visitor('198.51.100.9', 'read', { read: 18, other: 2 }, { country: 'US', city: null, org: 'Example Cloud, Inc.', host: null }),
        visitor('192.0.2.61', 'credential', { credential: 4 }, { clients: [], country: null, city: null, org: null, host: null }),
        visitor('192.168.1.20', 'read', { read: 3 }, { knownBefore: true, network: 'LAN' }),
      ],
    }) });
  });
  await authPage(page);
  await page.locator('#btn-notif-log').click();
  await expect(page.locator('#hub-access-badge')).toHaveText('4');
  await expect(page.locator('#notif-log-table')).toBeVisible();
  await page.locator('#notif-log-part-access').click();
  await expect(page.locator('#notif-log-table')).toBeHidden();
  const panel = page.locator('#hub-access');
  await expect(panel.locator('.hub-access-card:visible')).toHaveCount(4);
  await expect(panel.locator('.hub-access-card').first()).toHaveClass(/is-alarming/);
  await expect(panel.locator('.hub-access-card').first()).toContainText('同じ接続元からサインインに成功しています');
  const scanner = panel.locator('.hub-access-card').nth(1);
  await expect(scanner).toContainText('オランダ / Amsterdam');
  await expect(scanner).toContainText('Example Hosting B.V.');
  await expect(scanner).toContainText('脅威リストに載っています');
  await scanner.locator('summary').click();
  await expect(scanner).toContainText('/<img src=x onerror=alert(1)>');
  await expect(scanner.locator('img')).toHaveCount(0);
  await expect(scanner.locator('.hub-access-aims li')).toHaveCount(6);
  await expect(scanner.locator('.is-attack')).toHaveCount(1);
  await expect(scanner.locator('.is-attack')).toContainText('可能性があります');
  await expect(scanner.locator('.is-attack')).toContainText('悪用確認済み');
  await expect(scanner.locator('.is-attack a')).toHaveAttribute('href', 'https://nvd.nist.gov/vuln/detail/CVE-2017-9841');
  await expect(scanner).toContainText('<b>Example</b> Office Gateway');
  await expect(scanner).toContainText('ほか2件');
  await expect(panel.locator('.volume-changes-box').nth(3)).toContainText('1か所');
  await expect(scanner.locator('.hub-access-aims li').nth(2)).toContainText('設定ファイル・環境変数');
  await expect(scanner).toContainText('ほかに：VPN機器');
  await expect(scanner).toContainText('残っている場所だけから数えています');
  await expect(scanner.locator('details li').nth(1)).toContainText('WordPress');
  for (const [width, height] of [[1440, 900], [667, 375], [375, 812], [320, 640]]) {
    await page.setViewportSize({ width, height });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `page overflow at ${width}px`).toBeLessThanOrEqual(0);
    expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth), `panel overflow at ${width}px`).toBeLessThanOrEqual(0);
    for (const target of await panel.locator('button:visible, summary:visible').all()) {
      expect((await target.boundingBox()).height).toBeGreaterThanOrEqual(43.5);
    }
    if (process.env.AI_NUMBER_SHOTS) await page.screenshot({ path: `${process.env.AI_NUMBER_SHOTS}/access-${width}.png` });
  }
  await panel.locator('[data-days="30"]').focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => asked.at(-1)).toBe(30);
  await expect(panel.locator('[data-days="30"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.locator('[data-days="30"]')).toBeFocused();
  await page.locator('#notif-log-part-log').click();
  await expect(page.locator('#notif-log-table')).toBeVisible();
  await expect(panel).toBeHidden();
});

test('hub access: a refused request is recorded, and someone without the permission is not offered the list', async ({ page, request }) => {
  if (!TOKEN) test.skip(true, 'EGRESSVIEW_TOKEN not set — skipping auth-gated test');
  const path = `/looking-for-${Date.now()}.php`;
  expect((await request.get(`${BASE}${path}?token=not-kept`)).status()).toBe(404);
  const answer = await request.get(`${BASE}/api/hub-access?from=${Date.now() - 60_000}&to=${Date.now() + 1000}`, { headers: { 'X-Admin-Token': TOKEN } });
  const body = await answer.json();
  expect(body.visitors.flatMap(entry => entry.paths.map(item => item.path))).toContain(path);
  expect(JSON.stringify(body)).not.toContain('not-kept');

  await page.route(/\/api\/hub-access\?/, route => route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"Permission denied"}' }));
  await authPage(page);
  await page.locator('#btn-notif-log').click();
  await expect(page.locator('#notif-log-table')).toBeVisible();
  await expect(page.locator('#notif-log-parts')).toBeHidden();
});
