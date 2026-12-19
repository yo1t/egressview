'use strict';

// Runs the relay-service check (P3-206) on a schedule and keeps it from
// announcing the same device and service twice, across restarts too.

const { windowsToCheck } = require('./lan-scan-detector');
const {
  WINDOW_MS, RELAY_COOLDOWN_MS, createRelayCooldown, relaySeedsFromLog,
} = require('./relay-service-detector');

const CHECK_EVERY_MS = 60 * 1000;

function createRelayServiceWatch({
  notifier, history, logger, dbReadWorker,
  measureAsync = (name, fn) => fn(), now = () => Date.now(),
}) {
  const cooldown = createRelayCooldown();
  let restored = false;
  let lastChecked = null;
  let running = false;
  let timer = null;

  function restore() {
    if (restored) return true;
    const rows = history.getRecentNotifications('relay_service', now() - RELAY_COOLDOWN_MS);
    if (rows == null) return false;
    restored = true;
    for (const seed of relaySeedsFromLog(rows)) cooldown.seed(seed, seed.at);
    return true;
  }

  async function check() {
    if (running) return;
    const windows = windowsToCheck({ now: now(), lastChecked, windowMs: WINDOW_MS });
    if (!windows.length) return;
    running = true;
    try {
      if (!restore()) return;
      for (const from of windows) {
        const findings = await measureAsync('dbRead.relayServices',
          () => dbReadWorker.run('relayServices.find', { from }));
        lastChecked = from;
        const ignored = new Set(notifier.getDetectionConfig().relayService.ignored);
        for (const finding of findings || []) {
          // Ignored before the cooldown, so that un-ignoring takes effect at once.
          if (ignored.has(finding.service) || !cooldown.admit(finding, now())) continue;
          logger.warn(`[relay-service] ${finding.hostName || finding.src}: ${finding.kind} ${finding.service}`);
          await notifier.notifyRelayService(finding);
        }
      }
    } finally {
      running = false;
    }
  }

  function start() {
    timer = setInterval(() => {
      check().catch(error => {
        if (error?.code !== 'DB_WORKER_CLOSED') logger.warn(`[relay-service] check failed: ${error.message}`);
      });
    }, CHECK_EVERY_MS);
    timer.unref?.();
  }

  function stop() {
    clearInterval(timer);
    timer = null;
  }

  return { check, start, stop };
}

module.exports = { createRelayServiceWatch };
