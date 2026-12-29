'use strict';

// Which numbers in an AI answer this Hub's own figures bear out (P3-216 D1).
//
// The comparison is the Hub's, not the model's. Asked to write the id of the
// fact beside each number, a local model gave the wrong id for 3 of 12 numbers
// it had copied correctly (2026-12-29); without ids every count was right.
//
// Only what can be compared is listed: counts, shares, changes, and amounts of
// data, which the AI is never given. Addresses, ports, dates and lengths of
// time are left out, and so is a small number that matches nothing ("two
// things to check"), because calling it wrong would be a guess. The answer
// itself is never changed.

const MAX_ITEMS = 30;
const MAX_FACTS_PER_ITEM = 3;
const MAX_NUMBERS = 200;
const SMALL = 10;
const MIN_NAME = 3;
const HOUR_MS = 3600000;

const TOTALS = ['connections', 'devices', 'destinations', 'safe', 'warn', 'danger'];
const WORDS = {
  connections: /接続|通信|セッション|connection|session|traffic/i,
  devices: /端末|デバイス|機器|device/i,
  destinations: /宛先|接続先|通信先|destination/i,
  safe: /safe|安全/i,
  warn: /warn|警告|注意/i,
  danger: /danger|危険|脅威|threat/i,
  listedDanger: /danger|危険|脅威|threat/i,
  listedWarn: /warn|警告|注意|脅威|threat/i,
  threats: /脅威|threat/i,
  knownDevices: /登録|既知|把握|known|inventory/i,
  nodes: /ノード|メッシュ|node|mesh/i,
  onlineDevices: /オンライン|online|ノード|node/i,
  sources: /ルーター|記録元|収集|router|source|collect/i,
};
const CHANGE = /増|減|前の?(期間|日|週|回)|前日|昨日|比べ|比較|より|変化|increas|decreas|more|less|fewer|higher|lower|grew|rose|fell|drop|\bup\b|\bdown\b|chang|compared|previous/i;
const FELL = /減|少な|低下|下が|decreas|less|fewer|lower|fell|drop|\bdown\b/i;
const ROSE = /増|多[いくか]|上が|increas|more|higher|grew|rose|\bup\b/i;
const PER = /あたり|当たり|平均|毎時|毎日|\bper\b|average|hourly|daily|an hour|a day/i;
// "If more than 1 GB a day leaves, …" is advice, not a claim about the period.
const CONDITION = /場合|とき|たら|れば|ないか|かどうか|閾値|しきい値|\bif\b|whether|when\b|threshold|should/i;
const OPINION = /可能性|確率|信頼|確度|likel|probab|confiden|chance|signal|シグナル|電波/i;

const APPROX_BEFORE = /(?:約|およそ|おおよそ|ほぼ|概ね|about|around|approximately|roughly|nearly|almost|over|more than|under|less than|[~〜～≈])\s*\**\s*$/i;
const APPROX_AFTER = /^\s*\**\s*(?:ほど|程度|前後|近く|弱|強|余り|あまり|以上|以下|超|を超|未満|台(?=[、。]|$)|or so|or more|\+)/i;
const PORT_BEFORE = /(?:ポート(?:番号)?|\bports?|\btcp|\budp|https?|\brfc|\bas)\s*[:：#「(（/]?\s*\**\s*$/i;
const PORT_AFTER = /^\s*\**\s*(?:番|\/\s*(?:tcp|udp)|ポート|port\b)/i;
const TIME_AFTER = /^\s*\**\s*(?:年|月|日|時|分|秒|週|か月|ヶ月|カ月|つ|位|番|行|文字|%?\s*の確率|-?\s*(?:years?|months?|weeks?|days?|hours?|minutes?|seconds?|hrs?|mins?|secs?)\b|[ap]\.?m\b)/i;

const NUMBER = /(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?/g;
const SCALE = /^\s?(万|億|k\b|million\b)/i;
const UNITS = [
  ['percent', /^\s*\**\s*(?:%|パーセント|percent\b)/i],
  ['bytes', /^\s*\**\s*(?:[KMGT]i?B(?:ytes?)?\b|(?:キロ|メガ|ギガ|テラ)?バイト|bytes?\b)/i],
  ['times', /^\s*\**\s*倍/],
  ['device', /^\s*\**\s*(?:台|(?:active |known |online )?devices?\b)/i],
  ['destination', /^\s*\**\s*(?:か所|ヶ所|カ所|箇所|宛先|(?:unique |different )?destinations?\b)/i],
  ['count', /^\s*\**\s*(?:件|回|セッション|接続|(?:total |new |active )?(?:connections?|sessions?)\b)/i],
];
const DEVICE_KINDS = new Set(['devices', 'knownDevices', 'nodes', 'onlineDevices', 'nodeDevices', 'sources', 'readySources']);
const DESTINATION_KINDS = new Set(['destinations', 'listedDanger', 'listedWarn']);

const lower = value => String(value || '').trim().toLowerCase();

/** The same text, the same length, with full-width digits made plain. */
function plainDigits(text) {
  return text.replace(/[０-９，．％]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0));
}

function isNamed(name, sentence) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_])(?<![A-Za-z0-9_][.\\-:])${escaped}(?![A-Za-z0-9_])(?![.\\-:][A-Za-z0-9_])`, 'i').test(sentence);
}

const namesOf = (...values) => values.map(lower).filter(name => name.length >= MIN_NAME);

function deviceNames(device) {
  const full = lower(device.name);
  const short = full.includes('.') && !/^[\d.]+$/.test(full) ? full.split('.')[0] : '';
  return namesOf(full, short, device.ip, device.mac);
}

const PORT_NAMES = { 53: 'dns', 80: 'http', 123: 'ntp', 443: 'https' };

/** Every figure in what the AI was given, with what it counts. */
function factsIn(context) {
  const facts = [];
  const add = (kind, value, rest = {}) => {
    if (Number.isFinite(value)) facts.push({ kind, value, period: 'current', ...rest });
  };
  for (const period of ['current', 'previous']) {
    const totals = context[period] || {};
    for (const kind of TOTALS) add(kind, totals[kind], { period });
    if (totals.warn > 0 && totals.danger > 0) add('threats', totals.warn + totals.danger, { period });
  }
  for (const { port, protocol, connections } of context.topServices || []) {
    add('port', connections, {
      port, protocol: protocol.toUpperCase(),
      names: [`${port}`, PORT_NAMES[port]].filter(Boolean),
    });
  }
  const threats = context.threats || [];
  for (const { ip, host, connections } of context.topDestinations || []) {
    add('destination', connections, { name: host || ip, ip, names: namesOf(host, ip) });
  }
  for (const threat of threats) {
    add('destination', threat.connections, { name: threat.host || threat.ip, ip: threat.ip, names: namesOf(threat.host, threat.ip) });
    for (const device of threat.devices || []) {
      add('deviceToDestination', device.connections, {
        name: device.name || device.ip || device.mac, device: { ip: device.ip, mac: device.mac },
        destination: threat.host || threat.ip, ip: threat.ip, names: deviceNames(device),
      });
    }
  }
  const inventory = context.deviceInventory || {};
  for (const device of inventory.devices || []) {
    if (device.activeInRange) {
      add('device', device.connections, {
        name: device.name || device.ip || device.mac, device: { ip: device.ip, mac: device.mac }, names: deviceNames(device),
      });
    }
  }
  add('knownDevices', inventory.totalKnown);
  if (threats.length) {
    for (const [kind, level] of [['listedDanger', 'danger'], ['listedWarn', 'warn']]) {
      const count = threats.filter(threat => threat.level === level).length;
      if (count) add(kind, count);
    }
  }
  const topology = context.networkTopology;
  if (topology) {
    add('nodes', topology.totalNodes);
    add('onlineDevices', topology.totalOnlineDevices);
    for (const node of topology.nodes || []) add('nodeDevices', node.connectedDevices, { name: node.name || node.mac, names: namesOf(node.name, node.mac) });
  }
  add('sources', context.collection?.enabledRouters);
  add('readySources', context.collection?.readyRouters);
  // One destination can be in both lists with the same figure.
  const seen = new Set();
  return facts.filter(fact => {
    const key = [fact.kind, fact.period, fact.port, fact.protocol, fact.name, fact.destination, fact.value].join('\n');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Each number in the text, with its unit and the sentence it stands in. */
function numbersIn(original) {
  const text = plainDigits(original);
  const found = [];
  for (const match of text.matchAll(NUMBER)) {
    if (found.length >= MAX_NUMBERS) break;
    const start = match.index;
    let end = start + match[0].length;
    const before = text.slice(Math.max(0, start - 24), start);
    let after = text.slice(end, end + 40);
    // Part of a name, an address, a date, a version or a range.
    if (/[A-Za-z0-9_.,/#]$/.test(before) && !/[A-Za-z]{2}[.,]$/.test(before)) continue;
    if (/[A-Za-z0-9_]-$/.test(before) || /(?:\d|(?:^|[^A-Za-z])[0-9a-f]{2}):$/i.test(before)) continue;
    if (/^[.:/]\d|^-[A-Za-z0-9]|^:[0-9a-f]{2}:/i.test(after) || TIME_AFTER.test(after)) continue;
    if (PORT_BEFORE.test(before) || PORT_AFTER.test(after)) continue;
    let value = Number(match[1].replaceAll(',', '') + (match[2] || ''));
    let decimals = match[2] ? match[2].length - 1 : 0;
    let scaled = false;
    const scale = SCALE.exec(after);
    if (scale) {
      const by = { 万: 1e4, 億: 1e8, k: 1e3, million: 1e6 }[scale[1].toLowerCase()];
      value *= by;
      scaled = by;
      end += scale[0].length;
      after = text.slice(end, end + 40);
    }
    let unit = 'bare';
    for (const [name, pattern] of UNITS) {
      const said = pattern.exec(after);
      if (!said) continue;
      unit = name;
      // "**48,210** 件": the number is marked, not the end of the bold.
      if (!said[0].includes('*')) end += said[0].length;
      break;
    }
    const rest = text.slice(end, end + 12);
    if (unit === 'bare' && /^[A-Za-z_]/.test(rest)) continue;
    // "1 / 2", "3.": a list number or a page, never a figure.
    if (unit === 'bare' && /(?:^|\n)\s*$/.test(before) && /^[.)、]/.test(rest)) continue;
    const from = Math.max(...['\n', '。', '. ', '! ', '? '].map(stop => {
      const at = text.lastIndexOf(stop, start - 1);
      return start === 0 || at < 0 ? 0 : at + stop.length;
    }));
    const ends = ['\n', '。', '. ', '! ', '? '].map(stop => text.indexOf(stop, end)).filter(at => at >= 0);
    // The unit of the last digit written: "約48,000" is good to a thousand.
    const digits = match[1].replaceAll(',', '');
    const zeros = decimals ? 0 : digits.length - digits.replace(/0+$/, '').length;
    found.push({
      start, end, unit, value, decimals,
      grain: (scaled || 1) * (decimals ? 10 ** -decimals : 10 ** (zeros === digits.length ? 0 : zeros)),
      approx: Boolean(scaled) || APPROX_BEFORE.test(before) || APPROX_AFTER.test(rest),
      grouped: match[1].includes(','),
      sentence: text.slice(from, ends.length ? Math.min(...ends) : text.length),
    });
  }
  return found;
}

/** Whether the number written stands for this value, rounding allowed for. */
function standsFor(number, actual, { rounded = false } = {}) {
  const off = Math.abs(number.value - actual);
  if (off < 1e-9) return true;
  if (number.approx) return off <= Math.min(Math.max(number.grain / 2, 0), Math.abs(number.value) * 0.1) + 1e-9;
  if (!rounded) return false;
  const step = 10 ** -number.decimals;
  return off <= step / 2 + 1e-9 || Math.abs(Math.trunc(actual / step + 1e-9) * step - number.value) < 1e-9;
}

const fits = (unit, kind) => unit === 'bare' || unit === 'count'
  || (unit === 'device' && DEVICE_KINDS.has(kind)) || (unit === 'destination' && DESTINATION_KINDS.has(kind));

const isAbout = (fact, sentence) => (fact.names
  ? fact.names.some(name => isNamed(name, sentence))
  : Boolean(WORDS[fact.kind]?.test(sentence)));

/** What the reader is told about one figure. */
function shown({ names: _names, ...fact }) {
  return fact;
}

function changesIn(context, sentence) {
  const all = TOTALS
    .map(of => ({ of, from: context.previous?.[of], to: context.current?.[of] }))
    .filter(({ from, to }) => Number.isFinite(from) && Number.isFinite(to));
  const named = all.filter(({ of }) => WORDS[of].test(sentence));
  return named.length ? named : all;
}

const rightWay = (sentence, change) => {
  const fell = FELL.test(sentence);
  const rose = ROSE.test(sentence);
  return fell === rose || (fell ? change <= 0 : change >= 0);
};

function checkShare(number, { context, facts }) {
  const { sentence } = number;
  const total = context.current?.connections;
  const candidates = [];
  if (CHANGE.test(sentence)) {
    for (const { of, from, to } of changesIn(context, sentence)) {
      if (from > 0) candidates.push({ kind: 'change', of, from, to, actual: ((to - from) / from) * 100 });
    }
  }
  if (total > 0) {
    for (const fact of facts) {
      const part = fact.period === 'current' && (fact.names || ['safe', 'warn', 'danger'].includes(fact.kind));
      if (part && !DEVICE_KINDS.has(fact.kind) && isAbout(fact, sentence)) {
        candidates.push({ kind: 'share', part: shown(fact), whole: total, actual: (fact.value / total) * 100 });
      }
    }
  }
  const right = candidates.find(({ kind, actual }) => (kind === 'change'
    ? standsFor(number, Math.abs(actual), { rounded: true }) && rightWay(sentence, actual)
    : standsFor(number, actual, { rounded: true })));
  if (right) return { status: 'calculated', calculated: right };
  if (OPINION.test(sentence) || number.value === 0 || number.value === 100) return null;
  return candidates.length === 1 ? { status: 'differs', calculated: candidates[0] } : { status: 'unknown' };
}

function checkTimes(number, { context }) {
  if (!CHANGE.test(number.sentence)) return null;
  const candidates = changesIn(context, number.sentence).filter(({ from }) => from > 0)
    .map(change => ({ kind: 'times', ...change, actual: change.to / change.from }));
  const right = candidates.find(({ actual }) => standsFor(number, actual, { rounded: true }));
  if (right) return { status: 'calculated', calculated: right };
  return candidates.length === 1 ? { status: 'differs', calculated: candidates[0] } : { status: 'unknown' };
}

function checkCount(number, { context, facts }) {
  const { sentence, unit, value } = number;
  // A rough number is near many figures: it stands for one of a device or a
  // destination only where the sentence names it.
  const same = facts.filter(fact => fits(unit, fact.kind) && standsFor(number, fact.value)
    && (fact.value === value || !fact.names || isAbout(fact, sentence)));
  const about = same.filter(fact => isAbout(fact, sentence));
  if (value < SMALL || (unit === 'bare' && !number.grouped && value < 1000)) {
    return about.length ? { status: 'match', facts: about } : null;
  }
  if (same.length) {
    // A device's figure under another device's name is a figure misplaced.
    if (!about.length && same.every(fact => fact.names)) {
      const kinds = new Set(same.map(fact => fact.kind));
      const meant = facts.find(fact => kinds.has(fact.kind) && isAbout(fact, sentence));
      if (meant) return { status: 'differs', facts: same, recorded: shown(meant) };
    }
    const named = about.filter(fact => fact.names);
    return { status: 'match', facts: named.length ? named : about.length ? about : same };
  }
  if (CHANGE.test(sentence)) {
    const change = changesIn(context, sentence)
      .find(({ from, to }) => from !== to && standsFor(number, Math.abs(to - from)) && rightWay(sentence, to - from));
    if (change) return { status: 'calculated', calculated: { kind: 'difference', ...change, actual: change.to - change.from } };
  }
  const total = context.current?.connections;
  const hours = context.range?.durationMs / HOUR_MS;
  if (PER.test(sentence) && total > 0 && hours > 0) {
    for (const [per, length] of [['hour', 1], ['day', 24]]) {
      const actual = total / (hours / length);
      if (hours > length && standsFor(number, actual, { rounded: true })) {
        return { status: 'calculated', calculated: { kind: 'average', per, whole: total, actual } };
      }
    }
  }
  // Unlabelled and looking like a port or a year: nothing to hold it to.
  if (unit === 'bare' && !number.grouped && !number.approx
    && (/ポート|port|tcp|udp|https?/i.test(sentence) || (value >= 1900 && value <= 2100))) return null;
  return { status: 'unknown' };
}

function checkNumber(number, records) {
  if (number.unit === 'bytes') return { status: 'notGiven' };
  if (number.unit === 'percent') return checkShare(number, records);
  if (number.unit === 'times') return checkTimes(number, records);
  return checkCount(number, records);
}

const BORNE_OUT = new Set(['match', 'calculated']);

/**
 * @param {{ text: string, reason?: string }} answer  as it is shown
 * @param {string} question
 * @param {string[]} earlier  what the AI was given beside the figures: the
 *                            conversation so far and the analysis before it
 * @param {object} context    the figures the AI was given (ai-context.js)
 * @returns {object|null} null when the answer has no number to compare.
 *   `start` and `end` are positions in `text` or `reason`, as `where` says.
 */
function checkNumbers({ text, reason = '', question = '', earlier = [], context, countedAt = Date.now() }) {
  const records = { context, facts: factsIn(context) };
  const valuesIn = value => new Set(numbersIn(String(value || '')).map(number => `${number.unit}:${number.value}`));
  const asked = valuesIn(question);
  const before = new Set(earlier.flatMap(value => [...valuesIn(value)]));
  const items = [];
  for (const [where, body] of [['reason', reason], ['text', text]]) {
    for (const number of numbersIn(String(body || ''))) {
      const found = checkNumber(number, records);
      if (!found) continue;
      const key = `${number.unit}:${number.value}`;
      if (!BORNE_OUT.has(found.status)) {
        // Repeating the question, or advice about a limit, claims nothing.
        if (asked.has(key) || (number.approx && CONDITION.test(number.sentence))
          || (number.unit === 'bytes' && CONDITION.test(number.sentence))) continue;
        if (found.status === 'unknown' && before.has(key)) found.status = 'earlier';
      }
      items.push({
        where, start: number.start, end: number.end,
        said: body.slice(number.start, number.end).replaceAll('*', '').trim(),
        ...found,
        ...(found.facts ? { facts: found.facts.slice(0, MAX_FACTS_PER_ITEM).map(shown) } : {}),
      });
    }
  }
  if (!items.length) return null;
  // Past the limit, what does not agree is what must not be left out.
  const kept = items.length <= MAX_ITEMS ? items : new Set([
    ...items.filter(item => !BORNE_OUT.has(item.status)), ...items.filter(item => BORNE_OUT.has(item.status)),
  ].slice(0, MAX_ITEMS));
  return {
    countedAt,
    range: { from: context.range.from, to: context.range.to },
    previousRange: { from: context.previousRange.from, to: context.previousRange.to },
    total: items.length,
    open: items.filter(item => !BORNE_OUT.has(item.status)).length,
    items: Array.isArray(kept) ? kept : items.filter(item => kept.has(item)),
  };
}

module.exports = { MAX_ITEMS, checkNumbers };
