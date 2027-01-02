'use strict';

// Slack wording for the vulnerability-surge detections (P3-201, P3-202,
// P3-203), relay services (P3-206), router exposure (P3-207) and sign-ins to this Hub (P3-228). Kept apart from
// notifier.js so they can be read and reviewed together: each states what is known, what is not, and what to check.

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

// The feature each advisory says has to be in use. The Hub does not read the
// router's configuration, so the condition is stated rather than checked.
const CISCO_CONDITION = {
  ja: { snmp: 'SNMPが有効な場合', getvpn: 'GET VPNを使っている場合', webui: 'Web管理画面（HTTP/HTTPS）が有効な場合', other: '条件は勧告を参照' },
  en: { snmp: 'if SNMP is enabled', getvpn: 'if GET VPN is in use', webui: 'if the web UI (HTTP/HTTPS) is enabled', other: 'see the advisory for conditions' },
};
const CISCO_SHOWN = 10;

const CISCO = {
  ja: {
    title: (name, model, version) => `🛡️ *ルーターの版が、悪用の確認された脆弱性の対象に入っています* — ${name}（${model} ${version}）`,
    entry: a => `• *${a.id}*（${CISCO_CONDITION.ja[a.condition] || CISCO_CONDITION.ja.other}）${a.fixedIn ? `: ${a.fixedIn} で修正` : ''}\n   ${a.url}`,
    more: n => `…ほか${n}件は通知履歴にあります。`,
    advice: '*確認すること:* 分かるのは版だけで、その機能を使っているかは分かりません。使っていなければ止め、使っていれば修正版へ更新してください。修正版の入手には、ふつうCiscoの保守契約が必要です。契約がない場合の頼み方は勧告にあります。',
  },
  en: {
    title: (name, model, version) => `🛡️ *The router's release is on the affected list of an exploited vulnerability* — ${name} (${model} ${version})`,
    entry: a => `• *${a.id}* (${CISCO_CONDITION.en[a.condition] || CISCO_CONDITION.en.other})${a.fixedIn ? `: fixed in ${a.fixedIn}` : ''}\n   ${a.url}`,
    more: n => `…and ${n} more in the notification log.`,
    advice: '*What to check:* only the release is known, not whether the feature is in use. Turn it off if you do not use it; otherwise update to a fixed release. Cisco normally requires a service contract for the download; the advisory says how to ask without one.',
  },
};

function ciscoAffected({ name, firmware, affected }, lang) {
  const L = CISCO[lang] || CISCO.ja;
  const lines = [L.title(name, firmware.model || 'Cisco', firmware.version), ...affected.slice(0, CISCO_SHOWN).map(L.entry)];
  if (affected.length > CISCO_SHOWN) lines.push(L.more(affected.length - CISCO_SHOWN));
  return [...lines, L.advice].join('\n');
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

function firmwareAffected({ kind, name, firmware, affected }, lang = 'ja') {
  if (kind === 'cisco') return ciscoAffected({ name, firmware, affected }, lang);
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

const RELAY = {
  ja: {
    title: (device, service) => `🔀 *中継サービスへの接続* — ${device} → ${service}`,
    tunnel: '*内容:* このサービスは、ルーターの内側のコンピューターを外から使えるようにするトンネルです。開発や遠隔操作で普通に使われますが、侵入後の遠隔操作にも使われます。',
    callback: '*内容:* このサービスは、送られてきた通信を受け取って記録します。開発の確認で使われますが、攻撃ツールが「命令が動いたか」を確かめるためにも使います。',
    program: name => `*プログラム:* ${name}`,
    noProgram: '*プログラム:* 分かりません（ルーターの記録で見つけたため）',
    to: host => `*宛先:* ${host}`,
    advice: '*確認すること:* 自分や家族・同僚が使っているものか。使っているなら問題なく、設定の「検出イベント通知」でこのサービスを知らせないようにできます。心当たりが無ければ、その機器をネットワークから外して調べてください。「侵入された」と決まったわけではありません。',
    time: ts => `*検出時刻:* ${fmtTime(ts, 'ja')}`,
  },
  en: {
    title: (device, service) => `🔀 *Connection to a relay service* — ${device} → ${service}`,
    tunnel: '*What happened:* this service is a tunnel that makes a computer behind the router reachable from outside. It is normal in development and remote access, and is also used for remote control after a break-in.',
    callback: '*What happened:* this service receives and records whatever is sent to it. Developers use it for testing; attack tools use it to learn whether a command ran.',
    program: name => `*Program:* ${name}`,
    noProgram: '*Program:* not known (found in a router\'s records)',
    to: host => `*Destination:* ${host}`,
    advice: '*What to check:* whether you or someone you know uses it. If so, nothing is wrong, and you can ignore this service under Detection notifications in the settings. If nobody does, take the device off the network and look into it. This does not mean it has been compromised.',
    time: ts => `*Detected at:* ${fmtTime(ts, 'en')}`,
  },
};

function relayService(finding, lang = 'ja') {
  const L = RELAY[lang] || RELAY.ja;
  return [
    L.title(finding.hostName || finding.src || '?', finding.service),
    finding.kind === 'tunnel' ? L.tunnel : L.callback,
    finding.processName ? L.program(finding.processName) : L.noProgram,
    L.to(`${finding.host}${finding.dport ? `:${finding.dport}` : ''}`),
    L.advice,
    L.time(finding.detectedAt),
  ].join('\n');
}

const SERVICE_LABEL = { ssh: 'SSH', telnet: 'Telnet', http: 'HTTP', https: 'HTTPS', snmp: 'SNMP' };
const EXPOSURE_SHOWN = 10;

const EXPOSURE = {
  ja: {
    title: (name, n) => `🚪 *ルーターの設定で、外からの入口が増えました* — ${name}（${n}件）`,
    host: to => `すべてのポート → ${to}`,
    default: to => `ほかに決まりのない通信すべて → ${to}`,
    defaultSelf: 'ほかに決まりのない通信すべてを通す',
    service: (name, restricted) => `ルーターの管理: ${name}（${restricted === null ? '接続元の制限は未確認' : '接続元の制限なし'}）`,
    upnp: 'UPnPが有効（LAN内の機器が、自分で入口を開けられます）',
    more: n => `…ほか${n}件は通知履歴にあります。`,
    behindNat: '*補足:* このルーターの外側はLAN用のアドレスです。別のルーターの内側にあるので、そちらでも開けていなければ、インターネットからは届きません。',
    advice: '*確認すること:* 自分で開けたものか、今も必要か。心当たりが無ければ、ルーターの設定から消してください。分かるのは設定だけで、外から実際に届くかは確かめていません。',
    time: ts => `*検出時刻:* ${fmtTime(ts, 'ja')}`,
  },
  en: {
    title: (name, n) => `🚪 *Router settings opened a new way in from outside* — ${name} (${n})`,
    host: to => `every port → ${to}`,
    default: to => `everything not covered by another rule → ${to}`,
    defaultSelf: 'everything not covered by another rule is let through',
    service: (name, restricted) => `router administration: ${name} (${restricted === null ? 'limits on who may connect were not read' : 'no limit on who may connect'})`,
    upnp: 'UPnP is on (devices on the LAN can open ways in by themselves)',
    more: n => `…and ${n} more in the notification log.`,
    behindNat: '*Note:* the outside of this router has a LAN address, so it sits behind another router. Unless that one is open too, the Internet cannot reach this.',
    advice: '*What to check:* whether you opened it, and whether it is still needed. If nothing explains it, remove it from the router. Only the settings were read; whether it can be reached from outside was not tested.',
    time: ts => `*Detected at:* ${fmtTime(ts, 'en')}`,
  },
};

function openingText(opening, L) {
  if (opening.type === 'upnp') return L.upnp;
  if (opening.type === 'service') return L.service(SERVICE_LABEL[opening.service] || opening.service, opening.restricted);
  const inside = `${opening.insideAddress || ''}${opening.insidePort && opening.kind !== 'host' ? `:${opening.insidePort}` : ''}`
    + `${opening.insideName ? ` (${opening.insideName})` : ''}`;
  if (opening.kind === 'host') return L.host(inside);
  if (opening.kind === 'default') return opening.insideAddress ? L.default(inside) : L.defaultSelf;
  return `${opening.kind === 'vpn' ? 'VPN: ' : ''}${[opening.protocol?.toUpperCase(), opening.outsidePort].filter(Boolean).join(' ')} → ${inside}`;
}

function routerExposure({ name, opened, behindNat, now = Date.now() }, lang = 'ja') {
  const L = EXPOSURE[lang] || EXPOSURE.ja;
  const lines = [L.title(name || '?', opened.length)];
  for (const opening of opened.slice(0, EXPOSURE_SHOWN)) lines.push(`• ${openingText(opening, L)}`);
  if (opened.length > EXPOSURE_SHOWN) lines.push(L.more(opened.length - EXPOSURE_SHOWN));
  if (behindNat) lines.push(L.behindNat);
  lines.push(L.advice, L.time(now));
  return lines.join('\n');
}

const DECOY_NAME = { 23: 'Telnet', 2323: 'Telnet', 3389: 'RDP', 5985: 'WinRM', 5986: 'WinRM' };
const DECOY = {
  ja: {
    title: (source, host) => `🪤 *EgressView Honeypots: おとりポートへの接続の試み* — ${source} → ${host}`,
    what: (source, host, ports) => `*内容:* LAN内の${source}が、${host}の${ports}へ接続しようとしました。`,
    advice: '*確認すること:* 送り元の機器が何か、ネットワークの監視や機器の一覧を作るアプリを動かしていないか。心当たりが無ければ、その機器をネットワークから外して調べてください。「侵入された」と決まったわけではありません。',
    time: ts => `*検出時刻:* ${fmtTime(ts, 'ja')}`,
  },
  en: {
    title: (source, host) => `🪤 *EgressView Honeypots: connection attempt* — ${source} → ${host}`,
    what: (source, host, ports) => `*What happened:* ${source} on the LAN tried to connect to ${ports} on ${host}.`,
    advice: '*What to check:* what the sending device is, and whether it runs a network monitor or an app that lists devices. If nothing explains it, take it off the network and look into it. This does not mean anything has been compromised.',
    time: ts => `*Detected at:* ${fmtTime(ts, 'en')}`,
  },
};

function decoyPort(finding, lang = 'ja') {
  const L = DECOY[lang] || DECOY.ja;
  const host = finding.hostName || finding.localAddress || '?';
  const ports = finding.ports.map(port => `TCP ${port} (${DECOY_NAME[port] || '?'})`).join(', ');
  return [L.title(finding.sourceAddress, host), L.what(finding.sourceAddress, host, ports), L.advice, L.time(finding.detectedAt)].join('\n');
}

const METADATA = {
  ja: {
    title: name => `☁️ *クラウドの認証情報の取得先への接続* — ${name}`,
    what: (src, dst, program) => `*内容:* ${src}の${program || '（名前の分からないプログラム）'}が、${dst}へ接続しました。クラウドのサーバーが、自分の一時的な認証情報を受け取るためのアドレスです。`,
    advice: '*確認すること:* AWSなどのクラウドの開発ツールを使っていれば、認証情報を自動で探す、ふつうの動作のことがあります。心当たりの無いプログラムや機器なら、調べてください。「盗まれた」と決まったわけではありません。',
    once: logged => `*この通知は最初の1回だけです。* 同じ機器とプログラムの2回目からは、Slackへ送りません${logged ? '（Hubの検出ログには残します）' : ''}。30日つながらなかったあとの接続は、もう一度知らせます。`,
    time: ts => `*検出時刻:* ${fmtTime(ts, 'ja')}`,
  },
  en: {
    title: name => `☁️ *Connection to a cloud credential address* — ${name}`,
    what: (src, dst, program) => `*What happened:* ${program || 'a program whose name is not known'} on ${src} connected to ${dst}, the address where a cloud server picks up its own temporary credentials.`,
    advice: '*What to check:* development tools for AWS and other clouds can do this by themselves when they look for credentials. If you do not recognise the program or device, look into it. This does not mean anything has been stolen.',
    once: logged => `*You are told only the first time.* The next connections from the same device and program are not sent to Slack${logged ? ' (they stay in the alert log of the Hub)' : ''}. After 30 days without one, you are told again.`,
    time: ts => `*Detected at:* ${fmtTime(ts, 'en')}`,
  },
};

function cloudMetadata({ name, src, dst, program, detectedAt, logged = true }, lang = 'ja') {
  const L = METADATA[lang] || METADATA.ja;
  return [L.title(name || src), L.what(src, dst, program), L.advice, L.once(logged), L.time(detectedAt)].join('\n');
}

const SIGN_IN = {
  ja: {
    title: {
      password: address => `🔑 *Hubのパスワードが知られているかもしれません* — ${address}`,
      failures: address => `🚨 *失敗が続いたあとに、Hubへサインインされました* — ${address}`,
      newPlace: address => `📍 *初めての場所から、Hubへサインインされました* — ${address}`,
    },
    what: {
      password: () => '*内容:* 正しいパスワードが送られましたが、10分たっても2段階認証を通っていません。*Hubには入られていません。*',
      failures: n => `*内容:* 24時間以内に${n}回失敗したあと、サインインできました。*いまHubに入れる状態です。*`,
      newPlace: () => '*内容:* この30日に使われていない接続元から、サインインできました。*いまHubに入れる状態です。*',
    },
    from: (where, known) => `*どこから:* ${where}${known ? '' : '（この30日、サインインなし）'}`,
    unknownPlace: '国と回線の持ち主は分かりません',
    lan: 'LANの中',
    proxy: '*補足:* 接続元を区別できていません。Hubの前にあるプロキシのアドレスが出ています。設定EGRESSVIEW_TRUST_PROXYにプロキシのアドレスを入れると、本当の接続元が分かります。',
    advice: {
      password: '*すること:* ご自身が途中でやめたのなら、何もしなくて大丈夫です。心当たりがなければ、パスワードを変えてください。',
      failures: '*すること:* ご自身の打ち間違いなら、何もしなくて大丈夫です。心当たりがなければ、すぐにパスワードを変え、「ログイン中の端末」でほかの端末をログアウトしてください。',
      newPlace: '*すること:* 外出先や新しい回線でご自身が開いたのなら、何もしなくて大丈夫です。心当たりがなければ、すぐにパスワードを変え、「ログイン中の端末」でほかの端末をログアウトしてください。',
      oidc: '*すること:* ご自身か、使ってよいと決めた人のGoogleサインインなら、何もしなくて大丈夫です。心当たりがなければ、「ログイン中の端末」でその端末をログアウトし、Googleアカウントの安全を確かめてください。',
    },
    time: ts => `*時刻:* ${fmtTime(ts, 'ja')}`,
  },
  en: {
    title: {
      password: address => `🔑 *Someone may know the Hub's password* — ${address}`,
      failures: address => `🚨 *Signed in to the Hub after repeated failures* — ${address}`,
      newPlace: address => `📍 *Signed in to the Hub from a new place* — ${address}`,
    },
    what: {
      password: () => '*What happened:* the right password was sent, but two-step sign-in has not been passed 10 minutes later. *They did not get in.*',
      failures: n => `*What happened:* signing in failed ${n} times within 24 hours, then succeeded. *They can use the Hub now.*`,
      newPlace: () => '*What happened:* a sign-in succeeded from a source not used in the last 30 days. *They can use the Hub now.*',
    },
    from: (where, known) => `*From:* ${where}${known ? '' : ' (no sign-in in the last 30 days)'}`,
    unknownPlace: 'country and network owner not known',
    lan: 'inside the LAN',
    proxy: '*Note:* sources cannot be told apart. This is the address of the proxy in front of the Hub. Put the proxy\'s address in the EGRESSVIEW_TRUST_PROXY setting to see the real ones.',
    advice: {
      password: '*What to do:* nothing, if you stopped partway yourself. If you cannot explain it, change the password.',
      failures: '*What to do:* nothing, if you mistyped it yourself. If you cannot explain it, change the password now and sign out the other devices under Logged-in Devices.',
      newPlace: '*What to do:* nothing, if you opened it yourself while out or on a new line. If you cannot explain it, change the password now and sign out the other devices under Logged-in Devices.',
      oidc: '*What to do:* nothing, if this was you or someone you allowed, signing in with Google. If you cannot explain it, sign that device out under Logged-in Devices and check that the Google account is safe.',
    },
    time: ts => `*Time:* ${fmtTime(ts, 'en')}`,
  },
};

// The network owner's name comes from a public registry: it must not become a
// link or a mention in Slack.
const slackText = text => String(text).replace(/[&<>]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch]);

function countryName(code, lang) {
  try { return new Intl.DisplayNames([lang === 'en' ? 'en' : 'ja'], { type: 'region' }).of(code); } catch { return code; }
}

function hubSignIn({ reason, address, network, country, org, failures, known, method, proxyUnknown, at }, lang = 'ja') {
  const L = SIGN_IN[lang] || SIGN_IN.ja;
  const place = network ? (network === 'LAN' ? L.lan : network)
    : [country && countryName(country, lang), org && slackText(org)].filter(Boolean).join(' / ') || L.unknownPlace;
  return [
    L.title[reason](address),
    L.what[reason](failures),
    proxyUnknown ? L.proxy : L.from(place, known),
    method === 'oidc' ? L.advice.oidc : L.advice[reason],
    L.time(at),
  ].join('\n');
}

const ROUTER_LOGIN = {
  ja: {
    lost: ip => `🔌 *ASUSルーターから情報を取れていません* — ${ip}`,
    restored: ip => `✅ *ASUSルーターから情報を取れるようになりました* — ${ip}`,
    since: ts => `*いつから:* ${fmtTime(ts, 'ja')}`,
    gap: (from, to) => `*取れていなかった時間:* ${fmtTime(from, 'ja')} 〜 ${fmtTime(to, 'ja')}`,
    effect: '*影響:* つながっている機器、通信の速さ、メッシュの状態が更新されません。Agentとほかのルーターの記録は続きます。',
    refused: '*すること:* ルーターがログインを断るため、自動で試すのを止めました。ルーターのパスワードを変えたなら、Hubの設定で入れ直してください。変えていなければ、ルーターの画面に入れるかを確かめ、同じ設定画面からつなぎ直してください。',
    retrying: '*すること:* Hubが自動でつなぎ直しています。ルーターの電源と、ルーターの画面に入れるかを確かめてください。つながったら、もう一度お知らせします。',
  },
  en: {
    lost: ip => `🔌 *Nothing can be read from the ASUS router* — ${ip}`,
    restored: ip => `✅ *The ASUS router can be read again* — ${ip}`,
    since: ts => `*Since:* ${fmtTime(ts, 'en')}`,
    gap: (from, to) => `*Nothing was read from:* ${fmtTime(from, 'en')} to ${fmtTime(to, 'en')}`,
    effect: '*What this means:* connected devices, their speeds and the mesh are not being updated. Agents and other routers are still recorded.',
    refused: '*What to do:* the router refuses the login, so the Hub has stopped trying. If you changed the router\'s password, enter the new one in the Hub\'s settings. If not, check that you can sign in to the router\'s own screens, then reconnect from the same settings.',
    retrying: '*What to do:* the Hub keeps trying to reconnect. Check that the router is on and that you can open its own screens. You will be told when it is back.',
  },
};

function routerLogin({ state, ip, since, at, gaveUp }, lang = 'ja') {
  const L = ROUTER_LOGIN[lang] || ROUTER_LOGIN.ja;
  if (state === 'restored') return [L.restored(ip), L.gap(since, at)].join('\n');
  return [L.lost(ip), L.since(since), L.effect, gaveUp ? L.refused : L.retrying].join('\n');
}

module.exports = { kevDigest, firmwareAffected, firmwareKev, outboundChange, relayService, routerExposure, decoyPort, cloudMetadata, hubSignIn, routerLogin };
