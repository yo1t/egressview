# EgressView Agent for Windows

[English installation guide](README.en.md)

![ネットワーク状況タブ。地球儀、どのアプリがどこへ通信したかのサンキー図、いつ通信があったかの時系列](../../docs/assets/egressview-agent-windows.png)

実機の画面です。宛先のうち2件は、このリポジトリが公開されるため、documentation用のドメインに置き換えてあります。

## インストールと使い始め

1. [公式ダウンロードページ](https://dl.egressview.com/)から、PCに合うWindows MSI（x64またはARM64）を取得します。Windows 10以降に対応し、.NET runtimeの事前導入は不要です。
2. ページにある`/windows/manifest.json`の該当パッケージのSHA-256と、ダウンロードしたMSIの値を照合します。PowerShellでは`Get-FileHash -Algorithm SHA256 "<ダウンロードしたMSIのパス>"`で確認できます。現在の配布MSIはAuthenticode未署名で、SmartScreenに「発行元不明」と表示される場合があります。チェックサムが一致しなければ実行しないでください。
3. MSIを実行し、Windowsの管理者承認を行います。インストール後、スタートメニューからEgressView Agentを開き、ネットワーク状況で収集状態を確認します。記録はWindowsサービスが行うため、画面を閉じても継続します。
4. Hubを使う場合だけ、Agentの設定から登録します。登録後も観測データの送信は別途有効化するまで始まりません。

AgentはHubがなくても、このPCの通信をローカルに記録します。更新通知は表示できますが、新しいMSIの取得とインストールは利用者が行います。送信先や送信内容は[Windows Agentのプライバシー説明](../../docs/agent-privacy-windows.ja.md)を参照してください。

## スマート アプリ コントロールがオンのPC

**署名が入るまで、スマート アプリ コントロールがオンのWindows 11ではAgentの画面（`EgressView.Agent.Ui.exe`）が開けません。** 「安全でない可能性のあるアプリをブロックしました」と表示されます。SmartScreenと違い、アプリごとに許可する方法はありません。

オンかどうかは、管理者のPowerShellで確かめられます。

```powershell
Get-MpComputerStatus | Select-Object SmartAppControlState
```

`On`と出たら該当します。`Evaluation`（評価モード）や`Off`なら該当しません。

**実機で確認した範囲（2026-11-21、Windows 11 1台）**: 画面は開けませんでしたが、Windowsサービスは動き続け、Hubへの送信も止まりませんでした。止められた記録は画面のexeだけでした。他のPCでもサービスが止められないかは確認していません。

選べる対応は次の2つです。

- **画面を使わず、そのままにする**: 記録とHubへの送信は続きます（上の1台で確認）。履歴はHubの画面から見られます。Hubを使わない場合は、このPCの上で履歴を見る方法がありません。
- **スマート アプリ コントロールをオフにする**: 「Windows セキュリティ」→「アプリとブラウザー コントロール」→「スマート アプリ コントロールの設定」→「オフ」。EgressViewだけでなく、実績のない未署名アプリ全体が止められなくなります。**Windowsのビルドによっては、一度オフにすると再インストールやPCのリセットなしではオンに戻せません。** 判断はご自身で行ってください。

## Hub送信と更新確認で送るもの

Hub登録ではPC名、Windowsのバージョン、Agentのバージョンを送ります。観測データのHub送信は登録だけでは始まらず、アプリ内で明示的に有効にする必要があります。有効化後は認証用Bearer tokenをそのHubへ送り、次のJSONメタデータを送ります。通信内容・パケット本体は収集も送信もしません。

- バッチ: `schemaVersion`, `batchId`, `sentAt`, `agent`, `observations`。
- Agent: `hostName`, `platform`, `osVersion`, `agentVersion`。PCのメーカーと機種 `manufacturer`, `model` は、Hubのcapabilities応答が対応を通知した場合だけ追加します（Hubの端末一覧に出します）。
- 各観測: `observationId`, `networkProtocol`, `localAddress`, `localPort`, `remoteAddress`, `remotePort`, `processID`, `processName`, `bundleID`, `firstObservedAt`, `lastObservedAt`, `bytesIn`, `bytesOut`, `collector`, `confidence`。取得できない値はnullです。
- `remoteHostname`（宛先ホスト名）はHubのcapabilities応答が対応を通知した場合だけ追加します。旧Hubへは送りません。
- 接続できなかった試み（宛先が応答しない・拒否した）も、送受信量0の観測として送ります。LAN内の探索の検知に使います。
- `inboundProbes`：このPCの閉じたポートへLAN内の機器から接続（TCP）やデータグラム（UDP）が来たときの、送り元・2分ごとの集計（`windowStart`、`windowSeconds`、`localAddress`、`sourceAddress`、`networkProtocol`、`distinctPorts`、`packets`、`samplePorts`）。0.1.229からは、待ち受け中のポートでも、Windowsファイアウォールなどが断ったTCPの接続を含みます。Hubのcapabilities応答が対応を通知した場合だけ送ります。通信内容は含みません。

更新確認は観測データの送信とは別で、`dl.egressview.com`の`/windows/manifest.json`と署名を取得します。HTTP User-AgentにはAgentバージョンとWindowsバージョンが含まれます。通常のHTTP通信と同様、接続先サーバーには送信元IPアドレスが見えます。更新確認で観測データやHub資格情報は送りません。

## Amazon Bedrock（組織がIAM Identity Centerを使っている場合）

組織のAWSアカウントにあるモデル（Claude、Nova、LlamaなどBedrockで使えるもの）に、このPCの通信について質問できます。費用はそのAWSアカウントにかかり、AnthropicやOpenAIのキーは要りません。

**使えない場合**: AWSアカウントにIAMユーザーとアクセスキーしかない場合。Agentはアクセスキーも Bedrock APIキーも受け付けません。管理者にIAM Identity Centerを有効にしてもらうか、AnthropicかOpenAIを使ってください。

必要なもの:

- AWSアクセスポータルのURL（`https://d-xxxxxxxxxx.awsapps.com/start` か別名）と、Identity Centerのリージョン。`aws configure sso`で設定済みなら「AWS CLIの設定から読み込む…」で`%USERPROFILE%\.aws\config`から読み込めます（読むのはURL・リージョン・アカウント・ロールの4つだけで、CLIのトークンのキャッシュや`credentials`は読みません）。
- `bedrock:InvokeModel`を許可したロール。`bedrock:ListFoundationModels`と`bedrock:ListInferenceProfiles`があればモデルを一覧できます。なければモデルIDを入力します。

「設定 > AI分析」でプロバイダに「Amazon Bedrock」を選び、3つの手順に従います。

1. **AWSにサインイン** —— ポータルのURL（`d-xxxxxxxxxx`の部分だけでも可）とリージョンを入れて「AWSでサインイン」。AWS自身のページがブラウザーで開くので、Agentと同じコードが出ていることを確かめて承認します。
2. **アカウントとロールを選ぶ** —— 1つしかなければ自動で選びます。
3. **モデルを選んで接続確認** —— Bedrockのリージョンは最初はIdentity Centerと同じで、モデルは一覧から1つ選んだ状態になります。同意にチェックして「保存して接続確認」。

0.1.231からは、インサイトタブの上部でもプロバイダ、リージョン、モデルを変えられます。送信に同意済みなら、変えたときに接続確認も自動で行います（観測データは送りません。確認の分のAPI料金がかかる場合があります）。リージョンを変えると、同じモデルのそのリージョンでのIDに切り替えます。`global.`には自動では切り替えません。

「このモデルは、お使いのAWSアカウントでまだ有効になっていません」と出たら、管理者がBedrockコンソールのModel catalogでそのモデルを開き、playgroundで一度使うと、アカウント全体で使えるようになります。

サインインの持ち方:

- パスワードはAWSのページで入力し、Agentは見ません。
- 保存するのはIdentity Centerのサインイン（クライアント登録とトークン）だけで、このWindowsユーザーだけが読めるようDPAPIで暗号化して`%LOCALAPPDATA%\EgressView\Agent\aws-sign-in.bin`に置きます。
- Bedrockへの呼び出しには、数時間で切れるロールの一時的な認証情報をメモリ上でだけ使い、ディスクには書きません。
- 「AWSからサインアウト」でファイルを削除します。Identity Centerでセッションを取り消しても止まります。
- 接続先は`oidc.<region>.amazonaws.com`、`portal.sso.<region>.amazonaws.com`、`bedrock.<region>.amazonaws.com`、`bedrock-runtime.<region>.amazonaws.com`だけで、リダイレクトは受け付けません。
- 送るのは「渡す内容を見る」で見られる、範囲を限った内容だけで、質問したときにだけ送ります。設定で一度許可すれば、質問ごとの確認画面は出ません（0.1.226から）。費用の概算は表示しません。

確認済みのこと: 署名はAWSが公開しているテストベクタと、同じConverseリクエストに対するAWS CLIの署名に一致します。サインインとエラーの経路は記録した応答でテストしています。実際のIdentity Centerへのサインインと実際のBedrockの呼び出しは、まだ自動テストに含まれていません。

## 開発者向け実装・ビルド情報

初期のPhase 1は、ネットワーク観測をbounded channelで受け、Windows標準SQLiteへ
batch保存し、再起動後の整合性とprivacy-safeな診断を確認します。

ETW collectorとSCM service hostを含みます。ETW session開始には管理者権限または`LocalService`が必要です。
最小WPF UIとtray lifecycleを含みます。Named Pipe IPCはインストール時に明示したUIユーザーSIDだけを許可し、
SYSTEMを許可、NETWORKを明示拒否します。Administrators、Everyone、Anonymousは許可しません。

## UI framework

UIは.NET 10 WPFを意図的に使用します。`ThemeMode=System`の組み込みFluent themeでWindowsの
light／dark mode、標準control、title barを同期し、製品固有の色はsemantic resourceだけで重ねます。
Service、tray、単一instance、WiX MSI、offlineの地球儀／Sankey／timelineを既に持つため、見た目だけを
理由にWinUI 3へ全面移行しません。

WinUI 3は新規native Windows appに対するMicrosoftの推奨であり、候補から外しません。ただし移行判断は、
DataGrid代替、3つのcustom描画、通知領域icon、unpackaged self-contained Windows App SDK runtimeを
同じMSIで実証してから行います。これらを通せるspikeなしにUI projectを置換しません。

起動時にIP HelperのTCP/UDP tableを一度取得し、`flows`へETWとupsertします。snapshotだけのflowは
バイト数をNULLのまま保持します。`coverage_sessions`は正常停止と強制終了を区別します。

DB migrationはトランザクション内で行い、変更前に`.pre-v2.bak`を作成します。破損DBは空DBとして
作り直さず起動を停止します。disk fullなどの永続化失敗後は新規観測の受付を停止し、診断の
`collector.persistenceError`へ理由を残します。

raw観測と別に`hourly_summary`をprotocol・logical/VPN transport別で更新します。timeline用の
`chart_hourly`は完了したUTC hourをアプリ別に折り畳み、現在の未完了hourだけをraw観測から読みます。
7日・30日の描画で`flows.last_seen`を時刻として使わず、長時間flowが右端へ移動することも、raw全走査も
避けます。旧DBでアプリ次元を持たないhourは`その他`として総量を欠落させません。

```powershell
dotnet build EgressViewAgent.Windows.slnx -c Release
dotnet run --project tests/EgressView.Agent.Core.Tests -c Release
dotnet run --project tests/EgressView.Agent.Core.Tests -c Release -- --million
dotnet run --project src/EgressView.Agent.Service -c Release -- --console --seconds 15 --data .\agent.db --diagnostics .\diagnostics.json
dotnet run --project src/EgressView.Agent.Service -c Release -- --inspect --data .\agent.db
dotnet run --project src/EgressView.Agent.Service -c Release -- --diagnostics-bundle .\diagnostics.zip --data .\agent.db
dotnet run --project src/EgressView.Agent.Service -c Release -- --ipc-request '{"v":1,"op":"status"}'
dotnet publish src/EgressView.Agent.Service -c Release -r win-x64 --self-contained true -o .\.publish\service
dotnet publish src/EgressView.Agent.Ui -c Release -r win-x64 --self-contained true -o .\.publish\ui
.\scripts\install-dev-service.ps1 -Source .\.publish\service -UiSource .\.publish\ui
.\scripts\build-msi.ps1 -Version 0.1.0
```

ローカルビルドでは`artifacts\windows\EgressView-Agent-Windows-<version>-<arch>-unsigned.msi`を作ります。
`-Runtime win-x64`（既定）と`-Runtime win-arm64`があり、MSIはself-contained buildを内包するため、
.NET runtimeの事前導入は不要です。ETW callbackの解析がhot pathであるため、ARM機ではx64 emulationに
任せず、ARM64 buildを使ってください。Windowsの通常のinstaller UI、
Program Filesへの配置、LocalService、スタートメニュー、ログオン時のtray起動、メジャーアップグレード、
「インストールされているアプリ」からのアンインストールを管理します。`-unsigned`は署名されていないことを示します。
公開配布時の状態と確認方法は上のインストール手順に記載しています。

**1つの版番号は1つのビルドを指します。**同じ版・同じアーキのMSIが出力先に既にあれば、
`build-msi.ps1`は何もビルドする前に拒否します。Windows Installerはファイルの版で置き換えを判断するため、
同じ版番号で作り直したMSIを上から入れると、`msiexec`は成功（0）を返したまま**何も置き換えません**。
直したら版を上げてください。既存のMSIが一度もインストールも公開もされていない場合に限り、
自分で削除してから作り直せます。`release-signing/withdrawn-agent-releases.json`に載った版も拒否します。

開発用installerはServiceを`LocalService`として配置し、同時にUIを`ui` subdirectoryへ配置します。
**管理者PowerShellで実行する必要があります。** 既定のtray自動起動は次回ログオンから有効で、installerが
昇格UIをその場で起動することはありません。
既定では実行ユーザーのHKCU `Run`へtray UIを登録します。別ユーザーのSIDを許可する場合は、誤った
HKCUへ登録しないよう停止します。管理者が代理導入するときは`-DisableUiAutoStart`を指定し、対象ユーザー
自身のsessionで起動導線を別途登録してください。更新時は既存UIへ`--exit-ui`を送り、10秒以内に終了
しなければbinaryを上書きせず停止します。UIを終了しても収集Serviceは継続します。

診断bundleは設定またはtrayの「診断を保存…」から作成でき、plain-text概要と整形済みJSONを含みます。
endpoint、hostname、process名、credential、API key、Hub endpoint、raw観測、SQLite DBは含みません。
Service停止、DB起動失敗、IPC拒否時もUIは限定版bundleを保存します。UI自体を開けない場合は、管理者terminalで
`EgressView.Agent.Service.exe --diagnostics-bundle <zip-path> --data <database-path>`を実行してください。破損DBでも
環境と分類済み失敗を含む限定版を作ります。Serviceの収集停止はWindows Application Event Logのsource
`EgressViewAgent`、event ID 1001にも記録します。
