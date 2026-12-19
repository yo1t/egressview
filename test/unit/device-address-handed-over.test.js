'use strict';

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const devices = require('../../src/devices');
const history = require('../../src/history');
const identify = require('../../src/device-identify');

// On the production Hub 2026-12-20 a phone was listed under the name and maker
// of a PC that had held its address a month before and was switched off.
const IP = '192.0.2.58';
const PC = '6c:4c:bc:00:00:01';
const PHONE = '76:0b:97:00:00:02';       // random: names no maker
const OTHER_PC = '3c:a9:ab:00:00:03';

const see = fields => devices.observeDevice({ ip: IP, source: 'yamaha', lastSeen: Date.now(), ...fields });
const pc = () => see({ mac: PC, vendor: 'TP-Link', dnsName: 'OldPC', mdnsName: 'oldpc.local', ipv6Addr: '2001:db8::1' });

describe('アドレスを引き継いだ機器に、前の機器の名前を付けない', () => {
  beforeEach(() => devices._initForTest());
  after(() => devices._initForTest());

  it('別のMACになったら、前の名前・メーカー・IPv6アドレスを残さない', () => {
    pc();
    see({ mac: PHONE });
    const row = devices.getByIp(IP);
    assert.equal(row.mac, PHONE);
    for (const key of ['vendor', 'dnsName', 'mdnsName', 'ipv6Addr']) assert.equal(row[key], null, key);
  });

  it('新しい機器が名乗った名前は使う', () => {
    pc();
    see({ mac: PHONE, dnsName: 'Phone' });
    assert.equal(devices.getByIp(IP).dnsName, 'Phone');
  });

  it('MACの大文字小文字の違いや、MACの無い報告では、名前を消さない', () => {
    pc();
    see({ mac: PC.toUpperCase() });
    see({ mac: null });
    const row = devices.getByIp(IP);
    assert.equal(row.dnsName, 'OldPC');
    assert.equal(row.vendor, 'TP-Link');
  });

  it('MACの切り替えを保留している間は、相手の名前も採らない', () => {
    pc();
    see({ mac: OTHER_PC, vendor: 'Other', dnsName: 'OtherPC' });
    assert.equal(devices.getByIp(IP).dnsName, 'OldPC');
    see({ mac: OTHER_PC, vendor: 'Other', dnsName: 'OtherPC' });
    see({ mac: OTHER_PC, vendor: 'Other', dnsName: 'OtherPC' });
    assert.equal(devices.getByIp(IP).dnsName, 'OtherPC');
    assert.equal(devices.getByIp(IP).mdnsName, null);
  });

  it('DHCPの貸し出し先が変わったときも、前の名前を残さない', () => {
    pc();
    devices.updateIdentity({ ip: IP, mac: PHONE });
    const row = devices.getByIp(IP);
    for (const key of ['vendor', 'dnsName', 'mdnsName', 'ipv6Addr']) assert.equal(row[key], null, key);
    devices.updateIdentity({ ip: IP, mac: PHONE.toUpperCase(), dnsName: 'Phone' });
    devices.updateIdentity({ ip: IP, mac: PHONE });
    assert.equal(devices.getByIp(IP).dnsName, 'Phone');
  });

  it('起動時に古い接続の記録を読んでも、今の機器の身元を変えない', () => {
    see({ mac: PHONE, dnsName: 'Phone' });
    const entry = { src: IP, dst: '198.51.100.1', srcMac: PC, srcVendor: 'TP-Link', srcDnsName: 'OldPC', firstSeen: 1000, lastSeen: 2000 };
    devices.seedFromConnectionHistory(new Map([['a', entry], ['b', { ...entry, srcMac: PHONE }]]));
    const row = devices.getByIp(IP);
    assert.equal(row.mac, PHONE);
    assert.equal(row.dnsName, 'Phone');
    assert.equal(row.vendor, null);
    assert.equal(row.firstSeen, 1000, '見えていた期間は広げる');
  });

  it('空の一覧は、新しい接続の記録から作る', () => {
    const entry = { src: IP, dst: '198.51.100.1', firstSeen: 1000 };
    devices.seedFromConnectionHistory(new Map([
      ['new', { ...entry, srcMac: PHONE, srcVendor: 'TP-Link', srcDnsName: 'Phone', lastSeen: 3000 }],
      ['old', { ...entry, srcMac: PC, srcVendor: 'TP-Link', srcDnsName: 'OldPC', lastSeen: 2000 }],
    ]));
    const row = devices.getByIp(IP);
    assert.equal(row.mac, PHONE);
    assert.equal(row.dnsName, 'Phone');
  });
});

describe('以前の版が残した名前を、起動時に直す', () => {
  let dir, db;
  beforeEach(() => {
    devices._initForTest();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egressview-handed-over-'));
    const file = path.join(dir, 'devices.db');
    devices.initDb(file);
    db = new Database(file);
    db.exec('CREATE TABLE agents (agentId TEXT, hostName TEXT, revokedAt INTEGER)');
    db.prepare('INSERT INTO agents VALUES (?, ?, NULL)').run('a1', 'OLDPC');
  });
  const close = () => { db.close(); devices._initForTest(); fs.rmSync(dir, { recursive: true, force: true }); };
  const force = values => db.prepare(`UPDATE devices SET ${Object.keys(values).map(k => `${k} = @${k}`).join(', ')} WHERE ip = @ip`).run({ ip: IP, ...values });

  it('このMACが来る前に去ったAgentの名前と、ランダムなMACのメーカーを消す', t => {
    t.after(close);
    devices.noteAgentAddress({ agentId: 'a1', ip: IP, at: 1000 });
    see({ mac: PHONE });
    force({ vendor: 'TP-Link', dnsName: 'OldPC' });
    assert.equal(devices.clearInheritedIdentity(), 1);
    assert.equal(devices.getByIp(IP).dnsName, null);
    assert.equal(devices.getByIp(IP).vendor, null);
    assert.equal(devices.clearInheritedIdentity(), 0, '2回目は何もしない');
  });

  it('別のMACとだけ一緒に報告された名前を消す', t => {
    t.after(close);
    pc();
    see({ mac: PHONE });
    force({ dnsName: 'OldPC' });
    assert.equal(devices.clearInheritedIdentity(), 1);
    assert.equal(devices.getByIp(IP).dnsName, null);
  });

  it('証拠の無い名前と、今もそこにいるAgentの名前は残す', t => {
    t.after(close);
    see({ mac: PC, vendor: 'TP-Link' });
    force({ dnsName: 'FromLease' });
    assert.equal(devices.clearInheritedIdentity(), 0);
    devices.noteAgentAddress({ agentId: 'a1', ip: IP, at: Date.now() + 1000 });
    force({ dnsName: 'OldPC' });
    assert.equal(devices.clearInheritedIdentity(), 0);
    assert.equal(devices.getByIp(IP).vendor, 'TP-Link');
  });
});

describe('接続の記録とメーカー名の一時記録も、機器ごとに分ける', () => {
  it('同じ宛先への接続でも、別のMACになったら前の機器の名前を残さない', () => {
    history._initForTest();
    const entry = { src: IP, dst: '198.51.100.1', dport: 443, proto: 'TCP', firstSeen: 1000, lastSeen: 2000, source: 'yamaha' };
    const read = () => history.getConnection(`${IP}|198.51.100.1|443|TCP`);
    history.appendHistoryLog({ ...entry, srcMac: PC, srcVendor: 'TP-Link', srcDnsName: 'OldPC' });
    history.appendHistoryLog({ ...entry, srcMac: PC.toUpperCase() });
    assert.equal(read().srcDnsName, 'OldPC');
    history.appendHistoryLog({ ...entry, srcMac: PHONE });
    assert.equal(read().srcMac, PHONE);
    assert.equal(read().srcVendor, null);
    assert.equal(read().srcDnsName, null);
  });

  it('同じアドレスでも、MACが違えば前の機器のメーカーを使わない', () => {
    // A public address, so that nothing is asked on the network.
    const ip = '198.51.100.58';
    identify.getNodeMeta(ip, PC).vendor = 'TP-Link';
    assert.equal(identify.getNodeMeta(ip, PC.toUpperCase()).vendor, 'TP-Link');
    assert.equal(identify.getNodeMeta(ip, PHONE).vendor, null);
    assert.equal(identify.getNodeMeta(ip, null).vendor, null, 'MACが分からなければ、最後に見た機器');
    assert.equal(identify.getNodeMeta(ip, PC).vendor, 'TP-Link');
  });
});
