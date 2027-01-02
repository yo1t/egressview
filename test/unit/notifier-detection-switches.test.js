// Unit tests for per-detection notification delivery switches (P2-76)
// Run: node --test test/unit/notifier-detection-switches.test.js

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const notifier = require('../../src/notifier');

// The cooldown map is keyed on `src|dst` and lives for the module's lifetime,
// so each case needs its own destination or a later notify is suppressed.
let dstCounter = 0;
function threatEntry() {
  dstCounter += 1;
  return {
    src: '192.168.1.10',
    dst: `198.51.100.${dstCounter}`,
    dport: 443,
    proto: 'TCP',
    lastSeen: 1700000000000,
    threat: { source: 'feodo', tag: 'Emotet C2' },
  };
}

function newDeviceEntry() {
  return {
    src: '192.168.1.55',
    srcMac: 'aa:bb:cc:dd:ee:ff',
    srcVendor: 'Apple',
    lastSeen: 1700000000000,
  };
}

function setup() {
  const posts = [];
  const logged = [];
  notifier._setHttpPost(async (body) => { posts.push(body); return { ok: true }; });
  notifier.setLogCallback((entry, type, slackSent, options) => {
    logged.push({ entry, type, slackSent, options });
  });
  notifier.configure({
    enabled: true, token: 'xoxb-test', userId: 'U1', cooldownMinutes: 1440,
  });
  // Restore the shipped defaults before each case; the module holds state.
  notifier.configureDetection({
    threat: { slack: true, history: true },
    newDevice: { slack: true, history: true },
    lanScan: { slack: true, history: true },
    agentSilent: { slack: true, history: true },
    kevMatch: { slack: true, history: true },
    routerFirmware: { slack: true, history: true },
    outboundChange: { slack: true, history: true },
    relayService: { slack: true, history: true, ignored: [] },
    routerExposure: { slack: true, history: true },
    decoyPort: { slack: false, history: true },
    cloudMetadata: { slack: true, history: true },
    hubSignIn: { slack: true, history: true, newPlace: true },
    routerLogin: { slack: true, history: true },
  });
  return { posts, logged };
}

describe('検出イベント通知の配信スイッチ', () => {
  beforeEach(() => { setup(); });

  it('既定では脅威・新規デバイス・LAN内の探索・Agentから届かない・脆弱性の3種とも Slack と履歴の両方が有効', () => {
    const config = notifier.getDetectionConfig();
    assert.deepEqual(config, {
      threat: { slack: true, history: true },
      newDevice: { slack: true, history: true },
      lanScan: { slack: true, history: true },
      agentSilent: { slack: true, history: true },
      kevMatch: { slack: true, history: true },
      routerFirmware: { slack: true, history: true },
      outboundChange: { slack: true, history: true },
    relayService: { slack: true, history: true, ignored: [] },
    routerExposure: { slack: true, history: true },
    decoyPort: { slack: false, history: true },
    cloudMetadata: { slack: true, history: true },
    hubSignIn: { slack: true, history: true, newPlace: true },
    routerLogin: { slack: true, history: true },
    });
  });

  it('newDevice.slack を false にすると Slack へ送らず履歴には残る', async () => {
    const { posts, logged } = setup();
    notifier.configureDetection({ newDevice: { slack: false } });
    await notifier.notifyNewDevice(newDeviceEntry());
    assert.equal(posts.length, 0);
    assert.equal(logged.length, 1);
    assert.equal(logged[0].type, 'new_device');
    assert.equal(logged[0].options.record, true);
  });

  it('newDevice.history を false にすると record:false を渡す', async () => {
    const { posts, logged } = setup();
    notifier.configureDetection({ newDevice: { history: false } });
    await notifier.notifyNewDevice(newDeviceEntry());
    assert.equal(posts.length, 1, 'Slackは独立して有効なままであること');
    assert.equal(logged[0].options.record, false);
  });

  it('threat.slack を false にしても脅威観測用のコールバックは呼ばれる', async () => {
    const { posts, logged } = setup();
    notifier.configureDetection({ threat: { slack: false } });
    await notifier.notify(threatEntry());
    assert.equal(posts.length, 0);
    assert.equal(logged.length, 1, 'AIルールの入力を絶やさないため必ず呼ぶ');
    assert.equal(logged[0].type, 'threat');
  });

  it('threat.history を false にしても record 以外は通常どおり', async () => {
    const { posts, logged } = setup();
    notifier.configureDetection({ threat: { history: false } });
    await notifier.notify(threatEntry());
    assert.equal(posts.length, 1);
    assert.equal(logged[0].options.record, false);
    assert.equal(logged[0].slackSent, true);
  });

  it('両チャネルを false にすると Slack も履歴も止まる', async () => {
    const { posts, logged } = setup();
    notifier.configureDetection({ newDevice: { slack: false, history: false } });
    await notifier.notifyNewDevice(newDeviceEntry());
    assert.equal(posts.length, 0);
    assert.equal(logged[0].options.record, false);
  });

  it('片方の検出を無効にしても、もう片方には影響しない', async () => {
    const { posts } = setup();
    notifier.configureDetection({ newDevice: { slack: false } });
    await notifier.notify(threatEntry());
    assert.equal(posts.length, 1, '脅威通知は独立して届くこと');
  });

  it('boolean 以外の値と未知のキーは無視する', () => {
    setup();
    notifier.configureDetection({
      threat: { slack: 'no', history: 1 },
      unknownKind: { slack: false },
      newDevice: null,
    });
    assert.deepEqual(notifier.getDetectionConfig(), {
      threat: { slack: true, history: true },
      newDevice: { slack: true, history: true },
      lanScan: { slack: true, history: true },
      agentSilent: { slack: true, history: true },
      kevMatch: { slack: true, history: true },
      routerFirmware: { slack: true, history: true },
      outboundChange: { slack: true, history: true },
    relayService: { slack: true, history: true, ignored: [] },
    routerExposure: { slack: true, history: true },
    decoyPort: { slack: false, history: true },
    cloudMetadata: { slack: true, history: true },
    hubSignIn: { slack: true, history: true, newPlace: true },
    routerLogin: { slack: true, history: true },
    });
  });

  it('KEVの一致は1通にまとめて送り、履歴は項目ごとに kev_match で残す', async () => {
    const { posts, logged } = setup();
    const entry = (cveID) => ({
      cveID, vendorProject: 'QNAP', product: 'QTS', vulnerabilityName: 'QNAP QTS Command Injection',
      dateAdded: '2026-12-16', ransomware: 'Known',
    });
    const devices = [{ ip: '192.168.1.20', mac: 'aa:bb:cc:00:00:01', vendor: 'QNAP Systems', label: 'nas' }];
    await notifier.notifyKevMatches([
      { entry: entry('CVE-2026-0001'), devices, moreDevices: 0 },
      { entry: entry('CVE-2026-0002'), devices, moreDevices: 2 },
    ]);
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /CVE-2026-0001/);
    assert.match(posts[0].text, /型番と版/);
    assert.match(posts[0].text, /ほか2台/);
    assert.doesNotMatch(posts[0].text, /脆弱です|影響を受けます/, 'メーカーが同じというだけで当たるとは書かない');
    assert.deepEqual(logged.map(l => l.type), ['kev_match', 'kev_match']);
  });

  it('kevMatch.slack を false にすると送らず履歴だけ残す', async () => {
    const { posts, logged } = setup();
    notifier.configureDetection({ kevMatch: { slack: false } });
    await notifier.notifyKevMatches([{
      entry: { cveID: 'CVE-2026-0003', vendorProject: 'Apple', product: 'iOS', dateAdded: '2026-12-16' },
      devices: [{ ip: '192.168.1.30', label: 'phone' }], moreDevices: 0,
    }]);
    assert.equal(posts.length, 0);
    assert.equal(logged.length, 1);
    assert.equal(logged[0].slackSent, false);
  });

  it('ルーターのファームウェアの通知は勧告ごとに router_firmware で残す', async () => {
    const { posts, logged } = setup();
    await notifier.notifyRouterFirmware({
      routerId: 'r1', name: 'rtx', ip: '192.168.1.1',
      firmware: { model: 'RTX830', version: '15.02.17' },
      affected: [
        { id: 'JVNVU#91161784', cve: ['CVE-2024-0001'], fixedIn: '15.02.31', url: 'https://example.invalid/a' },
        { id: 'JVN#38732359', cve: [], fixedIn: '15.02.29', url: 'https://example.invalid/b' },
      ],
    });
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /RTX830 Rev\.15\.02\.17/);
    assert.deepEqual(logged.map(l => l.type), ['router_firmware', 'router_firmware']);
  });

  it('CiscoのKEV通知はSoftware Checkerで確かめるよう促し、当たるとは書かない', async () => {
    const { posts } = setup();
    await notifier.notifyRouterKev({
      routerId: 'c1', name: 'isr', ip: '192.168.1.2',
      firmware: { model: 'ISR4331/K9', version: '17.03.04a', train: 'IOS XE' },
      entries: [{ cveID: 'CVE-2026-0004', product: 'IOS XE Software', dateAdded: '2026-12-16' }],
      checkerUrl: 'https://sec.cloudapps.cisco.com/security/center/softwarechecker.x',
    });
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /Software Checker/);
    assert.match(posts[0].text, /ここからは分かりません/);
  });

  it('ふだん静かな機器の変化は outbound_change で残し、乗っ取りと断定しない', async () => {
    const { posts, logged } = setup();
    await notifier.notifyOutboundChange({
      src: '192.168.1.40', label: 'printer', newCountries: ['RO'], newPorts: [], burst: false,
      newDestinations: 1, baselineDestinations: 4, windowMs: 3600000, detectedAt: Date.now(),
      sample: [{ dst: '203.0.113.5', host: null, dport: 443, country: 'RO' }],
    });
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /ふだんと違う外への通信/);
    assert.match(posts[0].text, /決まったわけではありません/);
    assert.equal(logged[0].type, 'outbound_change');
    assert.equal(JSON.parse(logged[0].entry.threat.tag).countries[0], 'RO');
  });

  it('outboundChange.slack を false にすると送らない', async () => {
    const { posts } = setup();
    notifier.configureDetection({ outboundChange: { slack: false } });
    await notifier.notifyOutboundChange({
      src: '192.168.1.40', newCountries: [], newPorts: [7000], burst: false, detectedAt: Date.now(), sample: [],
    });
    assert.equal(posts.length, 0);
  });

  it('中継サービスへの接続は、使い道の両方と確認することを言い、侵入と断定しない', async () => {
    const { posts, logged } = setup();
    const finding = {
      service: 'ngrok', kind: 'tunnel', host: 'connect.ngrok-agent.com', src: '192.168.1.50', dst: '203.0.113.9',
      dport: 443, proto: 'tcp', agentId: 'a1', hostName: 'JAMESBOND', processName: 'ngrok', detectedAt: Date.now(),
    };
    assert.equal(await notifier.notifyRelayService(finding), true);
    assert.match(posts[0].text, /JAMESBOND → ngrok/);
    assert.match(posts[0].text, /開発や遠隔操作で普通に使われますが/);
    assert.match(posts[0].text, /決まったわけではありません/);
    assert.equal(logged[0].type, 'relay_service');
    assert.equal(logged[0].entry.dstHost, 'connect.ngrok-agent.com');
    assert.deepEqual(JSON.parse(logged[0].entry.threat.tag), {
      kind: 'relay-service', service: 'ngrok', category: 'tunnel', agentId: 'a1', host: 'JAMESBOND',
    });
    await notifier.notifyRelayService({ ...finding, agentId: null, hostName: null, processName: null });
    assert.match(posts[1].text, /分かりません（ルーターの記録で見つけたため）/);
    notifier.configureDetection({ relayService: { slack: false } });
    assert.equal(await notifier.notifyRelayService(finding), false);
    assert.equal(posts.length, 2);
  });

  it('ルーターの入口は1件ずつ履歴に残し、外から届くとは言い切らない', async () => {
    const { posts, logged } = setup();
    const opened = [
      { type: 'entry', kind: 'port', protocol: 'tcp', outsidePort: '8022', insideAddress: '192.168.1.5', insidePort: '22', insideName: 'nas' },
      { type: 'entry', kind: 'host', insideAddress: '192.168.1.7' },
      { type: 'service', service: 'telnet', restricted: false },
      { type: 'upnp' },
    ];
    await notifier.notifyRouterExposure({ routerId: 'r1', name: 'rtx', ip: '192.168.1.1', opened, behindNat: true });
    assert.match(posts[0].text, /TCP 8022 → 192\.168\.1\.5:22 \(nas\)/);
    assert.match(posts[0].text, /すべてのポート → 192\.168\.1\.7/);
    assert.match(posts[0].text, /Telnet（接続元の制限なし）/);
    assert.match(posts[0].text, /別のルーターの内側/);
    assert.match(posts[0].text, /実際に届くかは確かめていません/);
    assert.deepEqual(logged.map(l => l.type), Array(4).fill('router_exposure'));
    assert.equal(JSON.parse(logged[0].entry.threat.tag).opening.insidePort, '22');
  });

  it('おとりのポートは既定では履歴だけ。Slackを入にすると、侵入と断定せずに送る', async () => {
    const { posts, logged } = setup();
    const finding = { agentId: 'a1', hostName: 'JAMESBOND', sourceAddress: '192.168.1.77', localAddress: '192.168.1.50', ports: [3389], detectedAt: Date.now() };
    notifier.configureDetection({ decoyPort: { slack: false } });
    assert.equal(await notifier.notifyDecoyPort(finding), false);
    assert.equal(posts.length, 0);
    assert.equal(logged[0].type, 'decoy_port');
    assert.equal(logged[0].entry.dport, 3389);
    notifier.configureDetection({ decoyPort: { slack: true } });
    await notifier.notifyDecoyPort(finding);
    assert.match(posts[0].text, /192\.168\.1\.77 → JAMESBOND/);
    assert.match(posts[0].text, /TCP 3389 \(RDP\)/);
    assert.match(posts[0].text, /決まったわけではありません/);
    notifier.configureDetection({ decoyPort: { slack: false } });
  });

  it('クラウドの認証情報の取得先への接続は、マルウェアとも盗まれたとも言わない', async () => {
    const { posts, logged } = setup();
    const entry = { src: '192.168.1.20', srcMac: 'aa:bb:cc:00:00:01', srcDnsName: 'macbook', dst: '169.254.169.254', dport: 80, proto: 'tcp', lastSeen: 1 };
    await notifier.notifyCloudMetadata({ entry, program: 'aws', detectedAt: Date.now() });
    await notifier.notifyCloudMetadata({ entry, program: null, detectedAt: Date.now() });
    assert.match(posts[0].text, /macbook/);
    assert.match(posts[0].text, /aws/);
    assert.match(posts[0].text, /決まったわけではありません/);
    assert.doesNotMatch(posts[0].text, /マルウェア|malware/i);
    assert.match(posts[1].text, /名前の分からないプログラム/);
    assert.equal(logged[0].type, 'cloud_metadata');
    assert.equal(logged[0].entry.srcMac, 'aa:bb:cc:00:00:01');
    assert.equal(logged[0].entry.threat.source, 'aws');
  });

  it('クラウドの認証情報: 知らせ済みのものはSlackへ送らず、印を付けて記録する', async () => {
    const { posts, logged } = setup();
    const entry = { src: '192.168.1.20', dst: '169.254.169.254', dport: 80, proto: 'tcp', lastSeen: 1 };
    assert.equal(await notifier.notifyCloudMetadata({ entry, program: 'aws', detectedAt: Date.now() }), true);
    assert.equal(await notifier.notifyCloudMetadata({ entry, program: 'aws', repeat: true, detectedAt: Date.now() }), false);
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /最初の1回だけ/);
    assert.match(posts[0].text, /検出ログには残します/);
    assert.deepEqual(logged.map(l => JSON.parse(l.entry.threat.tag)), [{ kind: 'cloud-metadata' }, { kind: 'cloud-metadata', repeat: true }]);
    notifier.configureDetection({ cloudMetadata: { history: false } });
    await notifier.notifyCloudMetadata({ entry, program: 'aws', detectedAt: Date.now() });
    assert.doesNotMatch(posts[1].text, /検出ログ/, 'nothing is logged, so do not say so');
    notifier.configureDetection({ cloudMetadata: { history: true } });
  });

  it('知らせないサービスは、知っている名前だけを保つ', () => {
    setup();
    notifier.configureDetection({ relayService: { ignored: ['ngrok', 'no-such-service'] } });
    assert.deepEqual(notifier.getDetectionConfig().relayService, { slack: true, history: true, ignored: ['ngrok'] });
    notifier.configureDetection({ relayService: { slack: false } });
    assert.deepEqual(notifier.getDetectionConfig().relayService.ignored, ['ngrok']);
  });

  it('getDetectionConfig の戻り値を書き換えても内部状態は変わらない', () => {
    setup();
    const config = notifier.getDetectionConfig();
    config.threat.slack = false;
    assert.equal(notifier.getDetectionConfig().threat.slack, true);
  });

  it('Slack 全体が無効なら個別設定に関係なく送信しない', async () => {
    const { posts } = setup();
    notifier.configure({ enabled: false });
    notifier.configureDetection({ newDevice: { slack: true } });
    await notifier.notifyNewDevice(newDeviceEntry());
    assert.equal(posts.length, 0);
    notifier.configure({ enabled: true });
  });
});

// P3-191: a program on an Agent's computer looking around the LAN.
describe('LAN内の探索の通知', () => {
  const finding = {
    kind: 'sweep', agentId: 'a1', hostName: 'JAMESBOND', processName: 'chrome',
    localAddress: '192.168.1.50', windowStart: 1700000000000, windowMs: 120000,
    addresses: 120, ports: 3, target: null, sample: ['192.168.1.1', '192.168.1.2'],
  };

  it('Slackに、何が・何件・何を確かめればよいかを送り、履歴に詳細を残す', async () => {
    const { posts, logged } = setup();
    const entries = [];
    notifier.setLogCallback((entry, type, slackSent, options) => { entries.push(entry); logged.push({ type, slackSent, options }); });
    assert.equal(await notifier.notifyLanScan(finding), true);
    assert.match(posts[0].text, /LAN内の探索/);
    assert.match(posts[0].text, /chrome/);
    assert.match(posts[0].text, /120個のアドレス/);
    assert.match(posts[0].text, /拡張機能/);
    assert.equal(logged[0].type, 'lan_scan');
    assert.equal(entries[0].src, '192.168.1.50');
    assert.equal(entries[0].srcDnsName, 'JAMESBOND');
    assert.equal(entries[0].threat.source, 'chrome');
    assert.deepEqual(JSON.parse(entries[0].threat.tag), {
      kind: 'sweep', agentId: 'a1', protocol: null, host: 'JAMESBOND', addresses: 120, ports: 3, target: null,
      windowMs: 120000, sample: ['192.168.1.1', '192.168.1.2'],
    });
  });

  it('ポートの探索は、相手のアドレスとポート数を言う', async () => {
    const { posts } = setup();
    await notifier.notifyLanScan({ ...finding, kind: 'port-probe', target: '192.168.1.1', ports: 25, addresses: 1, sample: [22, 80] });
    assert.match(posts[0].text, /192\.168\.1\.1の25個のポート/);
  });

  it('管理用ポートへの接続は、台数とポートを言い、侵入と断定しない', async () => {
    const { posts, logged } = setup();
    await notifier.notifyLanScan({ ...finding, kind: 'admin-fanout', windowMs: 600000, addresses: 4, ports: 2, adminPorts: [22, 445] });
    assert.match(posts[0].text, /10分間に、LAN内の4個のアドレスの管理用ポート（22, 445）/);
    assert.match(posts[0].text, /決まったわけではありません/);
    assert.deepEqual(JSON.parse(logged[0].entry.threat.tag).adminPorts, [22, 445]);
  });

  it('lanScan.slackをfalseにすると送らず、履歴には残す', async () => {
    const { posts, logged } = setup();
    notifier.configureDetection({ lanScan: { slack: false } });
    assert.equal(await notifier.notifyLanScan(finding), false);
    assert.equal(posts.length, 0);
    assert.equal(logged[0].options.record, true);
  });
});

// P3-191: probed from the LAN. The history row names the sender as the source.
describe('LAN内からの探索の通知', () => {
  it('送り元と探られた機器、プロトコル、ポートの数を伝え、履歴の送信元は送り元にする', async () => {
    const { posts } = setup();
    const entries = [];
    notifier.setLogCallback((entry, type) => entries.push({ entry, type }));
    await notifier.notifyLanScan({
      kind: 'probed', agentId: 'a1', hostName: 'Quartermaster', localAddress: '192.168.1.53',
      sourceAddress: '192.168.1.77', networkProtocol: 'udp', windowStart: 1700000000000, windowMs: 120000,
      ports: 18, target: '192.168.1.53', sample: [53, 137, 161],
    });
    assert.match(posts[0].text, /LAN内からの探索/);
    assert.match(posts[0].text, /192\.168\.1\.77/);
    assert.match(posts[0].text, /UDPの18個のポート/);
    assert.equal(entries[0].type, 'lan_scan');
    assert.equal(entries[0].entry.src, '192.168.1.77');
    assert.equal(entries[0].entry.dst, '192.168.1.53');
    assert.equal(JSON.parse(entries[0].entry.threat.tag).kind, 'probed');
  });
});

// P3-103: an Agent quiet while a router still sees its computer.
describe('Agentから届かない通知', () => {
  const finding = {
    agentId: 'a1', hostName: 'JAMESBOND', address: '192.168.1.50',
    lastDeliveredAt: 1700000000000, routerConnections: 7,
  };
  const now = finding.lastDeliveredAt + 17 * 60 * 1000;

  it('どの機械が何分届いていないか、ルーターが何件見たか、何を確かめればよいかを送り、履歴に詳細を残す', async () => {
    const { posts } = setup();
    const entries = [];
    notifier.setLogCallback((entry, type, slackSent, options) => entries.push({ entry, type, options }));
    assert.equal(await notifier.notifyAgentSilent(finding, now), true);
    assert.match(posts[0].text, /Agentから届いていません/);
    assert.match(posts[0].text, /JAMESBOND のAgentから17分/);
    assert.match(posts[0].text, /新しい接続を7件/);
    assert.match(posts[0].text, /メニューバー/);
    assert.equal(entries[0].type, 'agent_silent');
    assert.equal(entries[0].options.record, true);
    assert.equal(entries[0].entry.src, '192.168.1.50');
    assert.equal(entries[0].entry.srcDnsName, 'JAMESBOND');
    assert.deepEqual(JSON.parse(entries[0].entry.threat.tag), {
      kind: 'agent-silent', agentId: 'a1', host: 'JAMESBOND', lastDeliveredAt: 1700000000000,
      minutes: 17, routerConnections: 7,
    });
  });

  it('英語の設定では英語で送る', async () => {
    const { posts } = setup();
    notifier.configure({ language: 'en' });
    try {
      await notifier.notifyAgentSilent(finding, now);
      assert.match(posts[0].text, /No reports from an Agent/);
      assert.match(posts[0].text, /for 17 minutes/);
    } finally {
      notifier.configure({ language: 'ja' });
    }
  });

  it('agentSilent.slackをfalseにすると送らず、履歴には残す', async () => {
    const { posts, logged } = setup();
    notifier.configureDetection({ agentSilent: { slack: false } });
    assert.equal(await notifier.notifyAgentSilent(finding, now), false);
    assert.equal(posts.length, 0);
    assert.equal(logged[0].type, 'agent_silent');
    assert.equal(logged[0].options.record, true);
  });

  it('agentSilent.historyをfalseにすると履歴に残さない', async () => {
    const { logged } = setup();
    notifier.configureDetection({ agentSilent: { history: false } });
    await notifier.notifyAgentSilent(finding, now);
    assert.equal(logged[0].options.record, false);
  });
});
