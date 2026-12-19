'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createRouterManager } = require('../../src/router-manager');

function fakeAdapter(record) {
  let config = {};
  return {
    kind: record.kind,
    configure(next) { config = next; },
    connect() {}, disconnect() {}, reconnect() {},
    isEnabled: () => config.enabled !== false,
    isReady: () => false,
    fetchSessions: async () => [],
    refreshArp: async () => {}, refreshNdp: async () => {},
    needsArpRefresh: () => false, needsNdpRefresh: () => false,
    getArpCache: () => new Map(), getArpMac: () => null, getNdpByMac: () => [],
    getIp: () => config.ip || '', getUser: () => config.user || '', hasPass: () => !!config.pass,
    getNat: () => config.natDescriptor || '', getHostFp: () => config.hostFp || '',
    _persistHostFp(fp) { config.hostFp = fp; return config.onSaveConfig(); },
    _emitStatus(state) { return config.onStatus(state); },
    exec: async () => '', detect: async input => ({ ssh: { ok: true }, input }), detectCurrent: async () => ({}),
  };
}

function createManager(records = []) {
  const persisted = [];
  const metadata = [];
  const manager = createRouterManager({
    records,
    createAdapter: fakeAdapter,
    persist: (next, tombstones) => persisted.push({ next, tombstones }),
    history: {
      upsertRouterMetadata: record => metadata.push({ action: 'upsert', id: record.id }),
      tombstoneRouterMetadata: id => metadata.push({ action: 'delete', id }),
    },
    io: { emit() {} },
  });
  return { manager, persisted, metadata };
}

describe('router manager CRUD', () => {
  it('creates a disabled router and never exposes its passwords', () => {
    const { manager, persisted } = createManager();
    const created = manager.upsert({
      kind: 'cisco', displayName: 'Edge', ip: '192.168.1.2', user: 'admin',
      pass: 'login-secret', enablePass: 'enable-secret', enabled: false,
    });
    assert.match(created.id, /^cisco-[a-f0-9]{8}$/);
    assert.equal(created.passSet, true);
    assert.equal(created.enablePassSet, true);
    assert.equal(created.pass, undefined);
    assert.equal(created.enablePass, undefined);
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].next[0].pass, 'login-secret');
  });

  it('preserves saved secrets when editing with empty password fields', () => {
    const existing = {
      id: 'cisco-12345678', kind: 'cisco', displayName: 'Edge', ip: '192.168.1.2', user: 'admin',
      pass: 'saved-login', enablePass: 'saved-enable', enabled: false, createdAt: 1,
    };
    const { manager, persisted } = createManager([existing]);
    manager.upsert({ id: existing.id, displayName: 'New name', pass: '', enablePass: '', enabled: false });
    const saved = persisted.at(-1).next[0];
    assert.equal(saved.pass, 'saved-login');
    assert.equal(saved.enablePass, 'saved-enable');
    assert.equal(saved.displayName, 'New name');
  });

  it('rejects unknown edit ids and public management IPs', () => {
    const { manager } = createManager();
    assert.throws(() => manager.upsert({ id: 'cisco-12345678', kind: 'cisco' }), /not found/);
    assert.throws(() => manager.upsert({ kind: 'yamaha', ip: '8.8.8.8' }), /must be private/);
  });

  it('tombstones deleted ids and persists the deletion', () => {
    const existing = {
      id: 'yamaha-12345678', kind: 'yamaha', displayName: 'RTX', ip: '192.168.1.1',
      user: 'admin', pass: 'secret', nat: '100', enabled: false, createdAt: 1,
    };
    const { manager, persisted, metadata } = createManager([existing]);
    assert.equal(manager.remove(existing.id), true);
    assert.deepEqual(persisted.at(-1).tombstones, [existing.id]);
    assert.deepEqual(metadata.at(-1), { action: 'delete', id: existing.id });
  });

  it('does not change the runtime registry when persistence fails', () => {
    const manager = createRouterManager({
      createAdapter: fakeAdapter,
      persist: () => { throw new Error('disk full'); },
      history: { upsertRouterMetadata() {} },
      io: { emit() {} },
    });
    assert.throws(() => manager.upsert({
      kind: 'yamaha', ip: '192.168.1.1', user: 'admin', pass: 'secret', nat: '100', enabled: false,
    }), /disk full/);
    assert.equal(manager.list().length, 0);
    assert.equal(manager.registry.size(), 0);
  });

  it('propagates TOFU persistence failures so the poller rejects the host key', () => {
    const record = {
      id: 'cisco-12345678', kind: 'cisco', displayName: 'Edge', ip: '192.168.1.2', user: 'admin',
      pass: 'secret', enablePass: '', enabled: false, hostFp: '', createdAt: 1,
    };
    const manager = createRouterManager({
      records: [record],
      createAdapter: fakeAdapter,
      persist: () => { throw new Error('config is read only'); },
      history: { upsertRouterMetadata() {} },
      io: { emit() {} },
    });
    const adapter = manager.registry.get(record.id).adapter;

    assert.throws(() => adapter._persistHostFp('new-fingerprint'), /read only/);
    assert.equal(manager.getRecord(record.id).hostFp, '');
    assert.match(manager.list()[0].lastError, /read only/);
  });

  it('persists a normalized detected host name without changing router identity', () => {
    const record = {
      id: 'cisco-12345678', kind: 'cisco', displayName: 'Edge', ip: '192.168.1.2', user: 'admin',
      pass: 'secret', enablePass: '', enabled: false, hostFp: 'known', createdAt: 1,
    };
    const { manager, persisted } = createManager([record]);
    manager.registry.get(record.id).adapter._emitStatus({
      ready: true, state: 'ready', hostName: 'edge\nrouter\t01',
    });

    assert.equal(manager.list()[0].hostName, 'edge router 01');
    assert.equal(manager.list()[0].id, record.id);
    assert.equal(persisted.at(-1).next[0].hostName, 'edge router 01');
  });

  it('keeps the prior display metadata and ready state if host-name persistence fails', () => {
    const record = {
      id: 'yamaha-12345678', kind: 'yamaha', displayName: 'Office RTX', hostName: 'saved-prompt',
      ip: '192.168.1.1', user: 'admin', pass: 'secret', nat: '100', enabled: false, createdAt: 1,
    };
    const manager = createRouterManager({
      records: [record],
      createAdapter: fakeAdapter,
      persist: () => { throw new Error('disk full'); },
      history: { upsertRouterMetadata() {} },
      io: { emit() {} },
    });

    manager.registry.get(record.id).adapter._emitStatus({
      ready: true, state: 'ready', hostName: 'new-prompt',
    });
    assert.equal(manager.list()[0].hostName, 'saved-prompt');
    assert.equal(manager.list()[0].ready, true);
  });
});

describe('router manager poll cancellation', () => {
  it('does not record sessions that arrive after the cycle timeout', async () => {
    const tasks = [];
    let resolveFetch;
    let recordCalls = 0;
    let reconnects = 0;
    const record = {
      id: 'cisco-12345678', kind: 'cisco', displayName: 'Edge', ip: '192.168.1.2', user: 'admin',
      pass: 'secret', enablePass: '', enabled: true, hostFp: 'known', createdAt: 1,
    };
    const adapter = {
      ...fakeAdapter(record),
      connect(onReady) { onReady(); },
      reconnect() { reconnects++; },
      isReady: () => true,
      fetchSessions: () => new Promise(resolve => { resolveFetch = resolve; }),
    };
    createRouterManager({
      records: [record],
      createAdapter: () => adapter,
      persist() {},
      runtime: {
        recordConnection() {
          recordCalls++;
          return { key: 'key', entry: {} };
        },
      },
      history: {
        getConnectionHistory: () => new Map(),
        pruneHistory() {},
        upsertRouterMetadata() {},
      },
      io: { emit() {} },
      schedulerOptions: {
        cycleTimeoutMs: 100,
        staggerStepMs: 0,
        schedulePoll(fn, delay) {
          const task = { fn, delay, canceled: false };
          tasks.push(task);
          return task;
        },
        cancelPoll(task) { task.canceled = true; },
      },
    });
    await new Promise(resolve => setImmediate(resolve));

    tasks.find(task => task.delay === 0).fn();
    await new Promise(resolve => setImmediate(resolve));
    tasks.find(task => task.delay === 100 && !task.canceled).fn();
    await new Promise(resolve => setImmediate(resolve));
    resolveFetch([{ src: '192.168.1.10', dst: '203.0.113.1', dport: 443, proto: 'tcp' }]);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(reconnects, 1);
    assert.equal(recordCalls, 0);
  });
});

describe('router manager firmware read (P3-201)', () => {
  function pollOnce({ exec, firmwareWatch, onFirmware, exposureWatch, onExposure }) {
    const tasks = [];
    const record = {
      id: 'yamaha-12345678', kind: 'yamaha', displayName: 'Office RTX',
      ip: '192.168.1.1', user: 'admin', pass: 'secret', nat: '100', enabled: true, createdAt: 1,
    };
    const statuses = [];
    const adapter = {
      ...fakeAdapter(record),
      connect(onReady) { onReady(); },
      isReady: () => true,
      fetchSessions: async () => [{ src: '192.168.1.10', dst: '203.0.113.1', dport: 443, proto: 'tcp' }],
      exec,
    };
    const manager = createRouterManager({
      records: [record],
      createAdapter: () => adapter,
      persist() {},
      runtime: { recordConnection: () => ({ key: 'k', entry: {} }), resolveMacByIp: () => null },
      history: { getConnectionHistory: () => new Map(), pruneHistory() {}, upsertRouterMetadata() {} },
      io: { emit(event, payload) { if (event === 'routers-status') statuses.push(payload); } },
      firmwareWatch,
      onFirmware,
      exposureWatch,
      onExposure,
      schedulerOptions: {
        cycleTimeoutMs: 1000,
        staggerStepMs: 0,
        schedulePoll(fn, delay) { const task = { fn, delay }; tasks.push(task); return task; },
        cancelPoll() {},
      },
    });
    return { manager, tasks, record };
  }

  async function runFirstCycle(tasks) {
    await new Promise(resolve => setImmediate(resolve));
    tasks.find(task => task.delay === 0).fn();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  }

  it('reads the firmware after the poll and passes it on', async () => {
    const { createFirmwareWatch } = require('../../src/router-firmware');
    const commands = [];
    const seen = [];
    const firmwareWatch = createFirmwareWatch();
    const { manager, tasks, record } = pollOnce({
      exec: async (command) => { commands.push(command); return 'RTX830 Rev.15.02.17 (Wed Jan 20 2021)'; },
      firmwareWatch,
      onFirmware: event => seen.push(event),
    });
    await runFirstCycle(tasks);
    assert.deepEqual(commands, ['show environment']);
    assert.equal(firmwareWatch.get(record.id).firmware.version, '15.02.17');
    assert.equal(seen[0].name, 'Office RTX');
    assert.equal(manager.list()[0].state, 'ready');
  });

  it('reads open entrances after the poll and passes on only new ones (P3-207)', async () => {
    const { createExposureWatch, READ_EVERY_MS } = require('../../src/router-exposure');
    let at = 1000;
    const exposureWatch = createExposureWatch({ now: () => at });
    let nat = 'ip lan2 nat descriptor 100';
    const commands = [];
    const seen = [];
    const { tasks, record, manager } = pollOnce({
      exec: async command => {
        commands.push(command);
        return command.includes('nat descriptor"') ? `Searching ...\n${nat}\n> ` : 'Searching ...\n> ';
      },
      exposureWatch,
      onExposure: event => seen.push(event),
    });
    await runFirstCycle(tasks);
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    assert.ok(commands.length >= 3 && commands.every(command => command.startsWith('show ')));
    assert.deepEqual(exposureWatch.get(record.id).reading.entries, []);
    assert.deepEqual(seen, []);

    at += READ_EVERY_MS;
    nat += '\nnat descriptor masquerade static 100 1 192.168.1.5 tcp 22';
    tasks[tasks.length - 1].fn();
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(seen[0].name, 'Office RTX');
    assert.equal(seen[0].opened[0].insidePort, '22');
    assert.equal(manager.list()[0].state, 'ready');
  });

  it('a failed firmware read leaves the poll successful', async () => {
    const { createFirmwareWatch } = require('../../src/router-firmware');
    const firmwareWatch = createFirmwareWatch();
    const { manager, tasks, record } = pollOnce({
      exec: async () => { throw new Error('Yamaha command timeout'); },
      firmwareWatch,
    });
    await runFirstCycle(tasks);
    assert.equal(manager.list()[0].state, 'ready');
    assert.equal(manager.list()[0].lastError, null);
    assert.equal(firmwareWatch.get(record.id).error, 'Yamaha command timeout');
  });
});
