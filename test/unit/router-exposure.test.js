'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  YAMAHA, CISCO, READ_EVERY_MS, REMEMBER_MS,
  parseYamahaNat, parseCiscoNat, parseCiscoInterfaces, parseCiscoServices,
  readYamaha, readCisco, createExposureWatch,
} = require('../../src/router-exposure');

const yamahaReply = (command, lines) => `${command}\r\nSearching ...\r\n${lines.map(line => `${line}\r\n`).join('')}> `;
const ciscoReply = (command, lines) => `${command}\r\n${lines.map(line => `${line}\r\n`).join('')}router#`;

describe('Yamahaの設定から、外に開いている入口を読む', () => {
  it('ポート開放・別のポートへの変換・VPN・機器まるごと・残り全部の転送を分ける', () => {
    const { entries } = parseYamahaNat([
      'ip lan2 nat descriptor 100',
      'nat descriptor type 100 masquerade',
      'nat descriptor masquerade static 100 1 192.168.1.1 udp 500',
      'nat descriptor masquerade static 100 2 192.168.1.1 esp',
      'nat descriptor masquerade static 100 3 192.168.1.20 tcp 8022=22',
      'nat descriptor masquerade static 100 4 192.168.1.30 tcp 443',
      'nat descriptor masquerade static 100 5 192.168.1.30 tcp 3000-4000',
      'nat descriptor static 100 1 203.0.113.9=192.168.1.40 1',
      'nat descriptor masquerade incoming 100 forward 192.168.1.50',
    ].join('\r\n'));
    assert.deepEqual(entries.map(e => [e.kind, e.protocol, e.outsidePort, e.insideAddress, e.insidePort, e.sensitive]), [
      ['vpn', 'udp', '500', '192.168.1.1', '500', false],
      ['vpn', 'esp', null, '192.168.1.1', null, false],
      ['port', 'tcp', '8022', '192.168.1.20', '22', true],
      ['port', 'tcp', '443', '192.168.1.30', '443', false],
      ['port', 'tcp', '3000-4000', '192.168.1.30', '3000-4000', true],
      ['host', null, null, '192.168.1.40', null, false],
      ['default', null, null, '192.168.1.50', null, false],
    ]);
  });

  it('どこにも使われていない変換の設定は、入口に数えない', () => {
    const { entries } = parseYamahaNat('ip pp nat descriptor 1\nnat descriptor masquerade static 2 1 192.168.1.5 tcp 22');
    assert.deepEqual(entries, []);
  });

  it('外側に受信のフィルターがあるかを添える', () => {
    const nat = ' ip pp nat descriptor 1\nnat descriptor masquerade static 1 1 192.168.1.5 tcp 22';
    assert.equal(parseYamahaNat(nat, ' ip pp secure filter in 1 2').entries[0].filtered, true);
    assert.equal(parseYamahaNat(nat, 'ip lan1 secure filter in 1 2').entries[0].filtered, false);
  });

  it('外側がLAN用のアドレスなら、別のルーターの内側と分かる', async () => {
    const replies = {
      [YAMAHA.nat]: yamahaReply(YAMAHA.nat, ['ip lan2 nat descriptor 100', 'nat descriptor masquerade static 100 1 192.168.1.5 tcp 80']),
      [YAMAHA.filter]: yamahaReply(YAMAHA.filter, []),
      [YAMAHA.upnp]: yamahaReply(YAMAHA.upnp, ['upnp use on']),
      'show nat descriptor address 100': '    外側アドレス: primary/192.168.0.2\r\n> ',
    };
    const reading = await readYamaha(async command => replies[command]);
    assert.equal(reading.behindNat, true);
    assert.equal(reading.upnp, true);
    replies['show nat descriptor address 100'] = '    外側アドレス: ipcp/203.0.113.4\r\n> ';
    assert.equal((await readYamaha(async command => replies[command])).behindNat, false);
  });

  it('読めなかったときは「入口なし」とせず、失敗にする', async () => {
    await assert.rejects(readYamaha(async () => 'エラー: 管理者モードで実行してください\r\n> '), /not readable/);
  });
});

describe('Ciscoの設定から、外に開いている入口を読む', () => {
  it('ポート・インターフェース指定・機器まるごとを分ける', () => {
    const { entries } = parseCiscoNat([
      'ip nat inside source static tcp 192.168.1.5 22 203.0.113.5 8022 extendable',
      'ip nat inside source static tcp 192.168.1.6 443 interface GigabitEthernet0/4 443',
      'ip nat inside source static udp 192.168.1.1 500 interface Dialer1 500',
      'ip nat inside source static 192.168.1.7 203.0.113.7',
      'ip nat inside source static network 192.168.2.0 203.0.113.0 /24',
    ].join('\r\n'));
    assert.deepEqual(entries.map(e => [e.kind, e.outsidePort, e.insideAddress, e.insidePort, e.sensitive]), [
      ['port', '8022', '192.168.1.5', '22', true],
      ['port', '443', '192.168.1.6', '443', false],
      ['vpn', '500', '192.168.1.1', '500', false],
      ['host', null, '192.168.1.7', null, false],
      ['host', null, '192.168.2.0/24', null, false],
    ]);
  });

  it('外側のインターフェースに受信の制限があるかを読む', () => {
    assert.deepEqual(parseCiscoInterfaces([
      'interface GigabitEthernet0/4', ' ip access-group OUTSIDE in', ' ip nat outside',
      'interface Dialer1', ' ip nat outside', ' ip access-group X out',
      'interface Vlan1',
    ].join('\n')), [{ name: 'GigabitEthernet0/4', filtered: true }, { name: 'Dialer1', filtered: false }]);
  });

  it('管理用サービスと、接続元の制限の有無', () => {
    assert.deepEqual(parseCiscoServices({
      http: 'ip http server\nip http access-class 23\nno ip http secure-server',
      vty: 'line con 0\nline vty 0 4\n access-class 23 in\n transport input ssh\nline vty 5 15\n transport input telnet ssh',
      snmp: '100 SNMP packets input',
    }), [
      { service: 'http', restricted: true }, { service: 'ssh', restricted: false },
      { service: 'telnet', restricted: false }, { service: 'snmp', restricted: null },
    ]);
    assert.deepEqual(parseCiscoServices({
      http: 'no ip http server', vty: 'line vty 0 4\n transport input none\nline vty 5 15\n login', snmp: '%SNMP agent not enabled',
    }), []);
  });

  it('許可されないコマンドは失敗にする', async () => {
    await assert.rejects(readCisco(async command => ciscoReply(command, ["% Invalid input detected at '^' marker."])), /not readable/);
  });
});

describe('ルーターへ送るコマンド', () => {
  // Lines that hold a secret, as each router writes them.
  const SECRETS = [
    'ip http client password 0 hunter2', 'snmp-server community hunter2 RO', 'enable secret 5 hunter2',
    'username a password 0 hunter2', ' password hunter2', ' key hunter2', 'crypto isakmp key hunter2 address 0.0.0.0',
    ' ip nhrp authentication hunter2', ' ppp chap password 0 hunter2',
  ];
  it('Cisco: 読むだけで、パスワードや鍵の行に当たらない', () => {
    for (const command of Object.values(CISCO)) {
      assert.match(command, /^show /);
      // "?" asks IOS for help instead of being part of a pattern.
      assert.ok(!command.includes('?'), command);
      const pattern = command.split('| include ')[1];
      if (!pattern) continue;
      for (const line of SECRETS) assert.doesNotMatch(line, new RegExp(pattern), command);
    }
  });
  it('Yamaha: 読むだけで、パスワードや鍵の行に当たらない', () => {
    for (const command of Object.values(YAMAHA)) {
      const pattern = command.match(/^show config \| grep "(.+)"$/)[1];
      for (const line of [
        'login password hunter2', 'administrator password hunter2', 'sshd host key generate hunter2', 'snmp community read-only hunter2',
        'ipsec ike pre-shared-key 1 text hunter2', 'pp auth myname a hunter2', 'httpd proxy-access l2ms permit on',
      ]) assert.ok(!line.includes(pattern), `${command}: ${line}`);
    }
  });
});

describe('入口の見張り', () => {
  const entry = id => ({ id, kind: 'port' });
  const reading = (...ids) => ({ entries: ids.map(entry), services: [], upnp: false, behindNat: null });

  it('最初の読み取りは知らせず、増えた入口だけを1回知らせる', () => {
    let at = 1000;
    const watch = createExposureWatch({ now: () => at });
    assert.equal(watch.isDue('r1', 'yamaha'), true);
    assert.deepEqual(watch.record('r1', 'yamaha', reading('a')), []);
    assert.equal(watch.isDue('r1', 'yamaha'), false);
    at += READ_EVERY_MS;
    assert.equal(watch.isDue('r1', 'yamaha'), true);
    assert.deepEqual(watch.record('r1', 'yamaha', reading('a', 'b')).map(o => o.id), ['b']);
    assert.deepEqual(watch.record('r1', 'yamaha', reading('a', 'b')), []);
  });

  it('1日以内に戻った入口は繰り返さず、それより後なら知らせる', () => {
    let at = 1000;
    const watch = createExposureWatch({ now: () => at });
    watch.record('r1', 'yamaha', reading('a'));
    at += READ_EVERY_MS; watch.record('r1', 'yamaha', reading());
    at += READ_EVERY_MS; assert.deepEqual(watch.record('r1', 'yamaha', reading('a')), []);
    at += READ_EVERY_MS; watch.record('r1', 'yamaha', reading());
    at += REMEMBER_MS; assert.equal(watch.record('r1', 'yamaha', reading('a')).length, 1);
  });

  it('失敗の後の最初の読み取りも基準にする。失敗しても前の一覧は残す', () => {
    const watch = createExposureWatch({ now: () => 1000 });
    watch.recordError('r1', 'cisco', new Error('timeout'));
    assert.deepEqual(watch.get('r1'), { reading: null, readAt: null, error: 'timeout' });
    assert.deepEqual(watch.record('r1', 'cisco', reading('a')), []);
    watch.recordError('r1', 'cisco', new Error('timeout'));
    assert.equal(watch.get('r1').reading.entries.length, 1);
  });

  it('接続元を制限した管理用サービスは知らせず、制限が無くなれば知らせる', () => {
    const watch = createExposureWatch({ now: () => 1000 });
    const ssh = restricted => ({ ...reading(), services: [{ service: 'ssh', restricted }] });
    watch.record('r1', 'cisco', ssh(true));
    assert.deepEqual(watch.record('r1', 'cisco', ssh(false)).map(o => o.service), ['ssh']);
  });

  it('止まっている間に開いた入口も、再起動の後に知らせる', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egv-exposure-'));
    try {
      const file = path.join(dir, 'hub.db');
      const first = createExposureWatch({ now: () => 1000 });
      first.initDb(file); first.record('r1', 'yamaha', reading('a')); first.closeDb();
      const second = createExposureWatch({ now: () => 1000 + READ_EVERY_MS });
      second.initDb(file);
      assert.equal(second.get('r1').reading.entries.length, 1);
      assert.deepEqual(second.record('r1', 'yamaha', reading('a', 'b')).map(o => o.id), ['b']);
      second.forget('r1'); second.closeDb();
      const third = createExposureWatch();
      third.initDb(file);
      assert.equal(third.get('r1'), null);
      third.closeDb();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
