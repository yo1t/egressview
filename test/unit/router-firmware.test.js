'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fw = require('../../src/router-firmware');

const YAMAHA = [
  'RTX830 BootROM Ver. 1.01',
  'RTX830 Rev.15.02.17 (Wed Jan 20 11:36:29 2021)',
  '  main=RTX830 ver=00 serial=S000000000 MAC-Address=00:00:00:00:00:00',
].join('\n');
const IOS = [
  'Cisco IOS Software, C800 Software (C800-UNIVERSALK9-M), Version 15.4(3)M2, RELEASE SOFTWARE (fc2)',
  'cisco C891FJ-K9 (revision 1.0) with 488524K/35763K bytes of memory.',
].join('\n');
const XE = [
  'Cisco IOS XE Software, Version 17.03.04a',
  'Cisco IOS Software [Amsterdam], ISR Software (X86_64_LINUX_IOSD-UNIVERSALK9-M), Version 17.3.4a, RELEASE SOFTWARE (fc3)',
  'cisco ISR4331/K9 (1RU) processor with 1795999K/6147K bytes of memory.',
].join('\n');

describe('router-firmware: 読み取り', () => {
  it('ヤマハの show environment から型番と版を読む', () => {
    assert.deepEqual(fw.parseFirmware('yamaha', YAMAHA), { model: 'RTX830', version: '15.02.17' });
  });

  it('Cisco の show version から系列・版・型番を読む', () => {
    assert.deepEqual(fw.parseFirmware('cisco', IOS), { model: 'C891FJ-K9', version: '15.4(3)M2', train: 'IOS' });
    assert.deepEqual(fw.parseFirmware('cisco', XE), { model: 'ISR4331/K9', version: '17.03.04a', train: 'IOS XE' });
  });

  it('読めない出力は null', () => {
    assert.equal(fw.parseFirmware('yamaha', 'Error: command not found'), null);
    assert.equal(fw.parseFirmware('cisco', '% Invalid input'), null);
    assert.equal(fw.parseFirmware('asus', YAMAHA), null);
  });
});

describe('router-firmware: 判定', () => {
  it('対策済みの版より古ければ当たる勧告を返す', () => {
    const result = fw.evaluate({ kind: 'yamaha', firmware: { model: 'RTX830', version: '15.02.17' } });
    assert.equal(result.verdict, 'affected');
    assert.deepEqual(result.affected.map(a => a.id), ['JVNVU#91161784']);
    assert.equal(result.affected[0].fixedIn, '15.02.20');
  });

  it('表にある勧告がすべて対策済みなら none-in-table（「安全」とは言わない）', () => {
    const result = fw.evaluate({ kind: 'yamaha', firmware: { model: 'RTX830', version: '15.02.20' } });
    assert.equal(result.verdict, 'none-in-table');
    assert.equal(result.tableCheckedAt, fw.ADVISORY_TABLE_CHECKED_AT);
  });

  it('版は数として比べる（15.02.9 < 15.02.10）', () => {
    assert.equal(fw.compareYamahaRevisions('15.02.9', '15.02.10'), -1);
    assert.equal(fw.compareYamahaRevisions('15.02.10', '15.02.10'), 0);
    assert.equal(fw.compareYamahaRevisions('x', '15.02.10'), null);
  });

  it('Cisco は対象の版の一覧に無い新しいKEV項目があれば、件数と確認先を返す', () => {
    const entries = [
      { cveID: 'CVE-1', vendorProject: 'Cisco', product: 'IOS XE Software', dateAdded: '2999-01-01' },
      { cveID: 'CVE-2', vendorProject: 'Cisco', product: 'IOS and IOS XE Software', dateAdded: '2999-01-01' },
      { cveID: 'CVE-3', vendorProject: 'Cisco', product: 'Adaptive Security Appliance' },
    ];
    const findKevEntries = ({ vendorTest, productTest }) => entries.filter(e => vendorTest(e.vendorProject) && productTest(e.product));
    const xe = fw.evaluate({ kind: 'cisco', firmware: { version: '99.1.1', train: 'IOS XE' } }, { findKevEntries });
    assert.equal(xe.verdict, 'check-with-vendor');
    assert.deepEqual(xe.kevLatest.map(e => e.cveID), ['CVE-1', 'CVE-2']);
    assert.equal(xe.uncheckedCount, 2);
    assert.equal(xe.vendorUrl, fw.CISCO_SOFTWARE_CHECKER);
    const ios = fw.evaluate({ kind: 'cisco', firmware: { version: '15.4(3)M2', train: 'IOS' } }, { findKevEntries });
    assert.deepEqual(ios.kevLatest.map(e => e.cveID), ['CVE-2']);
  });

  it('「IOS, XR, and XE Software」は3系列すべてに当たる', () => {
    for (const train of ['IOS', 'IOS XE', 'IOS XR']) {
      assert.ok(fw.ciscoProductCovers('IOS, XR, and XE Software', train), train);
    }
    assert.ok(!fw.ciscoProductCovers('IOS XR', 'IOS'));
  });
});

describe('router-firmware: Cisco の版とKEVの照合（P3-204）', () => {
  const evaluate = (version, train = 'IOS', deps) => fw.evaluate({ kind: 'cisco', firmware: { model: null, version, train } }, deps);

  it('15.5(3)M9 は SNMP と GET VPN の2件の対象で、条件と修正版を添える', () => {
    const result = evaluate('15.5(3)M9');
    assert.equal(result.verdict, 'affected');
    assert.deepEqual(result.affected.map(a => [a.id, a.condition, a.fixedIn]), [
      ['CVE-2025-20352', 'snmp', '15.9(3)M12'],
      ['CVE-2023-20109', 'getvpn', '15.9(3)M8'],
    ]);
    for (const a of result.affected) assert.match(a.url, /^https:\/\/sec\.cloudapps\.cisco\.com\//);
  });

  it('修正版の手前は当たり、修正版からは当たらない', () => {
    assert.deepEqual(evaluate('15.9(3)M11').affected.map(a => a.id), ['CVE-2025-20352']);
    for (const version of ['15.9(3)M12', '15.9(3)M14']) {
      const result = evaluate(version);
      assert.equal(result.verdict, 'none-in-table', version);
      assert.match(result.tableCheckedAt, /^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('IOS XE の版は、ゼロ埋めや末尾の点があっても照合する', () => {
    const ids = version => evaluate(version, 'IOS XE').affected.map(a => a.id);
    assert.ok(ids('17.03.04a').includes('CVE-2023-20198'));
    assert.deepEqual(ids('17.03.04a'), ids('17.3.4a'));
    assert.ok(ids('03.16.05.S').length);
    assert.deepEqual(ids('03.16.05.S'), ids('3.16.5S'));
  });

  it('M系列以外には、M系列の修正版を出さない', () => {
    const result = evaluate('17.03.04a', 'IOS XE');
    assert.ok(result.affected.every(a => a.fixedIn === null));
  });

  it('オブジェクトの組み込み名を版と取り違えない', () => {
    assert.equal(evaluate('constructor').verdict, 'none-in-table');
    assert.deepEqual(evaluate('constructor').affected, []);
  });

  it('一覧を作る前からあり、対象の版が分からない項目は、件数だけ出す', () => {
    const entries = [{ cveID: 'CVE-2008-4128', vendorProject: 'Cisco', product: 'IOS', dateAdded: '2000-01-01' }];
    const result = evaluate('15.9(3)M14', 'IOS', { findKevEntries: () => entries });
    assert.equal(result.verdict, 'none-in-table');
    assert.equal(result.uncheckedCount, 1);
  });

  it('IOS XR は一覧が無いので、Ciscoでの確認を案内する', () => {
    assert.equal(evaluate('7.3.2', 'IOS XR').verdict, 'check-with-vendor');
  });
});

describe('router-firmware: 1日1回の読み取り', () => {
  it('成功したら24時間、失敗したら1時間あけ、読めなかったときは前の版を残す', () => {
    let t = 0;
    const watch = fw.createFirmwareWatch({ now: () => t });
    assert.equal(watch.isDue('r1', 'yamaha'), true);
    assert.equal(watch.isDue('r1', 'asus'), false, '読み方を知らない機種には打たない');
    watch.record('r1', 'yamaha', YAMAHA);
    t = 23 * 3600e3;
    assert.equal(watch.isDue('r1', 'yamaha'), false);
    t = 24 * 3600e3;
    assert.equal(watch.isDue('r1', 'yamaha'), true);
    watch.recordError('r1', 'yamaha', new Error('timeout'));
    assert.equal(watch.get('r1').firmware.version, '15.02.17');
    assert.equal(watch.get('r1').error, 'timeout');
    t += 30 * 60e3;
    assert.equal(watch.isDue('r1', 'yamaha'), false);
    t += 31 * 60e3;
    assert.equal(watch.isDue('r1', 'yamaha'), true);
    watch.forget('r1');
    assert.equal(watch.get('r1'), null);
  });
});
