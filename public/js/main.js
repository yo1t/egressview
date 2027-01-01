// ─── ES Module entry point ────────────────────────────────────────────────────
import { t, tVars } from './i18n.js?v=__ASSET_VERSION__';
import { _BASE } from './utils.js?v=__ASSET_VERSION__';
import { allConnections, mergeConnections, setAllConnections, setDataRangeFrom, setServerTimeOffset, getTimeRange, updateConnPanel } from './connections-panel.js?v=__ASSET_VERSION__';
import { socket, authReady, connectAuthenticatedSocket, connState, asusActive, setAsusActive, yamahaConfigured, setNotesMap, apiFetch, errorBanner, updateConnBadge, refreshAllNotes, setDevicesDataRef, routerState } from './auth-socket.js?v=__ASSET_VERSION__';
import { currentView, statsMode, setViewTabHandlers, switchView } from './view-tabs.js?v=__ASSET_VERSION__';
import { nodes, selectedMac, buildGraph, buildGraphFromConnections, updateOrgGraph, scheduleGraphAutoFit, fetchGraphSummary, stopGraph, showToast, applyFilter, applyGraphFilter, lastClients, resizeGraph, setGraphDevicesDataRef } from './graph.js?v=__ASSET_VERSION__';
import { updateStats, stStopSpin, stStopFlatAnim } from './stats.js?v=__ASSET_VERSION__';
import { openSettings, showStatus } from './settings.js?v=__ASSET_VERSION__';
import { devicesData, setDevicesData, loadDevicesView, setOnDevicesLoaded, refreshDetailPanelNote } from './devices.js?v=__ASSET_VERSION__';
import { updateLogView, applyLiveConnections } from './log.js?v=__ASSET_VERSION__';
import { loadNotifLog } from './notif-log.js?v=__ASSET_VERSION__';
import { refreshCurrentTimeFilterView } from './time-filter.js?v=__ASSET_VERSION__';
import { loadBeacons } from './beacon.js?v=__ASSET_VERSION__';
import './router-settings.js?v=__ASSET_VERSION__';
import { startAiInsights, stopAiInsights, refreshAiInsights, aiInsightsLiveTick } from './ai-insights.js?v=__ASSET_VERSION__';
import { loadDailyChanges } from './daily-changes.js?v=__ASSET_VERSION__';
import './volume-changes.js?v=__ASSET_VERSION__';
import './app-destinations.js?v=__ASSET_VERSION__';
import { loadRecentTraffic } from './recent-app-traffic.js?v=__ASSET_VERSION__';
import { getDisplayScope, initDisplayScopeSelector } from './display-scope.js?v=__ASSET_VERSION__';
import { initAgentView, loadAgentView } from './agent-view.js?v=__ASSET_VERSION__';

// ─── Cross-module reference injection ────────────────────────────────────────
// auth-socket.js and graph.js both need devicesData but can't import from devices.js
// directly (circular). Inject via setter functions.
setDevicesDataRef(devicesData);
setGraphDevicesDataRef(devicesData);
setOnDevicesLoaded(data => { setDevicesDataRef(data); setGraphDevicesDataRef(data); });
setViewTabHandlers({
  onGraph: () => {
    resizeGraph({ refreshStats: false });
    refreshCurrentTimeFilterView();
  },
  onStats: () => refreshCurrentTimeFilterView?.() || updateStats(),
  onLeaveStats: () => { stStopSpin(); stStopFlatAnim(); },
  onLog: () => { updateLogView(); loadBeacons(); loadRecentTraffic(); },
  onDevices: loadDevicesView,
  onNotifLog: loadNotifLog,
  onAgents: loadAgentView,
  onAi: () => { startAiInsights(); loadDailyChanges(); },
  onAiRefresh: refreshAiInsights,
  onLeaveAi: stopAiInsights,
  onDeviceSearch: () => { applyFilter(lastClients); applyGraphFilter(); },
});
// Revoking the last Agent while its tab is open falls back to the first tab.
initAgentView({ onHidden: () => switchView('ai') });
// ─── Main socket event handlers ───────────────────────────────────────────────

// The Hub signs in to the router again by itself unless it was refused, and the
// banner says which. It goes away when the router is read again.
socket.on('auth-required', ({ retrying } = {}) => {
  const banner = document.getElementById('disconnected-banner');
  const text = banner.querySelector('span');
  text.dataset.i18n = retrying ? 'banner.reconnecting' : 'banner.disconnected';
  text.textContent = t(text.dataset.i18n);
  banner.dataset.source = 'l2';
  banner.classList.add('is-visible');
  banner.querySelector('button').textContent = t('banner.button');
  banner.querySelector('button').onclick = () => openSettings('l2');
  connState.l2.ready = false;
  connState.l2.err   = 'session-expired';
  updateConnBadge('l2');
  if (asusActive) {
    stopGraph();
    setAsusActive(false); // subsequent connections-updates are treated as L3/L4-only mode
    // If any L3/L4 router is enabled, rebuild using synthetic clients
    if ((routerState.yamaha.enabled || routerState.cisco.enabled) && allConnections.length) buildGraphFromConnections();
  }
});

// Per-router ready state lives in routerState (initialized from the config
// event, updated by status events) so l3l4 = OR of both stays consistent.
function _updateL3L4State() {
  const configured = routerState.routers.length ? routerState.routers : [routerState.yamaha, routerState.cisco];
  const enabled = configured.filter(router => router.enabled);
  const ready = enabled.some(router => router.ready);
  connState.l3l4.ready   = ready;
  connState.l3l4.enabled = enabled.length > 0;
  if (ready) connState.l3l4.err = '';
  updateConnBadge('l3l4');
}

socket.on('yamaha-status', s => {
  showStatus('yamaha-status', s.message, s.ready);
  routerState.yamaha.ready = !!s.ready;
  if (!s.ready) connState.l3l4.err = s.state || 'failed';
  _updateL3L4State();
  const banner = document.getElementById('disconnected-banner');
  if (!connState.l3l4.ready && connState.l3l4.err === 'failed' && yamahaConfigured && !asusActive) {
    banner.classList.add('is-visible');
    banner.querySelector('button').textContent = t('banner.yamaha');
    banner.querySelector('button').onclick = () => openSettings('l3l4');
  }
  if (connState.l3l4.ready) banner.classList.remove('is-visible');
});

socket.on('cisco-status', s => {
  showStatus('cisco-status', s.message, s.ready);
  routerState.cisco.ready = !!s.ready;
  if (!s.ready) connState.l3l4.err = s.state || 'failed';
  _updateL3L4State();
  const banner = document.getElementById('disconnected-banner');
  if (!connState.l3l4.ready && connState.l3l4.err === 'failed' && !asusActive) {
    banner.classList.add('is-visible');
    banner.querySelector('button').textContent = t('banner.cisco');
    banner.querySelector('button').onclick = () => openSettings('l3l4');
  }
  if (connState.l3l4.ready) banner.classList.remove('is-visible');
});

socket.on('notes-update', async data => {
  if (data?.notes) {
    setNotesMap(data.notes);
    // notes-update fires only when a note is saved (low frequency), so always
    // re-fetch devices to ensure devicesData is fresh and deviceId-keyed notes
    // can be resolved to IP/MAC for the graph sidebar and detail panel.
    try {
      const res = await apiFetch(_BASE + '/api/devices');
      if (res.ok) {
        const json = await res.json();
        const newDevices = json.devices || [];
        setDevicesData(newDevices);
        setDevicesDataRef(newDevices);
        setGraphDevicesDataRef(newDevices);
        // Sync deviceId-keyed notes into the fresh array.
        for (const dev of newDevices) {
          if (dev.deviceId != null) dev.note = data.notes[dev.deviceId] ?? null;
        }
        refreshDetailPanelNote(newDevices);
      }
    } catch (_) { /* ignore — refreshAllNotes will still run */ }
  }
  refreshAllNotes();
});

socket.on('network-update', data => {
  setAsusActive(true);
  errorBanner.classList.remove('is-visible');
  const banner = document.getElementById('disconnected-banner');
  if (banner.dataset.source === 'l2') {
    banner.classList.remove('is-visible');
    document.getElementById('settings-btn').classList.remove('alert');
    delete banner.dataset.source;
  }
  connState.l2.enabled = true;
  connState.l2.ready   = true;
  connState.l2.err     = '';
  if (data.routerIp) connState.l2.ip = data.routerIp;
  updateConnBadge('l2');
  if (getDisplayScope()) refreshGraphSummary();
  else {
    buildGraph(data);
    updateOrgGraph();
  }
});

function refreshGraphSummary({ delayedData = false } = {}) {
  const { from, to } = getTimeRange();
  return fetchGraphSummary(from, to)
    .then(() => {
      buildGraphFromConnections();
      scheduleGraphAutoFit({ delayedData });
    })
    .catch(e => console.warn('[graph] summary refresh failed:', e));
}

socket.on('connections-update', data => {
  const enabledRouters = routerState.routers.length
    ? routerState.routers.some(router => router.enabled)
    : routerState.yamaha.enabled || routerState.cisco.enabled;
  if (!enabledRouters) return;
  const incoming = data.connections || [];
  if (data.partial || !data.initialLoad) {
    // Merge without discarding the initial and previously received live observations.
    setAllConnections(mergeConnections(allConnections, incoming));
  } else {
    // True initial load (initialLoad=true, partial=false): replace and reset range.
    setAllConnections(incoming);
    const serverNow = data.serverTime || Date.now();
    setDataRangeFrom(serverNow - 3600_000);
  }
  if (data.serverTime) setServerTimeOffset(data.serverTime - Date.now());
  refreshGraphSummary({ delayedData: !!data.initialLoad });
  if (statsMode) updateStats();
  // The log view cannot simply re-fetch here: that would reset pagination every
  // 2 s and throw away the scroll position. It decides for itself whether
  // following is safe, and otherwise holds the new rows behind a badge.
  applyLiveConnections(incoming);
  // The AI cards decide for themselves whether to recompute: their queries cost
  // 68 ms for an hour of traffic and 885 ms for two weeks, so the pace follows
  // the selected period rather than the socket.
  aiInsightsLiveTick();
  // Immediately update the panel for the currently selected device
  const selNode = nodes.find(n => n.id === selectedMac);
  const selIp   = selNode?.client?.ip || null;
  updateConnPanel(selIp);

});

socket.on('poll-error', err => {
  errorBanner.textContent = tVars('err.poll', { message: err.message });
  errorBanner.classList.add('is-visible');
});

socket.on('new-device', entry => {
  const name = entry.srcMdnsName || entry.srcDnsName || entry.src;
  const vendor = entry.srcVendor ? ` — ${entry.srcVendor}` : '';
  showToast(`${t('device.new.toast')}\n${name}${vendor}`);
});

// Demo mode banner
if (typeof _DEMO_MODE !== 'undefined' && _DEMO_MODE) {
  const demoBanner = document.getElementById('demo-banner');
  if (demoBanner) demoBanner.classList.add('is-visible');
}

// Authenticate before any protected API call. Register every socket handler
// first so the initial server snapshot cannot race module initialization.
authReady.then(() => {
  initDisplayScopeSelector({
    request: apiFetch,
    notify: showToast,
    onChange: () => {
      updateConnBadge('l3l4');
      if (currentView === 'devices') loadDevicesView();
      else if (currentView === 'notif-log') loadNotifLog();
      else refreshCurrentTimeFilterView();
    },
  }).catch(error => console.warn('[source-filter] initialization failed:', error));
  switchView('ai');
  // Populate the shared device panel even when the initial socket snapshot is
  // delayed or unavailable. The graph itself remains deferred while hidden.
  refreshGraphSummary();
  resizeGraph();
  return connectAuthenticatedSocket();
}).catch(error => {
  console.error('[auth] Client initialization failed:', error);
});
