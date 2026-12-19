'use strict';

const runtimeProfiler = require('./runtime-profiler');
const { createRouterRegistry } = require('./router-registry');
const { createRouterPollScheduler } = require('./router-poll-scheduler');
const { createYamahaAdapter } = require('./pollers/yamaha-adapter');
const { createCiscoAdapter } = require('./pollers/cisco-adapter');
const { createConntrackAdapter } = require('./pollers/conntrack-adapter');
const { getOuiVendor } = require('./device-identify');
const { MAX_ROUTERS, normalizeRouterRecord, publicRouter } = require('./router-config');
const { isAllowedRouterIp } = require('./utils');
const { normalizeRouterHostName } = require('./pollers/router-prompt');
const logger = require('./logger');

// `show environment` / `show version` answer at once; a router that takes
// longer is busy, and tomorrow will do.
const FIRMWARE_COMMAND_TIMEOUT_MS = 15000;

function createRouterManager({
  records = [], tombstones = [], persist = () => {}, pollIntervalMs = 60_000,
  runtime, history, devices, beacons, enrichmentQueue, investigation, appState, io,
  createAdapter, schedulerOptions = {},
  // Reads each router's firmware once a day (P3-201); optional.
  firmwareWatch = null, onFirmware = null,
  // Reads which entrances each router leaves open, hourly (P3-207); optional.
  exposureWatch = null, onExposure = null,
} = {}) {
  const registry = createRouterRegistry({ tombstones });
  const configs = new Map();
  const statuses = new Map();
  const previousKeys = new Map();

  function emitStatus() {
    io?.emit('routers-status', list());
  }

  async function runCycle(entry, { signal } = {}) {
    signal?.throwIfAborted();
    const { adapter, id, kind } = entry;
    if (!adapter.isEnabled() || !adapter.isReady()) throw new Error('router not connected');
    const sessions = await runtimeProfiler.measureAsync(
      `router.${kind}.poll.fetchSessions`,
      () => adapter.fetchSessions({ signal }),
    );
    signal?.throwIfAborted();
    enrichmentQueue?.queueConnectionEnrichment([...new Set(sessions.map(s => s.dst))]);
    const now = Date.now();
    if (adapter.needsArpRefresh()) {
      await runtimeProfiler.measureAsync(
        `router.${kind}.poll.refreshArp`,
        () => adapter.refreshArp({ signal }),
      );
      signal?.throwIfAborted();
    }
    // The DHCP server's own ledger, where there is one. It answers a question
    // ARP cannot: not who replied at this address a moment ago, but who the
    // address was actually given to. On this network ARP alternated between
    // two machines for one address every poll and the device list followed it
    // (P3-138); the lease table never did. It also carries the hostname the
    // client asked for, which nothing else here has.
    if (typeof adapter.refreshDhcp === 'function' && adapter.needsDhcpRefresh?.()) {
      await runtimeProfiler.measureAsync(
        `router.${kind}.poll.refreshDhcp`,
        () => adapter.refreshDhcp({ signal }),
      );
      signal?.throwIfAborted();
      // Identity only. A lease is not a sighting: it stays assigned for days
      // after the machine is switched off, and feeding leases through
      // observeDevice() made every leased device read as seen just now.
      for (const [ip, lease] of adapter.getDhcpCache()) {
        devices?.updateIdentity?.({
          ip,
          mac: lease.mac,
          vendor: getOuiVendor(lease.mac),
          // The name the client gave when it asked for the address. It is the
          // device's own claim, like every other name here.
          dnsName: lease.host || null,
        });
      }
    }
    if (adapter.needsNdpRefresh()) {
      await runtimeProfiler.measureAsync(
        `router.${kind}.poll.refreshNdp`,
        () => adapter.refreshNdp({ signal }),
      );
      signal?.throwIfAborted();
      for (const [ip, mac] of adapter.getArpCache()) {
        const ipv6 = adapter.getNdpByMac(mac);
        if (ipv6?.length) devices?.observeDevice({ ip, mac, ipv6Addr: ipv6[0], lastSeen: now, source: `ndp:${id}` });
      }
    }

    const updated = runtimeProfiler.measureSync(`router.${kind}.poll.recordConnections`, () => {
      const result = new Map();
      signal?.throwIfAborted();
      const recordedSessions = runtime.recordConnections
        ? runtime.recordConnections(sessions, now, kind, id)
        : sessions.map(session => runtime.recordConnection(session, now, kind, id));
      for (const recorded of recordedSessions) {
        result.set(recorded.key, recorded.entry);
      }
      return result;
    });

    const currentKeys = new Set(sessions.map(s => `${s.src}|${s.dst}|${s.dport}|${s.proto}`));
    const prior = previousKeys.get(id) || new Set();
    // Everything from here to the end of the cycle used to be unmeasured, and
    // it is where the last stall on this Hub is hiding: the watchdog reports
    // roughly two seconds every poll interval with no garbage collection and
    // no measured operation spanning it (2026-09-19).
    runtimeProfiler.measureSync(`router.${kind}.poll.beacons`, () => {
    if (!appState?.inspectEnabled) {
      for (const session of sessions) {
        const key = `${session.src}|${session.dst}|${session.dport}|${session.proto}`;
        if (!prior.has(key)) {
          const entryData = history.getConnectionHistory().get(key);
          beacons?.appendEvent({
            src: session.src, dst: session.dst, dstHost: entryData?.dstHost || session.dst,
            dport: session.dport, proto: session.proto, seenAt: now, source: `poll:${id}`,
          });
        }
      }
    }
    });
    signal?.throwIfAborted();
    previousKeys.set(id, currentKeys);
    runtimeProfiler.measureSync('history.prune', () => history.pruneHistory());
    if (updated.size) {
      runtimeProfiler.setGauge('poll.emit.connections', updated.size);
      // The emit serialises this payload for every connected client, on this
      // loop. It is measured as one operation because that is how it blocks.
      runtimeProfiler.measureSync(`router.${kind}.poll.emit`, () => io?.emit('connections-update', {
        connections: [...updated.values()], serverTime: now, partial: true, delta: true,
      }));
    }
    if (appState?.autoInvestigate) {
      for (const ip of new Set(sessions.map(s => s.src))) investigation?.enqueue(ip, runtime.resolveMacByIp(ip));
    }
    const status = statuses.get(id) || {};
    statuses.set(id, { ...status, ready: true, state: 'ready', message: '', sessionCount: sessions.length, lastSuccessAt: now, lastError: null });
    emitStatus();
    await readFirmwareIfDue(entry, signal);
    await readExposureIfDue(entry, signal);
  }

  // The firmware revision, once a day (P3-201), after the cycle's real work
  // so it never delays recording connections. One read-only command; a
  // failure is recorded and never fails the poll.
  async function readFirmwareIfDue({ adapter, id, kind }, signal) {
    if (!firmwareWatch?.isDue(id, kind) || typeof adapter.exec !== 'function') return;
    const command = firmwareWatch.commandFor(kind);
    try {
      const raw = await runtimeProfiler.measureAsync(
        `router.${kind}.poll.firmware`,
        () => adapter.exec(command, FIRMWARE_COMMAND_TIMEOUT_MS, { signal }),
      );
      const firmware = firmwareWatch.record(id, kind, raw);
      if (!firmware) {
        logger.warn(`[router-firmware] ${id} (${kind}): \`${command}\` output not recognised`);
        return;
      }
      const record = configs.get(id) || {};
      logger.info(`[router-firmware] ${id} (${kind}): ${firmware.model || '?'} ${firmware.version}`);
      // Not awaited: a Slack post must not hold this router's poll slot.
      Promise.resolve()
        .then(() => onFirmware?.({ id, kind, firmware, name: record.displayName || record.hostName || id, ip: record.ip || null }))
        .catch(error => logger.warn(`[router-firmware] ${id}: could not evaluate: ${error.message}`));
    } catch (error) {
      if (signal?.aborted) return;
      firmwareWatch.recordError(id, kind, error);
      logger.warn(`[router-firmware] ${id} (${kind}): could not read firmware: ${error.message}`);
    }
  }

  // Open entrances (P3-207): a few filtered `show` commands, after the cycle's
  // real work. A failure is recorded and never fails the poll.
  async function readExposureIfDue({ adapter, id, kind }, signal) {
    if (!exposureWatch?.isDue(id, kind) || typeof adapter.exec !== 'function') return;
    try {
      const reading = await runtimeProfiler.measureAsync(
        `router.${kind}.poll.exposure`,
        () => exposureWatch.read(kind, command => adapter.exec(command, FIRMWARE_COMMAND_TIMEOUT_MS, { signal })),
      );
      signal?.throwIfAborted();
      const opened = exposureWatch.record(id, kind, reading);
      // Counts only: the log must not become a list of ways in.
      logger.info(`[router-exposure] ${id} (${kind}): ${reading.entries.length} entrances, ${opened.length} new`);
      if (!opened.length) return;
      const record = configs.get(id) || {};
      Promise.resolve()
        .then(() => onExposure?.({
          id, name: record.displayName || record.hostName || id, ip: record.ip || null, opened, behindNat: reading.behindNat,
        }))
        .catch(error => logger.warn(`[router-exposure] ${id}: could not notify: ${error.message}`));
    } catch (error) {
      if (signal?.aborted) return;
      exposureWatch.recordError(id, kind, error);
      logger.warn(`[router-exposure] ${id} (${kind}): could not read: ${error.message}`);
    }
  }

  const scheduler = createRouterPollScheduler({
    ...schedulerOptions,
    runCycle,
    pollIntervalMs,
    onTimeout: entry => entry.adapter.reconnect(),
    onCycle: cycle => history?.recordPollWindow?.(cycle),
  });

  function adapterFor(record) {
    if (createAdapter) return createAdapter(record);
    if (record.kind === 'yamaha') return createYamahaAdapter({ id: record.id });
    if (record.kind === 'cisco') return createCiscoAdapter({ id: record.id });
    return createConntrackAdapter({ id: record.id });
  }

  function startRouter(entry) {
    entry.adapter.connect(() => {
      entry.adapter.refreshArp()
        .catch(() => {})
        .finally(() => scheduler.start(entry));
    });
  }

  function configureAdapter(record, adapter) {
    adapter.configure({
      ip: record.ip,
      user: record.user,
      pass: record.pass,
      enablePass: record.enablePass,
      natDescriptor: record.nat,
      enabled: record.enabled,
      hostFp: record.hostFp,
      onStatus: state => {
        const current = statuses.get(record.id) || {};
        statuses.set(record.id, { ...current, ...state, ready: !!state.ready, lastError: state.ready ? null : (state.message || current.lastError) });
        const detectedHostName = normalizeRouterHostName(state.hostName);
        const stored = configs.get(record.id);
        if (detectedHostName && stored && detectedHostName !== stored.hostName) {
          const previousHostName = stored.hostName || '';
          stored.hostName = detectedHostName;
          try {
            persist([...configs.values()], registry.tombstones());
            history?.upsertRouterMetadata?.(stored);
          } catch (err) {
            stored.hostName = previousHostName;
            logger.warn(`[router:${record.id}] Could not persist detected host name:`, err.message);
          }
        }
        emitStatus();
      },
      onSaveConfig: () => {
        const current = configs.get(record.id);
        if (!current) return;
        const previousHostFp = current.hostFp;
        current.hostFp = adapter.getHostFp();
        try { persist([...configs.values()], registry.tombstones()); }
        catch (err) {
          current.hostFp = previousHostFp;
          statuses.set(record.id, { ...statuses.get(record.id), lastError: err.message });
          throw err;
        }
      },
    });
  }

  function attach(record, adapter = adapterFor(record)) {
    configureAdapter(record, adapter);
    const entry = registry.register({ id: record.id, adapter, displayName: record.displayName });
    configs.set(record.id, record);
    statuses.set(record.id, { ready: false, state: record.enabled ? 'connecting' : 'disabled', message: '', sessionCount: 0 });
    history?.upsertRouterMetadata?.(record);
    if (record.enabled) startRouter(entry);
    return entry;
  }

  for (const record of records) attach({ ...record });

  function list() {
    const schedulerById = new Map(scheduler.status().map(s => [s.id, s]));
    return [...configs.values()].map(record => {
      const own = statuses.get(record.id) || {};
      const scheduled = schedulerById.get(record.id) || {};
      return publicRouter(record, {
        ...own,
        lastSuccessAt: own.lastSuccessAt || scheduled.lastSuccessAt,
        lastError: own.lastError || scheduled.lastError,
      });
    });
  }

  function getRecord(id) { return configs.get(id) || null; }

  function upsert(input) {
    const existing = input?.id ? configs.get(input.id) : null;
    if (input?.id && !existing) throw new Error('router not found');
    if (!existing && configs.size >= MAX_ROUTERS) throw new Error(`maximum ${MAX_ROUTERS} routers`);
    if (input?.ip && !isAllowedRouterIp(input.ip)) throw new Error('router IP must be private');
    const record = normalizeRouterRecord(input, {
      existing,
      knownIds: [...registry.allKnownIds()],
    });
    if (!record.ip || !record.user || !record.pass) throw new Error('IP, username and password are required');
    const adapter = adapterFor(record);
    const nextRecords = existing
      ? [...configs.values()].map(item => item.id === record.id ? record : item)
      : [...configs.values(), record];
    persist(nextRecords, registry.tombstones());

    if (existing) {
      scheduler.stop(existing.id);
      const old = registry.get(existing.id);
      old?.adapter.disconnect();
      registry.replace({ id: existing.id, adapter, displayName: record.displayName });
      // The address or credentials may now reach a different router.
      firmwareWatch?.forget(existing.id);
      exposureWatch?.forget(existing.id);
      const entry = registry.get(existing.id);
      configureAdapter(record, entry.adapter);
      configs.set(record.id, record);
      statuses.set(record.id, { ready: false, state: record.enabled ? 'connecting' : 'disabled', sessionCount: 0 });
      if (record.enabled) startRouter(entry);
      history?.upsertRouterMetadata?.(record);
    } else {
      attach(record, adapter);
    }
    emitStatus();
    return publicRouter(record, statuses.get(record.id));
  }

  function remove(id) {
    const existing = configs.get(id);
    if (!existing) return false;
    persist(
      [...configs.values()].filter(record => record.id !== id),
      [...new Set([...registry.tombstones(), id])],
    );
    scheduler.stop(id);
    registry.get(id)?.adapter.disconnect();
    registry.unregister(id);
    configs.delete(id);
    statuses.delete(id);
    previousKeys.delete(id);
    firmwareWatch?.forget(id);
    exposureWatch?.forget(id);
    history?.tombstoneRouterMetadata?.(id);
    emitStatus();
    return true;
  }

  async function detect(input) {
    if (!isAllowedRouterIp(input?.ip)) throw new Error('router IP must be private');
    const existing = input?.id ? configs.get(input.id) : null;
    const kind = input?.kind || existing?.kind;
    if (!['yamaha', 'cisco', 'conntrack'].includes(kind)) throw new Error('unsupported router kind');
    const adapter = adapterFor({ id: existing?.id || `${kind}-detect`, kind });
    const pass = input?.pass || existing?.pass || '';
    if (!input?.ip || !input?.user || !pass) throw new Error('IP, username and password are required');
    return adapter.detect({
      ip: input.ip,
      user: input.user,
      pass,
      enablePass: input.enablePass || existing?.enablePass || '',
      expectedHostFp: existing?.ip === input.ip ? existing.hostFp : '',
      natCandidates: kind === 'yamaha' ? [input.nat || existing?.nat || '100'] : undefined,
    });
  }

  function stopAll() {
    scheduler.stopAll();
    for (const entry of registry.list()) entry.adapter.disconnect();
  }

  return { list, getRecord, upsert, remove, detect, stopAll, registry, scheduler };
}

module.exports = { createRouterManager };
