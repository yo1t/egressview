'use strict';

// The router ends the Hub's session, stops answering or refuses the login: the
// Hub gets back by itself, without locking the operator out of the router.

const assert = require('node:assert/strict');
const { afterEach, beforeEach, describe, it, mock } = require('node:test');
const axios = require('axios');
const asus = require('../../src/pollers/asus');
const notifier = require('../../src/notifier');
const vulnMessages = require('../../src/vuln-messages');
const { createAsusLoginWatch } = require('../../src/asus-login-watch');

const START = Date.parse('2027-01-01T04:42:00+09:00');
const MINUTE = 60_000;
const original = { post: axios.post, get: axios.get };

let router; let logins; let updates; let banners;
// login: 'ok' | 'down' | 'refused' | an error_status number. session: 'ok' | 'ended' | 'down'
function fakeRouter() {
  axios.post = async url => {
    if (router.login === 'down') throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    if (url.endsWith('/get_Nonce.cgi')) return { data: { nonce: 'n' } };
    logins++;
    if (router.onLogin) await router.onLogin();
    if (router.login === 'ok') {
      router.session = router.afterLogin || 'ok';
      return { status: 200, headers: { 'set-cookie': ['asus_token=made-up; Path=/'] }, data: '' };
    }
    if (router.login === 'broken') return { status: 503, headers: {}, data: '' };
    const data = typeof router.login === 'number' ? { error_status: String(router.login) }
      : "<script>parent.location.href='/Main_Login.asp';</script>";
    return { status: 200, headers: {}, data };
  };
  axios.get = async (_url, { params }) => {
    if (router.session === 'down') throw new Error('no route to host');
    if (router.session === 'ended') return { data: "<script>window.top.location.href='/Main_Login.asp';</script>" };
    return { data: params.hook === 'get_cfg_clientlist()' ? { get_cfg_clientlist: [] } : { [params.hook.replace('()', '')]: {} } };
  };
}
async function minutes(n) {
  for (let i = 0; i < n * 12; i++) { mock.timers.tick(5000); await asus.poll(); }
}

beforeEach(async () => {
  mock.timers.enable({ apis: ['Date'], now: START });
  router = { login: 'ok', session: 'ok' }; logins = 0; updates = 0; banners = [];
  fakeRouter();
  asus.configure({
    onNetworkUpdate: () => { updates++; }, onAuthRequired: (_text, { retrying }) => banners.push(retrying), onPollError: () => {},
  });
  await asus.login('192.0.2.1', 'admin', 'made-up');
  await asus.poll();
  logins = 0; updates = 0;
});
afterEach(() => { asus.disable(); mock.timers.reset(); Object.assign(axios, original); });

describe('ルーターから切られたとき', () => {
  it('その場でログインし直し、画面に何も出さない', async () => {
    await minutes(11);
    updates = 0;
    router.session = 'ended';
    await minutes(1);
    assert.equal(logins, 1);
    assert.equal(updates, 12, '1回も取りこぼさない');
    assert.deepEqual(banners, []);
    assert.equal(asus.getConnection().downSince, null);
  });
  it('入ってもすぐ切られるときは、間隔を空けていく', async () => {
    router.session = 'ended';
    router.afterLogin = 'ended';
    await minutes(60);
    assert.ok(logins >= 6 && logins <= 12, `${logins}回`);
    assert.equal(asus.getConnection().gaveUp, false);
    assert.ok(banners.length && banners.every(Boolean));
  });
});

describe('ルーターが答えないとき', () => {
  for (const login of ['down', 'broken']) {
    it(`止めずに試し続け、戻ったら自分で再開する (${login})`, async () => {
      router.session = 'ended';
      router.login = login;
      await minutes(600);
      assert.equal(asus.getConnection().gaveUp, false);
      assert.equal(updates, 0);
      router.login = 'ok';
      await minutes(10);
      assert.ok(updates > 0);
      assert.equal(asus.getConnection().downSince, null);
    });
  }
});

describe('ルーターが断ったとき', () => {
  it('理由が分からなければ10分後に1回だけ試し、あとは止める', async () => {
    router.session = 'ended';
    router.login = 'refused';
    await minutes(9);
    assert.equal(logins, 1);
    await minutes(600);
    assert.equal(logins, 2);
    assert.equal(asus.getConnection().gaveUp, true);
    assert.deepEqual(banners, [true, false]);
  });
  for (const status of [3, 10, 11]) {
    it(`待っても変わらない理由なら、すぐ止める (${status})`, async () => {
      router.session = 'ended';
      router.login = status;
      await minutes(30);
      assert.equal(logins, 1);
      assert.equal(asus.getConnection().gaveUp, true);
    });
  }
  it('一時的な締め出しなら、解けるのを待って入る', async () => {
    router.session = 'ended';
    router.login = 7;
    await minutes(35);
    assert.equal(asus.getConnection().gaveUp, false);
    assert.ok(logins <= 4);
    router.login = 'ok';
    await minutes(11);
    assert.ok(updates > 0);
  });
  it('止めたあとも、設定から入り直せば再開する', async () => {
    router.session = 'ended';
    router.login = 3;
    await minutes(1);
    router.login = 'ok';
    await asus.login('192.0.2.1', 'admin', 'new');
    await asus.poll();
    assert.equal(updates, 1);
    assert.equal(asus.getConnection().gaveUp, false);
  });
  it('試している間に使わない設定にされたら、つながない', async () => {
    router.session = 'ended';
    router.onLogin = () => asus.disable();
    await minutes(1);
    assert.equal(asus.isAuthenticated(), false);
    assert.deepEqual(asus.getConnection(), { enabled: false, downSince: null, lastSuccessAt: null, gaveUp: false, reason: null });
  });
});

describe('知らせる', () => {
  let connection; let rows; let told; let now;
  const watch = () => createAsusLoginWatch({
    asus: { getConnection: () => ({ enabled: true, downSince: null, lastSuccessAt: 1, gaveUp: false, reason: null, ...connection }), getRouterIp: () => '192.0.2.1' },
    notifier: { notifyRouterLogin: async finding => { told.push(finding.state); rows?.push({ threatTag: JSON.stringify(finding) }); } },
    history: { getRecentNotifications: () => rows },
    logger: { warn() {} },
    now: () => now,
  });
  beforeEach(() => { connection = {}; rows = []; told = []; now = START; });

  it('15分続いたら1回だけ、戻ったら1回だけ知らせる', async () => {
    const one = watch();
    connection = { downSince: START };
    now = START + 15 * MINUTE - 1; await one.check();
    assert.deepEqual(told, []);
    for (const extra of [0, 1, 60]) { now = START + (15 + extra) * MINUTE; await one.check(); }
    assert.deepEqual(told, ['lost']);
    connection = {};
    await one.check(); await one.check();
    assert.deepEqual(told, ['lost', 'restored']);
  });
  it('試すのを止めたときは、すぐ知らせる', async () => {
    connection = { downSince: START, gaveUp: true, reason: 'refused' };
    await watch().check();
    assert.deepEqual(told, ['lost']);
  });
  it('Hubを再起動しても、同じことを繰り返さず、戻ったことは伝える', async () => {
    connection = { downSince: START, gaveUp: true };
    await watch().check();
    const after = watch();
    await after.check();
    connection = { lastSuccessAt: null };
    await after.check();
    assert.deepEqual(told, ['lost'], 'まだ読めていないうちは、戻ったと言わない');
    connection = {};
    await after.check();
    assert.deepEqual(told, ['lost', 'restored']);
  });
  it('使わない設定にしたときと、記録を読めないときは何も言わない', async () => {
    connection = { downSince: START, gaveUp: true, enabled: false };
    await watch().check();
    rows = null; connection = { downSince: START, gaveUp: true };
    await watch().check();
    assert.deepEqual(told, []);
  });
  it('Slackの文は、すべきことを状況ごとに言い分ける', () => {
    const finding = { state: 'lost', ip: '192.0.2.1', since: START, at: START + 15 * MINUTE };
    assert.match(vulnMessages.routerLogin(finding), /自動でつなぎ直しています/);
    assert.match(vulnMessages.routerLogin({ ...finding, gaveUp: true }), /自動で試すのを止めました/);
    assert.match(vulnMessages.routerLogin({ ...finding, gaveUp: true }, 'en'), /stopped trying/);
    assert.match(vulnMessages.routerLogin({ ...finding, state: 'restored' }, 'en'), /can be read again[\s\S]*to/);
  });
  it('Slackを切っても、履歴には残る', async () => {
    const logged = [];
    notifier.setLogCallback((entry, type, slackSent) => logged.push({ entry, type, slackSent }));
    await notifier.notifyRouterLogin({ state: 'lost', ip: '192.0.2.1', since: START, at: START, reason: 'refused', gaveUp: true });
    notifier._resetLogCallback?.();
    notifier.setLogCallback(null);
    assert.deepEqual([logged[0].type, logged[0].entry.src, logged[0].slackSent], ['router_login', '192.0.2.1', false]);
  });
});
