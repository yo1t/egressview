import { t, tVars, currentLang } from './i18n.js?v=__ASSET_VERSION__';
import { _BASE } from './utils.js?v=__ASSET_VERSION__';
import { apiFetch } from './auth-socket.js?v=__ASSET_VERSION__';

// Per-detection delivery switches for the notifications the server raises
// directly. The AI event rules live in settings-ai.js and are configured
// through a different endpoint; keep the two apart in the UI as well.
export function initDetectionSettings(showStatus) {
const FIELDS = [
  ['threat', 'slack', 'detection-threat-slack'],
  ['threat', 'history', 'detection-threat-history'],
  ['newDevice', 'slack', 'detection-new-device-slack'],
  ['newDevice', 'history', 'detection-new-device-history'],
  ['lanScan', 'slack', 'detection-lan-scan-slack'],
  ['lanScan', 'history', 'detection-lan-scan-history'],
  ['agentSilent', 'slack', 'detection-agent-silent-slack'],
  ['agentSilent', 'history', 'detection-agent-silent-history'],
  ['kevMatch', 'slack', 'detection-kev-match-slack'],
  ['kevMatch', 'history', 'detection-kev-match-history'],
  ['routerFirmware', 'slack', 'detection-router-firmware-slack'],
  ['routerFirmware', 'history', 'detection-router-firmware-history'],
  ['outboundChange', 'slack', 'detection-outbound-change-slack'],
  ['outboundChange', 'history', 'detection-outbound-change-history'],
];

function applyConfig(config) {
  for (const [kind, channel, id] of FIELDS) {
    const input = document.getElementById(id);
    if (input) input.checked = config?.[kind]?.[channel] !== false;
  }
}

function readConfig() {
  const config = {};
  for (const [kind] of FIELDS) config[kind] ||= {};
  for (const [kind, channel, id] of FIELDS) {
    config[kind][channel] = !!document.getElementById(id)?.checked;
  }
  return config;
}

// What the vulnerability watch (P3-201..P3-203) currently knows. Built with
// textContent only: router names and versions come from the router.
function fmtTime(ms) {
  return ms ? new Date(ms).toLocaleString(currentLang === 'ja' ? 'ja-JP' : 'en-US') : '';
}

function vulnLine(text, className = '') {
  const p = document.createElement('p');
  if (className) p.className = className;
  p.textContent = text;
  return p;
}

function routerLine(router, table) {
  if (!router.supported) return tVars('settings.vulnWatch.routerUnsupported', { name: router.name });
  if (!router.firmware) {
    return router.error
      ? tVars('settings.vulnWatch.routerError', { name: router.name })
      : tVars('settings.vulnWatch.routerPending', { name: router.name });
  }
  const what = `${router.firmware.model || ''} ${router.kind === 'yamaha' ? 'Rev.' : ''}${router.firmware.version}`.trim();
  const e = router.evaluation || {};
  if (e.verdict === 'affected') {
    return tVars('settings.vulnWatch.routerAffected', {
      name: router.name, what, ids: (e.affected || []).map(a => a.id).join(', '),
    });
  }
  if (e.verdict === 'none-in-table') {
    return tVars('settings.vulnWatch.routerNone', { name: router.name, what, date: table.checkedAt });
  }
  return tVars('settings.vulnWatch.routerCisco', { name: router.name, what, n: e.kevCount ?? 0 });
}

async function loadVulnWatchStatus() {
  const box = document.getElementById('vuln-watch-status');
  if (!box) return;
  try {
    const r = await apiFetch(_BASE + '/api/vuln-watch');
    if (!r.ok) { box.replaceChildren(); return; }
    const data = await r.json();
    const lines = [vulnLine(t('settings.vulnWatch.title'), 'settings-subsection-title')];
    const kev = data.kev || {};
    lines.push(vulnLine(kev.count
      ? tVars('settings.vulnWatch.kev', { n: kev.count, version: kev.catalogVersion || '?', at: fmtTime(kev.lastSuccessAt) })
      : t('settings.vulnWatch.kevPending')));
    if (kev.lastError) lines.push(vulnLine(tVars('settings.vulnWatch.kevError', { error: kev.lastError })));
    for (const router of data.routers || []) lines.push(vulnLine(routerLine(router, data.advisoryTable || {})));
    box.replaceChildren(...lines);
  } catch {
    box.replaceChildren();
  }
}

async function loadDetectionSettings({ silent = false } = {}) {
  loadVulnWatchStatus();
  try {
    const r = await apiFetch(_BASE + '/api/config/detection-notifications');
    const data = await r.json();
    if (!r.ok || !data?.config) throw new Error(data?.error || t('settings.detection.saveFailed'));
    applyConfig(data.config);
  } catch (error) {
    // The first load runs before the operator has opened this pane, so a
    // failure there must not leave an error sitting in the status area.
    if (!silent) {
      showStatus('detection-status', error.message || t('settings.detection.saveFailed'), false);
    }
  }
}

document.getElementById('detection-save-btn')?.addEventListener('click', async () => {
  const btn = document.getElementById('detection-save-btn');
  btn.disabled = true;
  try {
    const r = await apiFetch(_BASE + '/api/config/detection-notifications', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(readConfig()),
    });
    const data = await r.json();
    if (!r.ok || !data?.success) throw new Error(data?.error || t('settings.detection.saveFailed'));
    // Re-render from the server response so the UI never claims a state the
    // server did not persist.
    applyConfig(data.config);
    showStatus('detection-status', t('settings.detection.saved'), true);
  } catch (error) {
    showStatus('detection-status', error.message || t('settings.detection.saveFailed'), false);
  } finally {
    btn.disabled = false;
  }
});

document.querySelector('.settings-tab[data-tab="notifications"]')
  ?.addEventListener('click', () => loadDetectionSettings());

// Deliberately no load at module evaluation. This endpoint is permission
// gated, and an unauthenticated browser must not issue protected requests
// before login. settings.js calls the returned loader when the settings
// dialog opens, which only happens for an authenticated operator.

return { loadDetectionSettings };
}
