# 認証とreverse proxy

> [English](authentication.md)

EgressViewは緊急用ローカル管理者を常に維持します。Google OIDCは任意の追加ログイン方式で、ローカル復旧経路を無効化できません。

**このページで得られるもの:** 自分を締め出すことのないログイン経路と、EgressViewを動作マシン以外から安全に開くための設定です。

**reverse proxyとHTTPSの節は読まなくて構いません** — EgressViewを同じマシンでしか開かない場合、または信頼できるLAN内だけで使う場合は不要です。パスワード保護は既定で有効なので、無防備な状態にはなりません。

## HTTPSを有効にする

既定では平文HTTPで待ち受けます。loopbackなら問題なく、信頼できるLAN内でも許容できます。許容できなくなるのは、**ログインパスワードが自分の管理外を通る瞬間**です。**別の端末からEgressViewを使う前にHTTPSを有効にしてください。インターネットから到達できる構成では必須と考えてください。**

`.egressview.json`へ追記して再起動します。

```json
"https": { "enabled": true }
```

自己署名証明書（`.egressview-cert.pem` / `.egressview-key.pem`、有効期間10年）が`openssl`コマンドで自動生成されます。ブラウザは一度警告を出します。その証明書を保証する第三者がいないためであり、**ここで警告を受け入れるのは想定された手順**であって、回避策ではありません。

自分の証明書を使う場合は次のように指定します。

```json
"https": { "enabled": true, "certPath": "/path/to/cert.pem", "keyPath": "/path/to/key.pem" }
```

## ローカル管理者

- 新規パスワードは14文字以上で、version付きscrypt recordとして保存します。
- Browser tokenはSQLite上でhash化し、HttpOnly/SameSite cookieで渡します。cookie認証による更新requestではCSRF cookieと同じ値を`X-CSRF-Token`へ指定します。
- パスワード紛失時は、SSH/consoleの対話TTYで`npm run auth:reset`を実行します。全browser sessionを失効します。automation tokenも変える場合は`-- --regenerate-api-token`を追加します。実行したら、すぐにEgressViewを再起動してください。動いているHubは、再起動するまで前の情報を使い続けます。
- 初期・復旧secretは`server.log`へ書きません。非対話の初回起動では`.egressview.json`隣接のmode `0600` one-time fileへ保存します。

## 2段階認証

**これで得られるもの:** パスワードが漏れても、それだけではHubに入られなくなります。パスワードの後に、スマホの認証アプリに出る6桁の数字を確かめます。

**オンにした方がよい人:** Hubをインターネットから開けるようにしている人。**オフのままでよい人:** 同じ端末か、信頼できるLANの中だけで開く人。オンにするまでは、ログインは今までと変わりません。

1. 設定 → 一般 → 2段階認証で「設定を始める」を選びます。
2. QRコードを認証アプリで読み取ります。TOTP（6桁、30秒）に対応したアプリなら使えます。スマホだけで設定するときは、下に出るキーをアプリに入力します。
3. アプリに出た数字と、現在のパスワードを入力します。両方が合うまで、オンにはなりません。
4. 8個の予備コードを、スマホとは別の場所に保存します。数字の代わりに1回ずつ使えます。表示されるのはこのときだけです。

数字を聞くのは新しくログインするときだけで、開くたびには聞きません。ログインは標準で30日間続きます（`EGRESSVIEW_SESSION_TTL_DAYS`）。

**守れないもの**

- **APIトークン。** `X-Admin-Token`を送るスクリプトには数字を聞かないので、トークンを持つ人は入れます。トークンを作り直すときは、数字が必要です。
- **Googleでのログイン。** Googleアカウント側の2段階認証で守ってください。

**スマホをなくしたとき**は、予備コードでログインし、2段階認証をいったんオフにして、新しいスマホで設定し直します。**予備コードもなくしたとき**は、サーバーの対話ターミナルで次を実行し、EgressViewを再起動します。

```bash
npm run auth:reset -- --turn-off-two-step
```

パスワードも新しくなり、すべてのブラウザがログアウトされます。この指定を付けない`auth:reset`では、2段階認証はオンのままです。

知っておくとよいこと:

- スマホとサーバーの両方で、時刻が合っている必要があります。前後1回分（30秒）のずれまで受け付け、一度使った数字は受け付けません。
- 数字の間違いは、パスワードの間違いと一緒に数えます。同じアドレスから5回間違えると、5分間止めます。さらに、認証アプリの数字を15分以内に合わせて20回間違えると、どこから来たものでも、最長15分間はHub全体で数字を受け付けません。予備コードは使えます。
- 認証用のキーは、ほかの秘密情報と同じ`.egressview.json`（mode `0600`）に保存します。サーバーが読む必要があるためです。予備コードはハッシュだけを保存します。Hubのデータベースのバックアップには、どちらも入りません。
- この機能の無い版のEgressViewに戻すと、パスワードだけでログインできるようになります。その版が設定を保存すると、2段階認証の設定は消えます。

## Google OIDC

Google OAuth 2.0のWeb applicationを作成し、承認済みredirect URIを次に設定します。

```text
https://YOUR_EGRESSVIEW_ORIGIN/api/auth/oidc/callback
```

設定 → 一般 → 認証と監査でclient ID、client secret、許可emailまたはdomainを1件以上設定します。EgressViewはAuthorization Code + PKCE、state、nonce、Google JWKS署名、issuer、audience、有効期限、verified email、allowlistを検証してから、通常の失効可能なsessionを作成します。

### ブラウザのロール

検証済みのログイン経路から、サーバー側でロールを割り当てます。

| ログイン | ロール | 権限 |
|---|---|---|
| ローカル管理者 | `admin` | 設定、認証情報、認証、バックアップ、運用機能のすべて |
| 許可メールに明示したGoogleアカウント | `operator` | ネットワーク情報と端末メモの更新 |
| 許可ドメインだけに一致したGoogleアカウント | `viewer` | ネットワーク情報の閲覧のみ |

認証のallowlistは管理者権限の指定ではありません。emailまたはdomain
allowlistに含まれるだけでGoogle利用者が管理者になることはありません。
また、生成AIへのデータ送信と課金が発生し得るため、operatorにはAI分析を
許可しません。

ブラウザロール未対応版からの更新時は、既存のローカルsessionだけを管理者
として維持します。既存OIDC sessionは一度失効し、再ログイン時に検証済みの
allowlist一致からロールを割り当て直します。

## Reverse proxy境界

公開URLを指定し、自分で管理するproxy addressだけを信頼します。

```dotenv
EGRESSVIEW_PUBLIC_URL=https://egressview.example.com
EGRESSVIEW_TRUST_PROXY=10.41.0.10
EGRESSVIEW_SECURE_COOKIES=true
```

`EGRESSVIEW_TRUST_PROXY`はカンマ区切りのexact IPまたはIPv4 CIDRです。全proxyを信用する設定は禁止です。forwarded client/protocol headerはrate limit、監査用pseudonym、Secure cookie判定に影響します。

reverse proxyが設定済みの`SUBPATH`を除去してapplicationへ転送する場合は、
同じ値を`X-Forwarded-Prefix`でも送信してください。たとえば
`/egressview/`を公開し、applicationのrootへ転送するproxyは
`X-Forwarded-Prefix: /egressview`を送ります。これにより、同一processで
公開専用hostの`/`とprivateなsubpath accessを両立できます。

既定値はclientごとに1分間600 API read、120 API mutationです。通常trafficを観測した上で、必要な場合だけ`EGRESSVIEW_RATE_LIMIT_READS`と`EGRESSVIEW_RATE_LIMIT_WRITES`を変更してください。

Agentのingestは別枠で、アドレスごとに1分間1500件です（`EGRESSVIEW_AGENT_INGEST_WRITES_PER_IP`）。Agentは人ではなく、1台で1分間に30バッチ送ることがあるため、専用枠が必要です。120のmutation枠を共有すると、同じアドレスから来る5台目のAgentが弾かれます。これはAgentがNAT越しにHubへ到達する構成では即座に起きます。Agent1台あたりは別途1分間30回に制限されます（`EGRESSVIEW_AGENT_INGEST_REQUESTS_PER_MINUTE`）。

上限を超えるとHubは`Retry-After`付きの`429`を返し、Agentはbackoffして再送するため、観測は失われず遅延します。ただし遅延も避けたいものです。画面上は「Hubの表示が少し古い」という形で現れ、理由を示すものが何も出ません。`GET /api/agents/ingest-metrics`は`eventLoopDelayMs`を返します。ingestがWeb UIを待たせ始めているかどうかは、この値で判断してください。

## 監査

設定画面でlogin、logout、security変更、CSRF拒否、更新APIの最近のeventを確認できます。Append-only rowは生のemail/client IPではなく、request IDとkeyed hashを保存します。既定保持期間は180日です。

## Hubを探った接続元を見る

インターネットに公開したHubには、サインインできない相手も要求を送ってきます。**検出ログ → Hubへのアクセス**を開くと、どこから来て、何を試し、入られたかどうかが分かります。監査ログを読む権限が要ります。Hubを家の中だけで使っているなら、見る必要はほとんどありません。

出るもの:

- **誰から**: IPアドレス、国・地域、回線の持ち主、逆引きの名前、脅威リストに載っているか、名乗ったソフト（`User-Agent`）
- **何を**: パスワードを試した、正しくない鍵を使った、このHubに無い場所を開こうとした、サインインが要る情報を読もうとした、と、その場所の一覧
- **探していたもの**: 置き忘れた設定ファイルや鍵、WordPress、VPN機器の入口など。URLから分かるときだけ出します。回数は断った要求をすべて数えます（この集計が入る前の記録は、残っている場所だけ）。分かるのは何を探したかまでで、その製品がこのHubにあるという意味ではありません
- **狙った可能性のある脆弱性**: 1つの製品だけに当たるURLなら、製品名とCVE番号、悪用確認済み（CISA KEV）かを出します。推定です。攻撃かどうかはURLの`?`より後ろや本文で決まることがあり、Hubはそれを保存していません。番号が出る接続元は少数です。自動の巡回の多くは、脆弱性ではなく置き忘れたファイルを探すためです。対応表はHubに同梱し、Hubの更新で新しくなります
- **結果**: そのあと、同じ接続元からサインインに成功したか。パスワードが合ったのに2段階認証で止まった接続元は、最も重く表示します

知っておくとよいこと:

- 記録するのは、Hubが断った要求だけです。サインイン画面を開いただけの人は載りません。
- 分かるのは接続元の回線までで、個人は特定できません。名乗ったソフトは偽れます。
- Hubの前にあるファイアウォールやプロキシが断った要求と、別のプロセスで動くMCPサーバーへの要求は出ません。リアルタイム更新用の接続（Socket.IO）で断ったものも出ません（監査ログには残ります）。
- リバースプロキシの後ろでは、上の`EGRESSVIEW_TRUST_PROXY`を設定しないと、接続元がすべてプロキシのアドレスになります。
- 過去30日以内にサインインしていた接続元は、サインインの期限切れなどでも断られるため、分けて表示します。
- 接続元のIPアドレスは、監査ログと違ってそのまま、Hubのデータベースに90日間保存します。バックアップにも入ります。パスワード、鍵、URLの`?`より後ろ、送られた本文は保存しません。
- この一覧を開いたときに、載っている公開アドレスを、通信先と同じ外部サービス（ip-api.com、RDAP、逆引きDNS）へ問い合わせます。オフラインの設定では問い合わせません。
