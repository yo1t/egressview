'use strict';

// Slack wording for the vulnerability-surge detections (P3-201, P3-202,
// P3-203). Kept apart from notifier.js so the three can be read and reviewed
// together: each states what is known, what is not, and what to check.

function fmtTime(ts, lang) {
  return new Date(ts).toLocaleString(lang === 'en' ? 'en-US' : 'ja-JP');
}

function deviceList(devices, more, lang) {
  const names = (devices || []).map(d => (d.label && d.label !== d.ip ? `${d.label} (${d.ip})` : d.ip));
  const extra = more ? (lang === 'en' ? ` and ${more} more` : ` ほか${more}台`) : '';
  return names.join(', ') + extra;
}

const KEV = {
  ja: {
    title: n => `🛡️ *悪用が確認された脆弱性に、LAN内の機器のメーカーの製品が載りました*（${n}件）`,
    entry: m => `• *${m.entry.cveID}* ${m.entry.vendorProject} ${m.entry.product}（KEV追加 ${m.entry.dateAdded}）\n   ${m.entry.vulnerabilityName || ''}\n   同じメーカーの機器: ${deviceList(m.devices, m.moreDevices, 'ja')}`,
    ransomware: '   ⚠️ ランサムウェアでの悪用も確認されています',
    advice: '*確認すること:* 分かっているのはメーカーだけで、型番と版は分かりません。機器の型番と版がこの製品に当たるかを確かめ、当たればメーカーの更新を入れてください。',
    source: '*出典:* CISA Known Exploited Vulnerabilities（https://www.cisa.gov/known-exploited-vulnerabilities-catalog）',
  },
  en: {
    title: n => `🛡️ *An exploited vulnerability lists a product from a maker of a device on your network* (${n})`,
    entry: m => `• *${m.entry.cveID}* ${m.entry.vendorProject} ${m.entry.product} (added to KEV ${m.entry.dateAdded})\n   ${m.entry.vulnerabilityName || ''}\n   Devices from the same maker: ${deviceList(m.devices, m.moreDevices, 'en')}`,
    ransomware: '   ⚠️ Also known to be used in ransomware campaigns',
    advice: '*What to check:* only the maker is known, not the model or firmware. Check whether the device\'s model and version are the affected product, and install the maker\'s update if so.',
    source: '*Source:* CISA Known Exploited Vulnerabilities (https://www.cisa.gov/known-exploited-vulnerabilities-catalog)',
  },
};

function kevDigest(matches, lang = 'ja') {
  const L = KEV[lang] || KEV.ja;
  const lines = [L.title(matches.length)];
  for (const match of matches.slice(0, 15)) {
    lines.push(L.entry(match));
    if (String(match.entry.ransomware || '').toLowerCase() === 'known') lines.push(L.ransomware);
  }
  if (matches.length > 15) lines.push(lang === 'en' ? `…and ${matches.length - 15} more in the notification log.` : `…ほか${matches.length - 15}件は通知履歴にあります。`);
  lines.push(L.advice, L.source);
  return lines.join('\n');
}

const FIRMWARE = {
  ja: {
    title: (name, model, version) => `🛡️ *ルーターのファームウェアが、公表済みの脆弱性に当たります* — ${name}（${model} Rev.${version}）`,
    advisory: a => `• ${a.id}${a.cve?.length ? `（${a.cve.join(', ')}）` : ''}: Rev.${a.fixedIn} で対策済み\n   ${a.url}`,
    advice: '*確認すること:* ヤマハのページで対策済みのファームウェアを確かめ、更新してください。更新中は通信が止まります。',
    kevTitle: (name, train, version) => `🛡️ *ルーターと同じ種類のソフトウェア（Cisco ${train}）が、悪用の確認された脆弱性に載りました* — ${name}（${version}）`,
    kevEntry: e => `• *${e.cveID}* ${e.product}（KEV追加 ${e.dateAdded}）\n   ${e.vulnerabilityName || ''}`,
    kevAdvice: url => `*確認すること:* この版が当たるかは、ここからは分かりません。CiscoのSoftware Checkerに版を入れて確かめてください: ${url}`,
  },
  en: {
    title: (name, model, version) => `🛡️ *The router's firmware is covered by a published vulnerability* — ${name} (${model} Rev.${version})`,
    advisory: a => `• ${a.id}${a.cve?.length ? ` (${a.cve.join(', ')})` : ''}: fixed in Rev.${a.fixedIn}\n   ${a.url}`,
    advice: '*What to check:* the fixed firmware on Yamaha\'s page, and update. Traffic stops while the router updates.',
    kevTitle: (name, train, version) => `🛡️ *An exploited vulnerability lists the router's software family (Cisco ${train})* — ${name} (${version})`,
    kevEntry: e => `• *${e.cveID}* ${e.product} (added to KEV ${e.dateAdded})\n   ${e.vulnerabilityName || ''}`,
    kevAdvice: url => `*What to check:* whether this version is affected cannot be told from here. Enter it in Cisco's Software Checker: ${url}`,
  },
};

function firmwareAffected({ name, firmware, affected }, lang = 'ja') {
  const L = FIRMWARE[lang] || FIRMWARE.ja;
  return [L.title(name, firmware.model, firmware.version), ...affected.map(L.advisory), L.advice].join('\n');
}

function firmwareKev({ name, firmware, entries, checkerUrl }, lang = 'ja') {
  const L = FIRMWARE[lang] || FIRMWARE.ja;
  return [L.kevTitle(name, firmware.train, firmware.version), ...entries.slice(0, 10).map(L.kevEntry), L.kevAdvice(checkerUrl)].join('\n');
}

const OUTBOUND = {
  ja: {
    title: name => `📡 *ふだんと違う外への通信* — ${name}`,
    countries: list => `• これまで通信したことのない国: ${list}`,
    ports: list => `• これまで使ったことのない宛先ポート: ${list}`,
    burst: n => `• 1時間に新しい宛先が${n}件（ふだんはごく少ない機器です）`,
    sample: list => `*宛先の例:* ${list}`,
    advice: '*確認すること:* この機器のファームウェアが最新か、最近設定やアプリを変えたか。心当たりが無ければ、メーカーの更新を入れ、管理画面のパスワードを変えてください。「乗っ取られた」と決まったわけではありません。',
    time: ts => `*検出時刻:* ${fmtTime(ts, 'ja')}`,
  },
  en: {
    title: name => `📡 *Unusual outbound traffic* — ${name}`,
    countries: list => `• A country it has never connected to: ${list}`,
    ports: list => `• A destination port it has never used: ${list}`,
    burst: n => `• ${n} new destinations in an hour (this device normally talks to very few)`,
    sample: list => `*Examples:* ${list}`,
    advice: '*What to check:* whether the device\'s firmware is current, and whether its settings or apps changed recently. If nothing explains it, install the maker\'s update and change its admin password. This does not mean it has been compromised.',
    time: ts => `*Detected at:* ${fmtTime(ts, 'en')}`,
  },
};

function outboundChange(finding, lang = 'ja') {
  const L = OUTBOUND[lang] || OUTBOUND.ja;
  const lines = [L.title(finding.label || finding.src)];
  if (finding.newCountries?.length) lines.push(L.countries(finding.newCountries.join(', ')));
  if (finding.newPorts?.length) lines.push(L.ports(finding.newPorts.join(', ')));
  if (finding.burst) lines.push(L.burst(finding.newDestinations));
  if (finding.sample?.length) {
    lines.push(L.sample(finding.sample.map(s => `${s.host || s.dst}:${s.dport}${s.country ? ` (${s.country})` : ''}`).join(', ')));
  }
  lines.push(L.advice, L.time(finding.detectedAt));
  return lines.join('\n');
}

module.exports = { kevDigest, firmwareAffected, firmwareKev, outboundChange };
