'use strict';

// When the threat feeds are fetched: hourly, and again soon for the ones that
// did not come through.
//
// From 2026-12-22 URLhaus was delivered so slowly that its downloads were cut
// off part way, up to 5 in 17 on the production Hub in one day. Each failure
// left an hour-old list in place for one more hour.

const HOUR_MS = 60 * 60 * 1000;
// Waits before the first and second retry: 5 and 15 minutes after the failure.
const RETRY_WAITS_MS = [5 * 60 * 1000, 10 * 60 * 1000];

/**
 * @param {{
 *   fetchFeeds: (options?: { only: string[] }) => Promise<string[] | undefined>,
 *   onUpdated: () => Promise<void> | void,
 *   logger: object,
 *   timers?: { setTimeout: Function, clearTimeout: Function, setInterval: Function, clearInterval: Function },
 * }} deps `fetchFeeds` resolves to the feeds worth asking again, or undefined
 *   when it did nothing because another fetch was running.
 */
function createThreatFeedRefresh({ fetchFeeds, onUpdated, logger, timers = globalThis }) {
  let retryTimer = null;
  let interval = null;
  let stopped = false;

  function cancelRetry() {
    timers.clearTimeout(retryTimer);
    retryTimer = null;
  }

  async function run(only, attempt) {
    try {
      const failed = await fetchFeeds(only ? { only } : undefined);
      if (stopped || failed === undefined) return;
      cancelRetry();
      const wait = RETRY_WAITS_MS[attempt];
      if (failed.length && wait) {
        logger.info(`[threat-intel] Fetching ${failed.join(', ')} again in ${wait / 60_000} minutes`);
        retryTimer = timers.setTimeout(() => {
          retryTimer = null;
          return run(failed, attempt + 1);
        }, wait);
        retryTimer?.unref?.();
      }
      // A retry that brought nothing new leaves every verdict as it was.
      if (!only || failed.length < only.length) await onUpdated();
    } catch (error) {
      logger.error('[threat] feed refresh failed:', error.message);
    }
  }

  function start() {
    interval = timers.setInterval(() => run(null, 0), HOUR_MS);
    return run(null, 0);
  }

  function stop() {
    stopped = true;
    cancelRetry();
    timers.clearInterval(interval);
  }

  return { start, stop };
}

module.exports = { createThreatFeedRefresh, HOUR_MS, RETRY_WAITS_MS };
