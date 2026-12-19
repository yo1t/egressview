'use strict';

// Ties the three vulnerability-surge detections to their schedules and to the
// notifier (P3-201, P3-202, P3-203). Each part is a small pure module; this
// one only decides when they run and makes sure nothing is announced twice,
// including across a restart (the detection log is read back for that).

const { matchNewEntries, deviceLabel } = require('./kev-device-match');
const routerFirmware = require('./router-firmware');
const { windowsToCheck } = require('./lan-scan-detector');
const {
  WINDOW_MS: QUIET_WINDOW_MS, OUTBOUND_CHANGE_COOLDOWN_MS,
  createOutboundChangeCooldown, cooldownSeedsFromLog,
} = require('./quiet-device-detector');

const KEV_CHECK_EVERY_MS = 60 * 60 * 1000;
const KEV_FIRST_CHECK_MS = 3 * 60 * 1000;
// Pairs reach the database on the history save; wait this long after an hour
// ends before reading it.
const QUIET_SETTLE_MS = 15 * 60 * 1000;
const QUIET_CHECK_EVERY_MS = 5 * 60 * 1000;
// How far back the firmware notifications are read to avoid repeating one.
const FIRMWARE_MEMORY_MS = 365 * 24 * 60 * 60 * 1000;

function createVulnWatch({
  kevCatalog, devices, notifier, history, logger, dbReadWorker, firmwareWatch, exposureWatch = null,
  getRouters = () => [], measureAsync = (name, fn) => fn(), now = () => Date.now(),
}) {
  const outboundCooldown = createOutboundChangeCooldown();
  let outboundRestored = false;
  let quietChecked = null;
  let quietRunning = false;
  let firmwareAnnounced = null;
  const timers = [];

  function restoreFirmwareAnnounced() {
    if (firmwareAnnounced) return true;
    const rows = history.getRecentNotifications('router_firmware', now() - FIRMWARE_MEMORY_MS);
    if (rows == null) return false;
    firmwareAnnounced = new Set();
    for (const row of rows) {
      try {
        const tag = JSON.parse(row.threatTag || '');
        if (tag?.kind === 'router-firmware') firmwareAnnounced.add(`${tag.routerId}|${tag.advisory}|${tag.version}`);
        if (tag?.kind === 'router-kev') firmwareAnnounced.add(`${tag.routerId}|${tag.cve}`);
      } catch { /* a row this build did not write */ }
    }
    return true;
  }

  function evaluateFirmware({ kind, firmware }) {
    return routerFirmware.evaluate({ kind, firmware }, { findKevEntries: options => kevCatalog.findEntries(options) });
  }

  /** Called by the router manager after a firmware read. */
  async function onFirmware({ id, kind, firmware, name, ip }) {
    const result = evaluateFirmware({ kind, firmware });
    if (!result || result.verdict !== 'affected') return;
    if (!restoreFirmwareAnnounced()) return;
    const fresh = result.affected.filter(a => !firmwareAnnounced.has(`${id}|${a.id}|${firmware.version}`));
    if (!fresh.length) return;
    for (const advisory of fresh) firmwareAnnounced.add(`${id}|${advisory.id}|${firmware.version}`);
    logger.warn(`[router-firmware] ${id}: ${firmware.model} ${firmware.version} is covered by ${fresh.map(a => a.id).join(', ')}`);
    await notifier.notifyRouterFirmware({ routerId: id, kind, name, ip, firmware, affected: fresh });
  }

  /** The name this Hub has for a LAN address, or null. */
  function nameOf(address) {
    const device = address && devices.getAll().find(item => item.ip === address);
    const label = device ? deviceLabel(device) : null;
    return label && label !== address ? label : null;
  }

  /** Called by the router manager when a reading shows new openings (P3-207). */
  async function onExposure({ id, name, ip, opened, behindNat }) {
    logger.warn(`[router-exposure] ${id}: ${opened.length} new opening(s)`);
    await notifier.notifyRouterExposure({
      routerId: id, name, ip, behindNat,
      opened: opened.map(item => ({ ...item, insideName: nameOf(item.insideAddress) })),
    });
  }

  function exposureOf(router) {
    if (!exposureWatch?.supports(router.kind)) return null;
    const { reading = null, readAt = null, error = null } = exposureWatch.get(router.id) || {};
    return {
      readAt, error,
      reading: reading && {
        ...reading, entries: reading.entries.map(entry => ({ ...entry, insideName: nameOf(entry.insideAddress) })),
      },
    };
  }

  /** Fetches the KEV catalogue when due and announces what is new. */
  async function checkKev({ force = false } = {}) {
    const added = await kevCatalog.refresh({ force });
    if (!added.length) return { added: 0, matched: 0 };
    const matches = matchNewEntries(added, devices.getAll(), { now: now() });
    if (matches.length) {
      logger.warn(`[kev] ${matches.length} new KEV entr${matches.length === 1 ? 'y names a maker' : 'ies name makers'} of devices here`);
      await notifier.notifyKevMatches(matches);
    }
    // Cisco routers: new entries naming the router's software family. One the
    // release table can answer is left to onFirmware, which knows the answer.
    if (restoreFirmwareAnnounced()) {
      for (const router of getRouters()) {
        const record = firmwareWatch.get(router.id);
        if (!record?.firmware || record.kind !== 'cisco') continue;
        const entries = added.filter(entry => /^cisco\b/i.test(entry.vendorProject)
          && routerFirmware.ciscoProductCovers(entry.product, record.firmware.train)
          && !routerFirmware.ciscoKevCovers(entry.cveID, record.firmware.train)
          && !firmwareAnnounced.has(`${router.id}|${entry.cveID}`));
        if (!entries.length) continue;
        for (const entry of entries) firmwareAnnounced.add(`${router.id}|${entry.cveID}`);
        await notifier.notifyRouterKev({
          routerId: router.id, name: router.displayName || router.id, ip: router.ip || null,
          firmware: record.firmware, entries, checkerUrl: routerFirmware.CISCO_SOFTWARE_CHECKER,
        });
      }
    }
    return { added: added.length, matched: matches.length };
  }

  function restoreOutboundCooldown() {
    if (outboundRestored) return true;
    const rows = history.getRecentNotifications('outbound_change', now() - OUTBOUND_CHANGE_COOLDOWN_MS);
    if (rows == null) return false;
    outboundRestored = true;
    for (const seed of cooldownSeedsFromLog(rows)) outboundCooldown.seed(seed.src, seed.signal, seed.at);
    return true;
  }

  /** Reads each finished hour once and announces quiet devices that changed. */
  async function checkQuietDevices() {
    if (quietRunning) return;
    const windows = windowsToCheck({
      now: now(), lastChecked: quietChecked, windowMs: QUIET_WINDOW_MS,
      settleMs: QUIET_SETTLE_MS, maxWindows: 3,
    });
    if (!windows.length) return;
    quietRunning = true;
    try {
      if (!restoreOutboundCooldown()) return;
      for (const from of windows) {
        const findings = await measureAsync('dbRead.quietDevices',
          () => dbReadWorker.run('quietDevices.find', { from }));
        quietChecked = from;
        for (const finding of findings || []) {
          const admitted = outboundCooldown.admit(finding, now());
          if (!admitted) continue;
          logger.warn(`[outbound-change] ${finding.label} (${finding.src}): `
            + `countries [${admitted.newCountries.join(',')}] ports [${admitted.newPorts.join(',')}]`
            + `${admitted.burst ? ` burst ${admitted.newDestinations}` : ''}`);
          await notifier.notifyOutboundChange(admitted);
        }
      }
    } finally {
      quietRunning = false;
    }
  }

  function status() {
    const routers = getRouters().map(router => {
      const record = firmwareWatch.get(router.id);
      const evaluation = record?.firmware ? evaluateFirmware({ kind: record.kind, firmware: record.firmware }) : null;
      return {
        id: router.id,
        name: router.displayName || router.id,
        kind: router.kind,
        supported: !!routerFirmware.COMMANDS[router.kind],
        firmware: record?.firmware || null,
        readAt: record?.readAt || null,
        error: record?.error || null,
        evaluation,
        exposure: exposureOf(router),
      };
    });
    return {
      kev: kevCatalog.getStats(),
      routers,
      advisoryTable: {
        checkedAt: routerFirmware.ADVISORY_TABLE_CHECKED_AT,
        vendorUrl: routerFirmware.ADVISORY_INDEX_URL,
      },
      quietDevices: {
        lastCheckedWindow: quietChecked,
        // End of the last hour read, so the UI need not know the window size.
        checkedThrough: quietChecked == null ? null : quietChecked + QUIET_WINDOW_MS,
      },
    };
  }

  function start() {
    const guard = (label, fn) => () => {
      Promise.resolve().then(fn).catch(error => {
        if (error?.code !== 'DB_WORKER_CLOSED') logger.warn(`[${label}] check failed: ${error.message}`);
      });
    };
    timers.push(setTimeout(guard('kev', checkKev), KEV_FIRST_CHECK_MS));
    timers.push(setInterval(guard('kev', checkKev), KEV_CHECK_EVERY_MS));
    timers.push(setInterval(guard('outbound-change', checkQuietDevices), QUIET_CHECK_EVERY_MS));
    for (const timer of timers) timer.unref?.();
  }

  function stop() {
    for (const timer of timers) { clearTimeout(timer); clearInterval(timer); }
    timers.length = 0;
  }

  return { onFirmware, onExposure, checkKev, checkQuietDevices, status, start, stop };
}

module.exports = { createVulnWatch };
