'use strict';

const runtimeProfiler = require('./runtime-profiler');
const { forEachInSlices } = require('./threat-verdicts');

function tallyThreats(groups, threatIntel) {
  let safe = 0;
  let warn = 0;
  let danger = 0;
  for (const { dst, dstHost, cnt } of groups) {
    const threat = threatIntel?.matchThreatIntel(dst, dstHost || dst);
    if (!threat) safe += cnt;
    else if (threat.confidence === 'low') warn += cnt;
    else danger += cnt;
  }
  return { safe, warn, danger };
}

/**
 * tallyThreats a slice at a time, for the reads that may be large (P3-190).
 * Each slice is measured, so a stall it causes still names itself.
 */
async function tallyThreatsInSlices(groups, threatIntel, options = {}) {
  let safe = 0;
  let warn = 0;
  let danger = 0;
  await forEachInSlices(groups, ({ dst, dstHost, cnt }) => {
    const threat = threatIntel?.matchThreatIntel(dst, dstHost || dst);
    if (!threat) safe += cnt;
    else if (threat.confidence === 'low') warn += cnt;
    else danger += cnt;
  }, { measure: fn => runtimeProfiler.measureSync('aiFacts.tallyThreats', fn), ...options });
  return { safe, warn, danger };
}

function countThreats(history, threatIntel, from, to, sourceScope = null) {
  return tallyThreats(history.groupDstByTimeRange(from, to, { sourceScope }), threatIntel);
}

function periodFacts(history, threatIntel, from, to, sourceScope = null) {
  return {
    ...history.countFactsByTimeRange(from, to, { sourceScope }),
    ...countThreats(history, threatIntel, from, to, sourceScope),
  };
}

function collectionFacts(routers) {
  const enabled = routers.filter(router => router.enabled);
  const ready = enabled.filter(router => router.ready);
  const health = enabled.length === 0 ? 'off'
    : ready.length === enabled.length ? 'ok'
      : ready.length > 0 ? 'partial' : 'error';
  const lastUpdatedAt = ready.reduce(
    (latest, router) => Math.max(latest, Number(router.lastSuccessAt) || 0),
    0
  ) || null;
  return {
    health,
    enabledCount: enabled.length,
    readyCount: ready.length,
    reportedSessions: ready.reduce((total, router) => total + (Number(router.sessionCount) || 0), 0),
    lastUpdatedAt,
    routers: routers.map(router => ({
      id: router.id,
      kind: router.kind,
      displayName: router.displayName,
      enabled: !!router.enabled,
      ready: !!router.ready,
      sessionCount: Number(router.sessionCount) || 0,
      lastSuccessAt: Number(router.lastSuccessAt) || null,
    })),
  };
}

/**
 * `previous` is null when the records do not go back that far: what is missing
 * would read as growth.
 */
function buildAiFacts({ history, threatIntel, routers, from, to, sourceScope = null, serverTime = Date.now() }) {
  const durationMs = to - from;
  const previousFrom = from - durationMs;
  const previousTo = from;
  return {
    serverTime,
    range: { from, to, durationMs },
    previousRange: { from: previousFrom, to: previousTo, durationMs },
    collection: collectionFacts(routers),
    sourceScope,
    current: periodFacts(history, threatIntel, from, to, sourceScope),
    previous: history.recordsReachBackTo(previousFrom, null, { sourceScope })
      ? periodFacts(history, threatIntel, previousFrom, previousTo, sourceScope) : null,
  };
}

async function periodFactsAsync(read, threatIntel, from, to, sourceScope = null) {
  const counts = await read('countFactsByTimeRange', from, to, { sourceScope });
  const groups = await read('groupDstByTimeRange', from, to, { sourceScope });
  return { ...counts, ...await tallyThreatsInSlices(groups, threatIntel) };
}

/**
 * The same facts, read through `read(fn, ...args)` -- the history reader, so
 * the queries run on the read thread when the server has one (P3-184).
 *
 * Measured on the production Hub on 2026-10-01, seven days scoped to one Mac:
 * 6.3 s, nearly all of it building the agent's unmatched flows twice for the
 * current period, on the thread that answers every request.
 *
 * `openEnded` is for a caller that was not given an upper bound and filled in
 * "now". The current period is then read without one, which is the same rows
 * (nothing is later than now) and lets the agent-scoped queries share one
 * build (history-queries.js). The previous period always has a bound.
 */
async function buildAiFactsAsync({
  read, threatIntel, routers, from, to, openEnded = false, sourceScope = null, serverTime = Date.now(),
}) {
  const durationMs = to - from;
  const previousFrom = from - durationMs;
  const previousTo = from;
  const current = await periodFactsAsync(read, threatIntel, from, openEnded ? null : to, sourceScope);
  const previous = await read('recordsReachBackTo', previousFrom, null, { sourceScope })
    ? await periodFactsAsync(read, threatIntel, previousFrom, previousTo, sourceScope) : null;
  return {
    serverTime,
    range: { from, to, durationMs },
    previousRange: { from: previousFrom, to: previousTo, durationMs },
    collection: collectionFacts(routers),
    sourceScope,
    current,
    previous,
  };
}

module.exports = {
  buildAiFacts, buildAiFactsAsync, collectionFacts, countThreats, periodFacts, tallyThreats, tallyThreatsInSlices,
};
