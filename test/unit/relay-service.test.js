'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const Database = require('better-sqlite3');
const {
  SERVICE_NAMES, matchRelayService, findRelayServices, createRelayCooldown, WINDOW_MS, RELAY_COOLDOWN_MS,
} = require('../../src/relay-service-detector');
const { createRelayServiceWatch } = require('../../src/relay-service-watch');

const FROM = 1000 * WINDOW_MS;

function database() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE agents (agentId TEXT PRIMARY KEY, hostName TEXT);
    CREATE TABLE agent_observations (
      agentId TEXT, processName TEXT, localAddress TEXT, remoteAddress TEXT, remotePort INTEGER,
      networkProtocol TEXT, remoteHostname TEXT, firstObservedAt INTEGER, lastObservedAt INTEGER);
    CREATE TABLE connections (
      src TEXT, dst TEXT, dport INTEGER, proto TEXT, dstHost TEXT, agentHost TEXT, process TEXT,
      firstSeen INTEGER, lastSeen INTEGER);
    INSERT INTO agents VALUES ('a1', 'JAMESBOND'), ('a2', 'MONEYPENNY');
  `);
  return db;
}
const observe = (db, host, extra = {}) => db.prepare(
  'INSERT INTO agent_observations VALUES (@agentId, @process, @src, @dst, @dport, @proto, @host, @at, @at)'
).run({ agentId: 'a1', process: 'curl', src: '192.168.1.50', dst: '203.0.113.9', dport: 443, proto: 'tcp', host, at: FROM + 1000, ...extra });
const connect = (db, host, extra = {}) => db.prepare(
  'INSERT INTO connections VALUES (@src, @dst, 443, @proto, @host, @agentHost, @process, 1, @at)'
).run({ src: '192.168.1.70', dst: '203.0.113.9', proto: 'tcp', host, agentHost: null, process: null, at: FROM + 1000, ...extra });

describe('中継サービスの名前の照合', () => {
  it('その名前と、その下の名前に当たる', () => {
    assert.equal(matchRelayService('webhook.site').name, 'webhook.site');
    assert.equal(matchRelayService('C9x.OAST.fun.').name, 'interact.sh');
    assert.equal(matchRelayService('abc.ngrok-free.app').kind, 'tunnel');
    assert.equal(matchRelayService('region1.v2.argotunnel.com').name, 'Cloudflare Tunnel');
  });

  it('似た名前と、読むだけの製品サイトには当たらない', () => {
    for (const host of ['notwebhook.site', 'webhook.site.example.com', 'ngrok.com', 'cloudflare.com', 'site', '', null]) {
      assert.equal(matchRelayService(host), null, String(host));
    }
  });
});

describe('中継サービスへの接続を探す', () => {
  it('Agentの記録からは、プログラムの名前まで分かる。機器とサービスごとに1件', () => {
    const db = database();
    observe(db, 'webhook.site');
    observe(db, 'webhook.site', { at: FROM + 2000 });
    observe(db, 'example.com');
    observe(db, 'x.ngrok.app', { at: FROM - 1 });
    const findings = findRelayServices(db, { from: FROM });
    assert.equal(findings.length, 1);
    assert.deepEqual(findings[0], {
      service: 'webhook.site', kind: 'callback', agentId: 'a1', hostName: 'JAMESBOND', processName: 'curl',
      src: '192.168.1.50', dst: '203.0.113.9', dport: 443, proto: 'tcp', host: 'webhook.site', detectedAt: FROM + 1000,
    });
  });

  it('ルーターしか見ていない機器も見つけ、Agentで見つけた機器は重ねない', () => {
    const db = database();
    observe(db, 'webhook.site', { src: '0.0.0.0' });
    connect(db, 'webhook.site', { src: '192.168.1.50', agentHost: 'JAMESBOND' });
    connect(db, 'serveo.net');
    connect(db, '203.0.113.9', { src: '192.168.1.71' });
    const findings = findRelayServices(db, { from: FROM });
    assert.deepEqual(findings.map(f => [f.service, f.src, f.processName]),
      [['webhook.site', '192.168.1.50', 'curl'], ['serveo', '192.168.1.70', null]]);
  });

  const LOOKUP = { process: 'mDNSResponder', src: '2001:db8::50', dst: '2001:db8::1', dport: 53, proto: 'udp' };

  it('1回の接続は1件。名前を調べた通信ではなく、実際につないだプログラムと宛先を出す', () => {
    // As recorded on 2027-01-01: the lookup, an IPv4 attempt without an address
    // of its own, the IPv6 connection, and the router's row of the IPv4 attempt.
    const db = database();
    observe(db, 'webhook.site', { ...LOOKUP, at: FROM + 1000 });
    observe(db, 'webhook.site', { src: '0.0.0.0', at: FROM + 1000 });
    observe(db, 'webhook.site', { src: '2001:db8::50', dst: '2001:db8:1::2', at: FROM + 1000 });
    observe(db, 'example.com', { at: FROM - 60_000 });
    connect(db, 'app04.webhook.site', { src: '192.168.1.50', at: FROM + 500 });
    connect(db, 'app04.webhook.site', { src: '0.0.0.0', agentHost: 'JAMESBOND', process: 'curl' });
    for (const from of [FROM, FROM + WINDOW_MS]) {
      assert.deepEqual(findRelayServices(db, { from }).map(f => [f.hostName, f.src, f.processName, f.dst, f.dport]),
        [['JAMESBOND', '192.168.1.50', 'curl', '203.0.113.9', 443]]);
    }
  });

  it('時間帯の終わりに名前を調べ、次の時間帯でつないでも、つないだ側を出す', () => {
    const db = database();
    observe(db, 'webhook.site', { ...LOOKUP, at: FROM + WINDOW_MS - 5 });
    observe(db, 'webhook.site', { at: FROM + WINDOW_MS + 5 });
    assert.deepEqual(findRelayServices(db, { from: FROM }).map(f => [f.processName, f.dport]), [['curl', 443]]);
  });

  it('名前を調べただけでも知らせる', () => {
    const db = database();
    observe(db, 'x1.dnslog.cn', LOOKUP);
    assert.deepEqual(findRelayServices(db, { from: FROM }).map(f => [f.service, f.dport]), [['dnslog.cn', 53]]);
  });

  it('同じサービスにつないだ別の端末は、別に知らせる', () => {
    const db = database();
    observe(db, 'webhook.site');
    // Another computer away from home that holds the same LAN address.
    observe(db, 'webhook.site', { agentId: 'a2', process: 'wget' });
    connect(db, 'webhook.site', { src: '192.168.1.70' });
    assert.deepEqual(findRelayServices(db, { from: FROM }).map(f => [f.hostName, f.src]),
      [['JAMESBOND', '192.168.1.50'], ['MONEYPENNY', '192.168.1.50'], [null, '192.168.1.70']]);
  });

  it('1時間より前に使っていたアドレスでは、同じ端末とみなさない', () => {
    const db = database();
    observe(db, 'webhook.site', { src: '2001:db8::50' });
    observe(db, 'example.com', { at: FROM - 2 * 60 * 60 * 1000 });
    connect(db, 'webhook.site', { src: '192.168.1.50' });
    assert.deepEqual(findRelayServices(db, { from: FROM }).map(f => f.hostName), ['JAMESBOND', null]);
  });

  it('Agentの表が無いHubでも動く', () => {
    const db = database();
    db.exec('DROP TABLE agent_observations');
    connect(db, 'bore.pub');
    assert.equal(findRelayServices(db, { from: FROM })[0].service, 'bore');
  });
});

describe('中継サービスの通知の間隔', () => {
  it('同じ機器と同じサービスは1週間に1回。アドレスか機器名のどちらかが同じなら同じ機器', () => {
    const cooldown = createRelayCooldown();
    const finding = { src: '192.168.1.50', hostName: 'JAMESBOND', service: 'ngrok' };
    assert.equal(cooldown.admit(finding, 1000), true);
    assert.equal(cooldown.admit({ ...finding, hostName: null }, 2000), false);
    assert.equal(cooldown.admit({ ...finding, src: '192.168.1.99' }, 2000), false);
    assert.equal(cooldown.admit({ ...finding, service: 'serveo' }, 2000), true);
    assert.equal(cooldown.admit(finding, 1000 + RELAY_COOLDOWN_MS), true);
  });
});

describe('中継サービスの見張り', () => {
  const finding = { service: 'ngrok', kind: 'tunnel', host: 'a.ngrok.app', src: '192.168.1.50', hostName: 'JAMESBOND', detectedAt: 1 };
  function makeWatch({ rows = [], ignored = [] } = {}) {
    const sent = [];
    const state = { now: FROM, rows, ignored };
    const watch = createRelayServiceWatch({
      notifier: {
        getDetectionConfig: () => ({ relayService: { slack: true, history: true, ignored: state.ignored } }),
        notifyRelayService: async f => { sent.push(f); },
      },
      history: { getRecentNotifications: () => state.rows },
      logger: { warn() {} },
      dbReadWorker: { run: async () => [finding] },
      now: () => state.now,
    });
    return { watch, sent, state };
  }

  it('1回だけ知らせる', async () => {
    const { watch, sent, state } = makeWatch();
    await watch.check();
    state.now += WINDOW_MS;
    await watch.check();
    assert.equal(sent.length, 1);
  });

  it('再起動の前に知らせたものは、通知履歴から読み戻して繰り返さない', async () => {
    const { watch, sent } = makeWatch({ rows: [{
      src: '192.168.1.50', detectedAt: FROM - 1000, threatTag: JSON.stringify({ kind: 'relay-service', service: 'ngrok', host: null }),
    }] });
    await watch.check();
    assert.equal(sent.length, 0);
  });

  it('知らせないサービスは黙り、外せばまた知らせる', async () => {
    const { watch, sent, state } = makeWatch({ ignored: ['ngrok'] });
    await watch.check();
    assert.equal(sent.length, 0);
    state.ignored = [];
    state.now += WINDOW_MS;
    await watch.check();
    assert.equal(sent.length, 1);
  });

  it('履歴がまだ開いていなければ、その時間帯を飛ばさず次に見る', async () => {
    const { watch, sent, state } = makeWatch({ rows: null });
    await watch.check();
    assert.equal(sent.length, 0);
    state.rows = [];
    await watch.check();
    assert.equal(sent.length, 1);
  });
});

it('サービスの名前は重ならない', () => {
  assert.equal(new Set(SERVICE_NAMES).size, SERVICE_NAMES.length);
});
