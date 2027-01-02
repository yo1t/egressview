'use strict';
const logger = require('./logger');

const https = require('https');
const vulnMessages = require('./vuln-messages');
const { SERVICE_NAMES } = require('./relay-service-detector');
const { threatTagIn, canonicalThreatTag } = require('./threat-tag');
const { subjectOfEntry, newsKey } = require('./notification-mutes');

let _enabled = false;
let _token = '';
let _userId = '';
let _displayName = '';
let _cooldownMs = 60 * 60 * 1000; // 1 hour default
let _language = 'ja';

// Per-detection delivery switches. These cover the two detections this module
// raises directly; the AI event rules are separate and live in
// ai-notification-service.js. Note that its `threat.enabled` gates AI analysis,
// not the plain threat DM below, so the two must not be conflated.
//
// Slack and history are independent on purpose: a new device appearing on the
// network is worth recording even when the operator does not want a DM for it.
// Defaults are true so that an upgrade never silently drops a notification the
// operator was already receiving.
const DETECTION_KINDS = ['threat', 'newDevice', 'lanScan', 'agentSilent', 'kevMatch', 'routerFirmware', 'outboundChange', 'relayService', 'routerExposure', 'decoyPort', 'cloudMetadata', 'hubSignIn', 'routerLogin'];
const _detection = {
  threat:    { slack: true, history: true },
  newDevice: { slack: true, history: true },
  // A program on an Agent's computer looking around the LAN (P3-191).
  lanScan:   { slack: true, history: true },
  // An Agent quiet while a router still sees its computer (P3-103).
  agentSilent: { slack: true, history: true },
  // A new KEV entry from the maker of a device on this network (P3-202).
  kevMatch: { slack: true, history: true },
  // The router's firmware is covered by a published advisory (P3-201).
  routerFirmware: { slack: true, history: true },
  // A normally quiet device reaching somewhere it never has (P3-203).
  outboundChange: { slack: true, history: true },
  // A tunnel or callback service (P3-206). `ignored` names the services the
  // operator uses on purpose.
  relayService: { slack: true, history: true, ignored: [] },
  // A router setting opened a way in from outside (P3-207).
  routerExposure: { slack: true, history: true },
  // A LAN device tried a port nobody should need (P3-208). Recorded, and not
  // sent to Slack until asked: how often ordinary devices do this is not known.
  decoyPort: { slack: false, history: true },
  // A device asked a cloud metadata address for credentials (cloud-metadata.js).
  cloudMetadata: { slack: true, history: true },
  // A sign-in to this Hub that may not be the operator's (sign-in-watch.js).
  // `newPlace`: also when nothing else is odd but the place is new.
  hubSignIn: { slack: true, history: true, newPlace: true },
  // Nothing can be read from the ASUS router (asus-login-watch.js).
  routerLogin: { slack: true, history: true },
};

function configureDetection(input = {}) {
  for (const kind of DETECTION_KINDS) {
    const next = input?.[kind];
    if (!next || typeof next !== 'object') continue;
    if (typeof next.slack === 'boolean') _detection[kind].slack = next.slack;
    if (typeof next.history === 'boolean') _detection[kind].history = next.history;
  }
  if (typeof input?.hubSignIn?.newPlace === 'boolean') _detection.hubSignIn.newPlace = input.hubSignIn.newPlace;
  // Names this version does not know (a newer config file) are dropped.
  if (Array.isArray(input?.relayService?.ignored)) {
    _detection.relayService.ignored = SERVICE_NAMES.filter(name => input.relayService.ignored.includes(name));
  }
}

function getDetectionConfig() {
  return {
    threat:    { ..._detection.threat },
    newDevice: { ..._detection.newDevice },
    lanScan:   { ..._detection.lanScan },
    agentSilent: { ..._detection.agentSilent },
    kevMatch: { ..._detection.kevMatch },
    routerFirmware: { ..._detection.routerFirmware },
    outboundChange: { ..._detection.outboundChange },
    relayService: { ..._detection.relayService, ignored: [..._detection.relayService.ignored] },
    routerExposure: { ..._detection.routerExposure },
    decoyPort: { ..._detection.decoyPort },
    cloudMetadata: { ..._detection.cloudMetadata },
    hubSignIn: { ..._detection.hubSignIn },
    routerLogin: { ..._detection.routerLogin },
  };
}

// cooldown tracking: 'src|dst' → lastNotifiedAt (ms)
const _cooldown = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [key, last] of _cooldown) {
    if (now - last >= _cooldownMs) _cooldown.delete(key);
  }
}, 60 * 60_000).unref();

// A low-confidence match is a shared hosting service (github.com,
// drive.google.com, ...) where one malicious file is listed and the path
// cannot be seen. Every new connection to that service matched, and GitHub
// rotates its addresses, so on 2026-10-17..24 this Mac and the Hub host made
// 56 detection-log rows that were all the same github.com listing. Such a
// match is now logged and sent to Slack once a day per source and listing;
// high-confidence matches are unchanged, and the connection views still show
// every match.
const LOW_CONFIDENCE_REPEAT_MS = 24 * 60 * 60 * 1000;
const _lowConfidenceSeen = new Map();
let _threatHistoryLoader = null;
let _lowConfidenceRestored = false;

function lowConfidenceKey({ src, source, tag }) {
  // Rows logged before the note was English are the same listing.
  return `${src || ''}|${source || ''}|${canonicalThreatTag(tag) || ''}`;
}

/**
 * `load(since)` returns the detection log's threat rows since `since` (or null
 * while no database is open), so the daily limit survives a restart.
 */
function setThreatHistoryLoader(load) {
  _threatHistoryLoader = load;
  _lowConfidenceRestored = false;
}

function _restoreLowConfidence(now) {
  if (_lowConfidenceRestored || !_threatHistoryLoader) return;
  let rows;
  try {
    rows = _threatHistoryLoader(now - LOW_CONFIDENCE_REPEAT_MS);
  } catch (error) {
    _lowConfidenceRestored = true;
    logger.warn('[notifier] could not restore the low-confidence daily limit:', error.message);
    return;
  }
  if (rows == null) return;
  _lowConfidenceRestored = true;
  for (const row of rows) {
    if (row.threatConfidence !== 'low' || row.slackSent === 2) continue;
    const key = lowConfidenceKey({ src: row.src, source: row.threatSource, tag: row.threatTag });
    if (!(_lowConfidenceSeen.get(key) >= row.detectedAt)) _lowConfidenceSeen.set(key, row.detectedAt);
  }
}

/** Whether a low-confidence match was already reported in the last day. */
function _lowConfidenceRepeat(entry, muted, now = Date.now()) {
  _restoreLowConfidence(now);
  for (const [key, at] of _lowConfidenceSeen) {
    if (now - at >= LOW_CONFIDENCE_REPEAT_MS) _lowConfidenceSeen.delete(key);
  }
  // Its own key while muted: a listing covers more than one destination, and
  // what was held back for one must not count as having told of the others.
  const key = lowConfidenceKey({ src: entry.src, source: entry.threat.source, tag: entry.threat.tag }) + (muted ? '|muted' : '');
  if (_lowConfidenceSeen.has(key)) return true;
  _lowConfidenceSeen.set(key, now);
  return false;
}

// Slack messages the person asked not to get for a while (notification-mutes.js).
let _mutes = null;
function setMutes(mutes) { _mutes = mutes; }

// What this module announced, told apart by program: the limits above speak
// once per listing or destination, whichever program connected. While one of
// those is muted, the rest are limited one by one instead, so that muting one
// program does not also silence the next.
const _announced = new Map();

function _announcedWithin(subject, windowMs, now = Date.now()) {
  const at = _announced.get(newsKey(subject));
  return at != null && now - at < windowMs;
}

function _rememberAnnounced(subject, now = Date.now()) {
  for (const [key, at] of _announced) {
    if (now - at >= LOW_CONFIDENCE_REPEAT_MS) _announced.delete(key);
  }
  _announced.set(newsKey(subject), now);
}

// injectable for tests
let _httpPost = _defaultHttpPost;

// optional callback to persist every detection/notification event
let _logCallback = null;
function setLogCallback(fn) { _logCallback = fn; }

function _defaultHttpPost(body, token) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = https.request({
      hostname: 'slack.com',
      path: '/api/chat.postMessage',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Authorization': `Bearer ${token}`,
        'Content-Length': Buffer.byteLength(payload),
      },
    }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch { resolve({ ok: false, error: 'invalid_json' }); }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function configure({ enabled, token, userId, displayName, cooldownMinutes, language } = {}) {
  if (typeof enabled === 'boolean') _enabled = enabled;
  if (typeof token === 'string') _token = token;
  if (typeof userId === 'string') _userId = userId;
  if (typeof displayName === 'string') _displayName = displayName;
  if (typeof cooldownMinutes === 'number' && cooldownMinutes > 0 && cooldownMinutes <= 1440) {
    _cooldownMs = cooldownMinutes * 60 * 1000;
  }
  if (language === 'ja' || language === 'en') _language = language;
}

function getConfig() {
  return {
    enabled: _enabled,
    userId: _userId,
    displayName: _displayName,
    cooldownMinutes: Math.round(_cooldownMs / 60000),
    tokenSet: _token.length > 0,
  };
}

const _MSG = {
  ja: {
    title:   (tag)  => `🚨 *脅威検出* — ${tag}`,
    feed:    (feed) => `*フィード:* ${feed}`,
    src:     (name, ip, vendor) => `*送信元:* ${name} (${ip})${vendor ? ' / ' + vendor : ''}`,
    dst:     (dst, dport, proto) => `*宛先:* ${dst}  port ${dport}/${proto}`,
    geo:     (geo)  => `*場所/組織:* ${geo}`,
    time:    (ts)   => `*検出時刻:* ${new Date(ts).toLocaleString('ja-JP')}`,
  },
  en: {
    title:   (tag)  => `🚨 *Threat Detected* — ${tag}`,
    feed:    (feed) => `*Feed:* ${feed}`,
    src:     (name, ip, vendor) => `*Source:* ${name} (${ip})${vendor ? ' / ' + vendor : ''}`,
    dst:     (dst, dport, proto) => `*Destination:* ${dst}  port ${dport}/${proto}`,
    geo:     (geo)  => `*Location/Org:* ${geo}`,
    time:    (ts)   => `*Detected at:* ${new Date(ts).toLocaleString('en-US')}`,
  },
};

function _buildMessage(entry, lang) {
  const language = _MSG[lang || _language] ? lang || _language : 'ja';
  const L = _MSG[language];
  const src = entry.srcMdnsName || entry.srcDnsName || entry.src;
  const dst = entry.dstHost !== entry.dst ? `${entry.dstHost} (${entry.dst})` : entry.dst;
  const geo = [entry.city, entry.country, entry.org].filter(Boolean).join(' / ');
  const tag = threatTagIn(language, entry.threat?.tag) || '';
  const feed = entry.threat?.source || '';

  return [
    L.title(tag),
    L.feed(feed),
    L.src(src, entry.src, entry.srcVendor),
    L.dst(dst, entry.dport, entry.proto),
    geo ? L.geo(geo) : null,
    L.time(entry.lastSeen),
  ].filter(Boolean).join('\n');
}

async function notify(entry) {
  if (!entry.threat) return false;

  const subject = _mutes ? subjectOfEntry('threat', entry) : null;
  const muted = !!subject && _mutes.isMuted(subject, entry);
  const besideMute = !!subject && _mutes.isNewsBesideMute(subject, entry);

  if (entry.threat.confidence === 'low') {
    const repeat = _lowConfidenceRepeat(entry, muted);
    if (besideMute ? _announcedWithin(subject, LOW_CONFIDENCE_REPEAT_MS) : repeat) {
      // No row and no Slack, but the AI threat rules still observe it.
      if (_logCallback) _logCallback(entry, 'threat', false, { record: false, muted });
      return false;
    }
  }

  let slackSent = false;
  let held = false;
  // A repeat must not renew the limit, or steady traffic would never be news again.
  let announced = entry.threat.confidence === 'low' && !muted;

  if (_enabled && _token && _userId && _detection.threat.slack) {
    // Its own key while muted, so that what is held back does not use up the
    // hour of another program that reaches the same address.
    const key = `${entry.src}|${entry.dst}${muted ? '|muted' : ''}`;
    const last = _cooldown.get(key);
    const recent = besideMute
      ? _announcedWithin(subject, _cooldownMs)
      : last && Date.now() - last < _cooldownMs;
    if (!recent && muted) {
      _cooldown.set(key, Date.now());
      held = true;
      _mutes.countHeld(subject, entry);
    } else if (!recent) {
      announced = true;
      _cooldown.set(key, Date.now());
      try {
        const result = await _httpPost({
          channel: _userId,
          text: _buildMessage(entry),
        }, _token);
        if (!result.ok) logger.error('[notifier] Slack error:', result.error);
        else slackSent = true;
      } catch (err) {
        logger.error('[notifier] Slack post failed:', err.message);
      }
    }
  }

  // Always call back: the consumer also feeds the AI threat rules from this
  // hook, and those must keep observing detections even when the operator has
  // silenced the history entry. `record` says whether to store the row.
  if (subject && announced) _rememberAnnounced(subject);
  if (_logCallback) _logCallback(entry, 'threat', slackSent, { record: _detection.threat.history, muted, held });
  return slackSent;
}

const _TEST_MSG = {
  ja: '✅ EgressView — Slack通知の設定が完了しました。脅威検出時にこのDMに通知が届きます。',
  en: '✅ EgressView — Slack notifications configured. You will receive a DM here when a threat is detected.',
};

const _NEW_DEVICE_MSG = {
  ja: {
    title:  (name, _ip) => `🆕 *新規デバイス検出* — ${name}`,
    ip:     (ip)       => `*IPアドレス:* ${ip}`,
    vendor: (v)        => `*ベンダー:* ${v}`,
    mac:    (m)        => `*MAC:* ${m}`,
    time:   (ts)       => `*検出時刻:* ${new Date(ts).toLocaleString('ja-JP')}`,
  },
  en: {
    title:  (name, _ip) => `🆕 *New Device Detected* — ${name}`,
    ip:     (ip)       => `*IP Address:* ${ip}`,
    vendor: (v)        => `*Vendor:* ${v}`,
    mac:    (m)        => `*MAC:* ${m}`,
    time:   (ts)       => `*Detected at:* ${new Date(ts).toLocaleString('en-US')}`,
  },
};

const _AI_NOTIFICATION_TITLE = {
  ja: {
    scheduled: '📅 *定期AIレポート*',
    threat: '🚨 *脅威変化のAI分析*',
    manual: '✦ *AIイベント分析*',
    test: '✅ *AIイベント通知テスト*',
  },
  en: {
    scheduled: '📅 *Scheduled AI report*',
    threat: '🚨 *AI threat-change analysis*',
    manual: '✦ *AI event analysis*',
    test: '✅ *AI event notification test*',
  },
};

async function sendAiNotification({ triggerType, text, generatedAt, language } = {}) {
  if (!_enabled || !_token || !_userId) return false;
  const lang = language === 'en' ? 'en' : 'ja';
  const title = _AI_NOTIFICATION_TITLE[lang][triggerType] || _AI_NOTIFICATION_TITLE[lang].manual;
  const time = new Date(generatedAt || Date.now()).toLocaleString(lang === 'en' ? 'en-US' : 'ja-JP');
  try {
    const result = await _httpPost({
      channel: _userId,
      text: `${title}\n${String(text || '').slice(0, 3500)}\n_${time}_`,
    }, _token);
    if (!result.ok) {
      logger.error('[notifier] AI notification Slack error:', result.error);
      return false;
    }
    return true;
  } catch (err) {
    logger.error('[notifier] AI notification Slack post failed:', err.message);
    return false;
  }
}

async function notifyNewDevice(entry) {
  let slackSent = false;

  if (_enabled && _token && _userId && _detection.newDevice.slack) {
    const L = _NEW_DEVICE_MSG[_language] || _NEW_DEVICE_MSG.ja;
    const name = entry.srcMdnsName || entry.srcDnsName || entry.src;
    const lines = [
      L.title(name, entry.src),
      L.ip(entry.src),
      entry.srcVendor ? L.vendor(entry.srcVendor) : null,
      entry.srcMac    ? L.mac(entry.srcMac)        : null,
      L.time(entry.lastSeen),
    ].filter(Boolean).join('\n');
    try {
      const result = await _httpPost({ channel: _userId, text: lines }, _token);
      if (!result.ok) logger.error('[notifier] new-device Slack error:', result.error);
      else slackSent = true;
    } catch (err) {
      logger.error('[notifier] notifyNewDevice failed:', err.message);
    }
  }

  if (_logCallback) {
    _logCallback(entry, 'new_device', slackSent, { record: _detection.newDevice.history });
  }
  return slackSent;
}

const _LAN_SCAN_MSG = {
  ja: {
    title:   host => `🔎 *LAN内の探索を検出* — ${host}`,
    program: name => `*プログラム:* ${name}`,
    sweep:   (n, min, sample) => `*内容:* ${min}分間にLAN内の${n}個のアドレスへ接続しました（例: ${sample}）`,
    probe:   (target, n, min, sample) => `*内容:* ${min}分間に${target}の${n}個のポートへ接続しました（例: ${sample}）`,
    fanout:  (n, min, ports, sample) => `*内容:* ${min}分間に、LAN内の${n}個のアドレスの管理用ポート（${ports}）へ接続しました（例: ${sample}）`,
    fanoutAdvice: '*確認すること:* SSH・ファイル共有・リモートデスクトップなどで、自分で続けて接続したか、管理用のツールを動かしたか。心当たりが無ければ、このコンピューターをネットワークから外して調べてください。「侵入された」と決まったわけではありません。',
    advice:  '*確認すること:* ブラウザの拡張機能や、最近入れたプログラムに心当たりが無いかを確認してください。',
    probedTitle: (source, host) => `🔎 *LAN内からの探索を検出* — ${source} → ${host}`,
    probed:  (source, host, n, proto, min, sample) => `*内容:* ${source}が${min}分間に、${host}の${proto.toUpperCase()}の${n}個のポートへ接続を試みました（例: ${sample}）`,
    probedAdvice: '*確認すること:* 送り元の機器（スマホなど）に、心当たりの無いアプリや設定が無いかを確認してください。',
    time:    ts => `*検出時刻:* ${new Date(ts).toLocaleString('ja-JP')}`,
  },
  en: {
    title:   host => `🔎 *LAN scanning detected* — ${host}`,
    program: name => `*Program:* ${name}`,
    sweep:   (n, min, sample) => `*What happened:* connected to ${n} LAN addresses in ${min} minutes (e.g. ${sample})`,
    probe:   (target, n, min, sample) => `*What happened:* connected to ${n} ports on ${target} in ${min} minutes (e.g. ${sample})`,
    fanout:  (n, min, ports, sample) => `*What happened:* connected to administration ports (${ports}) on ${n} LAN addresses in ${min} minutes (e.g. ${sample})`,
    fanoutAdvice: '*What to check:* whether you connected to these yourself over SSH, file sharing or Remote Desktop, or ran an admin tool. If nothing explains it, take this computer off the network and look into it. This does not mean it has been compromised.',
    advice:  '*What to check:* browser extensions, and any program installed recently.',
    probedTitle: (source, host) => `🔎 *Probing from the LAN detected* — ${source} → ${host}`,
    probed:  (source, host, n, proto, min, sample) => `*What happened:* ${source} tried ${n} ${proto.toUpperCase()} ports on ${host} in ${min} minutes (e.g. ${sample})`,
    probedAdvice: '*What to check:* the sending device (a phone, say) for apps or settings you do not recognise.',
    time:    ts => `*Detected at:* ${new Date(ts).toLocaleString('en-US')}`,
  },
};

function lanScanSummary(finding) {
  return JSON.stringify({
    kind: finding.kind,
    // Read back at startup to carry the hourly limit across a restart.
    agentId: finding.agentId || null,
    protocol: finding.networkProtocol || null,
    host: finding.hostName || null,
    addresses: finding.addresses,
    ports: finding.ports,
    target: finding.target || null,
    windowMs: finding.windowMs,
    sample: finding.sample || [],
    ...(finding.adminPorts ? { adminPorts: finding.adminPorts } : {}),
  });
}

/**
 * A program on an Agent's computer probing the LAN (lan-scan-detector.js).
 * The history row keeps the computer as the source and the details as a small
 * JSON summary in threatTag, which the notification log renders per language.
 */
async function notifyLanScan(finding) {
  let slackSent = false;
  const probed = finding.kind === 'probed';
  // The sender is the source when a device probed the computer, and the probed
  // computer the destination, so the history row names the device to look at.
  const entry = {
    src: probed ? finding.sourceAddress : (finding.localAddress || null),
    srcDnsName: probed ? null : (finding.hostName || null),
    dst: probed || finding.kind === 'port-probe' ? finding.target : null,
    dstHost: probed ? (finding.hostName || null) : null,
    proto: probed ? (finding.networkProtocol || null) : null,
    threat: { source: finding.processName || null, tag: lanScanSummary(finding), confidence: null },
  };
  const held = _heldBack('lanScan', 'lan_scan', entry);
  const minutes = Math.max(1, Math.round((finding.windowMs || 120000) / 60000));
  const detectedAt = (finding.windowStart || Date.now()) + (finding.windowMs || 0);
  if (!held && _slackOn('lanScan')) {
    const L = _LAN_SCAN_MSG[_language] || _LAN_SCAN_MSG.ja;
    const sample = (finding.sample || []).join(', ');
    const host = finding.hostName || finding.localAddress || '?';
    const lines = (finding.kind === 'probed' ? [
      L.probedTitle(finding.sourceAddress, host),
      L.probed(finding.sourceAddress, host, finding.ports, finding.networkProtocol || 'tcp', minutes, sample),
      L.probedAdvice,
      L.time(detectedAt),
    ] : [
      L.title(host),
      L.program(finding.processName || '?'),
      finding.kind === 'port-probe'
        ? L.probe(finding.target, finding.ports, minutes, sample)
        : finding.kind === 'admin-fanout'
          ? L.fanout(finding.addresses, minutes, (finding.adminPorts || []).join(', '), sample)
          : L.sweep(finding.addresses, minutes, sample),
      finding.kind === 'admin-fanout' ? L.fanoutAdvice : L.advice,
      L.time(detectedAt),
    ]).join('\n');
    try {
      const result = await _httpPost({ channel: _userId, text: lines }, _token);
      if (!result.ok) logger.error('[notifier] lan-scan Slack error:', result.error);
      else slackSent = true;
    } catch (err) {
      logger.error('[notifier] notifyLanScan failed:', err.message);
    }
  }
  if (_logCallback) {
    _logCallback({ ...entry, lastSeen: detectedAt }, 'lan_scan', slackSent, { record: _detection.lanScan.history, held });
  }
  return slackSent;
}

const _AGENT_SILENT_MSG = {
  ja: {
    title:  host => `⚠️ *Agentから届いていません* — ${host}`,
    what:   (host, minutes, n) => `*内容:* ${host} のAgentから${minutes}分届いていません。その間もルーターはこの機械の新しい接続を${n}件記録しているので、機械は動いていてAgentだけが止まっている可能性があります。止まっている間の通信は記録されません。`,
    advice: host => `*確認すること:* ${host} でEgressView Agentが動いているか（Macはメニューバーのアイコン、Windowsはタスクトレイ）を確認し、動いていなければ開いてください。`,
    last:   ts => `*最後に届いた時刻:* ${new Date(ts).toLocaleString('ja-JP')}`,
  },
  en: {
    title:  host => `⚠️ *No reports from an Agent* — ${host}`,
    what:   (host, minutes, n) => `*What happened:* the Agent on ${host} has sent nothing for ${minutes} minutes, while a router recorded ${n} new connections from that computer. The computer is on, so the Agent itself may have stopped; traffic is not recorded until it runs again.`,
    advice: host => `*What to check:* whether EgressView Agent is running on ${host} (the menu bar icon on a Mac, the system tray on Windows), and open it if not.`,
    last:   ts => `*Last report:* ${new Date(ts).toLocaleString('en-US')}`,
  },
};

/**
 * An Agent quiet while a router still sees its computer
 * (agent-silence-detector.js). The history row names the computer as the
 * source and keeps the details as JSON in threatTag, which the notification
 * log renders per language.
 */
async function notifyAgentSilent(finding, now = Date.now()) {
  let slackSent = false;
  const minutes = Math.max(1, Math.floor((now - finding.lastDeliveredAt) / 60000));
  const host = finding.hostName || finding.address || '?';
  if (_enabled && _token && _userId && _detection.agentSilent.slack) {
    const L = _AGENT_SILENT_MSG[_language] || _AGENT_SILENT_MSG.ja;
    const text = [
      L.title(host),
      L.what(host, minutes, finding.routerConnections),
      L.advice(host),
      L.last(finding.lastDeliveredAt),
    ].join('\n');
    try {
      const result = await _httpPost({ channel: _userId, text }, _token);
      if (!result.ok) logger.error('[notifier] agent-silent Slack error:', result.error);
      else slackSent = true;
    } catch (err) {
      logger.error('[notifier] notifyAgentSilent failed:', err.message);
    }
  }
  if (_logCallback) {
    _logCallback({
      src: finding.address || null,
      srcDnsName: finding.hostName || null,
      threat: {
        source: null,
        tag: JSON.stringify({
          kind: 'agent-silent',
          // Read back at startup so a restart does not announce it again.
          agentId: finding.agentId,
          host: finding.hostName || null,
          lastDeliveredAt: finding.lastDeliveredAt,
          minutes,
          routerConnections: finding.routerConnections,
        }),
        confidence: null,
      },
      lastSeen: now,
    }, 'agent_silent', slackSent, { record: _detection.agentSilent.history });
  }
  return slackSent;
}

// ─── Vulnerability-surge detections (P3-201, P3-202, P3-203) ────────────────

const _slackOn = kind => !!(_enabled && _token && _userId && _detection[kind].slack);

/** Whether a mute keeps this message back; counted only when it would have gone. */
function _heldBack(kind, type, entry) {
  if (!_mutes || !_slackOn(kind)) return false;
  const subject = subjectOfEntry(type, entry);
  if (!subject || !_mutes.isMuted(subject)) return false;
  _mutes.countHeld(subject);
  return true;
}

/** Sends one Slack text for a detection kind when that channel is on. */
async function _sendDetectionText(kind, text, label) {
  if (!_slackOn(kind)) return false;
  try {
    const result = await _httpPost({ channel: _userId, text }, _token);
    if (!result.ok) { logger.error(`[notifier] ${label} Slack error:`, result.error); return false; }
    return true;
  } catch (err) {
    logger.error(`[notifier] ${label} failed:`, err.message);
    return false;
  }
}

/**
 * New KEV entries from makers of devices on this network, as one Slack
 * message and one history row per entry (kev-device-match.js).
 */
async function notifyKevMatches(matches, now = Date.now()) {
  if (!matches?.length) return false;
  const slackSent = await _sendDetectionText('kevMatch', vulnMessages.kevDigest(matches, _language), 'kev-match');
  if (_logCallback) {
    for (const match of matches) {
      const first = match.devices[0] || {};
      _logCallback({
        src: first.ip || null,
        srcMac: first.mac || null,
        srcVendor: first.vendor || null,
        srcDnsName: first.label && first.label !== first.ip ? first.label : null,
        threat: {
          source: 'CISA KEV',
          tag: JSON.stringify({
            kind: 'kev',
            cve: match.entry.cveID,
            vendor: match.entry.vendorProject,
            product: match.entry.product,
            name: match.entry.vulnerabilityName || null,
            dateAdded: match.entry.dateAdded || null,
            requiredAction: match.entry.requiredAction || null,
            dueDate: match.entry.dueDate || null,
            ransomware: match.entry.ransomware || null,
            devices: match.devices.map(d => ({ ip: d.ip, label: d.label })),
            moreDevices: match.moreDevices || 0,
          }),
          confidence: null,
        },
        lastSeen: now,
      }, 'kev_match', slackSent, { record: _detection.kevMatch.history });
    }
  }
  return slackSent;
}

/**
 * A router whose firmware an advisory in the table covers (router-firmware.js).
 * One history row per advisory, so each can be read back and not repeated.
 */
async function notifyRouterFirmware({ routerId, kind, name, ip, firmware, affected }, now = Date.now()) {
  if (!affected?.length) return false;
  const slackSent = await _sendDetectionText('routerFirmware',
    vulnMessages.firmwareAffected({ kind, name, firmware, affected }, _language), 'router-firmware');
  if (_logCallback) {
    for (const advisory of affected) {
      _logCallback({
        src: ip || null,
        srcDnsName: name || null,
        threat: {
          source: advisory.id,
          tag: JSON.stringify({
            kind: 'router-firmware',
            vendor: kind || 'yamaha',
            routerId, model: firmware.model, version: firmware.version,
            advisory: advisory.id, cve: advisory.cve || [], fixedIn: advisory.fixedIn, url: advisory.url,
            ...(advisory.condition && { condition: advisory.condition }),
            ...(advisory.name && { name: advisory.name }),
          }),
          confidence: null,
        },
        lastSeen: now,
      }, 'router_firmware', slackSent, { record: _detection.routerFirmware.history });
    }
  }
  return slackSent;
}

/**
 * New KEV entries that name a Cisco router's software family. Whether the
 * router's version is affected is not known here, and the text says so.
 */
async function notifyRouterKev({ routerId, name, ip, firmware, entries, checkerUrl }, now = Date.now()) {
  if (!entries?.length) return false;
  const slackSent = await _sendDetectionText('routerFirmware',
    vulnMessages.firmwareKev({ name, firmware, entries, checkerUrl }, _language), 'router-kev');
  if (_logCallback) {
    for (const entry of entries) {
      _logCallback({
        src: ip || null,
        srcDnsName: name || null,
        threat: {
          source: 'CISA KEV',
          tag: JSON.stringify({
            kind: 'router-kev',
            routerId, model: firmware.model || null, version: firmware.version, train: firmware.train,
            cve: entry.cveID, product: entry.product, name: entry.vulnerabilityName || null,
            dateAdded: entry.dateAdded || null, url: checkerUrl,
          }),
          confidence: null,
        },
        lastSeen: now,
      }, 'router_firmware', slackSent, { record: _detection.routerFirmware.history });
    }
  }
  return slackSent;
}

/** A normally quiet device reaching somewhere new (quiet-device-detector.js). */
async function notifyOutboundChange(finding) {
  const slackSent = await _sendDetectionText('outboundChange',
    vulnMessages.outboundChange(finding, _language), 'outbound-change');
  if (_logCallback) {
    const first = finding.sample?.[0] || {};
    _logCallback({
      src: finding.src,
      srcMac: finding.mac || null,
      srcVendor: finding.vendor || null,
      srcDnsName: finding.label && finding.label !== finding.src ? finding.label : null,
      dst: first.dst || null,
      dstHost: first.host || null,
      dport: first.dport ?? null,
      proto: first.proto || null,
      country: first.country || null,
      threat: {
        source: null,
        tag: JSON.stringify({
          kind: 'outbound-change',
          countries: finding.newCountries || [],
          ports: finding.newPorts || [],
          burst: !!finding.burst,
          newDestinations: finding.newDestinations || 0,
          baselineDestinations: finding.baselineDestinations ?? null,
          windowMs: finding.windowMs,
          sample: (finding.sample || []).map(s => ({ dst: s.dst, host: s.host || null, dport: s.dport, country: s.country || null })),
        }),
        confidence: null,
      },
      lastSeen: finding.detectedAt,
    }, 'outbound_change', slackSent, { record: _detection.outboundChange.history });
  }
  return slackSent;
}

/** A connection to a tunnel or callback service (relay-service-detector.js). */
async function notifyRelayService(finding) {
  const slackSent = await _sendDetectionText('relayService',
    vulnMessages.relayService(finding, _language), 'relay-service');
  if (_logCallback) {
    _logCallback({
      src: finding.src || null,
      srcDnsName: finding.hostName || null,
      dst: finding.dst || null,
      dstHost: finding.host || null,
      dport: finding.dport ?? null,
      proto: finding.proto || null,
      threat: {
        source: finding.processName || null,
        tag: JSON.stringify({
          kind: 'relay-service',
          service: finding.service,
          category: finding.kind,
          agentId: finding.agentId || null,
          host: finding.hostName || null,
        }),
        confidence: null,
      },
      lastSeen: finding.detectedAt,
    }, 'relay_service', slackSent, { record: _detection.relayService.history });
  }
  return slackSent;
}

/** Ways in from outside that a router's settings newly opened (router-exposure.js). */
async function notifyRouterExposure({ routerId, name, ip, opened, behindNat }, now = Date.now()) {
  if (!opened?.length) return false;
  const slackSent = await _sendDetectionText('routerExposure',
    vulnMessages.routerExposure({ name, opened, behindNat, now }, _language), 'router-exposure');
  if (_logCallback) {
    for (const opening of opened) {
      _logCallback({
        src: ip || null,
        srcDnsName: name || null,
        threat: {
          source: null,
          tag: JSON.stringify({ kind: 'router-exposure', routerId, behindNat: behindNat ?? null, opening }),
          confidence: null,
        },
        lastSeen: now,
      }, 'router_exposure', slackSent, { record: _detection.routerExposure.history });
    }
  }
  return slackSent;
}

/** A LAN device that tried a decoy port of an Agent's computer (decoy-ports.js). */
async function notifyDecoyPort(finding) {
  const entry = {
    src: finding.sourceAddress,
    srcDnsName: null,
    dst: finding.localAddress || null,
    dstHost: finding.hostName || null,
    dport: finding.ports.length === 1 ? finding.ports[0] : null,
    proto: 'tcp',
    threat: {
      source: null,
      tag: JSON.stringify({ kind: 'decoy-port', agentId: finding.agentId, host: finding.hostName || null, ports: finding.ports }),
      confidence: null,
    },
    lastSeen: finding.detectedAt,
  };
  const held = _heldBack('decoyPort', 'decoy_port', entry);
  const slackSent = !held
    && await _sendDetectionText('decoyPort', vulnMessages.decoyPort(finding, _language), 'decoy-port');
  if (_logCallback) _logCallback(entry, 'decoy_port', slackSent, { record: _detection.decoyPort.history, held });
  return slackSent;
}

/**
 * A device that asked a cloud metadata address for credentials
 * (cloud-metadata.js). `repeat`: Slack already heard of this device and
 * program, so it only goes in the log, marked as such.
 */
async function notifyCloudMetadata({ entry, program, repeat = false, detectedAt }) {
  const name = entry.srcMdnsName || entry.srcDnsName || entry.agentHost || entry.src;
  const logged = {
    ...entry,
    threat: { source: program, tag: JSON.stringify({ kind: 'cloud-metadata', ...(repeat && { repeat }) }), confidence: null },
    lastSeen: detectedAt,
  };
  const held = !repeat && _heldBack('cloudMetadata', 'cloud_metadata', logged);
  const slackSent = !repeat && !held && await _sendDetectionText('cloudMetadata',
    vulnMessages.cloudMetadata({
      name, src: entry.src || name, dst: entry.dst, program, detectedAt, logged: _detection.cloudMetadata.history,
    }, _language), 'cloud-metadata');
  if (_logCallback) _logCallback(logged, 'cloud_metadata', slackSent, { record: _detection.cloudMetadata.history, held });
  return slackSent;
}

/** A sign-in to this Hub that may not be the operator's (sign-in-watch.js). */
async function notifyHubSignIn(finding) {
  const slackSent = await _sendDetectionText('hubSignIn', vulnMessages.hubSignIn(finding, _language), 'hub-sign-in');
  if (_logCallback) {
    const { reason, failures, method, known, network, proxyUnknown, at } = finding;
    _logCallback({
      src: finding.address,
      country: finding.country,
      org: finding.org,
      threat: {
        source: null,
        tag: JSON.stringify({ kind: 'hub-sign-in', reason, failures, method, known, network, proxyUnknown, at }),
        confidence: null,
      },
      lastSeen: at,
    }, 'hub_sign_in', slackSent, { record: _detection.hubSignIn.history });
  }
  return slackSent;
}

/** The ASUS router cannot be read, or can be again (asus-login-watch.js). */
async function notifyRouterLogin(finding) {
  const slackSent = await _sendDetectionText('routerLogin', vulnMessages.routerLogin(finding, _language), 'router-login');
  if (_logCallback) {
    const { state, ip, since, at, reason, gaveUp } = finding;
    _logCallback({
      src: ip,
      threat: { source: null, tag: JSON.stringify({ kind: 'router-login', state, since, at, reason, gaveUp }), confidence: null },
      lastSeen: at,
    }, 'router_login', slackSent, { record: _detection.routerLogin.history });
  }
  return slackSent;
}

async function test() {
  if (!_token || !_userId) return { ok: false, error: 'token_or_userid_missing' };
  try {
    const result = await _httpPost({
      channel: _userId,
      text: _TEST_MSG[_language] || _TEST_MSG.ja,
    }, _token);
    return result;
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// test seam only — not for production use
function _setHttpPost(fn) { _httpPost = fn; }
function _resetCooldown() {
  _cooldown.clear();
  _announced.clear();
  _lowConfidenceSeen.clear();
  _threatHistoryLoader = null;
  _lowConfidenceRestored = false;
}
function _resetLogCallback() { _logCallback = null; }

// ─── Slack API helpers ────────────────────────────────────────────────────────

const SLACK_MAX_BYTES = 10 * 1024 * 1024; // 10 MB

function _slackGet(method, token) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'slack.com',
      path: `/api/${method}`,
      method: 'GET',
      headers: { 'Authorization': `Bearer ${token}` },
    }, res => {
      let data = '';
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > SLACK_MAX_BYTES) { req.destroy(); return reject(new Error('Slack response too large')); }
        data += chunk;
      });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch { resolve({ ok: false, error: 'invalid_json' }); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// Verify token and get workspace info
async function verifyToken(token) {
  token ||= _token;
  if (!token) return { ok: false, error: 'token_missing' };
  try {
    const result = await _slackGet('auth.test', token);
    if (result.ok) {
      return { ok: true, team: result.team, teamId: result.team_id, user: result.user, userId: result.user_id };
    }
    return { ok: false, error: result.error || 'unknown' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Look up user by username (display name or real name)
async function lookupUser(username, token) {
  token ||= _token;
  if (!token || !username) return { ok: false, error: 'missing_params' };
  const name = username.replace(/^@/, '').toLowerCase();
  try {
    // Use users.list (paginated, but for small workspaces one page is enough)
    let cursor = '';
    for (let page = 0; page < 5; page++) {
      const result = await _slackGet(`users.list?limit=200${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`, token);
      if (!result.ok) return { ok: false, error: result.error };
      const match = (result.members || []).find(m => {
        if (m.deleted || m.is_bot) return false;
        const n = (m.name || '').toLowerCase();
        const dn = (m.profile?.display_name || '').toLowerCase();
        const rn = (m.real_name || '').toLowerCase();
        return n === name || dn === name || rn === name;
      });
      if (match) {
        return { ok: true, userId: match.id, name: match.name, realName: match.real_name, displayName: match.profile?.display_name };
      }
      cursor = result.response_metadata?.next_cursor;
      if (!cursor) break;
    }
    return { ok: false, error: 'user_not_found' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = {
  notifyKevMatches,
  notifyRouterFirmware,
  notifyRouterKev,
  notifyOutboundChange,
  notifyRelayService,
  notifyRouterExposure,
  notifyDecoyPort,
  notifyCloudMetadata,
  notifyHubSignIn,
  notifyRouterLogin,
  notifyLanScan,
  notifyAgentSilent,
  configure,
  getConfig,
  notify,
  notifyNewDevice,
  configureDetection,
  getDetectionConfig,
  sendAiNotification,
  setLogCallback,
  setThreatHistoryLoader,
  setMutes,
  test,
  verifyToken,
  lookupUser,
  _buildMessage,
  _setHttpPost,
  _resetCooldown,
  _resetLogCallback,
};
