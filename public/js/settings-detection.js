import { t } from './i18n.js?v=__ASSET_VERSION__';
import { _BASE } from './utils.js?v=__ASSET_VERSION__';
import { apiFetch } from './auth-socket.js?v=__ASSET_VERSION__';

// Per-detection delivery switches for the notifications the server raises
// directly. The AI event rules live in settings-ai.js and are configured
// through a different endpoint; keep the two apart in the UI as well.
export function initDetectionSettings(showStatus) {
const FIELDS = [
  ['threat', 'slack', 'detection-threat-slack'],
  ['threat', 'history', 'detection-threat-history'],
  ['hubSignIn', 'slack', 'detection-hub-sign-in-slack'],
  ['hubSignIn', 'history', 'detection-hub-sign-in-history'],
  ['hubSignIn', 'newPlace', 'detection-hub-sign-in-new-place'],
  ['routerLogin', 'slack', 'detection-router-login-slack'],
  ['routerLogin', 'history', 'detection-router-login-history'],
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
  ['routerExposure', 'slack', 'detection-router-exposure-slack'],
  ['routerExposure', 'history', 'detection-router-exposure-history'],
  ['decoyPort', 'slack', 'detection-decoy-port-slack'],
  ['decoyPort', 'history', 'detection-decoy-port-history'],
  ['cloudMetadata', 'slack', 'detection-cloud-metadata-slack'],
  ['cloudMetadata', 'history', 'detection-cloud-metadata-history'],
  ['relayService', 'slack', 'detection-relay-service-slack'],
  ['relayService', 'history', 'detection-relay-service-history'],
];

// The relay services an operator uses on purpose, one checkbox each. The server
// names them, so this page keeps no list of its own.
const ignoredBox = document.getElementById('detection-relay-ignored');
let relayServicesKnown = false;

function renderRelayServices(names) {
  if (!ignoredBox || !Array.isArray(names)) return;
  relayServicesKnown = true;
  ignoredBox.replaceChildren(...names.map(name => {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = name;
    label.append(input, ` ${name}`);
    return label;
  }));
}

function applyConfig(config) {
  for (const input of ignoredBox?.querySelectorAll('input') || []) {
    input.checked = !!config?.relayService?.ignored?.includes(input.value);
  }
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
  // Left out until the list has loaded, so a save cannot clear what is stored.
  if (relayServicesKnown) {
    config.relayService.ignored = [...ignoredBox.querySelectorAll('input:checked')].map(input => input.value);
  }
  return config;
}

async function loadDetectionSettings({ silent = false } = {}) {
  try {
    const r = await apiFetch(_BASE + '/api/config/detection-notifications');
    const data = await r.json();
    if (!r.ok || !data?.config) throw new Error(data?.error || t('settings.detection.saveFailed'));
    renderRelayServices(data.relayServices);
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
