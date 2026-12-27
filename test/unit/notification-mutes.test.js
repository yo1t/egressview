'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const notifier = require('../../src/notifier');
const { createDecoyWatch } = require('../../src/decoy-ports');
const { createMetadataWatch } = require('../../src/cloud-metadata');
const muteRoutes = require('../../src/routes/notification-mutes');
const {
  DAY_MS, MAX_ACTIVE, covers, normalizeSubject, subjectOfEntry, subjectOfRow, createNotificationMutes,
} = require('../../src/notification-mutes');

const NOW = Date.parse('2026-12-27T00:00:00Z');
const metadata = (overrides = {}) => normalizeSubject({
  kind: 'cloud_metadata', mac: 'AA:BB:CC:00:00:01', address: '192.168.1.20', destination: '169.254.169.254', ...overrides,
});
const threat = (overrides = {}) => normalizeSubject({
  kind: 'threat', mac: 'aa:bb:cc:00:00:01', address: '192.168.1.20', destination: 'files.example.net', program: 'Browser', ...overrides,
});

describe('notification-mutes: 止める範囲', () => {
  it('機器・宛先・種類が同じときだけ止め、機器はMACを優先して見分ける', () => {
    assert.equal(covers(metadata(), metadata({ address: '192.168.1.99' })), true);
    assert.equal(covers(metadata(), metadata({ mac: 'aa:bb:cc:00:00:02' })), false);
    assert.equal(covers(metadata(), metadata({ mac: null })), true);
    assert.equal(covers(metadata(), metadata({ destination: '169.254.170.2' })), false);
    assert.equal(covers(metadata(), threat({ destination: '169.254.169.254', program: null })), false);
  });

  it('名前の分からない接続を止めても、名前の分かる接続は知らせる', () => {
    assert.equal(covers(metadata(), metadata({ program: 'curl' })), false);
    assert.equal(covers(threat(), threat({ program: 'BROWSER' })), true);
    assert.equal(covers(threat(), threat({ program: 'curl' })), false);
    // The router's own sighting of the same connection.
    assert.equal(covers(threat(), threat({ program: null })), true);
  });

  it('おとりポートは、止めたポートだけの検出を止める', () => {
    const decoy = ports => normalizeSubject({ kind: 'decoy_port', address: '192.168.1.30', agentId: 'a', ports });
    assert.equal(covers(decoy([23, 3389]), decoy([23])), true);
    assert.equal(covers(decoy([23]), decoy([23, 3389])), false);
    assert.equal(covers(decoy([23]), { ...decoy([23]), agentId: 'b' }), false);
  });

  it('LANの走査は、コンピューター・プログラム・調べ方が同じときだけ止める', () => {
    const scan = (tag, source, src) => subjectOfRow({ type: 'lan_scan', src, threatSource: source, threatTag: JSON.stringify(tag) });
    const sweep = scan({ kind: 'sweep', agentId: 'a' }, 'nmap', '192.168.1.5');
    assert.equal(covers(sweep, scan({ kind: 'sweep', agentId: 'a' }, 'nmap', null)), true);
    assert.equal(covers(sweep, scan({ kind: 'sweep', agentId: 'a' }, 'other', null)), false);
    assert.equal(covers(sweep, scan({ kind: 'port-probe', agentId: 'a', target: '192.168.1.9' }, 'nmap', null)), false);
    const probed = scan({ kind: 'probed', agentId: 'a', protocol: 'tcp' }, null, '192.168.1.7');
    assert.equal(covers(probed, scan({ kind: 'probed', agentId: 'a', protocol: 'tcp' }, null, '192.168.1.8')), false);
    assert.equal(covers(probed, scan({ kind: 'probed', agentId: 'a', protocol: 'udp' }, null, '192.168.1.7')), false);
  });

  it('見逃すと困る種類と、対象を決められない行は止められない', () => {
    for (const type of ['new_device', 'agent_silent', 'kev_match', 'router_firmware', 'router_exposure', 'outbound_change', 'relay_service']) {
      assert.equal(subjectOfRow({ type, src: '192.168.1.2', dst: '192.0.2.1' }), null);
    }
    assert.equal(subjectOfRow({ type: 'decoy_port', src: '192.168.1.2', threatTag: 'not json' }), null);
    assert.equal(subjectOfRow({ type: 'threat', src: null, dst: '192.0.2.1' }), null);
  });

  it('プロセス番号は、プログラム名として扱わない', () => {
    const row = { type: 'threat', src: '192.168.1.2', dst: '192.0.2.1' };
    assert.equal(subjectOfRow(row, { program: 'pid-123' }).program, null);
    assert.equal(subjectOfRow(row, { program: 'curl' }).program, 'curl');
  });
});

describe('notification-mutes: 期限と記録', () => {
  let now;
  let saves;
  let mutes;
  beforeEach(() => {
    now = NOW;
    saves = 0;
    mutes = createNotificationMutes({ now: () => now, onChange: () => { saves += 1; } });
  });

  it('期限が来たら止まらなくなり、30日は終わったものとして残る', () => {
    mutes.add(metadata(), { days: 1, note: ' 起動時 ' });
    assert.equal(mutes.isMuted(metadata()), true);
    assert.equal(mutes.list().active[0].note, '起動時');
    now += DAY_MS;
    assert.equal(mutes.isMuted(metadata()), false);
    assert.equal(mutes.list().ended.length, 1);
    now += 30 * DAY_MS;
    assert.deepEqual(mutes.list(), { active: [], ended: [] });
  });

  it('同じものを止め直すと、期限を付け直して回数は残す', () => {
    mutes.add(metadata(), { days: 1 });
    mutes.countHeld(metadata());
    now += 1000;
    const { mute } = mutes.add(metadata(), { days: 7 });
    assert.equal(mutes.list().active.length, 1);
    assert.equal(mute.held, 1);
    assert.equal(mute.expiresAt, now + 7 * DAY_MS);
  });

  it('時計が大きく戻っても、30日を超えて止め続けない', () => {
    mutes.add(metadata(), { days: 30 });
    now -= 5 * DAY_MS;
    assert.equal(mutes.isMuted(metadata()), false);
  });

  it('日数は1・7・30だけ、止めるのは50件まで', () => {
    assert.deepEqual(mutes.add(metadata(), { days: 365 }), { error: 'invalid' });
    for (let n = 0; n < MAX_ACTIVE; n += 1) mutes.add(threat({ destination: `h${n}.example` }), { days: 7 });
    assert.deepEqual(mutes.add(metadata(), { days: 7 }), { error: 'full' });
    assert.ok(mutes.add(threat({ destination: 'h0.example' }), { days: 1 }).mute);
  });

  it('保存できなかった変更は取り消す', () => {
    mutes.add(metadata(), { days: 7 });
    const [{ id }] = mutes.list().active;
    const failing = createNotificationMutes({ now: () => now, onChange: () => { throw new Error('disk full'); } });
    failing.load(mutes.exportConfig());
    assert.throws(() => failing.remove(id));
    assert.throws(() => failing.add(threat(), { days: 7 }));
    assert.deepEqual(failing.list().active.map(mute => mute.id), [id]);
    assert.doesNotThrow(() => failing.countHeld(metadata()));
  });

  it('設定ファイルから読み戻し、壊れた項目は「止めていない」とみなす', () => {
    mutes.add(metadata(), { days: 7 });
    const stored = JSON.parse(JSON.stringify(mutes.exportConfig()));
    const again = createNotificationMutes({ now: () => now });
    again.load([null, {}, { ...stored[0], expiresAt: stored[0].mutedAt + 365 * DAY_MS }, { ...stored[0], subject: { kind: 'kev_match' } }, stored[0]]);
    assert.equal(again.list().active.length, 1);
    again.load('broken');
    assert.equal(again.isMuted(metadata()), false);
    assert.equal(saves, 1);
  });
});

describe('notification-mutes: Slackと検出ログ', () => {
  let sent;
  let logged;
  let mutes;
  const detections = {
    threat: { slack: true, history: true }, cloudMetadata: { slack: true, history: true },
    decoyPort: { slack: true, history: true }, lanScan: { slack: true, history: true },
  };
  const connection = (overrides = {}) => ({
    src: '192.168.1.20', srcMac: 'aa:bb:cc:00:00:01', dst: '192.0.2.10', dstHost: 'files.example.net', dport: 443, proto: 'tcp',
    process: 'Browser', threat: { source: 'urlhaus', tag: 'malware_download', confidence: 'high' }, ...overrides,
  });

  beforeEach(() => {
    sent = 0;
    logged = [];
    notifier._resetCooldown();
    notifier.configure({ enabled: true, token: 'xoxb-x', userId: 'U01', cooldownMinutes: 60 }); // pragma: allowlist secret
    notifier.configureDetection(detections);
    notifier._setHttpPost(async () => { sent += 1; return { ok: true }; });
    notifier.setLogCallback((entry, type, slackSent, options) => logged.push({ type, slackSent, ...options }));
    mutes = createNotificationMutes();
    notifier.setMutes(mutes);
  });
  afterEach(() => {
    notifier.setMutes(null);
    notifier._resetLogCallback();
    notifier._resetCooldown();
  });

  it('止めている脅威は、Slackに送らず、記録は残し、止めた回数を数える', async () => {
    mutes.add(subjectOfEntry('threat', connection()), { days: 7 });
    await notifier.notify(connection());
    await notifier.notify(connection());
    assert.equal(sent, 0);
    assert.deepEqual(logged.map(row => [row.slackSent, row.record, row.muted, row.held]), [[false, true, true, true], [false, true, true, false]]);
    assert.equal(mutes.list().active[0].held, 1);
  });

  it('知らせた直後に止めても、同じ宛先への別のプログラムは知らせ、くり返しはしない', async () => {
    await notifier.notify(connection());
    mutes.add(subjectOfEntry('threat', connection()), { days: 7 });
    await notifier.notify(connection());
    assert.equal(sent, 1);
    await notifier.notify(connection({ process: 'curl' }));
    await notifier.notify(connection({ process: 'curl' }));
    assert.equal(sent, 2);
  });

  it('確度の低い脅威も、別のプログラムは知らせる', async () => {
    const low = overrides => connection({ threat: { source: 'urlhaus', tag: 'shared', confidence: 'low' }, ...overrides });
    await notifier.notify(low());
    mutes.add(subjectOfEntry('threat', low()), { days: 7 });
    await notifier.notify(low({ process: 'curl' }));
    await notifier.notify(low({ process: 'curl' }));
    await notifier.notify(low());
    assert.equal(sent, 2);
  });

  it('止めた宛先の分で、同じ掲載情報の別の宛先が1日知らされなくなることはない', async () => {
    const low = overrides => connection({ threat: { source: 'urlhaus', tag: 'shared', confidence: 'low' }, ...overrides });
    mutes.add(subjectOfEntry('threat', low()), { days: 7 });
    await notifier.notify(low());
    await notifier.notify(low({ dst: '192.0.2.11', dstHost: 'other.example.net' }));
    await notifier.notify(low({ dst: '192.0.2.11', dstHost: 'other.example.net' }));
    assert.equal(sent, 1);
  });

  it('Slackを使っていないときは、止めた回数に数えない', async () => {
    notifier.configureDetection({ ...detections, decoyPort: { slack: false, history: true } });
    const finding = { sourceAddress: '192.168.1.30', agentId: 'a', hostName: 'pc', ports: [23], detectedAt: Date.now() };
    mutes.add(normalizeSubject({ kind: 'decoy_port', address: '192.168.1.30', agentId: 'a', ports: [23] }), { days: 1 });
    await notifier.notifyDecoyPort(finding);
    assert.equal(mutes.list().active[0].held, 0);
    assert.equal(logged[0].held, false);
  });

  it('LANの走査を止めると、Slackだけが止まる', async () => {
    const finding = { kind: 'sweep', agentId: 'a', hostName: 'pc', localAddress: '192.168.1.5', processName: 'nmap', addresses: 40, windowMs: 120000, windowStart: Date.now(), sample: [] };
    await notifier.notifyLanScan(finding);
    mutes.add(normalizeSubject({ kind: 'lan_scan', agentId: 'a', program: 'nmap', scan: 'sweep' }), { days: 7 });
    await notifier.notifyLanScan(finding);
    assert.equal(sent, 1);
    assert.deepEqual(logged.map(row => row.held), [false, true]);
  });

  it('おとりポートを止めた日に、同じ機器が別のポートを試したら知らせる', async () => {
    const watch = createDecoyWatch({ notifier, mutes, history: { getRecentNotifications: () => [] }, logger: { warn() {} } });
    const report = (...ports) => watch.report({
      agentId: 'a', hostName: 'pc',
      probes: [{ networkProtocol: 'tcp', distinctPorts: ports.length, samplePorts: ports, sourceAddress: '192.168.1.30', localAddress: '192.168.1.5', windowStartMs: Date.now() }],
    });
    await report(23);
    mutes.add(normalizeSubject({ kind: 'decoy_port', address: '192.168.1.30', agentId: 'a', ports: [23] }), { days: 1 });
    await report(23);
    assert.equal(sent, 1);
    await report(3389);
    await report(3389);
    assert.equal(sent, 2);
  });

  it('認証情報の取得先を1つ止めた日に、別の取得先への接続は知らせる', async () => {
    const watch = createMetadataWatch({
      notifier, history: { getRecentNotifications: () => [] }, logger: { warn() {} },
      isNewsBesideMute: entry => mutes.isNewsBesideMute(subjectOfEntry('cloud_metadata', entry)),
    });
    const seen = overrides => connection({ dst: '169.254.169.254', dstHost: null, process: '', threat: null, ...overrides });
    await watch.observe(seen());
    mutes.add(metadata(), { days: 7 });
    await watch.observe(seen({ process: 'curl' }));
    assert.equal(sent, 2, 'a named program is news');
    await watch.observe(seen());
    assert.equal(sent, 2, 'the muted one stays quiet');
    await watch.observe(seen({ dst: '169.254.170.2' }));
    await watch.observe(seen({ dst: '169.254.170.2' }));
    assert.equal(sent, 3, 'another address is news once');
  });
});

describe('notification-mutes route', () => {
  async function withServer(run) {
    const mutes = createNotificationMutes();
    const app = express();
    app.use(express.json());
    app.use('/api', muteRoutes({
      requireAdmin: (_req, _res, next) => next(),
      notificationMutes: mutes,
      history: { getNotification: id => ({
        1: { id: 1, type: 'cloud_metadata', src: '192.168.1.20', dst: '169.254.169.254' },
        2: { id: 2, type: 'kev_match' },
      })[id] || null },
    }));
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/api/notification-mutes`;
    const call = async (path = '', method = 'GET', body) => {
      const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };
    try { await run(call, mutes); } finally { await new Promise(resolve => server.close(resolve)); }
  }

  it('行から対象を決めて止め、また知らせるに戻せる', () => withServer(async call => {
    const candidate = await call('/candidate?notificationId=1');
    assert.equal(candidate.body.subject.program, null);
    assert.equal(candidate.body.mutedUntil, null);
    const made = await call('', 'POST', { notificationId: 1, days: 7, note: 'テレビ' });
    assert.equal(made.status, 200);
    assert.ok((await call('/candidate?notificationId=1')).body.mutedUntil > Date.now());
    const [{ id }] = made.body.active;
    const listed = await call();
    assert.deepEqual(listed.body.active.map(mute => [mute.id, mute.note]), [[id, 'テレビ']]);
    assert.deepEqual(listed.body.dayChoices, [1, 7, 30]);
    assert.deepEqual((await call(`/${id}`, 'DELETE')).body.active, []);
    assert.equal((await call(`/${id}`, 'DELETE')).status, 404);
  }));

  it('画面から対象を渡すこと、ない行、止められない種類、ほかの日数は断る', () => withServer(async call => {
    assert.equal((await call('', 'POST', { notificationId: 1, days: 7, subject: {} })).status, 400);
    assert.equal((await call('', 'POST', { notificationId: 1, days: 3 })).status, 400);
    assert.equal((await call('', 'POST', { notificationId: 9, days: 7 })).status, 404);
    assert.equal((await call('', 'POST', { notificationId: 2, days: 7 })).status, 422);
  }));
});
