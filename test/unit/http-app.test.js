'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Readable, Writable } = require('node:stream');
const fs = require('node:fs');
const path = require('node:path');

const {
  agentJsonBoundary,
  buildCspHeader,
  createIndexHtmlBase,
  injectIndexBootstrap,
  registerHealthRoutes,
  resolveIndexBasePath,
  setSecurityHeaders,
  serializeI18nModule,
} = require('../../src/http-app');
const { AGENT_INGEST_MAX_BODY_BYTES } = require('../../src/agent-ingest-schema');
const { createTrustProxy } = require('../../src/proxy-trust');
const { createHealthState } = require('../../src/health-state');
const express = require('express');

function request(app, url, { headers = {}, remoteAddress, method = 'GET', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.from(body);
    const req = new Readable({ read() { if (payload) this.push(payload); this.push(null); } });
    req.method = method;
    req.url = url;
    req.headers = { ...headers };
    if (payload) {
      req.headers['content-type'] ||= 'application/json';
      req.headers['content-length'] = String(payload.length);
    }
    const res = new http.ServerResponse(req);
    const chunks = [];
    const socket = new Writable({
      write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); },
    });
    socket.cork = () => {};
    socket.uncork = () => {};
    socket.setTimeout = () => {};
    socket.destroy = () => {};
    if (remoteAddress) socket.remoteAddress = remoteAddress;
    req.socket = socket;
    req.connection = socket;
    // Express grafts http.IncomingMessage.prototype onto this object, so destroying
    // the stream would run IncomingMessage._destroy against a request that has none
    // of the internal fields that method assumes. Since Node 26.7.0 its abort path
    // detaches a listener from an undefined socket and throws. This is a plain
    // Readable standing in for a request, so give it a plain teardown.
    req._destroy = (error, done) => done(error);
    res.assignSocket(socket);
    res.on('finish', () => {
      const raw = Buffer.concat(chunks).toString();
      const [headers, ...parts] = raw.split('\r\n\r\n');
      resolve({
        status: res.statusCode,
        headers: headers.toLowerCase(),
        body: JSON.parse(parts.join('\r\n\r\n') || 'null'),
      });
    });
    app.handle(req, res, reject);
  });
}

describe('Agent JSON boundary', () => {
  function makeApp() {
    const app = express();
    app.use('/api/agent/ingest', agentJsonBoundary);
    // Stands in for the real route to exercise the body-parser boundary, so
    // it answers in the shape the real one does. A stand-in that returns
    // something the server never returns is a small piece of fiction, and the
    // response-contract gate reads it as the server breaking its contract.
    app.post('/api/agent/ingest', (_req, res) => res.json({
      batchId: 'test-batch', accepted: 0, duplicate: 0, rejected: 0,
      receivedAt: 0, replayed: false,
    }));
    app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));
    return app;
  }

  it('accepts uncompressed JSON within the dedicated limit', async () => {
    const response = await request(makeApp(), '/api/agent/ingest', {
      method: 'POST',
      body: JSON.stringify({ ok: true }),
    });
    assert.equal(response.status, 200);
  });

  it('rejects oversized and compressed bodies before route handling', async () => {
    const oversized = await request(makeApp(), '/api/agent/ingest', {
      method: 'POST',
      body: JSON.stringify({ padding: 'x'.repeat(AGENT_INGEST_MAX_BODY_BYTES) }),
    });
    assert.equal(oversized.status, 413);

    const compressed = await request(makeApp(), '/api/agent/ingest', {
      method: 'POST',
      headers: { 'content-encoding': 'gzip' },
      body: JSON.stringify({ ok: true }),
    });
    assert.equal(compressed.status, 415);
  });
});

describe('Agentの候補一覧の本文', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'http-app.js'), 'utf8');

  it('64 KBの共通の読み込みを通さず、認証の後に512 KiBまで読む', () => {
    // 150 entries with long names and notes need more than 64 KB, and a
    // body that size is read only once the Agent is known, as ingest is.
    assert.match(source, /req\.path === '\/agent\/ingest' \|\| req\.path === '\/agent\/outbound-candidates'\s*\|\| req\.path === '\/agent\/notification-mutes'/);
    const permissions = source.indexOf("app.use('/api', enforceApiPermissions);");
    const boundary = source.indexOf("app.use(['/api/agent/outbound-candidates', '/api/agent/notification-mutes']");
    assert.ok(permissions > 0 && boundary > permissions, 'the body must be read after authentication');
  });
});

describe('serializeI18nModule', () => {
  it('returns an ES module and escapes script-breaking characters', () => {
    const moduleSource = serializeI18nModule({ ja: { x: '</script>\u2028' }, en: { x: 'ok' } });
    assert.match(moduleSource, /^export default /);
    assert.doesNotMatch(moduleSource, /<\/script>/);
    assert.doesNotMatch(moduleSource, /\u2028/);
    assert.match(moduleSource, /\\u003c\/script>/);
    assert.match(moduleSource, /\\u2028/);
  });
});

describe('createIndexHtmlBase', () => {
  it('replaces subpath and asset version placeholders once at startup', () => {
    const html = '<base href="__BASE__/"><script src="/app.js?v=__ASSET_VERSION__"></script>';
    const base = createIndexHtmlBase(html, '/demo', '42', (v) => v);
    assert.equal(base, '<base href="/demo/"><script src="/app.js?v=42"></script>');
  });
});

describe('resolveIndexBasePath', () => {
  it('uses the root base for the public root routes', () => {
    assert.equal(resolveIndexBasePath('/', '/egressview'), '');
    assert.equal(resolveIndexBasePath('/index.html', '/egressview'), '');
    assert.equal(resolveIndexBasePath('/', '/egressview', '/untrusted-prefix'), '');
  });

  it('preserves the configured base for subpath routes', () => {
    assert.equal(resolveIndexBasePath('/egressview/', '/egressview'), '/egressview');
    assert.equal(resolveIndexBasePath('/egressview/index.html', '/egressview'), '/egressview');
    assert.equal(resolveIndexBasePath('/', '/egressview', '/egressview'), '/egressview');
  });
});

describe('injectIndexBootstrap', () => {
  it('injects the nonce bootstrap script before the closing head tag', () => {
    const html = '<html><head><title>x</title></head><body></body></html>';
    const out = injectIndexBootstrap(html, '/sub', true, 'nonce-123', (v) => v);
    assert.match(out, /nonce="nonce-123"/);
    assert.match(out, /window\.BASE_URL = '\/sub'/);
    assert.match(out, /window\._DEMO_MODE = true/);
  });
});

describe('buildCspHeader', () => {
  it('builds the CSP and enables HSTS only for TLS', () => {
    const csp = buildCspHeader('abc', true);
    assert.match(csp.value, /script-src 'self' 'nonce-abc'/);
    assert.doesNotMatch(csp.value, /style-src-attr/);
    assert.doesNotMatch(csp.value, /unsafe-inline/);
    assert.equal(csp.hsts, 'max-age=31536000; includeSubDomains');
  });

  it('omits HSTS for plain HTTP mode', () => {
    const csp = buildCspHeader('abc', false);
    assert.equal(csp.hsts, null);
  });
});

describe('setSecurityHeaders', () => {
  function makeApp({ tlsEnabled = false } = {}) {
    const app = express();
    app.set('trust proxy', createTrustProxy('10.41.0.0/24'));
    app.use((req, res, next) => {
      setSecurityHeaders(req, res, tlsEnabled);
      next();
    });
    app.get('/', (_req, res) => res.json({ ok: true }));
    return app;
  }

  it('sets HSTS for HTTPS forwarded by a trusted proxy', async () => {
    const response = await request(makeApp(), '/', {
      headers: { 'x-forwarded-proto': 'https' },
      remoteAddress: '10.41.0.10',
    });
    assert.match(response.headers, /strict-transport-security: max-age=31536000; includesubdomains/);
  });

  it('does not trust forwarded HTTPS from an untrusted peer', async () => {
    const response = await request(makeApp(), '/', {
      headers: { 'x-forwarded-proto': 'https' },
      remoteAddress: '192.0.2.10',
    });
    assert.doesNotMatch(response.headers, /strict-transport-security/);
  });
});

describe('health endpoints', () => {
  function makeApp() {
    const app = express();
    const healthState = createHealthState();
    registerHealthRoutes(app, healthState);
    return { app, healthState };
  }

  it('reports liveness without exposing runtime details', async () => {
    const { app } = makeApp();
    const response = await request(app, '/healthz');
    assert.equal(response.status, 200);
    assert.match(response.headers, /cache-control: no-store/);
    assert.deepEqual(response.body, { status: 'ok' });
  });

  it('reports readiness only after bootstrap is marked complete', async () => {
    const { app, healthState } = makeApp();
    const starting = await request(app, '/readyz');
    assert.equal(starting.status, 503);
    assert.deepEqual(starting.body, { status: 'not_ready' });

    healthState.markReady();
    const ready = await request(app, '/readyz');
    assert.equal(ready.status, 200);
    assert.deepEqual(ready.body, { status: 'ready' });

    healthState.markNotReady();
    assert.equal((await request(app, '/readyz')).status, 503);
  });

  it('withdraws readiness while a required component is degraded', async () => {
    const { app, healthState } = makeApp();
    healthState.markReady();
    healthState.markDegraded('authentication_audit', 'write_failed');

    const degraded = await request(app, '/readyz');
    assert.equal(degraded.status, 503);
    assert.deepEqual(degraded.body, {
      status: 'degraded',
      components: [{ component: 'authentication_audit', reason: 'write_failed' }],
    });

    healthState.clearDegraded('authentication_audit');
    assert.equal((await request(app, '/readyz')).status, 200);
  });
});
