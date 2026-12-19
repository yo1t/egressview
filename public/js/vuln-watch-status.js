import { t, tVars, currentLang } from './i18n.js?v=__ASSET_VERSION__';
import { _BASE } from './utils.js?v=__ASSET_VERSION__';
import { apiFetch } from './auth-socket.js?v=__ASSET_VERSION__';

// What the vulnerability watch (P3-201..P3-203) currently knows, as one card
// per router plus one for KEV and one for the quiet-device check. It sits
// above the alert log's own header so it reads as a separate block, not as
// the title of the table below. Built with DOM APIs and textContent only:
// router names and versions come from the router. The endpoint is
// admin-only; for anyone else the block stays hidden instead of erroring.

const CISCO_SOFTWARE_CHECKER = 'https://sec.cloudapps.cisco.com/security/center/softwarechecker.x';
// Past this many, the card says how many more; an old release can be on 30 lists.
const CISCO_SHOWN = 5;
const CISCO_CONDITIONS = new Set(['snmp', 'getvpn', 'webui']);
const KIND_LABEL = { yamaha: 'Yamaha', cisco: 'Cisco' };

function locale() {
  return currentLang === 'ja' ? 'ja-JP' : 'en-US';
}

function fmtShort(ms) {
  return ms
    ? new Date(ms).toLocaleString(locale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : '';
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function link(href, text) {
  const a = el('a', 'vuln-card-link', text);
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

/** tone: bad | warn | ok | info | muted -- always paired with a text badge. */
function card({ tone, name, tag, main, badge, details = [], links = [] }) {
  const article = el('article', 'vuln-card');
  article.dataset.tone = tone;
  const head = el('div', 'vuln-card-head');
  head.append(el('span', 'vuln-card-name', name));
  if (tag) head.append(el('span', 'vuln-card-tag', tag));
  article.append(head);
  if (main) article.append(el('div', 'vuln-card-main', main));
  article.append(el('span', 'vuln-badge', badge));
  for (const text of details) if (text) article.append(el('div', 'vuln-card-sub', text));
  for (const item of links) if (item) article.append(item);
  return article;
}

function ciscoCard(base, main, e) {
  const checker = link(CISCO_SOFTWARE_CHECKER, t('vulnWatch.link.cisco'));
  const unchecked = e.uncheckedCount
    ? tVars('vulnWatch.detail.ciscoUnchecked', { n: e.uncheckedCount, date: e.tableCheckedAt || '' }) : '';
  if (e.verdict === 'affected') {
    const affected = e.affected || [];
    const node = card({
      ...base, main, tone: 'bad', badge: t('vulnWatch.badge.ciscoAffected'),
      details: [tVars('vulnWatch.detail.ciscoAffected', { n: affected.length })],
    });
    for (const a of affected.slice(0, CISCO_SHOWN)) {
      const row = el('div', 'vuln-card-item');
      row.append(link(a.url, a.id));
      const condition = t(`vulnWatch.condition.${CISCO_CONDITIONS.has(a.condition) ? a.condition : 'other'}`);
      row.append(el('div', 'vuln-card-sub', a.fixedIn
        ? tVars('vulnWatch.detail.ciscoFixed', { condition, version: a.fixedIn }) : condition));
      node.append(row);
    }
    if (affected.length > CISCO_SHOWN) {
      node.append(el('div', 'vuln-card-sub', tVars('vulnWatch.detail.ciscoMore', { n: affected.length - CISCO_SHOWN })));
    }
    if (unchecked) node.append(el('div', 'vuln-card-sub', unchecked));
    node.append(checker);
    return node;
  }
  if (e.verdict === 'none-in-table') {
    return card({
      ...base, main, tone: 'info', badge: t('vulnWatch.badge.ciscoNone'),
      details: [tVars('vulnWatch.detail.ciscoNone', { date: e.tableCheckedAt || '' }), unchecked],
      links: [checker],
    });
  }
  return card({
    ...base, main, tone: 'warn', badge: t('vulnWatch.badge.cisco'),
    details: [tVars('vulnWatch.detail.cisco', { n: e.kevCount ?? 0 }), unchecked],
    links: [checker],
  });
}

function routerCard(router, table) {
  const base = { name: router.name, tag: KIND_LABEL[router.kind] || router.kind };
  if (!router.supported) {
    return card({ ...base, tone: 'muted', badge: t('vulnWatch.badge.unsupported'), details: [t('vulnWatch.detail.unsupported')] });
  }
  if (!router.firmware) {
    return router.error
      ? card({ ...base, tone: 'warn', badge: t('vulnWatch.badge.error'), details: [t('vulnWatch.detail.error')] })
      : card({ ...base, tone: 'muted', badge: t('vulnWatch.badge.pending'), details: [t('vulnWatch.detail.pending')] });
  }
  const main = `${router.firmware.model || ''} ${router.kind === 'yamaha' ? 'Rev.' : ''}${router.firmware.version}`.trim();
  const e = router.evaluation || {};
  if (router.kind === 'cisco') return ciscoCard(base, main, e);
  const yamahaLink = table.vendorUrl ? link(table.vendorUrl, t('vulnWatch.link.yamaha')) : null;
  if (e.verdict === 'affected') {
    return card({
      ...base, main, tone: 'bad', badge: t('vulnWatch.badge.affected'),
      details: [tVars('vulnWatch.detail.affected', { ids: (e.affected || []).map(a => a.id).join(', ') })],
      links: [yamahaLink],
    });
  }
  return card({
    ...base, main, tone: 'info', badge: t('vulnWatch.badge.none'),
    details: [tVars('vulnWatch.detail.none', { date: table.checkedAt || '' })],
    links: [yamahaLink],
  });
}

function kevCard(kev) {
  const name = t('vulnWatch.kev.title');
  if (!kev.count) {
    return card({
      name, tone: kev.lastError ? 'warn' : 'muted', main: t('vulnWatch.kev.pending'),
      badge: t(kev.lastError ? 'vulnWatch.badge.fetchError' : 'vulnWatch.badge.waiting'),
      details: [t('vulnWatch.kev.pendingMeta'), kev.lastError ? tVars('vulnWatch.kev.lastError', { error: kev.lastError }) : ''],
    });
  }
  const meta = tVars('vulnWatch.kev.meta', { version: kev.catalogVersion || '?', at: fmtShort(kev.lastSuccessAt) });
  if (kev.lastError) {
    return card({
      name, tone: 'warn', main: tVars('vulnWatch.kev.count', { n: kev.count.toLocaleString(locale()) }),
      badge: t('vulnWatch.badge.fetchError'),
      details: [meta, tVars('vulnWatch.kev.lastError', { error: kev.lastError }), t('vulnWatch.kev.errorMeta')],
    });
  }
  return card({
    name, tone: 'ok', main: tVars('vulnWatch.kev.count', { n: kev.count.toLocaleString(locale()) }),
    badge: t('vulnWatch.badge.ok'), details: [meta],
  });
}

function quietCard(quiet) {
  const name = t('vulnWatch.quiet.title');
  const through = quiet?.checkedThrough;
  return through
    ? card({
      name, tone: 'ok', main: tVars('vulnWatch.quiet.through', { at: fmtShort(through) }),
      badge: t('vulnWatch.badge.ok'), details: [t('vulnWatch.quiet.meta')],
    })
    : card({
      name, tone: 'muted', main: t('vulnWatch.quiet.pending'),
      badge: t('vulnWatch.badge.waiting'), details: [t('vulnWatch.quiet.pendingMeta')],
    });
}

export async function loadVulnWatchStatus() {
  const box = document.getElementById('vuln-watch-status');
  if (!box) return;
  try {
    const r = await apiFetch(_BASE + '/api/vuln-watch');
    if (!r.ok) { box.replaceChildren(); box.hidden = true; return; }
    const data = await r.json();
    const title = el('h2', 'vuln-watch-title', t('vulnWatch.title'));
    title.id = 'vuln-watch-title';
    const cards = el('div', 'vuln-watch-cards');
    for (const router of data.routers || []) cards.append(routerCard(router, data.advisoryTable || {}));
    cards.append(kevCard(data.kev || {}), quietCard(data.quietDevices));
    box.replaceChildren(title, cards);
    box.setAttribute('aria-labelledby', 'vuln-watch-title');
    box.hidden = false;
  } catch {
    box.replaceChildren();
    box.hidden = true;
  }
}
