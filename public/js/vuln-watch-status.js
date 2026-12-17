import { t, tVars, currentLang } from './i18n.js?v=__ASSET_VERSION__';
import { _BASE } from './utils.js?v=__ASSET_VERSION__';
import { apiFetch } from './auth-socket.js?v=__ASSET_VERSION__';

// What the vulnerability watch (P3-201..P3-203) currently knows, shown above
// the alert log so "no alerts" can be told apart from "the watch is not
// running". Built with textContent only: router names and versions come from
// the router. The endpoint is admin-only; for anyone else the block stays
// hidden instead of showing an error.
function fmtTime(ms) {
  return ms ? new Date(ms).toLocaleString(currentLang === 'ja' ? 'ja-JP' : 'en-US') : '';
}

function line(text, className = '') {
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

function routerClass(router) {
  return router.evaluation?.verdict === 'affected' ? 'vuln-watch-alert' : '';
}

export async function loadVulnWatchStatus() {
  const box = document.getElementById('vuln-watch-status');
  if (!box) return;
  try {
    const r = await apiFetch(_BASE + '/api/vuln-watch');
    if (!r.ok) { box.replaceChildren(); box.hidden = true; return; }
    const data = await r.json();
    const lines = [line(t('settings.vulnWatch.title'), 'vuln-watch-title')];
    for (const router of data.routers || []) {
      lines.push(line(routerLine(router, data.advisoryTable || {}), routerClass(router)));
    }
    const kev = data.kev || {};
    lines.push(line(kev.count
      ? tVars('settings.vulnWatch.kev', { n: kev.count, version: kev.catalogVersion || '?', at: fmtTime(kev.lastSuccessAt) })
      : t('settings.vulnWatch.kevPending')));
    if (kev.lastError) lines.push(line(tVars('settings.vulnWatch.kevError', { error: kev.lastError })));
    const quiet = data.quietDevices?.checkedThrough;
    lines.push(line(quiet
      ? tVars('settings.vulnWatch.quiet', { at: fmtTime(quiet) })
      : t('settings.vulnWatch.quietPending')));
    box.replaceChildren(...lines);
    box.hidden = false;
  } catch {
    box.replaceChildren();
    box.hidden = true;
  }
}
