# EgressView コード品質レポート

- **評価日**: 2026-12-12
- **評価基準**: 前回レポートは `fa8b93e6`。本サイクルは `5883f870` までを評価（486コミット、merge以外227）
- **バージョン**: Hub 1.12.0 ・ Agent for Mac 0.5.152 ・ Agent for Windows 0.1.190（**一般公開済み**）・ EgressView pack 2.2.0
- **Node.js**: >=22（CI: Linuxで 22 / 24 / 26、加えてWindowsで 22）。**macOSエージェント**: Swift 6 toolchain、最小 macOS 13。**Windowsエージェント**: .NET 10（C#）、WPF tray UI、Windowsサービス
- **評価方法**: 自動テスト、V8 coverage、静的解析、依存・secret scan、browser smoke、parser fuzzing、手動コードレビュー。クライアントは*それぞれのプラットフォーム*の基準で評価します。macOSエージェントはMacアプリ品質フレームワーク（§6）、WindowsエージェントはWindowsアプリ品質フレームワーク（§7）です

> SonarQubeとOpenSSFのスコアはリポジトリ内容からの推定で、公式scannerは実行していません。penetration testも対象外です。Windowsのビルド・MSI・サービス挙動は `windows-latest` でしか動かないため、§7は実行結果ではなくソースとCIの証跡から評価しています。HubのテストとmacOSエージェントのSwiftテストは、どちらも本レビューのためmacOS上で実行しました。

---

## 総合評価

**総合グレード: A**

CriticalまたはHighの不具合は見つかりませんでした。前サイクルが「エージェントが実機と実データに当たる期間」だったのに対し、今サイクルは**エージェントが見たものをHubが受け取って使う期間**でした。大きな出来事が3つあります。

1つめは、**Hubに各コンピューターの様子を見る画面ができた**ことです。新しいAgentタブは、Agentごとに、報告が届いた時間の割合、送った量と古すぎて送らなかった量、多く送ったアプリ、そのコンピューターに向けられたLAN内の探り、Hubが知っているそのコンピューターの情報（名前、OS、メーカー、機種）を出します。Mac・Windowsの両エージェントには、そのコンピューターの普段の外向き通信を監視時間単位で覚え、それより大幅に多い送信を「見ておく価値のある候補」として並べる機能が入りました。利用者が共有を選べば、その候補がHubに届き、Hubで「想定どおり」と答えるとエージェントへ戻ります。どちらの方向も**既定では送りません**。

2つめは、**依存の脆弱性に、PRを待たずに気づくようになった**ことです。毎日の本番依存監査（`dependency-audit.yml`）が10/22から動いていて、新しいadvisoryが出るとissueを開きます。それ以降、本番依存の更新を5回入れました。うち2つはhighのサービス妨害です。1つは`body-parser`で、MCPを公開しているHubでは認証より前にJSONを読むため、インターネットから届く位置にありました。もう1つは`engine.io`と`ws`で、リアルタイム接続のメモリを使い切らせることができました。

3つめは、**取り下げた版が0件だった**ことです。前回レポートは「Windowsのリリース検証が、リリース頻度に追いついていない」を中リスクとしていました。今サイクルはWindowsで35版（0.1.155→0.1.190）、Macで24版（0.5.128→0.5.152）を出し、取り下げ登録簿に加わった版はありません。ただし、利用者のPCで初めて見つかった不具合はありました。0.1.188は、組織インスタンスのポータルURLで別のRegionを使う環境で、AWSへのサインインに失敗しました（0.1.189で修正）。11/28には、1日の通知上限のせいで0.1.186と0.1.187の新版の知らせが出ませんでした（0.1.190で修正）。

**Coverageは改善しました。** `npm run test:coverage` の出力は**line 88.12%、branch 81.58%、function 84.65%**で、CI gate（83/79/80）との差は 5.1 / 2.6 / 4.7 ポイントです（前サイクルは 4.2 / 2.2 / 3.7）。Hubのテストは**3,359件**（3,357件成功、失敗0、skip 2）、macOSエージェントは**1,065件**（XCTest 1,055件のうちskip 3、加えてswift-testing 10件、失敗0）です。

悪い方向に動いたものは、前回と同じ2つです。公開されたWindows MSIは**いまも無署名**で、その代償が1つ増えました。スマート アプリ コントロールがオンのPCでは、Agentの画面が開きません。もう1つは、**Hubで1,000行を超えるモジュールが7つに増えた**ことです（前サイクルは5つ）。新しく加わったのは `src/routes/agents.js`（789→1,123行）と、新しいAgentタブの `public/js/agent-view.js`（1,016行）です。

| 評価軸 | 結果 | 判定 |
|---|---:|---|
| OWASP ASVS Level 1 | 14領域中14領域が適合または緩和済み | 完全適合 |
| OpenSSF Scorecard | 推定約9.6/10 | 変化なし。残る点にはOSS-Fuzzと第二レビュアーが必要 |
| ISO/IEC 25010 | 平均9.0/10 | 高品質。保守性がさらに1点下がった |
| Node.js Best Practices | 47/50 | 優秀。モジュールサイズで1点減 |
| Macアプリ品質（Appleプラットフォーム） | 推定9.2/10 | プラットフォームの作法をよく守っている |
| Windowsアプリ品質（Microsoftプラットフォーム） | 推定8.7/10 | 取り下げ0件。守る対象の成果物はまだ無署名 |
| SonarQube相当gate | 合格、coverageはA | High以上のblockerなし |

## レビュー結果

### 前回レポート（`fa8b93e6`基準）以降の変更

486コミット（merge以外227）。merge以外のコミットを領域別に見ると、Macエージェントがfeature 20件・fix 13件・リリース26件、Windowsエージェントがfeature 15件・fix 21件、Hubがfeature 24件・fix 37件・性能改善3件、依存更新が25件です。

| テーマ | 内容 | 証跡 |
|---|---|---|
| HubのAgentタブ | Agentごとの報告の届き方、送信量と古さで除いた量、アプリ別の送信量、向けられたLAN内の探り、コンピューターの情報。スマホ幅でも使える | `public/js/agent-view.js`、#908-#916、#935 |
| 外向き通信の候補（P3-194） | 両エージェントが普段の外向き通信を監視時間単位で覚え、大幅に多い送信を候補として並べる。共有を選んだ場合だけHubへ送り、Hubでの回答がエージェントへ戻る | `src/agent-outbound-candidates.js`、`PUT /api/agent/outbound-candidates` |
| LAN内の探り（P3-191） | エージェントのコンピューター上のプログラムがLANを探ったとき、またLAN内の機器がそのコンピューターを探ったときに、Hubが記録して通知する。通知の上限は再起動をまたいで保たれる | `src/lan-scan-detector.js`、`src/agent-inbound-probes.js` |
| 黙ったエージェントの通知 | ルーターがまだそのコンピューターを見ているのに、エージェントが15分届けていないときに通知する。8/18にMacが13時間記録しなかった件への答え | #882 |
| 脅威照合 | ThreatFoxのドメインとURLの指標を照合。abuse.chのAuth-Keyに対応し、鍵がなければその2フィードを飛ばして動き続ける。低確度の一致は1日1回だけ報告 | `src/threat-intel.js`、#852、#854、#849 |
| AI洞察 | Amazon BedrockをIAM Identity Center経由で使う（両エージェント）、質問が名指しした期間の分析、推論プロファイル単位のモデル一覧、Claude 5系の料金 | #990-#996、#1018 |
| 依存の監視 | 毎日の本番依存監査がissueを開く。それを受けて本番依存の更新が5回 | `dependency-audit.yml`、#846、#851、#869、#899、#989 |
| 古い観測の扱い | Hubが保持しない古さの観測を含むバッチを、丸ごと拒否せず、その観測だけ除いて受け取る。1週間以上オフラインだったエージェントが、更新なしで送信を再開できる | #922 |

### 主な改善点

- **エージェントが見たものが、Hubで読めるようになりました。** これまでHubに届いたエージェントの観測は、通信ログと機器一覧の行に混ざるだけでした。Agentタブは、1台のコンピューターについて「届いているか」「何が多く送ったか」「誰に探られたか」を1枚にまとめます。数字がどの期間のものかを画面に書くこと（#916）、「Mac」ではなく「コンピューター」と呼ぶこと（#982）、Windowsエージェントの候補とLAN内の探りも出すこと（#978）は、どれも出したあとに見つけて直したものです。
- **既定で送らない、を新しい送信にも守らせています。** 外向き通信の候補は、利用者のPCで何がどれだけ外へ出たかを含みます。両エージェントとも共有は明示的に有効にするまで始まらず、Hubで答えた内容は、利用者が共有を選んだエージェントにだけ戻ります。エージェントのプライバシー文書（`docs/agent-privacy.md`、`docs/agent-privacy-windows.md`）は、この送信とBedrockで接触するAWSのホストを列挙するよう更新されました。
- **障害の知らせを、障害が起きた場所の外から出します。** エージェントが止まると、エージェント自身はそれを知らせられません。#882はこれを、Hubの側で「ルーターはそのコンピューターを見ているのに、エージェントは届けていない」という2つの証跡の食い違いとして検知します。ルーターがない環境では、この通知は働きません。
- **外部サービスの変化に、止まらずに応じています。** abuse.chが鍵なしのダウンロードを410で拒否するようになったとき、Hubは鍵が無ければその2フィードを飛ばし、Feodo Tracker、Spamhaus DROP、以前に取得した分で照合を続けます。両エージェントも、部分的にしか取れなかったダウンロードで手元の指標を捨てなくなりました。
- **依存のadvisoryに、PRが来る前に気づきます。** これまで依存のadvisoryは、次のPRでRelease safety checksが落ちて初めて見えていました。毎日の監査がissueを開くようになってからは、advisoryが出た当日か翌日に修正のPRが入っています。

### 残余リスク

- **中・公開されたWindows MSIが無署名。** 資産名はいまも `EgressView-Agent-Windows-0.1.190-x64-unsigned.msi` で、署名付きマニフェストは `install: "manual"` のままです。今サイクルで分かった代償がもう1つあります。スマート アプリ コントロールがオンのPCでは、Agentの画面が開きません（README、Webサイト、導入ガイドに明記済み）。緩和策も入りました。Windowsエージェントは新しい版が出ると、画面の上部とWindowsの通知で知らせるようになり（0.1.190からは1日の通知上限にも数えません）、利用者が更新に気づけるようになりました。ただし入れるのは手動のままで、自己更新チェーンは今サイクルも一度も通っていません。
- **低・利用者のPCで初めて見つかる不具合が続いている。** 取り下げは0件でしたが、0.1.188のサインイン失敗と、0.1.186・0.1.187の知らせが出なかった件は、どちらも利用者のPCで見つかりました。前者は組織インスタンスのポータルURLという、テストに無かった形の入力でした。
- **低・CIのセキュリティ検査が、固定していないルールで動いている。** ASH本体はv3.5.7に固定していますが、semgrepのルール（`p/owasp-top-ten`）は実行のたびに最新を取ります。2026-12-12にルールが変わり、変更されていないWindowsの2ファイルについて誤検知が4件出て、mainとすべてのPRのCIが約4時間失敗しました。抑止は理由付きで追加済みです（#1019）。*評価後に修正済み:* ルールはsemgrep/semgrep-rulesの固定したコミットから取るようにしました（`.ash/semgrep-pin.json`）。
- **低・Windowsのテストの厳格さが、まだ他に追いついていない。** ソース25,922行に対してテスト6,834行で、比率は26%のままです。ランナーはいまも素の `Program.cs`（6,214行）で、最初の失敗で実行が終わります。Bedrockのテストだけが別ファイル（`BedrockTests.cs`）に分かれました。
- **低・プラットフォーム専用の検証。** Windowsのビルド・MSI・サービス挙動は `windows-latest` でしか動かないため、§7は実行結果ではなくソースとCIから評価しています。
- **低・保守性が悪い方向に動き続けている。** Hubで1,000行を超えるモジュールが7つになりました（前サイクルは5つ）。`src/db-migrate.js`（1,416）、`server.js`（1,317）、`src/devices.js`（1,229）、`src/routes/agents.js`（1,123）、`public/js/log.js`（1,065）、`src/history-queries.js`（1,017）、`public/js/agent-view.js`（1,016）です。`db-migrate.js` は設計上伸びるものなので構いません。前回名指しした `server.js` はさらに16%伸び、`src/routes/agents.js` は今サイクルの新機能を受けて42%伸びました。
- **低・1つの関心事が2つの実装に分かれている。** `WindowsCredentialVault.cs` が `EgressView.Agent.Core` と `EgressView.Agent.Ui` の2箇所にあり、同じストアを触っています。変化なし。
- **低・App Store経由ではない配布。** macOSエージェントはDeveloper ID署名・公証されたPKGとして出荷し、`dl.egressview.com` から自己更新します。
- **低・ルーター固有の収集はいまもfixture依存。** conntrack経路はCIで実在のテーブルから収集されますが、Yamaha・Cisco・ASUSの経路は記録済み出力に対する検証のままです。
- **低・supply chain。** `npm audit` は `better-sqlite3` のamalgamationに含まれるSQLite CVEを検出できません。この盲点は手動検証手順と共に文書化してあります。install scriptは無効のままです。

**前回レポートの中リスク「Windowsのリリース検証が、リリース頻度に追いついていない」を外しました。** 今サイクルは35版を出して取り下げが0件で、前サイクル（約50版で3件）と比べて、出したものを引っ込める事態が起きていません。利用者のPCで見つかる不具合は残っているので、低リスクとして書き直しています。

---

## 実測結果

| 検査 | 結果 |
|---|---|
| Hub unit test | 3,359件中**3,357件成功、失敗0、skip 2**（721 suite）。本レビューで実行。skip 2件は開いているファイルハンドルを調べるもので、macOSでは許されない方法のため（CIのLinuxでは実行されます） |
| macOSエージェントテスト | **1,065件、失敗0**（XCTest 1,055件のうちskip 3、加えてswift-testing 10件）。本レビューのためmacOS上で `swift test` を実行 |
| Windowsエージェントテスト | 単一のコンソールランナー（`Program.cs`、`BedrockTests.cs`、fixture 1本）に**1,016アサーション**。`windows-latest` のCIでのみ実行し、評価コミットで合格 |
| V8 coverage（`npm run test:coverage`、計装されたサーバサイドツリー） | **line 88.12%、branch 81.58%、function 84.65%** |
| CI coverage下限 | line 83%、branch 79%、function 80%。合格（差は 5.1 / 2.6 / 4.7 ポイント） |
| Parser fuzz test | **32件成功、失敗0**（短campaign。加えて6時間ごとに20分の継続campaignが走り、見つけた入力をcorpusにcommit） |
| Playwright browser smoke | CI gate合格。スマホ幅（320・375・横向き）の検査を含む |
| ESLint + Frontend HTML挿入監査 | 合格。`innerHTML` / `insertAdjacentHTML` 0件 |
| Production依存監査 | **脆弱性0件**。加えて毎日の監査が、新しいadvisoryでissueを開く |
| Windows NuGet監査 | `dotnet package list --vulnerable` の出力を解析するCI gate。**拒否すべき脆弱fixtureに対しても自ら走る** |
| Secret scan | 高確度secret・環境固有LAN IPなし。追跡DB・追跡symlinkの検査も合格 |
| ASH（Automated Security Helper） | **actionable finding 0件**（suppressed 153）。評価コミットのCIで確認 |
| GitHub Actions SHA pinning | **44/44**をfull commit SHAへpinned、0 unpinned |
| Hubの移植性 | unitテストをLinux（Node 22/24/26）**とWindows**（Node 22）で実行。offline-runtime配布とoffline portabilityは別のCIレーン |
| 本番image | ビルドして起動し、`/readyz` まで待ち、DBがvolume側にあってimage内には1つも無いことを確認 |
| ハードウェア経路のintegration | conntrack収集経路を、特権コンテナ内の実在のconntrackテーブルに対しSSH越しに検証 |
| macOSエージェントCI | `macos-agent.yml`（macOS）: `swift test`、app + System Extension の無署名 `xcodebuild`、System Extension identity gate |
| WindowsエージェントCI | `windows-latest`: `dotnet build`、NuGet監査、**無署名MSIビルド**、1つの版の再ビルドと取り下げ済み版を拒否するgate、全スクリプトのPowerShell構文検査、コアテストランナー、チャートのrender check、render-cost budget |
| リリース検証 | `release-gate.yml` が公開時・編集時・週次で公開リリースを検査。`release:publish` は資産をダウンロードした形で検証し、失敗時はdraftを残します。`publish-agent-release.js` は取り下げ登録簿にある版と、同じ版番号で中身の違うものを拒否 |

### コードベースメトリクス

| メトリクス | 値 |
|---|---:|
| Hub source行数（`server.js`、`src`、`public/js`） | 50,429（45,506） |
| Hub test行数（unit、integration、smoke、fuzz、portability） | 56,372（52,041） |
| macOSエージェント source行数（Swift、`Sources` + `Xcode`） | 36,038（29,529） |
| macOSエージェント test行数 / file | 18,517 / 110（15,401 / 97） |
| Windowsエージェント source行数（C#、`src`） | 25,922行 / 115ファイル（20,052 / 92） |
| Windowsエージェント test行数（C#） / アサーション | 6,834 / 1,016（5,214 / 790） |
| Windowsエージェント XAML / PowerShell行数 | 861 / 617（652 / 617） |
| Windowsエージェント プロジェクト数 | 3（`Core`、`Service`、`Ui`）+ tool 3 + テスト1 |
| Unit test file（Hub） | 287（267） |
| `src/` module | 173（159） |
| 1,000行を超えるHub module | **7**（5） |
| HTTP route（permission matrix） | 119（111） |
| MCP tool | 11 |
| Permission matrix entries | 130（122） |
| ルートのaccess内訳 | permission 100、authenticated 1、agent 8、public 10 |
| Agent認証ルート | ingest、token rotation、registration revoke、capabilities、geo-cache、threat-intel、outbound candidatesの受け取りと回答の返却 |
| Production依存package | 13 |
| `docs/`配下のMarkdown文書 | 47（45） |
| DB schemaバージョン | 31（31） |
| CI workflow / `ci.yml` 内のjob | 8 / 11（7 / 11） |
| `eval` / `new Function` ・ `innerHTML` / `insertAdjacentHTML` | 0 ・ 0 |
| CI Node.jsバージョン | 22、24、26（Linux）、22（Windows） |
| macOSエージェントバージョン | **0.5.152**、最小 macOS 13 |
| Windowsエージェントバージョン | **0.1.190**、.NET 10 |

括弧内は前回基準点 `fa8b93e6` の値です。今回は本レビューと同じコマンドで基準点を数え直したため、Hub test行数（前回の記載は52,142）とWindowsのアサーション数（同781）は前回の記載と少し違います。Windowsのtool数は、アイコン生成ツールを含めて数えています。

---

## 1. OWASP ASVS Level 1

**判定: 完全適合（14領域中14領域が適合または緩和済み）。**

| 領域 | 状態 | 証跡 |
|---|---|---|
| 認証 | Pass | 版管理されたKDF移行付きscrypt、timing-safe比較、256bitセッショントークン、遅延失敗、IP別ロックアウト、PKCE付きGoogle OIDC。エージェントのbearer secretはpepper付きHMAC-SHA256でhash化。macOS keychainは `AfterFirstUnlockThisDeviceOnly`。WindowsエージェントはbearerをCredential Managerに保管。エージェントのAWSサインインはIAM Identity Centerのデバイス認可で行い、パスワードはエージェントに渡りません |
| セッション管理 | Pass | hash化トークン、sliding expiry、revocation、パスワード変更時の処理、定期prune、ロール束縛セッション |
| アクセス制御 | Pass | 119のHTTPルートのうち、100がpermission gate、1が認証のみ、8がエージェント認証、10が公開。deny-by-defaultの境界をWebSocket handshakeにも同一に適用。matrix 130件。外向き通信の候補の2ルートも既存のエージェント認証を再利用し、新しいアクセス種別を開いていません |
| 入力検証 | Pass | JSON 64KB上限、エンドポイントmoduleでのstrict Zod、未知キー拒否、文字列/範囲の上限、SSRF guard。エージェント観測は入口でZod、保存時にSQLite CHECK制約。候補一覧は件数と各項目の大きさを入口で制限 |
| 暗号 | Pass | secretと相関には `randomBytes`/UUID、session/TOFU/principalHashにSHA-256、エージェント資格情報にHMAC-SHA256、timing-safe equality、MCPにRS256 JWT、Hubのリリース署名にKMS Ed25519。エージェント更新マニフェストには両プラットフォームで埋め込みEd25519鍵を使い、どちらも使用前に公開fingerprintと照合 |
| エラー処理 | Pass | 汎用500応答、stack非露出、request相関付きサーバログ。同じバッチの二重送信は500ではなくreplayとして応答（#933） |
| データ保護 | Pass | config・backup・TLS鍵をmode 0600。公開configとログからsecretを除外。資格情報はhashのみ保管。abuse.chのAuth-Keyは環境変数からのみ読み、ログに出しません。エージェントの候補共有は既定で無効 |
| 通信 | Pass | HTTPS/HSTS対応。OIDC callbackはsecure redirectを強制。MCP OAuthはHTTPS JWKS経由。エージェントの更新確認はcookieなしの一時セッション・最小User-Agent・デバイス識別子なしで行い、WindowsクライアントはパッケージURLをマニフェスト自身のオリジンに固定 |
| 悪意あるコード | Pass | evalなし。Frontend HTML挿入監査をCIで強制。AIの回答の太字表示もDOM APIで組み立て、HTML文字列を挿入しません |
| ファイル処理 | Pass | 上限付きupload、backup名の検証、traversal検査、restore/migrationのfail-closed。更新ダウンロードは宣言サイズ・累積合計・絶対上限の3つで制限 |
| API security | Pass | method固有ルート、strict schema、応答サイズ/時間上限、認証付きexport、MCP rate limiting。エージェントのingestは冪等で、書き込み中の再送もreplayとして扱う。HTTP面はpermission matrixから生成したOpenAPI文書で記述し、ずれたらテストが失敗 |
| 設定 | Pass | ハードコード資格情報なし、設定例、secret scan、本番でのdemo-mode拒否。エージェントのリリースビルドは禁止entitlementをビルド時に拒否 |
| ビジネスロジック | Pass | CSRF保護付きHttpOnly cookie、API identityへの明示的permissionトークン、試行回数制限付きの管理者承認enrollment、deny-by-default強制 |
| 監査とログ | Pass | 仮名化されたactorHash/principalHash付きのappend-only audit_events、24時間周期での180日retention、clientアドレスをキー化したMCP独立の監査ストア |

---

## 2. OpenSSF Scorecard（推定）

**推定スコア: 9.6/10。**

| Check | Score | 証跡 |
|---|---:|---|
| Pinned dependencies | 10 | GitHub Actions参照44件すべてをfull commit SHAへpin。ただしASHが実行時に取るsemgrepルールは固定されていない（残余リスク参照） |
| Token permissions | 10 | read-only既定。deploy workflowは必要分のみ拡張 |
| Dangerous workflow | 10 | `pull_request_target` なし |
| Binary artifacts | 10 | バイナリのコミットなし |
| Security policy | 10 | `SECURITY.md` と非公開脆弱性報告 |
| License | 10 | AGPL-3.0-only |
| SAST | 10 | ASH、secret scan、ESLint、HTML挿入監査、npm audit、Windowsエージェント向けNuGet監査 |
| Vulnerabilities | 10 | CIで本番 `npm audit` と `dotnet package list --vulnerable`、加えて毎日の本番依存監査がissueを開く。本レビューでは0件 |
| Dependency updates | 10 | npmとActionsへの週次Dependabot、`npm` の `min-release-age` によるinstall時下限。*評価後に追加:* WindowsエージェントのNuGetとコンテナのベースイメージもDependabotの対象にした（メジャー版は手で上げる）。毎日の監査は、WindowsのNuGetのlockファイル8件もOSV-Scannerで調べる |
| CI tests | 10 | PRごとにunit/coverage、parser fuzz、browser smoke（スマホ幅を含む）。LinuxでNode 22/24/26、Windowsで22。本番imageレーン、実conntrack統合、System Extension identity gate付きの専用macOS workflow |
| Maintained | 10 | 評価コミットまで活発なリリース・PR履歴 |
| Code review | 8 | 必須checkつきPRワークフロー。RBACとpermission matrixがレビュー基準を強制 |
| Fuzzing | 7 | parser fuzzingをPRごとに実行し、6時間ごとに20分のcampaignを回し、見つけた入力をcorpusに永続化。coverage-guidedなフィードバックがないため、残りの点はここで止まる |
| Signed releases | 9 | Hubリリースはdetached signatureとSLSA Build L2のprovenanceつきで、資産をダウンロードした形で検証し、公開時・編集時・週次に再検査される統合コマンドから公開。macOSエージェントはDeveloper ID署名・公証済み。両プラットフォームの更新マニフェストはEd25519署名済み。Windowsの**パッケージ**は無署名（§7） |

前回の推定から変化なし。毎日の依存監査は、すでに10点の項目を補強するものです。残る点には、coverage-guidedなfuzzing、第二レビュアー、Windowsパッケージの署名が必要です。

---

## 3. ISO/IEC 25010

| 品質特性 | Score | 強み | 残るgap |
|---|---:|---|---|
| 機能適合性 | 9 | 複数router収集、プロセス別帰属を持つ2つのエンドポイントエージェント、エージェント/ルーター相関、HubのAgentタブ、外向き通信の候補とその回答の往復、LAN内の探りの検知、ローカル脅威照合（ThreatFoxのドメイン・URLを含む）、AI洞察（Bedrockを含む）、export、MCP + OAuth | Linuxエージェントがない |
| 性能効率性 | 9 | 専用DBスレッド、WAL、batch、bounded summary、covering index、日次ロールアップ。今サイクルは履歴スナップショットを小さく適応的な単位で書き、起動時のquick checkと週次の完全検査を起動の外へ移した | 書き込みが1本であることが依然として容量の上限 |
| 互換性 | 9 | LinuxでNode 22/24/26・Windowsで22、JA/EN、Yamaha/Cisco/ASUS/conntrack、macOS 13+とWindowsのエージェント、Cognito compatibility profile、subpath proxy配下での正常動作 | Yamaha・Cisco・ASUSの収集は、記録済み出力に対する検証のまま |
| 使用性 | 9 | Responsive UI（スマホ幅のsmokeテストつき）、setup guide、自動検出、health診断、検知別通知スイッチ、Agentタブ、質問が名指しした期間を分析するAIチャット。Hubが更新されたことを開いている画面に知らせる | router側設定が依然として実際のオンボーディングコスト |
| 信頼性 | 9 | migration/restore/config/notes fail-closed、health/readiness、cancel、request ID、rate limiting、黙ったエージェントの通知、古い観測を含むバッチの部分受け入れ、二重送信のreplay応答。今サイクルは取り下げ0件 | 利用者のPCで初めて見つかる不具合が残る（0.1.188のサインイン、11/28の知らせ） |
| Security | 10 | OIDC/PKCE、RBAC、deny-by-default permission、CSRF、HttpOnly cookie、hash-only資格情報、管理者承認enrollment、MCP OAuth/JWKS、audit trail、rate limit、SSRF guard、統合された署名リリース工程、毎日の依存監査 | -- |
| 保守性 | **7** | 173のHub module、分割されたSwiftエージェント、3プロジェクトのWindows solution、3者すべてで厚いtest、permission matrix、parser fuzz | **1点減。** 1,000行超が5つから7つに。`server.js` はさらに16%、`src/routes/agents.js` は42%伸びた |
| 移植性 | 10 | Cloud非依存profile、KMS署名したportable source bundle、offline mode、version管理rollback、CIで検証する本番コンテナimage、コミット済みsystemd unit、Windowsでも動くHub自身のテスト | -- |

**平均: 9.0/10。** 前回の9.1から、保守性の1点分だけ下がりました。機能が増えたこと自体は良いことですが、その受け皿になったファイルが分割されないまま伸びています。

---

## 4. Node.js Best Practices

**準拠率: 47/50（94%）。**

- Domain、route、poller adapter、エージェントのingest/相関/threat-intel/候補/探りのmodule、DB bootstrap、auth middleware、browser renderingの責務を分離。今サイクルの新機能は、それぞれ独立したmodule（`agent-outbound-candidates.js`、`agent-inbound-probes.js`、`lan-scan-detector.js`）として入りました。
- DB処理が専用スレッドで動き、AIの文脈・通知・new-nodes一覧の読み取りも今サイクルでそちらへ移りました。event-loop watchdogは最後の受け皿として残ります。
- 外部async処理にtimeout/AbortSignal上限。脅威フィード解析はworkerで隔離し、フィードの取得に失敗しても復元済みの状態を保ちます。
- Loggerは `AsyncLocalStorage` で安全な `X-Request-Id` を付け、query stringは記録しません。
- Graceful shutdown、readiness、schema migration、config rollback、永続化失敗、permission enforcementをtest。
- HTTP面は `docs/openapi.json` に記述され、permission matrixから生成されます。再生成せずにルートを追加するとテストが失敗します。
- 本番 `Dockerfile` と `deploy/egressview.service` unitを提供し、CIがimageをビルドして起動します。
- ESLint、V8 coverage、LinuxでNode 22/24/26・Windowsで22、Playwright、parser fuzz、ASH、secret scan、dependency audit（PRごとと毎日）をgateにしています。
- 信頼できない入力は多層で検証します。エージェント観測は入口でZod、保存時にSQLite CHECK制約。
- SSRF保護はoutbound endpointを名前解決し、link-local/metadata/multicast/broadcastを拒否し、検査済みIPへ接続を固定してDNS rebindingを防ぎます。
- リリース整合性はKMS管理鍵をリポジトリ外のDNS TXTレコードにアンカー。取り下げ登録簿が、不良版の再ビルドと再公開を止めます。
- 依存のinstall scriptを無効化。native依存のaudit盲点は手動検証手順と共に文書化。

減点はモジュールサイズ（1,000行超が7ファイル。前回より1点多く減点）と、ハードウェアではなく記録済みfixtureに依存するルーター固有の収集経路に対してです。

---

## 5. SonarQube相当Quality Gate

| Metric | 結果 | Rating |
|---|---:|---|
| Reliability | HubにCritical/Highの既知不具合なし。今サイクルの取り下げは0件。本番Hubで記録された不具合は、同じバッチの二重送信への500が1回（データ欠損なし、#933で修正） | A |
| Security | 高確度secret・dependency findingなし。完全なRBAC、監査、SSRF保護、KMS Hub署名、統合された署名リリース工程、毎日の依存監査 | A |
| Maintainability | 成長が分割を追い越し続けている。1,000行超が5つから7つへ | A（下降傾向） |
| Coverage | line 88.12% / branch 81.58% / function 84.65%（CI gateが検査するスコープ） | A |
| Duplication | 手動・静的reviewで重大な新規重複なし。`WindowsCredentialVault` の2実装は例外のまま | A（推定） |

**Quality gate: 合格。**

### 主な保守性hotspot（Hub）

| File | 行数 | 評価 |
|---|---:|---|
| `src/db-migrate.js` | 1,416（1,416） | schema migration v1--v31。今サイクルはmigrationなし |
| `server.js` | 1,317（1,135） | bootstrapとdependency wiring。**さらに16%伸びた** |
| `src/devices.js` | 1,229（1,068） | device identity、persistence、merge lifecycle。エージェント由来の行の命名と除外で15%伸びた |
| `src/routes/agents.js` | 1,123（789） | エージェントのenrollment、承認、ingest、capabilities、geo-cache、threat-intel、候補のルート。**42%伸びて**1,000行を超えた |
| `public/js/log.js` | 1,065（1,065） | pagination、filter、renderが同居。変化なし |
| `src/history-queries.js` | 1,017（1,017） | 変化なし |
| `public/js/agent-view.js` | 1,016（--） | **新規。** Agentタブの描画。最初の版から1,000行を超えている |
| `src/history.js` | 956（894） | store orchestration |
| `src/agent-ingest-store.js` | 922（763） | エージェント観測の永続化とロールアップ保守 |
| `src/threat-intel.js` | 840（723） | フィード取得、解析スケジュール、永続化、判定。Auth-KeyとThreatFoxのドメイン・URLで伸びた |
| `src/routes/connections.js` | 791（791） | 通信ログ、summary、脅威件数のルート |
| `src/pollers/yamaha.js` | 742（710） | adapter parser周辺のstateful SSH lifecycle |

前回名指しした `log.js` と `history-queries.js` は伸びませんでしたが、分割もされていません。伸びたのは今サイクルの新機能を受けたファイルで、`src/routes/agents.js` と `public/js/agent-view.js` です。エージェントのルートは、enrollment・ingest・候補という性格の違う3つの面を1ファイルで持っていて、分ける境目ははっきりしています。

---

## 6. Macアプリ品質（Appleプラットフォーム）

本節はmacOSエージェントを**Macアプリとして**、Appleが「App Store経由ではないMacアプリ」に課す期待に照らして評価します。スコアはリポジトリ内容からの推定で、macOS専用のビルドと署名パイプラインはソースとCIから確認し、実行はしていません。Swiftのテスト群は本レビューのためmacOS上で**実行しました**。

**推定スコア: 9.2/10。**

| 評価軸 | Score | 証跡 | gap |
|---|---:|---|---|
| App Sandbox & hardened runtime | 10 | hostアプリとcontent filter拡張の双方が `app-sandbox = true` を宣言。リリースビルドは `--options runtime` で署名。共有app groupが唯一のIPC面 | -- |
| Entitlementの最小化 | 9 | hostは `network.client`、`system-extension.install`、`files.user-selected.read-write`（CSVエクスポート用）、content filter NE keyのみ。禁止entitlementをビルド時とZIP往復後の2回拒否 | エクスポートにuser-selected-fileは避けられない |
| 署名 & 公証 | 10 | `build-release.sh` がarchiveし、内側から外へ再署名し、`notarytool --wait`、staple、`spctl --assess`、往復したバイト列を再検証 | macOS専用。本レビューでは未実行 |
| Network/System Extension | 10 | **pass-only**の `NEFilterDataProvider`。トラフィックを保持もブロックもしない。今サイクルはローカルポートを得る前に失敗した送信の試みも記録するようになったが、判定は `.allow()` のまま | -- |
| 更新整合性 | 9 | DNSアンカー付きfingerprintの埋め込みEd25519鍵、JSON解析*前*の署名検証、厳密に新しい版のみ、size + SHA-256検査。パッケージの署名と公証はmacOSが開いたときに検査。更新後にアプリが起動しなかったことを利用者に知らせるようになった | Mac App Store経由ではないため、更新整合性のチェーンを自前で持つ |
| Privacy by design & privacy manifest | 10 | 復号せず、既定では接続の中身を読まない。候補のHub共有は明示的な有効化が必要。BedrockのためにMacが接触するAWSのホストを `docs/agent-privacy.md` に列挙。アプリと拡張の双方が `PrivacyInfo.xcprivacy` を同梱し、宣言のないAPIを使うとテストがビルドを失敗させる | -- |
| HIG & アクセシビリティ | 8 | `LSUIElement` のメニューバーアプリ。形で区別するtemplateアイコン、VoiceOverのaccessibility label、en/ja対応。Bedrockの設定を番号付きの3手順に整理 | より踏み込んだアクセシビリティ監査は今後の課題 |
| Reliability & observability | 9 | 黙った「記録停止」の検知、送信が止まった理由を画面の言語で表示、時計がずれているときは送信を控える、部分的なフィードのダウンロードで手元の指標を捨てない | 挙動の完全な検証はmacOS専用 |
| テスト容易性 | 9 | **Swiftテスト110ファイル（18,517行）。本レビューで1,065件をmacOS上で実行**（XCTest 1,055件のうちskip 3、加えてswift-testing 10件） | 署名・公証とデバイス上の挙動はunit testできない |

**際立つ点。** 今サイクルの新機能（候補の一覧、Hubへの共有、IAM Identity Center経由のBedrock）は、どれも「既定では何も外へ出さない」という既存の約束の内側に入りました。Bedrockのサインインは、パスワードをエージェントに渡さないデバイス認可で行い、サインインが切れても質問と設定を残したまま、インサイト画面から入り直せます。

**さらに進める余地。** 10月末にarm64とx86_64のユニバーサルビルドを入れましたが、macOS 13以降のIntel Macで実際に確かめる手段がないため、同じ日に取り消しました。リリースはApple silicon専用のままで、Intel Macの利用者には配っていません。

---

## 7. Windowsアプリ品質（Microsoftプラットフォーム）

本節はWindowsエージェントを**Windowsアプリとして**、「サービスをインストールして配布されるデスクトップエージェント」にプラットフォームが期待することに照らして評価します。§6の再採点ではなく、意図して*別の*フレームワークにしています。

**推定スコア: 8.7/10。** 各項目の点数は前回と同じです。良くなった点（取り下げ0件、更新の知らせ）と悪くなった点（スマート アプリ コントロールで画面が開かない）は、どちらも、署名がまだないという同じgapの周りで起きています。

| 評価軸 | Score | 証跡 | gap |
|---|---:|---|---|
| サービスIDと最小権限 | 10 | サービスは **`NT AUTHORITY\LocalService`** でインストール。収集に管理者権限は要らないので、要求しない | -- |
| IPC境界 | 9 | 名前付きパイプにACLを設定。Network SIDを明示的にDenyしてから、渡された1つのSIDにだけread/write/synchronizeを与える | 0.1.125の教訓（テストがクライアント側とサーバ側に同じSIDを渡していた）は記録済みで、今サイクルの再発はなし |
| 資格情報保管 | 9 | Hubのbearerとabuse.chのAuth-Keyは **Windows Credential Manager** へ | 同じストアを触るvault実装が、いまも2つ（`Core` と `Ui`） |
| インストーラーの正しさ | 9 | WiX、`Scope="perMachine"`、明示的な `ServiceInstall`/`ServiceControl`、データディレクトリを、サービスのアカウント・管理者・Agentの利用者本人（読み取りのみ）以外に閉じる権限設定。CIは毎PRでMSIをビルドし、1つの版の2度目のビルドを拒否 | 無署名でビルドされる |
| サービスのresilience | 9 | `util:ServiceConfig` がWindows自身の障害復旧を設定。送信キューのあふれた分を消さずに脇へ置く（0.1.171以降） | 計測スクリプトはCIではなく手で走らせるもの |
| Authenticodeと更新チェーン | 6 | 更新クライアントは完成していて、fail-closed。新しい版が出ると画面の上部とWindowsの通知で知らせ、0.1.190からはこの知らせを1日の通知上限に数えない | **MSIはいまも無署名。** マニフェストは `install: "manual"` で、自己更新チェーンは一度も通っていない。スマート アプリ コントロールがオンのPCでは画面が開かない |
| Privacy by design | 10 | Macエージェントと同じ抑制、Hub内でも同じ境界。候補の共有は既定で無効。診断のプライバシー安全性をテストでassert | -- |
| WindowsのUXとアクセシビリティ | 8 | Fluentテーマを持つWPF trayアプリ、en/ja対応。Macと共通の英語文言に対し、日本語も同じであることをテストで固定（今サイクルも1件、これで見つかって直した）。125%表示・ダークモードでの受け入れ確認で見つかった不具合を修正 | UI Automation / スクリーンリーダーの自動assertionがない |
| テスト容易性 | 8 | テスト6,834行・**1,016アサーション**。比率はソース25,922行に対して26%で、前回と同じ | ランナーはいまも素の `Program.cs` で、最初の失敗で実行が終わる |

**際立つ点。** 今サイクルは35版を出して、取り下げが0件でした。前サイクルの3件は、どれも利用者のPCに入れて初めて分かったものでした。今サイクルにも利用者のPCで見つかった不具合はありましたが、どれも次の版で直り、二度と入れてはいけない版は出ていません。

**さらに進める余地。** 署名が最大の課題であることは変わりません。署名があれば、完成している自己更新チェーンが動き始め、スマート アプリ コントロールのPCでも画面が開くようになります。その次は、テストランナーを本物のフレームワークにすること、そして2つの `WindowsCredentialVault` 実装を1つにまとめることです。

---

## 結論

評価コミット時点で、mainは文書化された自己ホスト型デプロイモデルに適しており、強固なマルチユーザーセキュリティ制御を備えています。データを変える操作はfail-closedで、deny-by-defaultの完全なRBACが強制され、MCPアクセスはrate limitingと監査つきでOAuth保護され、CriticalまたはHighの問題は残っていません。Coverageは88.12/81.58/84.65へ上がり、Hubのテストは3,359件、macOSエージェントのテストは1,065件になりました。

今サイクルの性格は、エージェントが見たものをHubが使えるようになったことです。Agentタブ、外向き通信の候補とその回答の往復、LAN内の探りの検知、黙ったエージェントの通知が入りました。新しい送信は、どれも既定で無効です。依存の脆弱性については、毎日の監査が、PRを待たずにadvisoryを見つけるようになりました。リリースでは、Windows 35版・Mac 24版を出して取り下げが0件でした。

悪い方向に動いたのは、前回と同じ2つです。無署名のWindows MSIは、完成している自己更新チェーンを遊ばせているうえに、スマート アプリ コントロールのPCでは画面を開かせません。Hubのモジュールは、1,000行超が5つから7つになりました。増えたのは今サイクルの新機能を受けたファイルで、分ける境目ははっきりしています。

残る改善として明確なのは、WindowsのAuthenticode署名、肥大した7モジュールのうち `server.js` と `src/routes/agents.js` の分割、Windowsランナーを本物のテストフレームワークにすること、ASHのsemgrepルールの固定、coverage-guided fuzzing、そしてYamaha・Cisco・ASUSの収集経路のハードウェア検証です。リリース上の懸念に近いのは最初の1つだけで、残りは要件に応じた強化です。変わらない留保は検証についてです。Windowsのテスト・MSIビルド・サービス挙動はWindows上でしか動かないため、§7はここでは実行結果ではなくソースとCIから評価しています。
