'use strict';

// What a search result says about each published document.
//
// Every guide used to carry the repository's one-line description, in English,
// on the Japanese pages too, so a search result could not say which question a
// page answers. The text lives here and not in the documents because GitHub
// renders front matter as a table above the page; prepare-pages-source.js adds
// it to the build copy only.
//
// `title` replaces the page's first heading in the <title> only, for guides
// whose heading does not say what the reader is trying to do.

const DOC_METADATA = Object.freeze({
  'README.md': { title: 'EgressView documentation', description: 'Setup guides, privacy notes and operating references for EgressView Hub and the Mac and Windows Agents, in English and Japanese.' },
  'agent-privacy.md': { description: 'Every outside service the EgressView Agent for macOS contacts, what it sends there, and when.' },
  'agent-privacy.ja.md': { description: 'Mac版EgressView Agentが利用する外部サービスと、送る内容、送信する条件を説明します。' },
  'agent-privacy-windows.md': { description: 'Every outbound connection the EgressView Agent for Windows makes, what it sends, and how it learns destination names.' },
  'agent-privacy-windows.ja.md': { description: 'Windows版EgressView Agentが行う外向き通信のすべてと、送る内容、通信先の名前の調べ方を説明します。' },
  'api-reference.md': { description: 'Reference for the EgressView Hub REST API: authentication, endpoints, requests and responses for local automation.' },
  'api-reference.ja.md': { description: 'EgressView HubのREST APIリファレンス。認証、エンドポイント、リクエストとレスポンスを説明します。' },
  'architecture.md': { description: 'How EgressView Hub collects from routers, keeps the source of each observation, and protects its database and API.' },
  'architecture.ja.md': { description: 'EgressView Hubがルーターから通信を集め、観測元を保ち、データベースとAPIを守る仕組みを説明します。' },
  'attack-mapping.md': { description: 'Which signs of an attack EgressView can show from connection metadata, the MITRE ATT&CK technique each relates to, and what each one misses.' },
  'attack-mapping.ja.md': { description: 'EgressViewが通信の記録から示せる攻撃の兆候を、MITRE ATT&CKの技術と対応づけ、条件と見逃すものまで説明します。' },
  'authentication.md': { description: 'Set up sign-in for EgressView Hub and open it safely from other machines through a reverse proxy, without locking yourself out.' },
  'authentication.ja.md': { description: 'EgressView Hubのログイン設定と、リバースプロキシ経由でほかの機器から安全に開く方法。自分を締め出さない構成を説明します。' },
  'configuration.md': { description: 'EgressView Hub settings that must be in place before it starts, such as the listening port and the database location.' },
  'configuration.ja.md': { description: '待ち受けポートやデータベースの置き場所など、EgressView Hubの起動前に決めておく設定を説明します。' },
  'conntrack-adapter-spec.md': { description: 'Which Linux conntrack output EgressView Hub accepts, and how it turns each line into a connection.' },
  'deployment-profiles.md': { description: 'Ways to run EgressView Hub on your own hardware, on AWS or on another cloud, with the same application and database.' },
  'deployment-profiles.ja.md': { description: 'EgressView Hubを手元のサーバー、AWS、ほかのクラウドで動かすときの構成を説明します。' },
  'frontend-dependencies.md': { description: 'For contributors: how the EgressView Hub web interface modules depend on each other.' },
  'guide-mac-apps.md': { description: 'See which apps on your Mac connect where: Activity Monitor, lsof and nettop for right now, and a free recorder for looking back.' },
  'guide-mac-apps.ja.md': { description: 'Macのアプリの通信先を調べる3つの方法。アクティビティモニタ、lsof・nettop、あとから確かめられる記録の取り方を説明します。' },
  'guide-windows-apps.md': { description: 'Find which Windows apps connect where using Resource Monitor and netstat, or record connections locally to investigate them later.' },
  'guide-windows-apps.ja.md': { description: 'Windowsのアプリの通信先を調べる方法。リソースモニター、netstatとPIDの確認、あとから調べるためのローカル記録を説明します。' },
  'guide-yamaha-rtx.md': { description: 'See where TVs, cameras and other devices behind a Yamaha RTX connect: a router command for right now, and a free recorder for looking back.' },
  'guide-yamaha-rtx.ja.md': { description: 'Yamaha RTX配下のテレビやカメラの通信先を見る2つの方法。いまを見るコマンドと、あとから機器ごとに見る記録の取り方を説明します。' },
  'manual-threat-investigation.md': { description: 'Look up a destination IP address in AbuseIPDB, VirusTotal and AlienVault OTX from EgressView Hub. Nothing is sent automatically.' },
  'manual-threat-investigation.ja.md': { description: '気になる通信先のIPアドレスを、EgressView HubからAbuseIPDB・VirusTotal・AlienVault OTXで調べる方法。自動では送信しません。' },
  'observation-soak.md': { description: 'For maintainers: a check that EgressView Hub records stay consistent after a database migration.' },
  'offline-distribution.md': { description: 'Install EgressView Hub from a signed package and run it without Internet access afterward.' },
  'offline-distribution.ja.md': { description: '署名付きパッケージでEgressView Hubを導入し、その後はインターネットに接続せずに動かす方法を説明します。' },
  'quality-report.md': { description: 'A periodic assessment of the EgressView code: what was checked, what was found, and what is still open.' },
  'quality-report.ja.md': { description: 'EgressViewのコード品質の定期評価。確認した範囲、見つかった問題、残っている課題を公開しています。' },
  'release-signing.md': { description: 'How EgressView release signing keys are created, kept and used, and how to check a release against them.' },
  'release-signing.ja.md': { description: 'EgressViewのリリース署名鍵の作成、保管、使用の手順と、リリースを照合する方法を説明します。' },
  'remote-mcp-oauth-evaluation.md': { description: 'Which authorization servers and MCP clients were evaluated for remote access to EgressView over OAuth, and the results.' },
  'remote-mcp-oauth-evaluation.ja.md': { description: 'EgressViewのリモートMCPで評価した、OAuth認可サーバーとMCPクライアントの互換性の結果です。' },
  'router-pollers.md': { description: 'For contributors: the interface EgressView Hub uses to read sessions from a router, and how to add another model.' },
  'running-as-a-service.md': { description: 'Keep EgressView Hub running: start it at boot and have it restarted when it stops.' },
  'running-as-a-service.ja.md': { description: 'EgressView Hubを常時動かす設定。起動時に自動で立ち上げ、止まったときに再起動させる方法を説明します。' },
  'setup-ai-insights.md': { description: 'Set up AI Insights in EgressView Hub and choose what, if anything, is sent to an AI service. The local figures work without AI.' },
  'setup-ai-insights.ja.md': { description: 'EgressView HubのAI洞察の設定方法。AIを使わなくても見られる集計と、AIへ送る内容の選び方を説明します。' },
  'setup-asus.md': { description: 'Prepare an ASUS WiFi access point so EgressView Hub can show which devices are connected, on which band, and their signal strength.' },
  'setup-asus.ja.md': { description: 'ASUSのWiFiアクセスポイントを準備し、接続中の端末、周波数帯、電波の強さをEgressView Hubで見る手順です。' },
  'setup-bedrock.md': { description: 'Use Amazon Bedrock for AI Insights in EgressView Hub without storing AWS credentials in EgressView.' },
  'setup-bedrock.ja.md': { description: 'EgressView HubのAI洞察でAmazon Bedrockを使う手順。AWSの認証情報はEgressViewに保存しません。' },
  'setup-cisco.md': { title: 'See where devices behind a Cisco IOS router connect — SSH setup', description: 'Enable SSH on a Cisco IOS router so EgressView Hub can show where each device behind it connects. Free and open source.' },
  'setup-cisco.ja.md': { title: 'Cisco IOSルーター配下の機器の通信先を見る — SSH設定ガイド', description: 'Cisco IOSルーターのSSHを設定し、配下の機器がどこと通信しているかをEgressView Hubで見る手順です。無料・オープンソース。' },
  'setup-conntrack.md': { description: 'Preview: read IPv4 NAT sessions over SSH from a Linux-based router with conntrack, and see them in EgressView Hub.' },
  'setup-conntrack.ja.md': { description: 'プレビュー版: conntrackを使えるLinux系ルーターからSSHでIPv4のNATセッションを読み、EgressView Hubで見る手順です。' },
  'setup-mcp.md': { title: 'Ask an AI assistant about your network — MCP server setup', description: 'Connect Claude, Cursor, Kiro, Zed or another MCP client to EgressView Hub and ask about your own network data.' },
  'setup-mcp.ja.md': { title: 'AIアシスタントに自分のネットワークを質問する — MCPサーバーの設定', description: 'Claude、Cursor、Kiro、ZedなどのMCPクライアントをEgressView Hubにつなぎ、自分のネットワークの記録を質問する手順です。' },
  'setup-yamaha.md': { title: 'See where devices behind a Yamaha RTX router connect — SSH setup', description: 'Enable SSH on a Yamaha RTX or NVR router so EgressView Hub can show where each device behind it connects. Free and open source.' },
  'setup-yamaha.ja.md': { title: 'Yamaha RTX配下の機器の通信先を見る — SSH設定ガイド', description: 'Yamaha RTX・NVRルーターのSSHを設定し、配下の機器がどこと通信しているかをEgressView Hubで見る手順です。無料・オープンソース。' },
});

/** The document with its language, description and title as front matter. */
function addDocMetadata(source, name) {
  const { title, description } = DOC_METADATA[name] || {};
  if (source.startsWith('---\n')) return source;
  // JSON strings are valid YAML, so a colon or quote in the text is safe.
  const lines = [`lang: ${name.endsWith('.ja.md') ? 'ja' : 'en'}`];
  if (title) lines.push(`title: ${JSON.stringify(title)}`);
  if (description) lines.push(`description: ${JSON.stringify(description)}`);
  if (name === 'README.md') lines.push('layout: default', 'permalink: /docs/');
  return `---\n${lines.join('\n')}\n---\n${source}`;
}

module.exports = { DOC_METADATA, addDocMetadata };
