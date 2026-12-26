// ─── Statistics view ─────────────────────────────────────────────────────────
import { t, tVars } from './i18n.js?v=__ASSET_VERSION__';
import { _BASE, _buildAppSlices, guessApp } from './utils.js?v=__ASSET_VERSION__';
import { getFilteredConnections, setFetching, serverTimeOffset, setServerTimeOffset, getTimeRange, currentTimeFilter } from './connections-panel.js?v=__ASSET_VERSION__';
import { statsMode } from './view-tabs.js?v=__ASSET_VERSION__';
import { updateStatsMaps, scheduleStatsMapResize } from './stats-map.js?v=__ASSET_VERSION__';
export { initStatsMaps, updateStatsMaps, scheduleStatsMapResize, stStopSpin, stStopFlatAnim, resetStatsMaps } from './stats-map.js?v=__ASSET_VERSION__';
import { selectedMac, nodes, currentGraphRangeKey } from './graph.js?v=__ASSET_VERSION__';
import { apiFetch } from './auth-socket.js?v=__ASSET_VERSION__';
import { openSettings } from './settings.js?v=__ASSET_VERSION__';
import { statsTargetRows, appSlicesFromSummary, mapPointsFromSummary } from './stats-helpers.js?v=__ASSET_VERSION__';
import { drawAppPieChart, drawTimeline, drawBarChart, getChartMode, initChartModeButtons } from './stats-charts.js?v=__ASSET_VERSION__';
import { appendDisplayScope } from './display-scope.js?v=__ASSET_VERSION__';

function initStats() {
  if (initStats._done) return;
  initStats._done = true;

  window.addEventListener('resize', scheduleStatsMapResize);
  initChartModeButtons(() => {
    statsRenderedSummary.mode = null;
    if (statsMode) updateStats();
  });
}

initStats();

let statsSummaryGeneration = 0;
let statsSummaryCache = { key: null, at: 0, data: null };
let statsSummaryInflight = { key: null, promise: null };
let statsMapSummaryKey = null;
let statsRenderedSummary = { key: null, data: null, mode: null, layout: null };

// The charts are drawn at the width they had when drawn (their viewBox), and
// a phone width shows fewer bars. Turning a phone kept the old drawing,
// stretched or squeezed, because the same summary within the cache's minute
// counted as nothing to draw again. The layout is part of what was drawn.
function statsChartLayout() {
  const width = document.getElementById('stats-charts')?.clientWidth || 0;
  const isMobile = window.matchMedia('(max-width: 768px)').matches;
  return `${width}:${isMobile ? 'mobile' : 'wide'}`;
}
const STATS_SUMMARY_CACHE_MS = 60_000;
let statsSummaryRequestWindow = { key: null, from: null, to: null, at: 0 };

function getStatsSelection() {
  const sel = selectedMac;
  const selNode = sel ? nodes.find(n => n.id === sel) : null;
  return selNode?.client?.ip || null;
}

function setStatsEmpty(isEmpty, selIp) {
  const empty = document.getElementById('stats-empty');
  empty.classList.toggle('is-visible', isEmpty);
  document.getElementById('stats-charts').classList.toggle('is-hidden', isEmpty);
  if (isEmpty) updateMapCoverageNotice(null);
  if (isEmpty) updateStatsMaps(selIp, []);
}

function updateMapCoverageNotice(coverage) {
  const el = document.getElementById('stats-map-coverage');
  if (!el) return;
  if (!coverage || !(coverage.totalSessions > 0)) {
    el.classList.remove('is-visible');
    el.textContent = '';
    return;
  }
  const percent = Number(coverage.percent || 0).toFixed(1);
  const isMobile = window.matchMedia('(max-width: 768px)').matches;
  el.textContent = isMobile ? t('stats.map.coverage.mobile') : tVars('stats.map.coverage', {
    shown: Number(coverage.shownGroups || 0).toLocaleString(),
    total: Number(coverage.totalGroups || 0).toLocaleString(),
    percent,
  });
  el.classList.add('is-visible');
}

/**
 * Say when the chart has nothing to draw, instead of drawing a flat line.
 *
 * When traffic happened is folded into five-minute windows as each one closes,
 * so a Hub has no record from before that began -- and a flat line through a
 * period nobody measured reads as "there was no traffic", which is a different
 * claim (P3-155).
 */
function showTimelineGap(summary, fromT) {
  const note = document.getElementById('timeline-gap-note');
  if (!note) return;

  // What this chart can and cannot answer takes a paragraph to say properly,
  // and a paragraph under a chart is read once and then stopped being read.
  // The caveats live in the setting that chooses how the chart is drawn, where
  // someone goes when they want to know; here there is one line pointing at
  // them. It appears only when there is actually something to know.
  const earliest = summary?.timelineFrom;
  const drawn = (summary?.timeline || []).length;
  const bars = summary?.buckets || 0;
  const fullFrom = summary?.timelineFullFrom;
  const worthSaying = earliest == null
    ? !drawn
    : (earliest > fromT)
      || (bars > 0 && bars <= 8 && drawn)
      || (fullFrom != null && fullFrom > Math.max(fromT, earliest));

  note.textContent = '';
  note.hidden = !worthSaying;
  if (!worthSaying) return;

  note.appendChild(document.createTextNode(t('stats.timeline.seeSetting.before')));
  const link = document.createElement('button');
  link.type = 'button';
  link.className = 'stats-chart-note-link';
  link.textContent = t('stats.timeline.seeSetting.link');
  link.addEventListener('click', () => openSettings('general'));
  note.appendChild(link);
  note.appendChild(document.createTextNode(t('stats.timeline.seeSetting.after')));

  // Below the legend: the legend is appended to this container on every draw,
  // so the note has to be moved after it each time.
  note.parentElement?.appendChild(note);
}

function showTimelineBasis(summary) {
  const title = document.getElementById('stats-timeline-title');
  const badge = document.getElementById('stats-timeline-basis-badge');
  if (!title || !badge) return;
  const lastSeen = summary?.timelineBasis === 'lastSeen';
  title.textContent = t(lastSeen ? 'stats.title.timeline.lastSeen' : 'stats.title.timeline.observed');
  badge.hidden = !lastSeen;
  badge.textContent = lastSeen
    ? t(summary?.timelineScopeFallback
      ? 'stats.timeline.badge.scopeFallback'
      : 'stats.timeline.badge.lastSeen')
    : '';
}

const TIMELINE_TARGET_LIMIT = 10;

function renderStatsSummary(summary, selIp) {
  const targetRows = statsTargetRows(summary);
  if (!targetRows.length && !(summary.total > 0)) {
    setStatsEmpty(true, selIp);
    return;
  }
  setStatsEmpty(false, selIp);
  updateMapCoverageNotice(summary.mapCoverage);
  showTimelineBasis(summary);

  const isMobile = window.matchMedia('(max-width: 768px)').matches;
  const sortedTargets = targetRows.map(r => [r.key, r.count]);
  const topTargets = sortedTargets.slice(0, TIMELINE_TARGET_LIMIT).map(([key]) => key);
  drawBarChart(isMobile ? sortedTargets.slice(0, 15) : sortedTargets, topTargets);

  const buckets = summary.buckets || 60;
  // The bars begin where the record begins, which is not always the period
  // that was asked for. Their width comes from the record itself; deriving it
  // again from an inclusive newest-window timestamp clips the newest bar.
  const fromT = summary.timelineRange?.from ?? summary.from ?? Date.now();
  const recordedTo = summary.timelineRange?.to ?? summary.to ?? Date.now();
  const bw = Math.max(1, summary.timelineBucketMs
    || (Math.max(recordedTo, fromT + 1) - fromT) / buckets);
  // `timelineRange.to` is the start of the newest folded window. The axis
  // must include that window's full width rather than pinning its bar to the
  // right edge and clipping it.
  const toT = fromT + buckets * bw;
  const series = new Map();
  for (const key of topTargets) series.set(key, new Array(buckets).fill(0));
  series.set('__other__', new Array(buckets).fill(0));
  for (const row of summary.timeline || []) {
    const bucket = Math.max(0, Math.min(buckets - 1, Number(row.bucket) || 0));
    const arr = series.get(row.key) || series.get('__other__');
    arr[bucket] += row.count || 0;
  }
  drawTimeline(series, fromT, toT, buckets, bw, topTargets,
    { monitoringGaps: summary.monitoringGaps || [], smooth: currentTimeFilter === '1h' });
  showTimelineGap(summary, summary.from ?? fromT);
  drawAppPieChart(null, appSlicesFromSummary(summary.appGroups, 8, {
    unknownLabel: t('stats.app.unknown'),
    otherLabel: t('stats.legend.other'),
    guessApp,
    agentSuffix: t('stats.app.agentSuffix'),
    inferredSuffix: t('stats.app.inferredSuffix'),
  }));
  updateStatsMaps(selIp, mapPointsFromSummary(summary));
}

function renderStatsFromLocalConnections(selIp) {
  updateMapCoverageNotice(null);
  // Period-filtered connection data
  let conns = getFilteredConnections();
  if (selIp) conns = conns.filter(c => c.src === selIp);

  if (!conns.length) {
    setStatsEmpty(true, selIp);
    return;
  }
  setStatsEmpty(false, selIp);
  showTimelineBasis({ timelineBasis: 'lastSeen', timelineScopeFallback: false });

  // ── Total sessions per destination ──────────────────────
  const isMobile = window.matchMedia('(max-width: 768px)').matches;
  const orgCounts = new Map();
  for (const c of conns) {
    const key = c.org || c.dstHost || c.dst;
    orgCounts.set(key, (orgCounts.get(key) || 0) + 1);
  }
  const sortedOrgs = [...orgCounts.entries()].sort((a,b) => b[1] - a[1]);
  const topOrgs = sortedOrgs.slice(0, TIMELINE_TARGET_LIMIT).map(e => e[0]);

  drawBarChart(isMobile ? sortedOrgs.slice(0, 15) : sortedOrgs, topOrgs);

  // ── Time-series buckets ──────────────────────────────
  const tr = getTimeRange();
  const now = Date.now() + serverTimeOffset;
  const fromT = tr.from ?? Math.min(...conns.map(c => c.firstSeen || c.lastSeen || now));
  const toT   = tr.to   ?? now;
  const range = Math.max(toT - fromT, 60_000);
  const buckets = 60;
  const bw = range / buckets;

  const series = new Map();
  for (const o of topOrgs) series.set(o, new Array(buckets).fill(0));
  series.set('__other__', new Array(buckets).fill(0));
  for (const c of conns) {
    const t = c.lastSeen || c.firstSeen || 0;
    const bi = Math.min(buckets - 1, Math.max(0, Math.floor((t - fromT) / bw)));
    const key = c.org || c.dstHost || c.dst;
    const arr = topOrgs.includes(key) ? series.get(key) : series.get('__other__');
    arr[bi]++;
  }

  drawTimeline(series, fromT, toT, buckets, bw, topOrgs, { smooth: currentTimeFilter === '1h' });
  drawAppPieChart(conns);
  updateStatsMaps(selIp);
}

function renderStatsPiePreview(selIp) {
  let conns = getFilteredConnections();
  if (selIp) conns = conns.filter(c => c.src === selIp);
  drawAppPieChart(conns);
}

function clearStatsMapsForPendingSummary(selIp) {
  updateMapCoverageNotice(null);
  updateStatsMaps(selIp, []);
}

function buildStatsSummaryParams(selIp) {
  const { from, to } = getStableStatsSummaryRange();
  const params = new URLSearchParams();
  if (from != null) params.set('from', from);
  if (to != null) params.set('to', to);
  if (selIp) params.set('src', selIp);
  params.set('buckets', '60');
  params.set('threatPlaces', '1');
  appendDisplayScope(params);
  return params;
}

function getStatsSummaryKey(selIp) {
  return buildStatsSummaryParams(selIp).toString();
}

function statsSummaryRangeKey(from, to) {
  if (typeof currentGraphRangeKey === 'function') return currentGraphRangeKey(from, to);
  return `${from ?? ''}:${to ?? ''}`;
}

function getStableStatsSummaryRange() {
  const { from, to } = getTimeRange();
  const key = statsSummaryRangeKey(from, to);
  const now = Date.now();
  if (
    statsSummaryRequestWindow.key === key &&
    now - statsSummaryRequestWindow.at < STATS_SUMMARY_CACHE_MS
  ) {
    return { from: statsSummaryRequestWindow.from, to: statsSummaryRequestWindow.to };
  }
  statsSummaryRequestWindow = { key, from, to, at: now };
  return { from, to };
}

async function fetchStatsSummary(selIp) {
  const params = buildStatsSummaryParams(selIp);
  const key = params.toString();
  const now = Date.now();
  if (statsSummaryCache.key === key && statsSummaryCache.data && now - statsSummaryCache.at < STATS_SUMMARY_CACHE_MS) {
    return statsSummaryCache.data;
  }
  if (statsSummaryInflight.key === key && statsSummaryInflight.promise) {
    return statsSummaryInflight.promise;
  }
  const showLoading = !(statsSummaryCache.key === key && statsSummaryCache.data);
  if (showLoading) setFetching(+1);
  statsSummaryInflight = {
    key,
    promise: (async () => {
    const res = await apiFetch(`${_BASE}/api/connections/summary?${params}`);
    if (!res.ok) throw new Error(`summary failed: ${res.status}`);
    const data = await res.json();
    if (data.serverTime) setServerTimeOffset(data.serverTime - Date.now());
    statsSummaryCache = { key, at: Date.now(), data };
    return data;
    })(),
  };
  try {
    return await statsSummaryInflight.promise;
  } finally {
    if (statsSummaryInflight.key === key) statsSummaryInflight = { key: null, promise: null };
    if (showLoading) setFetching(-1);
  }
}

async function updateStats() {
  if (!statsMode) return;
  const subtitle = document.getElementById('stats-subtitle');

  // Selected node and period
  const selIp = getStatsSelection();

  // Period label
  const filterLabel = document.querySelector('#time-filter-select option:checked')?.textContent || '';
  subtitle.textContent = selIp
    ? `${t('stats.subtitle.device')}: ${selIp} / ${t('stats.subtitle.period')}: ${filterLabel}`
    : `${t('stats.subtitle.all')} / ${t('stats.subtitle.period')}: ${filterLabel}`;

  const generation = ++statsSummaryGeneration;
  const summaryKey = getStatsSummaryKey(selIp);
  if (!(statsSummaryCache.key === summaryKey && statsSummaryCache.data)) {
    renderStatsPiePreview(selIp);
  }
  if (statsMapSummaryKey !== summaryKey) clearStatsMapsForPendingSummary(selIp);
  try {
    const summary = await fetchStatsSummary(selIp);
    if (generation !== statsSummaryGeneration || !statsMode) return;
    if (
      statsRenderedSummary.key === summaryKey &&
      statsRenderedSummary.data === summary &&
      statsRenderedSummary.mode === getChartMode() &&
      statsRenderedSummary.layout === statsChartLayout()
    ) {
      // Nothing to draw again, but something may still have to be put back.
      // Leaving this tab stops the globe and empties the flat map's particles,
      // and within the summary cache's lifetime coming back lands exactly
      // here -- so the maps arrived frozen and bare, and stayed that way until
      // the cache expired. Reported 2026-09-18: stats, graph map, stats.
      updateStatsMaps(selIp, mapPointsFromSummary(summary));
      statsMapSummaryKey = summaryKey;
      return;
    }
    renderStatsSummary(summary, selIp);
    statsMapSummaryKey = summaryKey;
    statsRenderedSummary = { key: summaryKey, data: summary, mode: getChartMode(), layout: statsChartLayout() };
  } catch (e) {
    console.error('[stats] summary fetch failed:', e);
    if (generation !== statsSummaryGeneration || !statsMode) return;
    renderStatsFromLocalConnections(selIp);
    statsMapSummaryKey = summaryKey;
  }
}

export { updateStats, initStats };
