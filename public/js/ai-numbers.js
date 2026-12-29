// ─── The numbers in an AI answer, held against this Hub's records (P3-216 D1) ─
//
// The Hub compares them when the answer is made (ai-number-check.js on the
// server) and the result is kept with the answer. This marks the numbers in
// the text, and lists what each one stands for below it.
import { t, tVars, currentLang } from './i18n.js?v=__ASSET_VERSION__';
import { openLog } from './daily-changes.js?v=__ASSET_VERSION__';
import { formatNumber, formatRange } from './ai-format.js?v=__ASSET_VERSION__';
import { formatBytes } from './agent-view.js?v=__ASSET_VERSION__';

const DAY = 24 * 60 * 60 * 1000;
const BORNE_OUT = new Set(['match', 'calculated']);
const STATUSES = new Set([...BORNE_OUT, 'differs', 'notGiven', 'received', 'earlier', 'unknown']);

function numberNode(tag, className, text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function percent(value, signed = false) {
  const text = new Intl.NumberFormat(currentLang, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value);
  return `${signed && value > 0 ? '+' : ''}${text}%`;
}

function factName(fact) {
  const name = tVars(`ai.numbers.fact.${fact.kind}${fact.to ? `.${fact.to}` : ''}`, {
    host: fact.host || '?', name: fact.name || '?', destination: fact.destination || '?', port: fact.port ?? '?', protocol: fact.protocol || '',
  });
  return fact.period === 'previous' ? tVars('ai.numbers.previous', { fact: name }) : name;
}

const valueOf = fact => fact.text || formatNumber(fact.value);

function calculation(found) {
  // An amount is shown in the words the AI was given.
  const from = found.fromText || formatNumber(found.from);
  const to = found.toText || formatNumber(found.to);
  const plain = found.bytes ? formatBytes : formatNumber;
  if (found.kind === 'share') {
    return tVars('ai.numbers.calc.share', {
      fact: factName(found.part), part: valueOf(found.part), whole: plain(found.whole), result: percent(found.actual),
    });
  }
  if (found.kind === 'average') {
    return tVars(`ai.numbers.calc.average.${found.per}`, { whole: formatNumber(found.whole), result: formatNumber(Math.round(found.actual)) });
  }
  const result = found.kind === 'change' ? percent(found.actual, true)
    : found.kind === 'times' ? tVars('ai.numbers.calc.timesResult', { value: new Intl.NumberFormat(currentLang, { maximumFractionDigits: 2 }).format(found.actual) })
      : `${found.actual > 0 ? '+' : '-'}${plain(Math.abs(found.actual))}`;
  return tVars('ai.numbers.calc.change', { fact: factName(found.fact || { kind: found.of }), from, to, result });
}

function meaning(item) {
  const facts = (item.facts || []).map(factName).join(t('ai.numbers.or'));
  switch (item.status) {
    case 'match': return facts;
    case 'calculated': return calculation(item.calculated);
    case 'differs': return item.recorded
      ? tVars('ai.numbers.belongsTo', { facts, fact: factName(item.recorded), value: valueOf(item.recorded) })
      : tVars('ai.numbers.differs', { calculation: calculation(item.calculated) });
    default: return t(`ai.numbers.${item.status}`);
  }
}

/** Opens the log on what one figure counts, or null when the log cannot show it. */
function logOpener(fact, numbers, scope) {
  if (!fact) return null;
  const range = fact.period === 'previous' ? numbers.previousRange : numbers.range;
  const open = options => () => openLog({ from: range.from, until: range.to }, options, scope);
  const dst = fact.ip ? { dst: { mode: 'contains', value: fact.ip } } : {};
  switch (fact.kind) {
    case 'connections': return open({});
    case 'safe': case 'warn': case 'danger': return open({ threat: fact.kind });
    case 'listedDanger': return open({ threat: 'danger' });
    case 'listedWarn': return open({ threat: 'warn' });
    case 'port': return open({ filters: { dport: { mode: 'contains', value: String(fact.port) } } });
    case 'destination': return open({ filters: dst });
    case 'device': case 'deviceToDestination':
      return open({ mac: fact.device?.mac || null, ip: fact.device?.ip || null, filters: dst });
    case 'sent': case 'appSent': {
      // What an Agent sent is in that Agent's own log.
      if (!fact.agentId) return null;
      const filters = fact.kind === 'appSent' ? { app: { mode: 'startsWith', value: fact.name } } : {};
      return () => openLog({ from: range.from, until: range.to }, { filters }, { sourceKind: 'agent', sourceId: fact.agentId });
    }
    default: return null;
  }
}

/** An app's amount leads to where it went, while the Agent's records are kept. */
function destinationsOpener(fact, numbers, now = Date.now()) {
  if (fact?.kind !== 'appSent' || !fact.agentId || !fact.name) return null;
  const { from, to } = fact.period === 'previous' ? numbers.previousRange : numbers.range;
  if (from < now - 7 * DAY || to - from < 60_000) return null;
  return () => window.dispatchEvent(new CustomEvent('egressview:destinations', {
    detail: { agentId: fact.agentId, hostName: fact.host, app: fact.name, from, to },
  }));
}

/** Whether the records behind the answer have been deleted since. */
function recordsGone(range, now = Date.now()) {
  const days = Number(document.getElementById('s-retention')?.dataset.saved);
  return days > 0 && range.from < now - days * DAY;
}

function numberRow(item, numbers, scope, gone) {
  const fact = item.recorded || (item.facts || [])[0] || item.calculated?.part || item.calculated?.fact || null;
  const destinations = gone ? null : destinationsOpener(fact, numbers);
  const open = gone ? null : destinations || logOpener(fact, numbers, scope);
  const row = numberNode(open ? 'button' : 'div', `ai-number-row${BORNE_OUT.has(item.status) ? '' : ' is-open'}`);
  const text = numberNode('span', 'ai-number-text', item.said);
  text.append(numberNode('small', '', meaning(item)));
  row.append(text);
  if (open) {
    row.type = 'button';
    row.append(numberNode('span', 'ai-number-to', `${t(destinations ? 'dest.to' : 'ai.verdict.openLog')} ›`));
    row.addEventListener('click', open);
  } else {
    row.tabIndex = -1; // reached from the number in the text
  }
  return row;
}

/**
 * @param {object|null|undefined} numbers  as the Hub sent it; missing for an
 *   answer without numbers, or kept from before they were compared
 * @param {{ scope: object|null }} asked  the source the answer covered
 * @returns {{ marks: (where: string) => object[], nodes: Element[] }}
 */
function aiNumberCheck(numbers, { scope = null } = {}) {
  const items = (Array.isArray(numbers?.items) ? numbers.items : []).filter(item => STATUSES.has(item.status));
  if (!items.length) return { marks: () => [], nodes: [] };
  const gone = recordsGone(numbers.range);
  const box = numberNode('details', `ai-numbers${numbers.open ? ' has-open' : ''}`);
  box.open = numbers.open > 0;
  const summary = numberNode('summary');
  const mark = numberNode('span', 'ai-numbers-mark', numbers.open ? '⚠' : '≡');
  mark.setAttribute('aria-hidden', 'true');
  const title = numbers.open ? 'ai.numbers.title.open' : gone ? 'ai.numbers.title.gone' : 'ai.numbers.title.all';
  summary.append(mark, numberNode('span', 'ai-numbers-title',
    tVars(title, { total: formatNumber(numbers.total), open: formatNumber(numbers.open) })));

  const body = numberNode('div', 'ai-numbers-body');
  body.append(numberNode('p', 'ai-numbers-when', tVars('ai.numbers.when', {
    range: formatRange(numbers.range.from, numbers.range.to), time: new Date(numbers.countedAt).toLocaleString(),
  })));
  const rows = new Map(items.map(item => [item, numberRow(item, numbers, scope, gone)]));
  const grid = numberNode('div', 'ai-numbers-grid');
  // What does not agree comes first; the rest in the order it is written.
  grid.append(...[...items].sort((a, b) => BORNE_OUT.has(a.status) - BORNE_OUT.has(b.status)).map(item => rows.get(item)));
  body.append(grid);
  if (numbers.total > items.length) {
    body.append(numberNode('p', 'ai-numbers-note', tVars('ai.numbers.more', { count: formatNumber(numbers.total - items.length) })));
  }
  body.append(numberNode('p', 'ai-numbers-note', t(gone ? 'ai.numbers.gone' : 'ai.numbers.limit')));
  box.append(summary, body);

  return {
    marks: where => items.filter(item => item.where === where).map(item => ({
      start: item.start,
      end: item.end,
      className: `ai-number${BORNE_OUT.has(item.status) ? '' : ' is-open'}`,
      title: meaning(item),
      onClick: () => {
        box.open = true;
        rows.get(item).focus();
        rows.get(item).scrollIntoView({ block: 'nearest' });
      },
    })),
    nodes: [box],
  };
}

export { aiNumberCheck };
