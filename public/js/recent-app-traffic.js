// ─── Top 10 apps by traffic, last 30 minutes (P3-216) ───────────────────────
//
// Above the connection log: which app on which computer is using the line.
// Only computers with an Agent, since a router reports no byte counts.
import { t, tVars, currentLang } from './i18n.js?v=__ASSET_VERSION__';
import { _BASE } from './utils.js?v=__ASSET_VERSION__';
import { apiFetch } from './auth-socket.js?v=__ASSET_VERSION__';
import { logMode } from './view-tabs.js?v=__ASSET_VERSION__';
import { getLogAppFilter, setLogAppFilter } from './log.js?v=__ASSET_VERSION__';
import { getDisplayScope, setDisplayScope } from './display-scope.js?v=__ASSET_VERSION__';
import { selectPresetRange } from './time-filter.js?v=__ASSET_VERSION__';
import { formatBytes } from './agent-view.js?v=__ASSET_VERSION__';

const REFRESH_MS = 60 * 1000;
const OPEN_KEY = 'egressview.recentTraffic.open';

let report = null;
let failed = false;
let inFlight = false;
let selected = null;           // { agentId, processName, previousScope }

const panel = () => document.getElementById('recent-traffic');

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

// The log's filter can also be cleared or replaced from elsewhere.
function isSelected(app) {
  return selected?.agentId === app.agentId && selected.processName === app.processName
    && getLogAppFilter() === app.processName;
}

/** Shows one app's connections in the log below; the same app again undoes it. */
function choose(app) {
  if (isSelected(app)) {
    const { previousScope } = selected;
    selected = null;
    setLogAppFilter(null);
    setDisplayScope(previousScope);
  } else {
    selected = { agentId: app.agentId, processName: app.processName, previousScope: selected ? selected.previousScope : getDisplayScope() };
    // The hour holds the half hour; a past day chosen earlier would show nothing.
    selectPresetRange('1h');
    setLogAppFilter(app.processName);
    setDisplayScope({ sourceKind: 'agent', sourceId: app.agentId });
  }
  render();
}

function appRow(app, largest) {
  const total = app.bytesIn + app.bytesOut;
  const button = element('button', '', 'recent-traffic-row');
  button.type = 'button';
  button.setAttribute('aria-pressed', String(isSelected(app)));
  const name = element('span', '', 'recent-traffic-name');
  name.append(element('strong', app.processName), element('small', app.hostName || app.agentId.slice(0, 8)));
  const bar = element('span', '', 'recent-traffic-bar');
  const fill = element('span');
  fill.style.width = `${Math.max(1, (total / largest) * 100)}%`;
  bar.appendChild(fill);
  button.append(name, element('span', formatBytes(total), 'recent-traffic-total'), bar);
  const details = [
    tVars('recentTraffic.detail', { received: formatBytes(app.bytesIn), sent: formatBytes(app.bytesOut), flows: app.flows }),
  ];
  if (app.privateBytes) details.push(tVars('recentTraffic.private', { bytes: formatBytes(app.privateBytes) }));
  if (app.flows > app.flowsWithBytes) details.push(tVars('recentTraffic.uncounted', { count: app.flows - app.flowsWithBytes }));
  button.appendChild(element('small', details.join(t('recentTraffic.separator')), 'recent-traffic-detail'));
  button.addEventListener('click', () => choose(app));
  const destinations = element('button', t('dest.to'), 'recent-traffic-to');
  destinations.type = 'button';
  destinations.dataset.place = `top10-to\n${app.agentId}\n${app.processName}`;
  destinations.title = tVars('dest.open', { name: app.processName });
  destinations.addEventListener('click', () => window.dispatchEvent(new CustomEvent('egressview:destinations', {
    detail: { agentId: app.agentId, hostName: app.hostName, app: app.processName, preset: '1h' },
  })));
  const item = element('div', '', 'recent-traffic-item');
  item.append(button, destinations);
  return item;
}

function render() {
  const body = document.getElementById('recent-traffic-body');
  const lead = document.getElementById('recent-traffic-lead');
  const apps = report?.apps || [];
  // Closed, the heading still says which app came first.
  lead.textContent = apps.length
    ? tVars('recentTraffic.first', { app: apps[0].processName, bytes: formatBytes(apps[0].bytesIn + apps[0].bytesOut) }) : '';
  if (!report) {
    body.replaceChildren(element('p', t(failed ? 'recentTraffic.failed' : 'recentTraffic.loading'), 'recent-traffic-note'));
    return;
  }
  const focused = body.contains(document.activeElement) ? document.activeElement.dataset.place : null;
  const list = element('div', '', 'recent-traffic-list');
  const largest = apps.length ? apps[0].bytesIn + apps[0].bytesOut : 1;
  for (const app of apps) {
    const row = appRow(app, largest);
    row.firstChild.dataset.place = `top10\n${app.agentId}\n${app.processName}`;
    list.appendChild(row);
  }
  const at = new Date(report.to).toLocaleTimeString(currentLang, { hour: 'numeric', minute: '2-digit' });
  body.replaceChildren(
    ...(apps.length ? [list] : [element('p', t('recentTraffic.none'), 'recent-traffic-note')]),
    element('p', tVars('recentTraffic.about', { time: at }), 'recent-traffic-note')
  );
  // A refresh must not take the keyboard's place away.
  if (focused) body.querySelector(`[data-place="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
}

async function loadRecentTraffic() {
  if (inFlight) return;
  inFlight = true;
  try {
    const response = await apiFetch(`${_BASE}/api/agents/recent-traffic`);
    if (!response.ok) throw new Error(String(response.status));
    report = await response.json();
    failed = false;
  } catch {
    report = null;
    failed = true;
  } finally {
    inFlight = false;
  }
  render();
}

function initRecentTraffic() {
  let open = window.innerWidth > 768;      // on a phone the log itself comes first
  try { open = JSON.parse(localStorage.getItem(OPEN_KEY)) ?? open; } catch { /* keep the default */ }
  panel().open = open;
  panel().addEventListener('toggle', () => {
    try { localStorage.setItem(OPEN_KEY, String(panel().open)); } catch { /* not kept, nothing lost */ }
  });
  window.addEventListener('egressview:language-change', render);
  setInterval(() => { if (logMode && !document.hidden) loadRecentTraffic(); }, REFRESH_MS);
}

initRecentTraffic();

export { loadRecentTraffic };
