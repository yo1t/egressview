'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createVulnWatch } = require('../../src/vuln-watch');
const { createFirmwareWatch } = require('../../src/router-firmware');

const NOW = Date.parse('2026-12-17T06:00:00Z');
const H = 60 * 60 * 1000;

function makeWatch({ exposureWatch = null, logRows = {}, added = [], devices = [], routers = [], findings = [] } = {}) {
  const sent = { exposure: [], kev: [], firmware: [], routerKev: [], outbound: [] };
  const firmwareWatch = createFirmwareWatch({ now: () => NOW });
  const notifier = {
    notifyKevMatches: async m => { sent.kev.push(m); },
    notifyRouterFirmware: async x => { sent.firmware.push(x); },
    notifyRouterKev: async x => { sent.routerKev.push(x); },
    notifyRouterExposure: async x => { sent.exposure.push(x); },
    notifyOutboundChange: async x => { sent.outbound.push(x); },
  };
  let pending = added;
  const kevCatalog = {
    refresh: async () => { const out = pending; pending = []; return out; },
    findEntries: () => [],
    getStats: () => ({ count: 0 }),
  };
  const watch = createVulnWatch({
    kevCatalog, notifier, firmwareWatch, exposureWatch,
    devices: { getAll: () => devices },
    history: { getRecentNotifications: type => logRows[type] || [] },
    logger: { info() {}, warn() {} },
    dbReadWorker: { run: async () => findings },
    getRouters: () => routers,
    now: () => NOW,
  });
  return { watch, sent, firmwareWatch };
}

const RTX = { model: 'RTX830', version: '15.02.17' };

describe('vuln-watch: ルーターのファームウェア', () => {
  it('当たる勧告を1回だけ知らせる', async () => {
    const { watch, sent } = makeWatch();
    await watch.onFirmware({ id: 'r1', kind: 'yamaha', firmware: RTX, name: 'rtx', ip: '192.168.1.1' });
    await watch.onFirmware({ id: 'r1', kind: 'yamaha', firmware: RTX, name: 'rtx', ip: '192.168.1.1' });
    assert.equal(sent.firmware.length, 1);
    assert.deepEqual(sent.firmware[0].affected.map(a => a.id), ['JVNVU#91161784']);
  });

  it('再起動の前に知らせた勧告は、通知履歴から読み戻して繰り返さない', async () => {
    const { watch, sent } = makeWatch({
      logRows: {
        router_firmware: [{ threatTag: JSON.stringify({ kind: 'router-firmware', routerId: 'r1', advisory: 'JVNVU#91161784', version: '15.02.17' }) }],
      },
    });
    await watch.onFirmware({ id: 'r1', kind: 'yamaha', firmware: RTX, name: 'rtx' });
    assert.equal(sent.firmware.length, 0);
  });

  it('対策済みの版なら知らせない', async () => {
    const { watch, sent } = makeWatch();
    await watch.onFirmware({ id: 'r1', kind: 'yamaha', firmware: { model: 'RTX830', version: '15.02.31' }, name: 'rtx' });
    assert.equal(sent.firmware.length, 0);
  });
});

describe('vuln-watch: Cisco の版が対象の一覧にあるとき（P3-204）', () => {
  const C841M = { model: 'C841M-4X-JSEC/K9', version: '15.5(3)M9', train: 'IOS' };

  it('KEVに前から載っていた脆弱性でも、1回だけ知らせる', async () => {
    const { watch, sent } = makeWatch();
    await watch.onFirmware({ id: 'c1', kind: 'cisco', firmware: C841M, name: 'c841m', ip: '192.168.1.2' });
    await watch.onFirmware({ id: 'c1', kind: 'cisco', firmware: C841M, name: 'c841m', ip: '192.168.1.2' });
    assert.equal(sent.firmware.length, 1);
    assert.equal(sent.firmware[0].kind, 'cisco');
    assert.deepEqual(sent.firmware[0].affected.map(a => a.id), ['CVE-2025-20352', 'CVE-2023-20109']);
  });

  it('再起動の前に知らせたものは繰り返さない', async () => {
    const { watch, sent } = makeWatch({
      logRows: {
        router_firmware: [{ threatTag: JSON.stringify({ kind: 'router-firmware', routerId: 'c1', advisory: 'CVE-2025-20352', version: '15.5(3)M9' }) }],
      },
    });
    await watch.onFirmware({ id: 'c1', kind: 'cisco', firmware: C841M, name: 'c841m' });
    assert.deepEqual(sent.firmware[0].affected.map(a => a.id), ['CVE-2023-20109']);
  });

  it('一覧で答えられる項目は、「分からない」という新着通知を重ねない', async () => {
    const entry = { cveID: 'CVE-2025-20352', vendorProject: 'Cisco', product: 'IOS and IOS XE', dateAdded: '2025-09-29' };
    const { watch, sent, firmwareWatch } = makeWatch({ added: [entry], routers: [{ id: 'c1', kind: 'cisco', displayName: 'c841m' }] });
    firmwareWatch.record('c1', 'cisco', 'Cisco IOS Software, C800M Software, Version 15.9(3)M14, RELEASE SOFTWARE\ncisco C841M-4X-JSEC/K9 (revision 1.0) with');
    await watch.checkKev();
    assert.equal(sent.routerKev.length, 0);
  });
});

describe('vuln-watch: KEV', () => {
  const qnap = { cveID: 'CVE-2026-1', vendorProject: 'QNAP', product: 'QTS', dateAdded: '2026-12-16' };
  const iosxe = { cveID: 'CVE-2026-2', vendorProject: 'Cisco', product: 'IOS XE Software', dateAdded: '2026-12-16' };

  it('新しい項目を、同じメーカーの機器があるときだけ知らせる', async () => {
    const { watch, sent } = makeWatch({
      added: [qnap, { ...qnap, cveID: 'CVE-2026-3', vendorProject: 'Ivanti', product: 'Connect Secure' }],
      devices: [{ ip: '192.168.1.20', vendor: 'QNAP Systems, Inc.', lastSeen: NOW - H }],
    });
    const result = await watch.checkKev();
    assert.deepEqual(result, { added: 2, matched: 1 });
    assert.equal(sent.kev.length, 1);
    assert.deepEqual(sent.kev[0].map(m => m.entry.cveID), ['CVE-2026-1']);
  });

  it('Cisco のルーターには同じ系列の新しい項目を知らせ、2回目は知らせない', async () => {
    const routers = [{ id: 'c1', kind: 'cisco', displayName: 'isr', ip: '192.168.1.2' }];
    const { watch, sent, firmwareWatch } = makeWatch({ added: [iosxe], routers });
    firmwareWatch.record('c1', 'cisco', 'Cisco IOS XE Software, Version 17.03.04a\ncisco ISR4331/K9 (1RU) processor');
    await watch.checkKev();
    assert.equal(sent.routerKev.length, 1);
    assert.equal(sent.routerKev[0].entries[0].cveID, 'CVE-2026-2');
    await watch.checkKev();
    assert.equal(sent.routerKev.length, 1);
  });

  it('IOS XE の項目は classic IOS のルーターには知らせない', async () => {
    const routers = [{ id: 'c1', kind: 'cisco', displayName: 'c891' }];
    const { watch, sent, firmwareWatch } = makeWatch({ added: [iosxe], routers });
    firmwareWatch.record('c1', 'cisco', 'Cisco IOS Software, C800 Software, Version 15.4(3)M2\ncisco C891FJ-K9 (revision 1.0) with');
    await watch.checkKev();
    assert.equal(sent.routerKev.length, 0);
  });
});

describe('vuln-watch: ふだん静かな機器', () => {
  it('同じ機器・同じ種類は1日1回まで。再起動前の分も数える', async () => {
    const finding = { src: '192.168.1.40', label: 'printer', newCountries: ['RO'], newPorts: [], burst: false };
    const { watch, sent } = makeWatch({
      findings: [finding],
      logRows: {
        outbound_change: [{
          src: '192.168.1.40', detectedAt: NOW - 2 * H,
          threatTag: JSON.stringify({ kind: 'outbound-change', countries: ['RO'], ports: [], burst: false }),
        }],
      },
    });
    await watch.checkQuietDevices();
    assert.equal(sent.outbound.length, 0);
  });

  it('知らせていない機器は知らせる', async () => {
    const finding = { src: '192.168.1.41', label: 'camera', newCountries: [], newPorts: [7000], burst: false };
    const { watch, sent } = makeWatch({ findings: [finding] });
    await watch.checkQuietDevices();
    assert.equal(sent.outbound.length, 1);
    assert.deepEqual(sent.outbound[0].newPorts, [7000]);
  });
});

describe('vuln-watch: 状態', () => {
  it('ルーターごとの版と判定、勧告の表の日付を返す', async () => {
    const routers = [{ id: 'r1', kind: 'yamaha', displayName: 'rtx' }, { id: 'a1', kind: 'asus', displayName: 'asus' }];
    const { watch, firmwareWatch } = makeWatch({ routers });
    firmwareWatch.record('r1', 'yamaha', 'RTX830 Rev.15.02.17 (Wed Jan 20 2021)');
    const status = watch.status();
    assert.equal(status.routers[0].evaluation.verdict, 'affected');
    assert.equal(status.routers[1].supported, false);
    assert.match(status.advisoryTable.checkedAt, /^\d{4}-\d{2}-\d{2}$/);
  });

  it('静かな機器の見張りが最後に確かめた時刻（区切りの終わり）を返す', async () => {
    const { watch } = makeWatch({ findings: [] });
    assert.equal(watch.status().quietDevices.checkedThrough, null);
    await watch.checkQuietDevices();
    const quiet = watch.status().quietDevices;
    assert.equal(typeof quiet.lastCheckedWindow, 'number');
    assert.equal(quiet.checkedThrough, quiet.lastCheckedWindow + H);
    assert.ok(quiet.checkedThrough <= NOW);
  });
});

describe('vuln-watch: ルーターで外に開いている入口（P3-207）', () => {
  const { createExposureWatch } = require('../../src/router-exposure');
  const { deviceLabel } = require('../../src/kev-device-match');
  const entry = {
    id: 'x', kind: 'port', protocol: 'tcp', outsidePort: '22', insideAddress: '192.168.1.5', insidePort: '22', sensitive: true, filtered: false,
  };
  const nas = { ip: '192.168.1.5', mac: 'aa:bb:cc:00:00:01', hostname: 'nas', dnsName: 'nas', name: 'nas' };

  it('増えた入口に、行き先の機器の名前を添えて知らせる', async () => {
    const { watch, sent } = makeWatch({ devices: [nas] });
    await watch.onExposure({ id: 'r1', name: 'rtx', ip: '192.168.1.1', opened: [{ type: 'entry', ...entry }], behindNat: false });
    assert.equal(sent.exposure[0].opened[0].insideName, deviceLabel(nas) === nas.ip ? null : deviceLabel(nas));
  });

  it('状態に入口を載せ、まだ読んでいないルーターは空、読まない種類は無しにする', () => {
    const exposureWatch = createExposureWatch({ now: () => NOW });
    exposureWatch.record('r1', 'yamaha', { entries: [entry], services: [], upnp: false, behindNat: null });
    const { watch } = makeWatch({
      exposureWatch, devices: [nas],
      routers: [{ id: 'r1', kind: 'yamaha' }, { id: 'r2', kind: 'cisco' }, { id: 'r3', kind: 'other' }],
    });
    const [first, second, third] = watch.status().routers;
    assert.equal(first.exposure.readAt, NOW);
    assert.equal(first.exposure.reading.entries[0].insideAddress, '192.168.1.5');
    assert.deepEqual(second.exposure, { readAt: null, error: null, reading: null });
    assert.equal(third.exposure, null);
  });
});
