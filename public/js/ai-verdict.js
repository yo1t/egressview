// ─── The view above an AI answer (P3-216 D1) ─────────────────────────────────
//
// Whether the answer reads the traffic as ordinary, why, and the connections
// behind it. The Hub decides the level and picks the records (ai-verdict.js on
// the server); this only shows them and opens the log.
import { t, tVars, currentLang } from './i18n.js?v=__ASSET_VERSION__';
import { switchView } from './view-tabs.js?v=__ASSET_VERSION__';
import { openLog } from './daily-changes.js?v=__ASSET_VERSION__';
import { formatNumber } from './ai-format.js?v=__ASSET_VERSION__';
import { formatBytes } from './agent-view.js?v=__ASSET_VERSION__';
import { renderInlineFormatted } from './ai-inline-format.js?v=__ASSET_VERSION__';

const MARKS = { check: '⚠', normal: '✓', unclear: '?', missing: '?' };

function verdictNode(tag, className, text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function verdictReasons(verdict) {
  const { counts, gap } = verdict;
  if (gap?.kind === 'collection') return [tVars('ai.verdict.gap.collection', gap)];
  if (gap) return [t('ai.verdict.gap.noTraffic')];
  if (verdict.from !== 'hub') return verdict.reason ? [verdict.reason] : [];
  return [t('ai.verdict.overruled'), verdictCounts(counts, 'ai.verdict.count')];
}

function verdictCounts(counts, prefix) {
  return ['listed', 'decoys', 'investigating'].filter(key => counts[key] > 0)
    .map(key => tVars(`${prefix}.${key}`, { count: formatNumber(counts[key]) })).join(' ／ ');
}

function verdictLimits(verdict) {
  const lines = [];
  if (verdict.elsewhere) {
    lines.push(tVars('ai.verdict.elsewhere', { list: verdictCounts(verdict.elsewhere, 'ai.verdict.count') }));
  }
  if (!verdict.threatsChecked) lines.push(t('ai.verdict.listsNotChecked'));
  if (verdict.level !== 'missing') lines.push(t('ai.verdict.limit'));
  return lines;
}

const deviceLabel = device => device.name || device.ip || device.mac || '?';

/** What one record says, and where pressing it goes. */
function evidenceView(row, { from, scope }) {
  const count = Number.isFinite(row.connections) ? tVars('ai.verdict.connections', { count: formatNumber(row.connections) }) : '';
  if (row.kind === 'decoy') {
    return {
      title: `${row.sourceName || row.sourceAddress} → ${row.hostName || '?'}`,
      detail: tVars('ai.verdict.decoy', { ports: row.ports.join(', ') }),
      // Refused attempts are not connections, so the log has none of them.
      to: 'ai.verdict.openHistory', open: () => switchView('notif-log'),
    };
  }
  if (row.kind === 'candidate') {
    return {
      title: `${row.hostName || '?'} · ${[row.application, row.destination].filter(Boolean).join(' → ') || '?'}`,
      detail: tVars('ai.verdict.candidate', { bytes: formatBytes(row.bytesOut) }),
      to: 'ai.verdict.openLog',
      open: () => openLog({ from: row.day }, {
        filters: row.destination ? { dst: { mode: 'contains', value: row.destination } } : {},
      }, { sourceKind: 'agent', sourceId: row.agentId }),
    };
  }
  const devices = row.devices || [];
  const only = devices.length === 1 ? devices[0] : null;
  const who = devices.length > 1
    ? tVars('ai.verdict.moreDevices', { name: deviceLabel(devices[0]), count: devices.length - 1 })
    : only ? deviceLabel(only) : '';
  const where = row.host || row.ip || '';
  const kind = row.kind === 'listed' || row.kind === 'listedLow' ? t(`ai.verdict.${row.kind}`) : '';
  return {
    title: [who, where].filter(Boolean).join(' → '),
    detail: [kind, count].filter(Boolean).join(currentLang === 'ja' ? '・' : ' · '),
    to: 'ai.verdict.openLog',
    open: () => openLog({ from }, {
      mac: only?.mac || null, ip: only?.ip || null,
      filters: row.ip ? { dst: { mode: 'contains', value: row.ip } } : {},
    }, scope),
  };
}

/**
 * @param {object|null} verdict  as the Hub sent it; null for answers kept from
 *                               before there was one
 * @param {{ from: number, scope: object|null }} asked  what the answer covered
 * @param {object[]} reasonMarks  numbers to press in the model's reason
 * @returns {Element[]} nothing when there is no view to show
 */
function aiVerdictNodes(verdict, asked, reasonMarks = []) {
  if (!verdict || !MARKS[verdict.level]) return [];
  const box = verdictNode('div', `ai-verdict is-${verdict.level}`);
  const mark = verdictNode('span', 'ai-verdict-mark', MARKS[verdict.level]);
  mark.setAttribute('aria-hidden', 'true');
  const body = verdictNode('div', 'ai-verdict-body');
  body.append(
    verdictNode('span', 'ai-verdict-from', t(`ai.verdict.from.${verdict.from === 'hub' ? 'hub' : 'ai'}`)),
    verdictNode('strong', '', t(`ai.verdict.title.${verdict.level}`))
  );
  for (const line of verdictReasons(verdict)) {
    const reason = verdictNode('p', 'ai-verdict-why');
    renderInlineFormatted(reason, line, line === verdict.reason ? reasonMarks : []);
    body.append(reason);
  }
  for (const line of verdictLimits(verdict)) body.append(verdictNode('p', 'ai-verdict-limit', line));
  box.append(mark, body);
  const evidence = Array.isArray(verdict.evidence) ? verdict.evidence : [];
  if (!evidence.length) return [box];

  const list = verdictNode('div', 'ai-evidence');
  const grid = verdictNode('div', 'ai-evidence-grid');
  for (const row of evidence) {
    const view = evidenceView(row, asked);
    const button = verdictNode('button');
    button.type = 'button';
    const text = verdictNode('span', 'ai-evidence-text', view.title);
    text.append(verdictNode('small', '', view.detail));
    button.append(text, verdictNode('span', 'ai-evidence-to', `${t(view.to)} ›`));
    button.addEventListener('click', view.open);
    grid.append(button);
  }
  list.append(verdictNode('div', 'ai-evidence-title', t('ai.verdict.evidence')), grid);
  return [box, list];
}

export { aiVerdictNodes };
