'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const express = require('express');
const { createHubAccess, kindOf, VISIT_GAP_MS, RETENTION_DAYS, MAX_PATHS, MAX_NAMED_PATHS, MAX_OPEN_VISITS, MAX_ROWS } = require('../../src/hub-access');
const hubAccessRoutes = require('../../src/routes/hub-access');
const { createRegistry } = require('../../src/response-contracts');

const T0 = Date.parse('2026-12-30T00:00:00Z');
const DAY = 86_400_000;
let stores = [];
afterEach(() => { for (const store of stores) store.closeDb(); stores = []; });

function make() {
  const clock = { at: T0 };
  const store = createHubAccess({ now: () => clock.at, fingerprint: value => `hash:${value}` });
  store.initDb(':memory:');
  stores.push(store);
  const hit = (address, path, more = {}) => store.refused(address, { kind: 'read', method: 'GET', path, status: 401, client: 'tool/1.0', ...more });
  return { store, clock, hit, all: () => store.list({ from: 0, to: clock.at + 1 }) };
}

describe('hub-access: 断られた要求の種類', () => {
  const kind = (path, status, more = {}) => kindOf({ path, status, presented: false, passwordAccepted: false, ...more });
  it('答えたものと、ブラウザや監視が自分で取りに来るものは数えない', () => {
    assert.equal(kind('/', 200), null);
    assert.equal(kind('/api/auth/status', 304), null);
    for (const path of ['/favicon.ico', '/robots.txt', '/readyz', '/hub/healthz', '/apple-touch-icon-120x120-precomposed.png']) {
      assert.equal(kind(path, path.includes('readyz') ? 503 : 404), null, path);
    }
  });
  it('パスワード、鍵、存在しない場所、中身の読み取りを分ける', () => {
    assert.equal(kind('/api/auth/login', 401), 'signIn');
    assert.equal(kind('/hub/api/admin/verify', 401), 'signIn');
    assert.equal(kind('/api/auth/login', 401, { passwordAccepted: true }), 'passwordOk');
    assert.equal(kind('/api/auth/login', 429), 'limited');
    assert.equal(kind('/api/agent/ingest', 401, { presented: true }), 'credential');
    assert.equal(kind('/api/devices', 401), 'read');
    assert.equal(kind('/wp-login.php', 404), 'missing');
    assert.equal(kind('/api/auth/oidc/start', 503), 'other');
  });
});

describe('hub-access: 訪問の記録', () => {
  it('同じ接続元の続きは1回の訪問、30分あけば次の訪問にする', () => {
    const { clock, hit, all } = make();
    hit('203.0.113.5', '/api/devices'); clock.at += 1000; hit('203.0.113.5', '/api/notes');
    clock.at += VISIT_GAP_MS; hit('203.0.113.5', '/api/notes');
    const { visitors, total, requests } = all();
    assert.deepEqual([total, requests, visitors.length, visitors[0].visits, visitors[0].requests], [1, 3, 1, 2, 3]);
    assert.deepEqual([visitors[0].firstAt, visitors[0].lastAt], [T0, clock.at]);
    assert.deepEqual(visitors[0].paths[0], { method: 'GET', path: '/api/notes', status: 401, count: 2, aim: 'hub', product: null });
  });

  it('書いたあとに続いた訪問を、二重に数えない', () => {
    const { store, hit, all } = make();
    hit('203.0.113.5', '/a'); store.flush(); hit('203.0.113.5', '/a'); store.flush();
    assert.equal(all().requests, 2);
    assert.equal(all().visitors[0].visits, 1);
  });

  it('いちばん重い種類で並べ、件数はそれぞれ残す', () => {
    const { hit, all } = make();
    hit('203.0.113.5', '/api/devices');
    hit('203.0.113.5', '/api/auth/login', { kind: 'signIn', method: 'POST' });
    assert.equal(all().visitors[0].kind, 'signIn');
    assert.deepEqual(all().visitors[0].counts, { signIn: 1, read: 1 });
    assert.equal(all().summary.signIn, 1);
    assert.equal(all().summary.read, 0);
  });

  const missing = { kind: 'missing', status: 404 };
  it('探していたものを、残さなかった場所も含めて、多い順に数える', () => {
    const { store, clock, hit, all } = make();
    for (let n = 0; n < 70; n += 1) {
      if (n === 60) { store.flush(); clock.at += VISIT_GAP_MS; }
      hit('203.0.113.5', `/old/.env.${n}`, missing);
    }
    hit('203.0.113.5', '/.git/config', missing); hit('203.0.113.5', '/aab8', missing);
    const [visitor] = all().visitors;
    assert.equal(visitor.paths.length, MAX_PATHS);
    assert.deepEqual(visitor.aims, [{ id: 'config', count: 70 }, { id: 'source', count: 1 }]);
    assert.equal(visitor.aimsPartial, false);
  });

  it('何百か所目でも、脆弱性に当たる場所は残し、一覧の先頭に出す', () => {
    const { hit, all } = make();
    for (let n = 0; n < 300; n += 1) { hit('203.0.113.5', `/x${n}`, missing); hit('203.0.113.5', '/x0', missing); }
    hit('203.0.113.5', '/vendor/phpunit/phpunit/src/Util/PHP/eval-stdin.php', missing);
    const [visitor] = all().visitors;
    assert.deepEqual(visitor.vulnerabilities.map(entry => [entry.product, entry.count]), [['PHPUnit', 1]]);
    assert.equal(visitor.paths[0].product, 'PHPUnit');
    assert.equal(visitor.paths.length, MAX_PATHS);
    assert.equal(visitor.requests, visitor.otherRequests + visitor.paths.reduce((sum, entry) => sum + entry.count, 0));
  });

  it('脆弱性に当たる場所だけを送り続けられても、持つ量に上限がある', () => {
    const addresses = Object.keys(require('../../src/data/probe-cves.json').addresses).slice(0, 200);
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-access-')), 'x.db');
    const kept = createHubAccess({ now: () => T0 });
    kept.initDb(file);
    for (const address of addresses) kept.refused('203.0.113.5', { ...missing, method: 'GET', path: address });
    kept.closeDb();
    const db = new Database(file, { readonly: true });
    const held = JSON.parse(db.prepare('SELECT paths FROM hub_access_visits').get().paths).length;
    db.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    assert.equal(held, MAX_PATHS + MAX_NAMED_PATHS);
  });

  it('列を足す前の記録も読め、一部だけから数えたと分かる', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-access-')), 'x.db');
    const old = new Database(file);
    old.exec(`CREATE TABLE hub_access_visits (id INTEGER PRIMARY KEY, address TEXT NOT NULL, startedAt INTEGER NOT NULL, lastAt INTEGER NOT NULL,
      counts TEXT NOT NULL, paths TEXT NOT NULL, clients TEXT NOT NULL, knownBefore INTEGER NOT NULL, signedInAt INTEGER)`);
    const add = old.prepare("INSERT INTO hub_access_visits (address, startedAt, lastAt, counts, paths, clients, knownBefore) VALUES (?, ?, ?, ?, ?, '[]', 0)");
    add.run('203.0.113.5', T0, T0, '{"missing":893}', '[["GET /.env 404",2]]');
    add.run('203.0.113.6', T0, T0, '{"missing":2}', '[["GET /.env 404",2]]');
    old.close();
    const store = createHubAccess({ now: () => T0 });
    store.initDb(file); store.reopen();
    const found = store.list({ from: 0, to: T0 + 1 }).visitors;
    store.closeDb();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    assert.deepEqual(found.map(entry => [entry.address, entry.aims, entry.aimsPartial]).sort(),
      [['203.0.113.5', [{ id: 'config', count: 2 }], true], ['203.0.113.6', [{ id: 'config', count: 2 }], false]]);
  });

  it('狙った可能性のある脆弱性を製品ごとにまとめ、入口を見ただけのものと分ける', () => {
    const { hit, all } = make();
    hit('203.0.113.5', '/vendor/phpunit/phpunit/src/Util/PHP/eval-stdin.php', missing);
    hit('203.0.113.5', '/vendor/phpunit/phpunit/src/Util/PHP/eval-stdin.php', missing);
    hit('203.0.113.5', '/remote/login', missing); hit('203.0.113.5', '/.env', missing);
    const [visitor] = all().visitors;
    assert.deepEqual(visitor.vulnerabilities.map(entry => [entry.product, entry.entrance, entry.count]).sort(), [['Fortinet FortiOS', true, 1], ['PHPUnit', false, 2]]);
    assert.equal(visitor.paths.find(entry => entry.path === '/.env').product, null);
  });

  it('前からサインインしている接続元は分け、件数にも入れない', () => {
    const { store, clock, hit, all } = make();
    store.signedIn('198.51.100.7'); clock.at += 60_000;
    hit('198.51.100.7', '/api/devices'); hit('203.0.113.5', '/api/devices');
    const found = all();
    assert.deepEqual([found.total, found.known], [1, 1]);
    assert.deepEqual(found.visitors.map(v => [v.address, v.knownBefore]), [['203.0.113.5', false], ['198.51.100.7', true]]);
  });

  it('失敗のあとに入れた接続元は、その後の訪問も含めて「前から」にしない', () => {
    const { store, clock, hit, all } = make();
    hit('203.0.113.5', '/api/auth/login', { kind: 'signIn' });
    clock.at += 1000; store.signedIn('203.0.113.5'); const got = clock.at;
    clock.at += VISIT_GAP_MS; hit('203.0.113.5', '/api/devices');
    const { visitors, total } = all();
    assert.deepEqual([total, visitors[0].knownBefore, visitors[0].signedInAt], [1, false, got]);
  });

  it('2段階認証で普通に入った人は出さず、コードで止まった人は最も重く出す', () => {
    const { store, hit, all } = make();
    hit('198.51.100.7', '/api/auth/login', { kind: 'passwordOk' }); store.signedIn('198.51.100.7');
    hit('203.0.113.5', '/api/auth/login', { kind: 'passwordOk' });
    assert.deepEqual(all().visitors.map(v => [v.address, v.kind]), [['203.0.113.5', 'passwordOk']]);
  });

  it('大量の場所や接続元で来られても、持つ量に上限がある', () => {
    const { hit, all } = make();
    for (let n = 0; n < MAX_PATHS + 20; n += 1) hit('203.0.113.5', `/x${n}`);
    const [visitor] = all().visitors;
    assert.deepEqual([visitor.paths.length, visitor.requests, visitor.otherRequests], [MAX_PATHS, MAX_PATHS + 20, 20]);
    for (let n = 0; n < MAX_OPEN_VISITS + 5; n += 1) hit(`2001:db8::${n.toString(16)}`, '/x');
    assert.equal(all().notRecorded, 6);
    assert.equal(all().cut, true);
    assert.ok(all().visitors.length <= 100);
  });

  it('大量に来続けても、日に1回の整理を待たずに行数を抑える', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-access-')), 'x.db');
    const clock = { at: T0 };
    const store = createHubAccess({ now: () => clock.at });
    store.initDb(file);
    for (let wave = 0; wave < 12; wave += 1) {
      for (let n = 0; n < MAX_OPEN_VISITS; n += 1) store.refused(`2001:db8:${wave}::${n.toString(16)}`, { kind: 'missing', method: 'GET', path: '/x', status: 404 });
      store.flush(); clock.at += VISIT_GAP_MS; store.flush();
    }
    store.closeDb();
    const db = new Database(file, { readonly: true });
    const rows = db.prepare('SELECT COUNT(*) n FROM hub_access_visits').get().n;
    db.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    assert.ok(rows > MAX_ROWS - 1000 && rows <= MAX_ROWS, String(rows));
  });

  it('90日を過ぎた訪問を消す', () => {
    const { store, clock, hit, all } = make();
    hit('203.0.113.5', '/x'); store.flush();
    clock.at += RETENTION_DAYS * DAY + 1; store.prune();
    assert.equal(all().visitors.length, 0);
  });
});

describe('hub-access: 受け取りと一覧', () => {
  async function serve(options = {}) {
    const { store } = make();
    const app = express();
    app.set('trust proxy', options.trust ?? (() => true));
    app.use(store.middleware);
    const asked = [];
    const cache = entries => () => new Map(Object.entries(entries));
    const expires = Date.now() + DAY;
    app.use('/api', hubAccessRoutes({
      requireAdmin: (req, _res, next) => { req.actor = 'session:1'; next(); }, hubAccess: store,
      kevCatalog: { knownAmong: cves => new Set(cves.filter(cve => cve === 'CVE-2017-9841')) },
      threatIntel: { matchThreatIntel: address => (address === '203.0.113.5' ? { source: 'Spamhaus DROP' } : null) },
      enrichment: {
        getGeoCache: cache({ '203.0.113.5': { countryCode: 'NL', city: 'Amsterdam', expires } }),
        getRdapCache: cache({ '203.0.113.5': { org: 'Example Hosting', country: 'NL', expires } }),
        getDnsCache: cache({ '203.0.113.5': { host: 'scan.example', expires } }),
        lookupGeoBatch: async list => { asked.push(...list); }, lookupRdapBatch: async () => {}, reverseDns: async () => null,
      },
    }));
    app.post('/api/auth/login', (_req, res) => res.status(401).json({ error: 'refused' }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(done => server.once('listening', done));
    const call = (path, headers = {}, init = {}) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { ...init, headers });
    return { store, asked, call, close: () => server.close() };
  }

  it('誰が何を試したかを、国・持ち主・逆引き・名乗りと一緒に返し、試した値は残さない', async () => {
    const { asked, call, close } = await serve();
    try {
      const from = { 'X-Forwarded-For': '203.0.113.5', 'User-Agent': 'probe/1.0' };
      await call('/.git/config?token=hidden-value', from);
      await call('/api/auth/login', { ...from, 'Content-Type': 'application/json' }, { method: 'POST', body: '{"password":"tried-value"}' }); // pragma: allowlist secret
      await call('/remote/login', from);
      await call('/vendor/phpunit/phpunit/src/Util/PHP/eval-stdin.php', from);
      await call('/x', { 'X-Forwarded-For': '192.0.2.99' });
      const response = await call(`/api/hub-access?from=0&to=${Date.now() + 1000}`, { 'X-Forwarded-For': '198.51.100.7' });
      const body = await response.json();
      assert.equal(response.status, 200);
      createRegistry().lookup('GET /api/hub-access', 200).schema.parse(body);
      const visitor = body.visitors.find(entry => entry.address === '203.0.113.5');
      assert.deepEqual([visitor.kind, visitor.country, visitor.city, visitor.org, visitor.host, visitor.clients, visitor.threat],
        ['signIn', 'NL', 'Amsterdam', 'Example Hosting', 'scan.example', ['probe/1.0'], { source: 'Spamhaus DROP', tag: null }]);
      assert.deepEqual(visitor.paths.map(entry => entry.path).sort(), ['/.git/config', '/api/auth/login', '/remote/login', '/vendor/phpunit/phpunit/src/Util/PHP/eval-stdin.php']);
      assert.deepEqual(visitor.vulnerabilities.map(entry => [entry.product, entry.kev, entry.entrance, entry.cves]),
        [['PHPUnit', true, false, ['CVE-2017-9841']], ['Fortinet FortiOS', false, true, ['CVE-2015-1880']]]);
      assert.deepEqual(visitor.aims.map(entry => entry.id).sort(), ['hub', 'program', 'source', 'vpn']);
      assert.doesNotMatch(JSON.stringify(body), /hidden-value|tried-value/);
      assert.equal(asked.includes('203.0.113.5'), false, '分かっている接続元は調べ直さない');
    } finally { close(); }
  });

  it('信頼する設定のないプロキシの後ろでは、接続元が分からないと知らせる', async () => {
    const { store, call, close } = await serve({ trust: false });
    try {
      await call('/x', { 'X-Forwarded-For': '203.0.113.5' });
      const found = store.list({ from: 0, to: Date.now() + T0 });
      assert.equal(found.behindUnknownProxy, true);
      assert.equal(found.visitors[0].address, '127.0.0.1');
    } finally { close(); }
  });

  it('期間がおかしければ400', async () => {
    const { call, close } = await serve();
    try {
      assert.equal((await call('/api/hub-access?from=2&to=1')).status, 400);
      assert.equal((await call('/api/hub-access')).status, 400);
    } finally { close(); }
  });
});
