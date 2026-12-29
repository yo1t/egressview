'use strict';

// When the threat feeds are fetched: hourly, and again soon for the ones that
// did not come through.
//
// From 2026-12-22 URLhaus was delivered so slowly that its downloads were cut
// off part way, up to 5 in 17 on the production Hub in one day. Each failure
// left an hour-old list in place for one more hour. Of 126 downloads in three
// days, 60 took about a minute or less; of the other 66, most likely sent
// uncompressed, 49 failed. Such a list is now put off (threat-feed-download.js).

const HOUR_MS = 60 * 60 * 1000;
// Waits before the first and second retry: 5 and 15 minutes after the failure.
const RETRY_WAITS_MS = [5 * 60 * 1000, 10 * 60 * 1000];
// When the server sent a large list uncompressed, ask every 2 minutes for 20:
// the compressed copy comes and goes, there for 2 or 3 minutes and then missing
// for up to 17 (2026-12-29). After that the list is taken as it comes, so a
// server that never compresses still delivers.
const POSTPONED_WAIT_MS = 2 * 60 * 1000;
const POSTPONED_TIMES = 10;
// When another fetch was running at the time a feed was due.
const BUSY_WAIT_MS = 60 * 1000;

/**
 * @param {{
 *   fetchFeeds: (options?: { only: string[], acceptUncompressed: boolean }) =>
 *     Promise<{ failed: string[], postponed: string[] } | undefined>,
 *   onUpdated: () => Promise<void> | void,
 *   logger: object,
 *   timers?: { setTimeout: Function, clearTimeout: Function, setInterval: Function, clearInterval: Function },
 * }} deps `fetchFeeds` resolves to the feeds worth asking again and those put
 *   off, or undefined when it did nothing because another fetch was running.
 */
function createThreatFeedRefresh({ fetchFeeds, onUpdated, logger, timers = globalThis }) {
  const waiting = new Set();
  let interval = null;
  let stopped = false;

  function cancelWaiting() {
    for (const timer of waiting) timers.clearTimeout(timer);
    waiting.clear();
  }

  function runLater(wait, only, attempt, putOff) {
    const timer = timers.setTimeout(() => {
      waiting.delete(timer);
      return run(only, attempt, putOff);
    }, wait);
    timer?.unref?.();
    waiting.add(timer);
  }

  // attempt: how often these feeds have failed. putOff: how often in a row the
  // server sent them uncompressed.
  async function run(only, attempt, putOff) {
    try {
      const result = await fetchFeeds(only
        ? { only, acceptUncompressed: putOff >= POSTPONED_TIMES }
        : undefined);
      if (stopped) return;
      if (result === undefined) {
        runLater(BUSY_WAIT_MS, only, attempt, putOff);
        return;
      }
      const { failed, postponed } = result;
      // A fetch of everything replaces whatever was still to be asked.
      if (!only) cancelWaiting();
      const wait = RETRY_WAITS_MS[attempt];
      if (failed.length && wait) {
        logger.info(`[threat-intel] Fetching ${failed.join(', ')} again in ${wait / 60_000} minutes`);
        runLater(wait, failed, attempt + 1, 0);
      }
      if (postponed.length) {
        logger.info(`[threat-intel] Fetching ${postponed.join(', ')} again in ${POSTPONED_WAIT_MS / 60_000} minutes`);
        runLater(POSTPONED_WAIT_MS, postponed, attempt, putOff + 1);
      }
      // A retry that brought nothing new leaves every verdict as it was.
      if (!only || failed.length + postponed.length < only.length) await onUpdated();
    } catch (error) {
      logger.error('[threat] feed refresh failed:', error.message);
    }
  }

  function start() {
    interval = timers.setInterval(() => run(null, 0, 0), HOUR_MS);
    return run(null, 0, 0);
  }

  function stop() {
    stopped = true;
    cancelWaiting();
    timers.clearInterval(interval);
  }

  return { start, stop };
}

module.exports = { createThreatFeedRefresh, HOUR_MS, RETRY_WAITS_MS };
