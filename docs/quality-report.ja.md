# EgressView コード品質レポート

- **評価日**: 2026-12-31
- **評価基準**: 前回レポートは `5883f870`。本サイクルは `c9ca9bff` までを評価（562コミット、merge以外298）
- **バージョン**: Hub 1.13.0 ・ Agent for Mac 0.5.195 ・ Agent for Windows 0.1.243（**一般公開済み**）・ EgressView pack 2.3.0
- **Node.js**: >=22（CI: Linuxで 22 / 24 / 26、加えてWindowsで 22）。**macOSエージェント**: Swift 6 toolchain、最小 macOS 13。**Windowsエージェント**: .NET 10（C#）、WPF tray UI、Windowsサービス
- **評価方法**: 自動テスト、V8 coverage、静的解析、依存・secret scan、browser smoke、parser fuzzing、手動コードレビュー。クライアントは*それぞれのプラットフォーム*の基準で評価します。macOSエージェントはMacアプリ品質フレームワーク（§6）、WindowsエージェントはWindowsアプリ品質フレームワーク（§7）です

> SonarQubeとOpenSSFのスコアはリポジトリ内容からの推定で、公式scannerは実行していません。penetration testも対象外です。Windowsのビルド・MSI・サービス挙動は `windows-latest` でしか動かないため、§7は実行結果ではなくソースとCIの証跡から評価しています。HubのテストとmacOSエージェントのSwiftテストは、どちらも本レビューのためmacOS上で実行しました。

---

## 総合評価

**総合グレード: A**

評価コミットの時点で、CriticalまたはHighの既知の不具合はありません。前サイクルは、エージェントが見たものをHubが使い始めた期間でした。今サイクルは、**見ておく価値のあるものをEgressViewが示し、その答えをどこまで信じてよいかも示すようになった期間**でした。大きな出来事が3つあります。

1つめは、**普段と違ったことを、利用者が気づくのを待たずに一覧で出すようになった**ことです。Hubと両エージェントは、機器やアプリが今日した、普段はしないことを、普段の値と並べて出します。Hubは、これまで見えなかったものも見るようになりました。ネットワークにある機器の悪用が確認された脆弱性、ルーターが外に開いたままにしている入口、普通は誰も使わないポートを試したLAN内の機器、そしてサインインせずにHub自身を探る訪問者です。

2つめは、**AIの回答を記録と突き合わせるようになった**ことです。回答は、確認したほうがよい・目立つ点はない・判断できない、のどれかの見立てで始まり、もとになった記録を開けます。Hubは、回答の中の数字を、AIに渡した数字と比べ、合わないものや渡していないものに印を付けます。回答が正しくなるわけではありませんが、作られた数字は見えるようになります。

3つめは、**公開中のHubに、サインインの前に応答する部分の脆弱性が見つかり、直す必要があった**ことです。`ws` のhighの脆弱性4件が12/31（日本時間）に公表されました。毎日の監査がこれを見つけ、その日のうちに修正をmainへ入れました（#1267）。**今回の版が置き換えるHub 1.12.2には、脆弱な版が残っています。**自分でHubを動かしている方は更新してください。監査は、修正のPRを自分で用意するところまで進みました（#1269）。この部分は手元のスクリプトでは再現できましたが、GitHub上で本物のadvisoryを相手に動いたことはまだありません。

**Coverageは改善しました。** `npm run test:coverage` の出力は**line 88.12%→89.99%、branch 81.58%→83.27%、function 84.65%→86.98%**で、CI gate（83/79/80）との差は 7.0 / 4.3 / 7.0 ポイントです（前サイクルは 5.1 / 2.6 / 4.7）。今回から `public/vendor/` を測定の対象から外しました。新しい地球儀のテストが同梱のd3ライブラリーを読み込み、使っていない関数までこのプロジェクトの分として数えられ（functionが64.73%）、Node 26でgateに落ちていたためです。Hubのテストは**3,915件**（3,913件成功、失敗0、skip 2）、macOSエージェントは**1,278件**（XCTest 1,268件のうちskip 3、加えてswift-testing 10件、失敗0）です。

良くならなかったものは、前回と同じです。公開されたWindows MSIは**いまも無署名**です。Hubで1,000行を超えるモジュールは**7つのまま**ですが、1つを除いてどれも伸びました。

| 評価軸 | 結果 | 判定 |
|---|---:|---|
| OWASP ASVS Level 1 | 14領域中14領域が適合または緩和済み | 完全適合 |
| OpenSSF Scorecard | 推定約9.6/10 | 変化なし。残る点にはcoverage-guidedなfuzzingと第二レビュアーが必要 |
| ISO/IEC 25010 | 平均9.0/10 | 高品質。変化なし |
| Node.js Best Practices | 47/50 | 優秀。モジュールサイズと、fixtureに頼るルーター経路で減点 |
| Macアプリ品質（Appleプラットフォーム） | 推定9.2/10 | プラットフォームの作法をよく守っている |
| Windowsアプリ品質（Microsoftプラットフォーム） | 推定8.7/10 | 取り下げ0件。守る対象の成果物はまだ無署名 |
| SonarQube相当gate | 合格、coverageはA | High以上のblockerなし |

## レビュー結果

### 前回レポート（`5883f870`基準）以降の変更

562コミット（merge以外298）。merge以外のコミットを領域別に見ると、Macエージェントがfeature 36件・fix 20件、Windowsエージェントがfeature 35件・fix 54件・性能改善3件、Hubがfeature 28件・fix 26件・性能改善5件です。Macは43版（0.5.153〜0.5.195）、Windowsは53版（0.1.191〜0.1.243）を出し、取り下げは0件でした。

| テーマ | 内容 | 証跡 |
|---|---|---|
| 普段と違ったこと | Hubは、機器と日ごとに、初めての国・ポート・サイト、同じ日に複数の機器が使い始めた宛先、量の変化を並べる。両エージェントは、今日、普段と違ったことを並べる | `src/daily-changes.js`、#1183、#1224、#1232 |
| 脆弱性の見張り | ルーターの版を公表済みのadvisoryと、Ciscoの版を悪用が確認された脆弱性の対象一覧と照合。LANで見た機器のメーカーがCISA KEVに加わったら知らせる | #1040-#1044 |
| 入口と、それを試す動き | ルーターが開いている入口を1時間ごとに設定から読む。両エージェントのEgressView Honeypots（ポートは開けない）。インターネットから届いた接続要求 | #1048、#1049、#1205 |
| Hubを探る相手 | サインインせずに試した接続元、探していたもの、狙った可能性のあるCVE | #1252、#1260-#1262 |
| サインイン | Web画面の2段階認証と、確かめたほうがよいサインインの知らせ | #1209、#1268 |
| AIの回答 | 見立てを先に出し、もとになった記録を開け、数字を記録と突き合わせる | #1203、#1237、#1239 |
| 繰り返す通知 | 1つの通知を1・7・30日止められる。検知は続く。止めた内容をエージェントとHubで共有できる | #1188、#1255 |
| Hubの停止 | 再起動のあとのログの書き戻しが、応答を止めなくなった。バックアップとデータベースの点検が順番に動く | #1242、#1254 |
| 依存 | `ws`、`hono`、ssh2 2.0。DependabotとOSV-ScannerがWindowsエージェントのNuGetも対象に。監査が修正を用意する | #1267、#1269 |

### 主な改善点

- **知らせが、分からないことも書くようになりました。** 脆弱性の見張りでメーカーが一致したときは、その機種が対象とは限らないと書きます。Hubを探る接続は、URLだけでは攻撃と決められないので、そのCVEを「狙った可能性」と書きます。量の比較は、記録が欠けている日があれば、見かけの増加を出さずに「比べられない」と出します。
- **意味のない通知を減らしました。** クラウドのサーバーが自分の認証情報を取りに行く通信を「マルウェアの配布」と知らせていて、あるネットワークでは7日間に1,389件ありました。いまはその内容の名前で、1日1回だけ知らせます（#1052）。他人のファイルを載せる大手の5サービスは、GitHubと同じく低確度にしました（#1190）。脅威フィードの1つが失敗しても、判定が行き来しなくなりました（#1170）。
- **本番のHubが止まりにくくなりました。** あるHubでは、1週間の再起動20回のうち10回で、そのあとに3〜12秒、何も応答しない時間がありました。記録は失われていません。原因は、共通の設定を使わずにデータベースを開いていた5つのモジュールでした（#1242）。
- **主要な収集経路の抜けが、ガイドを書く作業で見つかりました。** Yamahaルーター配下で172.16.0.0/12のLANを使うと、設定は成功するのに、機器がHubに一度も出ていませんでした（#1111）。
- **新しい送信は、オフで始まるか、一覧に書いています。** 止めた通知の共有、Windowsでの宛先の名前の読み取り、2段階認証は、オンにするまで動きません。AIへの質問に付くデータは増えました（アプリ別の量、おとりポートへの試み、脅威リストとの一致）。送る内容は事前に画面で見られます。Mac 0.5.185とWindows 0.1.226からは、質問のたびの確認をやめ、選んだクラウドのAIへすぐ送ります。プロバイダーを選んで有効にすることが同意にあたります。

### 残余リスク

- **中・公開されたWindows MSIが無署名。** 資産名はいまも `…-unsigned.msi` で、マニフェストは `install: "manual"` のままです。そのため自己更新チェーンは一度も通っておらず、スマート アプリ コントロールがオンのPCではAgentの画面が開きません。署名と自己更新は、費用の都合で保留しています。
- **低・利用者のPCで初めて見つかる不具合が続いている。** 取り下げは0件でしたが、公開後に次の不具合が見つかりました。画面を開いたままだと更新の確認が走らない（6.5日間確認なし。0.1.191で修正）、プロセスIDの使い回しで前のアプリの名前が付く（0.1.194）、起動直後の通信からアプリ名が外れて2行に分かれる（0.1.239）。Macでは、監視が再起動すると接続の名前が失われていました（0.5.194で修正）。
- **低・依存の修正を自動で用意する仕組みが、本番の場で動いたことがない。** スクリプトは実際の修正のlockファイルを完全に再現しますが、GitHubのjobはまだ本物のadvisoryに当たっていません。マージはしません。
- **低・Windowsのテストの厳格さが、まだ他に追いついていない。** ソース37,178行に対してテスト9,532行で、約26%のままです。テストは18ファイルに分かれましたが、1つのコンソールランナーが最初の失敗で止まるのは同じです。
- **低・プラットフォーム専用の検証。** Windowsのビルド・MSI・サービス挙動は `windows-latest` でしか動かないため、§7は実行結果ではなくソースとCIから評価しています。Windowsでの宛先の名前の読み取りは、Windows 11のPC 1台で測ったもので、VPNの使用中とWindows 10では未確認です。
- **低・実際の環境で確かめていないもの。** インターネットから届く接続要求は、作り物のパケットで試しただけで、インターネットに直接つながったコンピューターでは確かめていません。
- **低・保守性。** Hubで1,000行を超えるモジュールは7つで、前回と同じ顔ぶれです。`src/db-migrate.js`（1,416）、`server.js`（1,395）、`src/devices.js`（1,331）、`src/history-queries.js`（1,206）、`src/routes/agents.js`（1,202）、`public/js/log.js`（1,097）、`public/js/agent-view.js`（1,024）です。`src/history.js` は999行です。
- **低・1つの関心事が2つの実装に分かれている。** `WindowsCredentialVault.cs` が `EgressView.Agent.Core` と `EgressView.Agent.Ui` の2箇所にあり、同じストアを触っています。変化なし。
- **低・App Store経由ではない配布。** macOSエージェントはDeveloper ID署名・公証されたPKGとして出荷し、`dl.egressview.com` から自己更新します。
- **低・ルーター固有の収集はいまもfixture依存。** conntrack経路はCIで実在のテーブルから収集されますが、Yamaha・Cisco・ASUSの経路は記録済み出力に対する検証のままです。172.16.0.0/12の抜けが見えなかったのも、このためです。
- **低・supply chain。** `npm audit` は `better-sqlite3` のamalgamationに含まれるSQLite CVEを検出できません。この盲点は手動検証手順と共に文書化してあります。install scriptは無効のままです。*前回から解消:* ASHが使うsemgrepのルールは、固定したコミットから取るようにしました。

---

## 実測結果

| 検査 | 結果 |
|---|---|
| Hub unit test | 3,915件中**3,913件成功、失敗0、skip 2**（839 suite）。本レビューで実行。skip 2件は開いているファイルハンドルを調べるもので、macOSでは許されない方法のため（CIのLinuxでは実行されます） |
| macOSエージェントテスト | **1,278件、失敗0**（XCTest 1,268件のうちskip 3、加えてswift-testing 10件）。本レビューのためmacOS上で `swift test` を実行 |
| Windowsエージェントテスト | 18ファイルに**1,339アサーション**。1つのコンソールランナーで動く。`windows-latest` のCIでのみ実行し、評価コミットで合格 |
| V8 coverage（`npm run test:coverage`、`public/vendor/` を除く） | **line 89.99%、branch 83.27%、function 86.98%** |
| CI coverage下限 | line 83%、branch 79%、function 80%。合格（差は 7.0 / 4.3 / 7.0 ポイント） |
| Parser fuzz test | **32件成功、失敗0**（短campaign。加えて6時間ごとに20分の継続campaignが走り、見つけた入力をcorpusにcommit） |
| Playwright browser smoke | CIで**140件成功、skip 1**（前回88件）。スマホ幅（320・375・横向き）の検査を含む |
| ESLint + Frontend HTML挿入監査 | 合格。`innerHTML` / `insertAdjacentHTML` 0件 |
| Production依存監査 | **脆弱性0件**。加えて毎日の監査が、新しいadvisoryでissueを開き、人がマージする修正を用意する |
| Windows NuGet監査 | `dotnet package list --vulnerable` の出力を解析するCI gate。**拒否すべき脆弱fixtureに対しても自ら走る** |
| Secret scan | 高確度secret・環境固有LAN IPなし。追跡DB・追跡symlinkの検査も合格 |
| ASH（Automated Security Helper） | **actionable finding 0件**（suppressed 171）。評価コミットのCIで確認 |
| GitHub Actions SHA pinning | **47/47**をfull commit SHAへpinned、0 unpinned |
| Hubの移植性 | unitテストをLinux（Node 22/24/26）**とWindows**（Node 22）で実行。offline-runtime配布とoffline portabilityは別のCIレーン |
| 本番image | ビルドして起動し、`/readyz` まで待ち、DBがvolume側にあってimage内には1つも無いことを確認 |
| ハードウェア経路のintegration | conntrack収集経路を、特権コンテナ内の実在のconntrackテーブルに対しSSH越しに検証 |
| macOSエージェントCI | `macos-agent.yml`（macOS）: `swift test`、app + System Extension の無署名 `xcodebuild`、System Extension identity gate |
| WindowsエージェントCI | `windows-latest`: `dotnet build`、NuGet監査、**無署名MSIビルド**、1つの版の再ビルドと取り下げ済み版を拒否するgate、全スクリプトのPowerShell構文検査、コアテストランナー、チャートのrender check、render-cost budget |
| リリース検証 | `release-gate.yml` が公開時・編集時・週次で公開リリースを検査。`release:publish` は資産をダウンロードした形で検証し、失敗時はdraftを残します。`publish-agent-release.js` は取り下げ登録簿にある版と、同じ版番号で中身の違うものを拒否 |

### コードベースメトリクス

| メトリクス | 値 |
|---|---:|
| Hub source行数（`server.js`、`src`、`public/js`） | 64,053（50,429） |
| Hub test行数（unit、integration、smoke、fuzz、portability） | 66,322（56,473） |
| macOSエージェント source行数（Swift、`Sources` + `Xcode`） | 47,893（36,038） |
| macOSエージェント test行数 / file | 22,592 / 130（18,517 / 110） |
| Windowsエージェント source行数（C#、`src`） | 37,178行 / 169ファイル（25,922 / 115） |
| Windowsエージェント test行数（C#） / アサーション | 9,532 / 1,339（6,834 / 1,016） |
| Windowsエージェント XAML / PowerShell行数 | 1,657 / 725（861 / 617） |
| Windowsエージェント プロジェクト数 | 3（`Core`、`Service`、`Ui`）+ tool 3 + テスト1 |
| Unit test file（Hub） | 333（287） |
| `src/` module | 213（173） |
| 1,000行を超えるHub module | **7**（7） |
| HTTP route（permission matrix） | 137（119） |
| MCP tool | 11 |
| Permission matrix entries | 148（130） |
| ルートのaccess内訳 | permission 116、authenticated 1、agent 10、public 10 |
| Agent認証ルート | ingest、token rotation、registration revoke、capabilities、geo-cache、threat-intel、outbound candidatesの受け取りと回答の返却、止めた通知の受け取りと返却 |
| Production依存package | 13 |
| `docs/`配下のMarkdown文書 | 53（47） |
| DB schemaバージョン | 31（31） |
| CI workflow / `ci.yml` 内のjob | 8 / 11（8 / 11） |
| `eval` / `new Function` ・ `innerHTML` / `insertAdjacentHTML` | 0 ・ 0 |
| CI Node.jsバージョン | 22、24、26（Linux）、22（Windows） |
| macOSエージェントバージョン | **0.5.195**、最小 macOS 13 |
| Windowsエージェントバージョン | **0.1.243**、.NET 10 |

括弧内は前回基準点 `5883f870` の値です。本レビューと同じコマンドで数え直したため、Hub test行数は前回の記載（56,372）と少し違います。Windowsのtool数は、アイコン生成ツールを含めて数えています。

---

## 1. OWASP ASVS Level 1

**判定: 完全適合（14領域中14領域が適合または緩和済み）。**

| 領域 | 状態 | 証跡 |
|---|---|---|
| 認証 | Pass | 版管理されたKDF移行付きscrypt、timing-safe比較、256bitセッショントークン、遅延失敗、IP別ロックアウト、PKCE付きGoogle OIDC、Web画面の管理者向けの任意の2段階認証（TOTPと1回限りのバックアップコード）。APIトークンとGoogleサインインは2段階認証の対象外。エージェントのbearer secretはpepper付きHMAC-SHA256でhash化。macOS keychainは `AfterFirstUnlockThisDeviceOnly`。WindowsエージェントはbearerをCredential Managerに保管。エージェントのAWSサインインはIAM Identity Centerのデバイス認可で行い、パスワードはエージェントに渡りません |
| セッション管理 | Pass | hash化トークン、sliding expiry、revocation、パスワード変更時の処理、定期prune、ロール束縛セッション |
| アクセス制御 | Pass | 137のHTTPルートのうち、116がpermission gate、1が認証のみ、10がエージェント認証、10が公開。deny-by-defaultの境界をWebSocket handshakeにも同一に適用。matrix 148件。止めた通知の2ルートも既存のエージェント認証を再利用し、新しいアクセス種別を開いていません |
| 入力検証 | Pass | JSON 64KB上限、エンドポイントmoduleでのstrict Zod、未知キー拒否、文字列/範囲の上限、SSRF guard。エージェント観測は入口でZod、保存時にSQLite CHECK制約。候補一覧は件数と各項目の大きさを入口で制限 |
| 暗号 | Pass | secretと相関には `randomBytes`/UUID、session/TOFU/principalHashにSHA-256、エージェント資格情報にHMAC-SHA256、timing-safe equality、MCPにRS256 JWT、Hubのリリース署名にKMS Ed25519。エージェント更新マニフェストには両プラットフォームで埋め込みEd25519鍵を使い、どちらも使用前に公開fingerprintと照合 |
| エラー処理 | Pass | 汎用500応答、stack非露出、request相関付きサーバログ。同じバッチの二重送信は500ではなくreplayとして応答（#933） |
| データ保護 | Pass | config・backup・TLS鍵をmode 0600。公開configとログからsecretを除外。資格情報はhashのみ保管。abuse.chのAuth-Keyは環境変数からのみ読み、ログに出しません。エージェントの候補と止めた通知の共有は既定で無効。Hubを探った相手の記録に、query stringと本文は残しません |
| 通信 | Pass | HTTPS/HSTS対応。OIDC callbackはsecure redirectを強制。MCP OAuthはHTTPS JWKS経由。エージェントの更新確認はcookieなしの一時セッション・最小User-Agent・デバイス識別子なしで行い、WindowsクライアントはパッケージURLをマニフェスト自身のオリジンに固定 |
| 悪意あるコード | Pass | evalなし。Frontend HTML挿入監査をCIで強制。AIの回答の太字表示もDOM APIで組み立て、HTML文字列を挿入しません |
| ファイル処理 | Pass | 上限付きupload、backup名の検証、traversal検査、restore/migrationのfail-closed。更新ダウンロードは宣言サイズ・累積合計・絶対上限の3つで制限 |
| API security | Pass | method固有ルート、strict schema、応答サイズ/時間上限、認証付きexport、MCP rate limiting。エージェントのingestは冪等で、書き込み中の再送もreplayとして扱う。HTTP面はpermission matrixから生成したOpenAPI文書で記述し、ずれたらテストが失敗 |
| 設定 | Pass | ハードコード資格情報なし、設定例、secret scan、本番でのdemo-mode拒否。エージェントのリリースビルドは禁止entitlementをビルド時に拒否 |
| ビジネスロジック | Pass | CSRF保護付きHttpOnly cookie、API identityへの明示的permissionトークン、試行回数制限付きの管理者承認enrollment、deny-by-default強制 |
| 監査とログ | Pass | 仮名化されたactorHash/principalHash付きのappend-only audit_events、24時間周期での180日retention、clientアドレスをキー化したMCP独立の監査ストア。サインインせずに試した接続元を管理者に一覧で見せ、確かめたほうがよいサインインを知らせます |

---

## 2. OpenSSF Scorecard（推定）

**推定スコア: 9.6/10。**

| Check | Score | 証跡 |
|---|---:|---|
| Pinned dependencies | 10 | GitHub Actions参照47件すべてをfull commit SHAへpin。ASHが使うsemgrepルールも固定したコミットから取る |
| Token permissions | 10 | read-only既定。deploy workflowは必要分のみ拡張 |
| Dangerous workflow | 10 | `pull_request_target` なし |
| Binary artifacts | 10 | バイナリのコミットなし |
| Security policy | 10 | `SECURITY.md` と非公開脆弱性報告 |
| License | 10 | AGPL-3.0-only |
| SAST | 10 | ASH、secret scan、ESLint、HTML挿入監査、npm audit、Windowsエージェント向けNuGet監査 |
| Vulnerabilities | 10 | CIで本番 `npm audit` と `dotnet package list --vulnerable`、加えて毎日の本番依存監査がissueを開き、修正を用意する。本レビューでは0件 |
| Dependency updates | 10 | npmとActionsへの週次Dependabot、`npm` の `min-release-age` によるinstall時下限。WindowsエージェントのNuGetとコンテナのベースイメージもDependabotの対象（メジャー版は手で上げる）。毎日の監査は、WindowsのNuGetのlockファイル8件もOSV-Scannerで調べる |
| CI tests | 10 | PRごとにunit/coverage、parser fuzz、browser smoke（スマホ幅を含む）。LinuxでNode 22/24/26、Windowsで22。本番imageレーン、実conntrack統合、System Extension identity gate付きの専用macOS workflow |
| Maintained | 10 | 評価コミットまで活発なリリース・PR履歴 |
| Code review | 8 | 必須checkつきPRワークフロー。RBACとpermission matrixがレビュー基準を強制 |
| Fuzzing | 7 | parser fuzzingをPRごとに実行し、6時間ごとに20分のcampaignを回し、見つけた入力をcorpusに永続化。coverage-guidedなフィードバックがないため、残りの点はここで止まる |
| Signed releases | 9 | Hubリリースはdetached signatureとSLSA Build L2のprovenanceつきで、資産をダウンロードした形で検証し、公開時・編集時・週次に再検査される統合コマンドから公開。macOSエージェントはDeveloper ID署名・公証済み。両プラットフォームの更新マニフェストはEd25519署名済み。Windowsの**パッケージ**は無署名（§7） |

前回の推定から変化なし。semgrepルールの固定とDependabotの対象の拡大は、すでに10点の項目を補強するものです。残る点には、coverage-guidedなfuzzing、第二レビュアー、Windowsパッケージの署名が必要です。

---

## 3. ISO/IEC 25010

| 品質特性 | Score | 強み | 残るgap |
|---|---:|---|---|
| 機能適合性 | 9 | 複数router収集、プロセス別帰属を持つ2つのエンドポイントエージェント、エージェント/ルーター相関、HubのAgentタブ、普段と違ったこと、脆弱性の見張り、ルーターの入口、おとりポート、Hubを探った相手、LAN内の探りの検知、ローカル脅威照合（ThreatFoxのドメイン・URLを含む）、数字を記録と突き合わせるAI洞察（Bedrockを含む）、export、MCP + OAuth | Linuxエージェントがない |
| 性能効率性 | 9 | 専用DBスレッド、WAL、batch、bounded summary、covering index、日次ロールアップ。今サイクルは脅威照合を小分けにし、バックアップと点検を順番に動かし、統計タブの地図がブラウザで使うCPUを1コアの約93%から約10%へ下げた | 書き込みが1本であることが依然として容量の上限。5GBのデータベースでは、夜間の点検中に応答が遅くなることがまだある |
| 互換性 | 9 | LinuxでNode 22/24/26・Windowsで22、JA/EN、Yamaha/Cisco/ASUS/conntrack、macOS 13+とWindowsのエージェント、Cognito compatibility profile、subpath proxy配下での正常動作 | Yamaha・Cisco・ASUSの収集は、記録済み出力に対する検証のまま |
| 使用性 | 9 | Responsive UI（スマホ幅のsmokeテストつき）、setup guide、自動検出、health診断、検知別通知スイッチ、Agentタブ、質問が名指しした期間を分析するAIチャット。種類ごと切らずに、1つの通知だけを止められる | router側設定が依然として実際のオンボーディングコスト |
| 信頼性 | 9 | migration/restore/config/notes fail-closed、health/readiness、cancel、request ID、rate limiting、黙ったエージェントの通知、古い観測を含むバッチの部分受け入れ、二重送信のreplay応答、失敗した脅威フィードの取り直し。今サイクルは取り下げ0件 | 利用者のPCで初めて見つかる不具合が残る（残余リスク参照） |
| Security | 10 | OIDC/PKCE、RBAC、deny-by-default permission、CSRF、HttpOnly cookie、hash-only資格情報、管理者承認enrollment、MCP OAuth/JWKS、audit trail、rate limit、SSRF guard、統合された署名リリース工程、毎日の依存監査、任意の2段階認証 | -- |
| 保守性 | **7** | 213のHub module、分割されたSwiftエージェント、3プロジェクトのWindows solution、3者すべてで厚いtest、permission matrix、parser fuzz | 変化なし。新機能は40の新しいmoduleとして入り、1,000行超は7つのままだが、そのうち6つが伸びた。`src/history-queries.js` は19% |
| 移植性 | 10 | Cloud非依存profile、KMS署名したportable source bundle、offline mode、version管理rollback、CIで検証する本番コンテナimage、コミット済みsystemd unit、Windowsでも動くHub自身のテスト | -- |

**平均: 9.0/10。** 変化なし。新機能を大きなファイルの外に置くことは前回よりできましたが、大きなファイルの分割は1つもしていません。

---

## 4. Node.js Best Practices

**準拠率: 47/50（94%）。**

- Domain、route、poller adapter、エージェントのingest/相関/threat-intel/候補/探りのmodule、DB bootstrap、auth middleware、browser renderingの責務を分離。今サイクルの新機能は、それぞれ独立したmodule（たとえば `daily-changes.js`）として入りました。
- DB処理が専用スレッドで動き、今サイクルで、ログの書き戻しもすべての接続でそちらへ移りました。event-loop watchdogは最後の受け皿として残ります。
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

減点はモジュールサイズ（1,000行超が7ファイル。前回と同じ）と、ハードウェアではなく記録済みfixtureに依存するルーター固有の収集経路に対してです。

---

## 5. SonarQube相当Quality Gate

| Metric | 結果 | Rating |
|---|---:|---|
| Reliability | HubにCritical/Highの既知不具合なし。今サイクルの取り下げは0件。ある本番Hubで、再起動の半分のあとに3〜12秒の停止があり（記録の欠損なし）、原因を突き止めて#1242で修正 | A |
| Security | 高確度secret・dependency findingなし。完全なRBAC、監査、SSRF保護、KMS Hub署名、統合された署名リリース工程、修正を用意する毎日の依存監査 | A |
| Maintainability | 1,000行超は前回と同じ7つ。うち6つが伸びた | A（下降傾向） |
| Coverage | line 89.99% / branch 83.27% / function 86.98%（CI gateが検査するスコープ） | A |
| Duplication | 手動・静的reviewで重大な新規重複なし。`WindowsCredentialVault` の2実装は例外のまま | A（推定） |

**Quality gate: 合格。**

### 主な保守性hotspot（Hub）

| File | 行数 | 評価 |
|---|---:|---|
| `src/db-migrate.js` | 1,416（1,416） | schema migration v1--v31。今サイクルはmigrationなし |
| `server.js` | 1,395（1,317） | bootstrapとdependency wiring。6%伸びた |
| `src/devices.js` | 1,331（1,229） | device identity、persistence、merge lifecycle。アドレスの次の持ち主へ名前を引き継がないようにして8%伸びた |
| `src/history-queries.js` | 1,206（1,017） | 通信ログと集計の読み取り。**19%伸びて**、7つの中で最大 |
| `src/routes/agents.js` | 1,202（1,123） | エージェントのenrollment、承認、ingest、capabilities、geo-cache、threat-intel、候補、止めた通知のルート。7%伸びた |
| `public/js/log.js` | 1,097（1,065） | pagination、filter、renderが同居 |
| `public/js/agent-view.js` | 1,024（1,016） | Agentタブの描画 |
| `src/history.js` | 999（956） | store orchestration。1,000行の直前 |
| `src/response-contracts.js` | 985 | APIの応答の形の検査 |
| `src/notifier.js` | 972 | 通知の文面と送信 |
| `src/threat-intel.js` | 963（840） | フィード取得、取り直し、解析スケジュール、永続化、判定 |
| `src/agent-ingest-store.js` | 942（922） | エージェント観測の永続化とロールアップ保守 |

7つのうち、分割したものはありません。前回挙げた境目もそのままです。`src/routes/agents.js` は、enrollment、ingest、そしてエージェントとHubが分け合う情報を1ファイルで持っています。`src/history.js` は、次の変更で8つめになります。

---

## 6. Macアプリ品質（Appleプラットフォーム）

本節はmacOSエージェントを**Macアプリとして**、Appleが「App Store経由ではないMacアプリ」に課す期待に照らして評価します。スコアはリポジトリ内容からの推定で、macOS専用のビルドと署名パイプラインはソースとCIから確認し、実行はしていません。Swiftのテスト群は本レビューのためmacOS上で**実行しました**。

**推定スコア: 9.2/10。**

| 評価軸 | Score | 証跡 | gap |
|---|---:|---|---|
| App Sandbox & hardened runtime | 10 | hostアプリとcontent filter拡張の双方が `app-sandbox = true` を宣言。リリースビルドは `--options runtime` で署名。共有app groupが唯一のIPC面 | -- |
| Entitlementの最小化 | 9 | hostは `network.client`、`system-extension.install`、`files.user-selected.read-write`（CSVエクスポート用）、content filter NE keyのみ。禁止entitlementをビルド時とZIP往復後の2回拒否 | エクスポートにuser-selected-fileは避けられない |
| 署名 & 公証 | 10 | `build-release.sh` がarchiveし、内側から外へ再署名し、`notarytool --wait`、staple、`spctl --assess`、往復したバイト列を再検証 | macOS専用。本レビューでは未実行 |
| Network/System Extension | 10 | **pass-only**の `NEFilterDataProvider`。トラフィックを保持もブロックもしない。判定はすべて `.allow()` のまま | -- |
| 更新整合性 | 9 | DNSアンカー付きfingerprintの埋め込みEd25519鍵、JSON解析*前*の署名検証、厳密に新しい版のみ、size + SHA-256検査。パッケージの署名と公証はmacOSが開いたときに検査。新しい版が出ると、通知と画面の上部で知らせる | Mac App Store経由ではないため、更新整合性のチェーンを自前で持つ |
| Privacy by design & privacy manifest | 10 | 復号せず、既定では接続の中身を読まない。候補と止めた通知のHubとの共有は、明示的な有効化が必要。BedrockのためにMacが接触するAWSのホストを `docs/agent-privacy.md` に列挙。アプリと拡張の双方が `PrivacyInfo.xcprivacy` を同梱し、宣言のないAPIを使うとテストがビルドを失敗させる | -- |
| HIG & アクセシビリティ | 8 | メニューバーに常駐し、ウィンドウを開いている間はDockとCommand-Tabに出て、専用のメニューを持つ。全体でコピーと貼り付けができる。形で区別するtemplateアイコン、VoiceOverのaccessibility label、en/ja対応 | より踏み込んだアクセシビリティ監査は今後の課題 |
| Reliability & observability | 9 | 黙った「記録停止」の検知、送信が止まった理由を画面の言語で表示、時計がずれているときは送信を控える、Hubが止まっている間の接続をさらに20万件まで取っておき、送信が止まった時間を一覧にする | 挙動の完全な検証はmacOS専用 |
| テスト容易性 | 9 | **Swiftテスト130ファイル（22,592行）。本レビューで1,278件をmacOS上で実行**（XCTest 1,268件のうちskip 3、加えてswift-testing 10件） | 署名・公証とデバイス上の挙動はunit testできない |

**際立つ点。** 常駐アプリとして、ディスクへの書き込みとCPUの使用を不具合と同じように扱いました。地球儀は線を毎回引かずに画像から描き、長い期間の表示は更新の間隔を延ばしました。また、メニューバーだけのアプリではなくなりました。ウィンドウを開いている間はふつうのMacアプリとして振る舞い、Command-Qはウィンドウだけを閉じて、記録は続けます。

**さらに進める余地。** リリースはApple silicon専用のままです。ユニバーサルビルドを確かめられる、macOS 13以降のIntel Macがないためです。VoiceOverは、labelとテストはありますが、動いているアプリを通しで確かめてはいません。

---

## 7. Windowsアプリ品質（Microsoftプラットフォーム）

本節はWindowsエージェントを**Windowsアプリとして**、「サービスをインストールして配布されるデスクトップエージェント」にプラットフォームが期待することに照らして評価します。§6の再採点ではなく、意図して*別の*フレームワークにしています。

**推定スコア: 8.7/10。** 各項目の点数は前回と同じです。最大のgapも前回と同じで、署名がまだありません。

| 評価軸 | Score | 証跡 | gap |
|---|---:|---|---|
| サービスIDと最小権限 | 10 | サービスは **`NT AUTHORITY\LocalService`** でインストール。収集に管理者権限は要らないので、要求しない | -- |
| IPC境界 | 9 | 名前付きパイプにACLを設定。Network SIDを明示的にDenyしてから、渡された1つのSIDにだけread/write/synchronizeを与える | 0.1.125の教訓（テストがクライアント側とサーバ側に同じSIDを渡していた）は記録済みで、再発はなし |
| 資格情報保管 | 9 | Hubのbearerとabuse.chのAuth-Keyは **Windows Credential Manager** へ | 同じストアを触るvault実装が、いまも2つ（`Core` と `Ui`） |
| インストーラーの正しさ | 9 | WiX、`Scope="perMachine"`、明示的な `ServiceInstall`/`ServiceControl`、データディレクトリを、サービスのアカウント・管理者・Agentの利用者本人（読み取りのみ）以外に閉じる権限設定。CIは毎PRでMSIをビルドし、1つの版の2度目のビルドを拒否 | 無署名でビルドされる |
| サービスのresilience | 9 | `util:ServiceConfig` がWindows自身の障害復旧を設定。送信キューのあふれた分を消さずに脇へ置く（0.1.171以降） | 計測スクリプトはCIではなく手で走らせるもの |
| Authenticodeと更新チェーン | 6 | 更新クライアントは完成していて、fail-closed。新しい版が出ると画面の上部とWindowsの通知で知らせ、0.1.191からは画面を開いたままでも確認が走る | **MSIはいまも無署名。** マニフェストは `install: "manual"` で、自己更新チェーンは一度も通っていない。スマート アプリ コントロールがオンのPCでは画面が開かない |
| Privacy by design | 10 | Macエージェントと同じ抑制、Hub内でも同じ境界。候補と止めた通知の共有、宛先の名前の読み取りは既定で無効。診断のプライバシー安全性をテストでassert | -- |
| WindowsのUXとアクセシビリティ | 8 | Fluentテーマを持つWPF trayアプリ、en/ja対応。Macと共通の英語文言に対し、日本語も同じであることをテストで固定。低い画面でも主なカードがスクロールなしで見える | UI Automation / スクリーンリーダーの自動assertionがない |
| テスト容易性 | 8 | 18ファイルにテスト9,532行・**1,339アサーション**。比率はソース37,178行に対して約26%で、前回と同じ | 1つのコンソールランナーが、いまも最初の失敗で止まる |

**際立つ点。** ブラウザに拡張機能を入れなくても、接続の最初のメッセージから宛先の名前を読めるようになりました。送った内容は残しません。オンにするまで動きません。Windows 11のPC 1台では、約15時間に443番でインターネットへ送信した接続の99.9%に名前が付きました。非常に速い受信中は、一部の名前を取りこぼします。53版を出して、取り下げは0件でした。

**さらに進める余地。** 署名が最大の課題であることは変わりません。署名があれば、完成している自己更新チェーンが動き始め、スマート アプリ コントロールのPCでも画面が開くようになります。その次は、テストランナーを本物のフレームワークにすること、そして2つの `WindowsCredentialVault` 実装を1つにまとめることです。

---

## 結論

評価コミット時点で、mainは文書化された自己ホスト型デプロイモデルに適しており、強固なマルチユーザーセキュリティ制御を備えています。データを変える操作はfail-closedで、deny-by-defaultの完全なRBACが強制され、MCPアクセスはrate limitingと監査つきでOAuth保護され、CriticalまたはHighの既知の問題はありません。Coverageは89.99/83.27/86.98へ上がり、Hubのテストは3,915件、macOSエージェントのテストは1,278件になりました。

今サイクルの性格は、見ておく価値のあるものをEgressViewが示すようになったことです。普段と違ったこと、ネットワークにある機器の脆弱性、入口、Hubを探る相手がそれです。あわせて、AIの数字を記録と突き合わせ、答えをどこまで信じてよいかも示すようになりました。Hub 1.12.2以前を自分で動かしている方は、`ws` の修正のために更新してください。

良くならなかったものは前回と同じです。Windows MSIは無署名のままで、Hubの1,000行を超える7つのモジュールは、1つも分割していません。

残る改善として明確なのは、WindowsのAuthenticode署名、`src/routes/agents.js` と `src/history-queries.js` の分割、Windowsランナーを本物のテストフレームワークにすること、coverage-guided fuzzing、そしてYamaha・Cisco・ASUSの収集経路のハードウェア検証です。リリース上の懸念に近いのは最初の1つだけで、残りは要件に応じた強化です。変わらない留保は検証についてです。Windowsのテスト・MSIビルド・サービス挙動はWindows上でしか動かないため、§7はここでは実行結果ではなくソースとCIから評価しています。
