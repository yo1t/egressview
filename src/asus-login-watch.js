'use strict';

// Tells the operator when the Hub has been cut off from the ASUS router and
// does not get back by itself, and again when it has. The poller reconnects on
// its own (pollers/asus.js), so a short gap is not news. On 2027-01-01 the
// router ended the Hub's session and nothing was read from it for almost ten
// hours; only someone looking at the screen could have known.

const CHECK_EVERY_MS = 60 * 1000;
const TELL_AFTER_MS = 15 * 60 * 1000;
const LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

function createAsusLoginWatch({ asus, notifier, history, logger, now = () => Date.now() }) {
  // Since when the outage already told about lasts; undefined until the
  // detection log has been read, so a restart neither repeats the news nor
  // forgets to say that it is over.
  let toldSince;
  let running = false;
  let timer = null;

  function restore() {
    if (toldSince !== undefined) return true;
    const rows = history.getRecentNotifications('router_login', now() - LOOKBACK_MS);
    if (rows == null) return false;
    toldSince = null;
    let last = null;
    try { last = JSON.parse(rows.at(-1)?.threatTag || 'null'); } catch { /* an unreadable row tells nothing */ }
    if (last?.state === 'lost') toldSince = Number(last.since) || now();
    return true;
  }

  async function check() {
    if (running || !restore()) return;
    running = true;
    try {
      const { enabled, downSince, lastSuccessAt, gaveUp, reason } = asus.getConnection();
      const at = now();
      if (!enabled) {
        toldSince = null; // switched off on purpose: nothing to report back on
      } else if (toldSince != null) {
        if (!downSince && lastSuccessAt) {
          const since = toldSince;
          toldSince = null;
          await notifier.notifyRouterLogin({ state: 'restored', ip: asus.getRouterIp(), since, at });
        }
      } else if (downSince && (gaveUp || at - downSince >= TELL_AFTER_MS)) {
        toldSince = downSince;
        logger.warn(`[asus] nothing read from the router since ${new Date(downSince).toISOString()} (${reason}${gaveUp ? ', gave up' : ''})`);
        await notifier.notifyRouterLogin({ state: 'lost', ip: asus.getRouterIp(), since: downSince, at, reason, gaveUp });
      }
    } finally {
      running = false;
    }
  }

  function start() {
    timer = setInterval(() => {
      check().catch(error => logger.warn(`[asus] connection check failed: ${error.message}`));
    }, CHECK_EVERY_MS);
    timer.unref?.();
  }

  function stop() {
    clearInterval(timer);
    timer = null;
  }

  return { check, start, stop };
}

module.exports = { createAsusLoginWatch, TELL_AFTER_MS };
