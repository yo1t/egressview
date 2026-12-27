'use strict';

// Whether an AI answer reads the traffic as ordinary or as worth a look, shown
// above the answer (P3-216 D1). The same rules as the Agents' AgentAIVerdict.
//
// The level and the reason are the model's. The counts are this Hub's own:
// "nothing stands out" is not shown beside a record that says otherwise.
// Attempts on decoy ports and candidates answered "investigate" are compared
// here only; they are not in what the AI is sent.

const LEVELS = ['normal', 'check', 'unclear'];
const MAX_EVIDENCE = 4;
const MAX_REASON = 600;
const MIN_NAME = 3;

const INSTRUCTION = 'Begin with a line of its own, before everything else: `[verdict:normal]`, `[verdict:check]` or `[verdict:unclear]`, then on the same line one short sentence in the reply language that says why. Always write this line, for every question; it does not count toward the length or the number of parts. Judge the traffic the question is about from all the facts. When the question is about one device or destination, judge only what the facts say about that one: an entry about another is no reason for `check`. `check`: something deserves the user\'s look, such as a `danger` entry in `threats`. A `warn` entry alone is an everyday service that once hosted something harmful, and is not enough. `normal`: nothing in the facts stands out. `unclear`: the facts cannot tell, for example because `collection.health` is `partial` or `error`, or there were no connections. `normal` never means that the network is safe, so do not write that it is.';

const MARK = /(?:^\s*[-*•・]\s+)?[ \t]*[*_`]*[[［【(（]\s*verdict\s*[:：=]?\s*`?([A-Za-z]+)`?\s*[\]］】)）][*_`]*[ \t]*[:：\-–—]*[ \t]*/i;
const LIST_OR_HEADING = /^([-*•・]|#{1,6}|\d+[.)])\s/;

/** The answer without the verdict line, and what that line said. */
function takeVerdict(answer) {
  let level = 'missing';
  let reason = '';
  let reasonIsNext = false;
  const kept = [];
  for (const line of String(answer ?? '').split(/\r?\n/)) {
    const found = MARK.exec(line);
    if (!found) {
      const text = line.trim();
      // Many models write the reason on the line below the mark.
      if (reasonIsNext && text) {
        reasonIsNext = false;
        if (!LIST_OR_HEADING.test(text)) {
          reason = text;
          continue;
        }
      }
      kept.push(line);
      continue;
    }
    const rest = line.replace(MARK, '').trim();
    const said = found[1].toLowerCase();
    if (level !== 'missing' || !LEVELS.includes(said)) {
      if (rest) kept.push(rest);
      continue;
    }
    level = said;
    reason = rest;
    reasonIsNext = !rest;
  }
  return { text: kept.join('\n').trim(), level, reason: reason.slice(0, MAX_REASON) };
}

const lower = value => String(value || '').trim().toLowerCase();
const isUnder = (name, parent) => name === parent || name.endsWith(`.${parent}`);

/** As a word of its own: "nas" is not named by "nasa", nor .4 by .40. */
function names(name, text) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_])(?<![A-Za-z0-9_][.\\-:])${escaped}(?![A-Za-z0-9_])(?![.\\-:][A-Za-z0-9_])`, 'i').test(text);
}

// Names of devices and programs that are also words of a question.
const EVERYDAY = new Set(['date', 'find', 'host', 'hub', 'last', 'less', 'mac', 'more', 'network', 'open', 'router',
  'system', 'test', 'time', 'top', 'unknown', 'which', 'who', 'windows']);

/** The ways a person may write one device. */
function deviceNames(device) {
  const full = lower(device.name);
  const short = full.includes('.') && !/^[\d.]+$/.test(full) ? full.split('.')[0] : '';
  return [full, short, lower(device.ip), lower(device.ipv6), lower(device.mac)]
    .filter(name => name.length >= MIN_NAME && !EVERYDAY.has(name));
}

/**
 * What the question names. One that names nothing known is about the whole
 * network.
 */
function questionSubject(question, { context, threats, decoys, candidates, agents }) {
  const text = String(question || '');
  const devices = new Set();
  const known = [
    ...(context.deviceInventory?.devices || []),
    ...threats.flatMap(threat => threat.devices),
    ...agents.map(agent => ({ name: agent.hostName })),
    ...decoys.map(decoy => ({ ip: decoy.sourceAddress })),
  ];
  for (const device of known) {
    const all = deviceNames(device);
    if (all.some(name => names(name, text))) all.forEach(name => devices.add(name));
  }
  const hosts = new Set((text.match(/(?:[A-Za-z0-9_-]+\.)+[A-Za-z0-9-]+/g) || []).map(lower));
  const destinations = new Set();
  for (const value of [
    ...threats.flatMap(threat => [threat.host, threat.ip]),
    ...(context.topDestinations || []).flatMap(row => [row.host, row.ip]),
    ...candidates.map(candidate => candidate.destination),
  ].map(lower).filter(Boolean)) {
    for (const host of hosts) if (isUnder(value, host)) destinations.add(host);
    if (value.includes(':') && names(value, text)) destinations.add(value);
  }
  const applications = new Set(candidates.map(candidate => lower(candidate.application))
    .filter(name => name.length >= MIN_NAME && !EVERYDAY.has(name) && names(name, text)));
  return {
    isWhole: !devices.size && !destinations.size && !applications.size,
    device: device => deviceNames(device).some(name => devices.has(name)),
    destination: value => Boolean(value) && [...destinations].some(host => isUnder(lower(value), host)),
    application: value => Boolean(value) && applications.has(lower(value)),
  };
}

function deviceOf(row) {
  return { name: row.name || null, ip: row.ip || null, mac: row.mac || null };
}

function threatEvidence(threat) {
  return {
    kind: threat.level === 'danger' ? 'listed' : 'listedLow',
    ip: threat.ip,
    host: threat.host,
    connections: threat.connections,
    devices: threat.devices.slice(0, MAX_EVIDENCE).map(deviceOf),
  };
}

/**
 * The records behind the view, each of which the log can show. Only what this
 * Hub holds: a name the model made up matches nothing here.
 */
function evidenceFor({ text, context, threats, decoys, candidates }) {
  const rows = [
    ...threats.filter(threat => threat.level === 'danger').map(threatEvidence),
    ...decoys.map(decoy => ({
      kind: 'decoy',
      ...decoy,
      sourceName: context.deviceInventory?.devices?.find(device => device.ip === decoy.sourceAddress)?.name || null,
    })),
    ...candidates.map(candidate => ({ kind: 'candidate', ...candidate })),
  ];
  if (rows.length < MAX_EVIDENCE) {
    const mentioned = value => Boolean(value) && String(value).length >= MIN_NAME && names(String(value), text);
    const have = new Set(rows.flatMap(row => [row.ip, row.host]).filter(Boolean));
    for (const threat of threats) {
      if (threat.level !== 'danger' && (mentioned(threat.ip) || mentioned(threat.host))) {
        rows.push(threatEvidence(threat));
        have.add(threat.ip);
      }
    }
    for (const row of context.topDestinations || []) {
      if (!have.has(row.ip) && (mentioned(row.ip) || mentioned(row.host))) {
        rows.push({ kind: 'destination', ip: row.ip, host: row.host, connections: row.connections });
      }
    }
    const shown = new Set(rows.flatMap(row => (row.devices || []).map(device => device.ip)));
    for (const device of context.deviceInventory?.devices || []) {
      if (device.activeInRange && !shown.has(device.ip) && deviceNames(device).some(name => names(name, text))) {
        rows.push({ kind: 'device', devices: [deviceOf(device)], connections: device.connections });
      }
    }
  }
  return rows.slice(0, MAX_EVIDENCE);
}

/** Why this Hub cannot call the period ordinary, or null. */
function gapIn(context) {
  const { health, readyRouters, enabledRouters } = context.collection || {};
  if (health === 'partial' || health === 'error') {
    return { kind: 'collection', missing: enabledRouters - readyRouters, total: enabledRouters };
  }
  return Number(context.current?.connections) > 0 ? null : { kind: 'noTraffic' };
}

/**
 * @param {object} said      what takeVerdict returned
 * @param {object} records   this Hub's own: threats (every one ranked), decoys,
 *                           candidates (answered "investigate"), agents
 */
function judgeAnswer({ said, question = '', context, records, threatsChecked }) {
  const { threats = [], decoys = [], candidates = [], agents = [] } = records;
  const danger = threats.filter(threat => threat.level === 'danger');
  const subject = questionSubject(question, { context, threats, decoys, candidates, agents });
  const about = {
    threats: subject.isWhole ? threats : threats.filter(threat => subject.destination(threat.host)
      || subject.destination(threat.ip) || threat.devices.some(subject.device)),
    decoys: subject.isWhole ? decoys : decoys.filter(decoy => subject.device({ ip: decoy.sourceAddress })
      || subject.device({ name: decoy.hostName })),
    candidates: subject.isWhole ? candidates : candidates.filter(candidate => subject.application(candidate.application)
      || subject.destination(candidate.destination) || subject.device({ name: candidate.hostName })),
  };
  const listed = about.threats.filter(threat => threat.level === 'danger').length;
  const counts = { listed, decoys: about.decoys.length, investigating: about.candidates.length };
  const rest = {
    listed: danger.length - listed,
    decoys: decoys.length - counts.decoys,
    investigating: candidates.length - counts.investigating,
  };
  const recordsNeedCheck = counts.listed + counts.decoys + counts.investigating > 0;
  const overruled = said.level !== 'check' && recordsNeedCheck;
  const gap = !overruled && said.level === 'normal' ? gapIn(context) : null;
  return {
    level: overruled ? 'check' : gap ? 'unclear' : said.level,
    from: overruled || gap ? 'hub' : 'ai',
    // "Nothing unusual" would read wrongly under "something to check".
    reason: overruled || gap ? '' : said.reason,
    counts,
    elsewhere: rest.listed + rest.decoys + rest.investigating > 0 ? rest : null,
    gap,
    threatsChecked,
    evidence: evidenceFor({
      text: `${question}\n${said.reason}\n${said.text}`,
      context, threats: about.threats, decoys: about.decoys, candidates: about.candidates,
    }),
  };
}

module.exports = { INSTRUCTION, MAX_EVIDENCE, takeVerdict, judgeAnswer };
