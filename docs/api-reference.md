# EgressView REST API Reference

> [Japanese / 日本語](api-reference.ja.md)

EgressView exposes a private administration API for its web UI and local automation. The API is not yet a versioned public compatibility contract; review release notes before upgrading an external integration.

## Base URL and authentication

API paths are rooted at `/api`, even when the web UI is served below a subpath. Protected requests accept the legacy `X-Admin-Token`, a scoped API identity token in the same header, or an HttpOnly browser session cookie. Cookie-authenticated mutations also require the matching `X-CSRF-Token`.

Scoped API identities are managed through `GET` / `POST /api/auth/api-identities` and `POST /api/auth/api-identities/:id/revoke`, all requiring `auth.admin`. Creation requires a label, a non-empty permission list, and `expiresInMs` between one minute and one year. The plaintext `egv_...` token is returned only in the `201` creation response; only its SHA-256 hash is stored. Identity-management responses use `Cache-Control: no-store`.

Mac and Windows endpoint Agents use a separate credential boundary. Enrolment takes three steps and no single one of them produces a credential. An administrator creates a six-character, 10-minute code with `POST /api/agents/enrollment-tokens`. The Agent applies with it at `POST /api/agent/enrollment-requests`, which returns a claim secret and a *pending request* — not a token. An administrator then approves it with `POST /api/agents/enrollment-requests/:requestId/approve`, after which the Agent collects its `egva_...` bearer exactly once from `POST /api/agent/enrollment-requests/claim`. A code is burned after five failed attempts, and pending requests expire in ten minutes. The bearer is stored in the macOS Keychain or Windows Credential Manager, while the Hub stores only a peppered hash. It grants only `agent.ingest`, cannot authenticate browser/admin/MCP routes, and is accepted by token rotation, ingest, and `POST /api/agent/registration/revoke`. The last route revokes only the identity authenticated by that bearer; it cannot target another Agent. Ingest accepts at most 200 observations in 512 KiB of uncompressed JSON, stores one batch transactionally, and returns the original ACK for retries of the same Agent/batch ID. Each Agent is limited to 30 requests/minute and the Hub to four concurrent ingest operations. Agent inventory, aggregate ingest metrics, and administrator-initiated revocation require `auth.admin`. All Agent responses are non-cacheable, enrollment codes are shown once, and HTTP is accepted only on a loopback development listener.

`GET /api/auth/api-identities/self` returns only the currently authenticated
scoped identity and requires `network.read`; browser sessions and the legacy
admin token are rejected. The remote MCP server uses it to fail closed unless
its internal service identity grants exactly `network.read` and `notes.write`.

```bash
export EGRESSVIEW_URL='https://egressview.example.net'
export EGRESSVIEW_TOKEN='replace-with-your-admin-token'

curl --fail-with-body \
  -H "X-Admin-Token: $EGRESSVIEW_TOKEN" \
  "$EGRESSVIEW_URL/api/status"
```

Use HTTPS or a trusted VPN when crossing a network boundary. Never put a token in a URL, log, or source file. The JSON request-body limit is 64 KB.

### Password login

`POST /api/auth/login` is public and exchanges the UI password for a revocable session token. A password may contain at most 256 characters. Five failed attempts from one client trigger a five-minute lockout within the ten-minute tracking window.

```bash
curl --fail-with-body \
  -H 'Content-Type: application/json' \
  -d '{"password":"replace-with-your-password"}' \
  "$EGRESSVIEW_URL/api/auth/login"
```

```json
{"success":true,"token":"session-token","expiresAt":1784304000000}
```

`POST /api/admin/verify` is also public and verifies a token supplied in the request body. Authentication status/method discovery, the OIDC redirect/callback, and the code-protected `POST /api/agent/enrollment-requests` and `.../claim` entry points are public. The detail-free `/healthz` and `/readyz` checks are public; all other endpoints require their documented browser, API identity, or Agent credential.

## Common behavior

- Timestamps are Unix epoch milliseconds. Empty `from` and `to` values mean an open time range unless an endpoint says otherwise.
- Every response includes `X-Request-Id`. A caller ID matching `[A-Za-z0-9][A-Za-z0-9._:-]{0,63}` is preserved; a missing or unsafe value is replaced with a generated UUID. The same safe ID correlates request, asynchronous, slow-request, and error logs. Query strings are not included in HTTP completion logs.
- Every endpoint-bearing route module validates request bodies, query strings, and path parameters at a strict Zod boundary. Unknown fields, arrays or objects supplied for scalar parameters, and values over the documented limits return `400` before application state is changed.
- Successful JSON responses use `application/json`; errors normally use `{ "error": "message" }`.
- Common status codes are `400` for invalid input, `401` for invalid authentication, `404` for a missing resource, `413` for an oversized upload, `500` for an internal or persistence failure, `502` for router detection failure, and `503` while authentication is not initialized.
- Router passwords, enable passwords, host fingerprints, and admin tokens are never returned by router-list APIs.
- MCP is a separate protocol. See the [MCP setup guide](setup-mcp.md) instead of using these REST paths through an MCP client.

## Connections

### List connection history

`GET /api/connections`

| Query | Description |
|---|---|
| `from`, `to` | Optional epoch-millisecond range. |
| `limit`, `offset` | Pagination. `limit` is clamped to 1,000. The unpaged compatibility form is capped at 50,000 rows and returns `truncated`; the graph uses `/api/connections/summary`. |
| `sort` | `lastSeen`, `src`, `dst`, `dport`, `proto`, `country`, or `org`; default `lastSeen`. |
| `sortDir` | `asc` or `desc`; default `desc`. |
| `fSrc`, `fDst`, `fDport`, `fProto`, `fCountry`, `fOrg` | Server-side column filters. Append `Mode` with `contains`, `startsWith`, `endsWith`, or `exact`. |
| `fSrcMac` | Exact source-MAC filter. |
| `fThreat` | `safe`, `warn`, or `danger`. |

```bash
curl --fail-with-body \
  -H "X-Admin-Token: $EGRESSVIEW_TOKEN" \
  "$EGRESSVIEW_URL/api/connections?from=1784217600000&limit=100&sort=lastSeen&sortDir=desc"
```

The response contains `connections`, `total`, `limit`, `offset`, and `serverTime`. Each connection can include source-device metadata, destination enrichment, `firstSeen`, `lastSeen`, `observedBy` router IDs, a compatibility `source` value derived from those routers, and an optional `threat` object.

### Summary and security views

- `GET /api/connections/summary` accepts `from`, `to`, optional `src`, and `buckets` from 1 to 240 (default 60).
- `GET /api/connections/new-nodes` returns newly observed source and destination nodes for a time range.
- `GET /api/connections/threat-connections` accepts `confidence=low|high|all` and a `limit` capped at 200.
- `GET /api/connections/threat-counts` returns `safe`, `warn`, and `danger` counts and accepts the standard server-side filters.
- `GET /api/connections/memory` reports the in-memory working-set statistics.

### Export CSV or JSON

`GET /api/connections/export` requires `format=csv|json` and `from`; `to` defaults to the current time.

```bash
curl --fail-with-body \
  -H "X-Admin-Token: $EGRESSVIEW_TOKEN" \
  "$EGRESSVIEW_URL/api/connections/export?format=csv&from=1784217600000" \
  -o connections.csv
```

Exports stream in pages of 1,000, stop at 50,000 rows, and time out after 60 seconds. Inspect `X-Export-Total`, `X-Export-Count`, and `X-Export-Truncated`. CSV is UTF-8 with a BOM and applies spreadsheet-formula injection protection. JSON returns `meta` and `connections`.

## Routers

EgressView supports up to 10 enabled or disabled Yamaha/Cisco records.

- `GET /api/routers` returns safe public fields and runtime status.
- `POST /api/routers/detect` tests an unsaved router definition and returns detected LAN/NAT information or `502` diagnostics.
- `POST /api/routers` creates a router and returns `201`.
- `PUT /api/routers/:id` updates a router; its `kind` and stable router ID cannot be changed.
- `DELETE /api/routers/:id` removes it from active configuration while historical observations remain attributable to its tombstoned ID.

Create/detect bodies use `kind` (`yamaha` or `cisco`), `displayName`, `ip`, `user`, `pass`, and `enabled`. Yamaha also uses `nat`; Cisco may use `enablePass`. Omitting a password during update preserves the stored value.

## Devices and notes

- `GET /api/devices` accepts `includeArchived=1` and returns identity, status, IPv6 addresses, and notes.
- `GET /api/devices/merge-candidates` accepts `status=pending|approved|rejected|all`.
- `POST /api/devices/merge` uses `{ "keepId": "...", "dropId": "..." }`.
- `POST /api/devices/reject` uses `{ "id": "..." }`.
- `POST /api/devices/archive` and `POST /api/devices/unarchive` use `{ "deviceId": "..." }`.
- `GET /api/notes` queries saved notes. `POST /api/notes` writes a note of at most 500 characters. `POST /api/notes/draft` produces a draft through the configured assistant integration.

## Backup and restore

- `GET /api/backup/list` lists normal generations, retention settings, normal/pre-migration inventory, disk headroom, and next-migration readiness. Inventory entries are metadata-only and report `integrity: "unchecked"`; complete integrity checks run when a backup is created and immediately before restore.
- `POST /api/backup/create` creates and verifies a consistent SQLite snapshot.
- `GET /api/backup/download/:name` downloads a named generation.
- `POST /api/backup/restore` uses `{ "name": "..." }`.
- `POST /api/backup/upload` accepts a raw SQLite file body up to 100 MB, not multipart form data. It streams into an owner-only temporary file and permits only one restore upload at a time; a concurrent request receives `409`.
- `POST /api/backup/config` accepts positive `intervalHours`, `maxGenerations` (minimum 2), non-negative `maxBackupBytes` (`0` disables the storage cap), and boolean `autoPrune`. Auto-prune defaults to off.
- `POST /api/backup/prune` accepts `{ "execute": false }` for a fast dry-run or `{ "execute": true }` for confirmed cleanup and returns `202` with a worker job. Planning reads only each file's 100-byte SQLite header, excludes unusable files from the retention count, and protects the newest two usable normal generations plus one usable migration generation. If one class is short, another usable class fills the three-point floor. Only one cleanup job may run; another request receives `409`.
- `GET /api/backup/prune/:jobId` returns job status (`running`, `cancelling`, `timing_out`, `completed`, `cancelled`, `timed_out`, or `failed`), progress, and the completed plan/result. `DELETE /api/backup/prune/:jobId` requests safe cancellation. Execution recomputes the plan and rechecks each candidate's logical size, allocated size, modification time, and header state before deletion. Temporary files are never candidates. Full integrity checks remain mandatory when backups are created and before restore.

## Process health

- `GET /healthz` is an unauthenticated, cache-disabled liveness check and returns only `{ "status": "ok" }` when the Node.js event loop can respond.
- `GET /readyz` is an unauthenticated, cache-disabled readiness check. It returns `503` with `{ "status": "not_ready" }` until configuration and DB bootstrap complete, then `200` with `{ "status": "ready" }`. A required audit-store write failure changes this to a detail-bounded `503` `degraded` response until writing recovers. It exposes no router, database path, error text, or credential details.

## AI provider configuration

AI insights always shows locally calculated facts. Only after an explicit user action, it sends aggregates — including destination IPs, hostnames, device names, and MAC addresses — to the configured AI provider. Credentials such as passwords are never sent.

- `GET /api/config/ai` returns the selected provider, model IDs, Ollama endpoint, AWS `region`, key-set/consent flags, and `selectedModelPricing`. API key values are never returned.
- `POST /api/config/ai` accepts `provider` (`disabled`, `ollama`, `anthropic`, `openai`, or `bedrock`), provider-keyed `models`, `ollamaEndpoint`, a Bedrock `region`, optional cloud `keys`, and `clearKeys`. Any externally transmitting provider (`anthropic`, `openai`, `bedrock`) requires provider-specific `cloudConsent: true`. `cloudAppTraffic` (keyed the same way, false until set) separately allows application names and amounts sent. Bedrock stores no key and delegates authentication to the AWS SDK default credential chain; `models.bedrock` accepts a foundation model ID, a cross-region inference profile ID (`global`/`us`/`eu`/`apac`/`jp`/`au`), or an ARN (up to 400 chars). An optional `guardrail` (`{ enabled, id, version }`) attaches a Bedrock Guardrail, passed to Converse via `guardrailConfig` when enabled (requires `bedrock:ApplyGuardrail`); note that Guardrails do not guarantee in-Japan processing (see `docs/setup-bedrock.md`).
- `POST /api/ai/models` accepts a Bedrock `region` and retrieves at most 200 text-generation model/inference-profile IDs without running inference. The response adds `modelPricing` coverage while retaining the string `models` array. Specialized image, audio, embedding, and similar IDs are omitted from the picker, but manual model entry remains available as a fallback.
- `POST /api/ai/pricing/check` accepts a provider and model ID and reports whether the versioned catalog has a matching standard token rate. It does not contact the provider or invoke a model.
- `POST /api/ai/guardrails` accepts a Bedrock `region` and lists that region's Guardrails (id, name, and versions) without running inference. Fail-open: a missing `bedrock:ListGuardrails` permission returns an empty list so the settings UI falls back to manual guardrail entry.
- `POST /api/ai/test` accepts an empty JSON object. Fetch-based providers retrieve at most 200 model IDs (10-second timeout, 1 MB limit). Bedrock runs fail-open model discovery and additionally sends a short fixed string via Converse to verify `bedrock:InvokeModel` permission (no network, device, or threat data is sent).
- `GET /api/ai/facts` requires `from` and accepts `to` as epoch milliseconds. It returns current and immediately preceding equal-period counts for connections, devices, destinations, and threat levels, plus credential-free router collection status. `previous` is null when the records do not reach back to that period (an Agent's are kept for seven days). The range is capped at 14 days and no data is sent to an AI provider.
- `POST /api/ai/analyze` accepts `from` and optional `to`, then sends connection aggregates plus a bounded device inventory (up to 30 activity-prioritized devices) and ASUS network-node summaries (up to 10 nodes and 5 sample devices per node). Fields can include destination/source IPs, hostnames, device names, MACs, vendors, IPv6, first/last seen, source, status, and counts. For computers with an Agent, `agentTraffic` adds what each sent (up to 10) and up to 5 applications each, for Ollama or where `cloudAppTraffic` allows it. Credentials, device notes, archived devices, router/node management IPs, and raw logs are excluded. Externally transmitting providers (Anthropic/OpenAI/Bedrock) require both saved consent and `cloudConsentConfirmed: true` on each request. The range is capped at 14 days, timeout is 90 seconds, and only one analysis may run server-wide.
- `POST /api/ai/analyze` returns `verdict` beside `text`, and assistant messages in `POST /api/ai/chat` and `GET /api/ai/conversations/:id` carry it (null for answers stored before it existed). `level` is `check`, `normal`, `unclear`, or `missing`; `from` says whether it is the model's (`ai`) or this Hub's (`hub`). The Hub changes a level other than `check` to `check` when its own records for the period (what the question names, or all of them) hold a high-confidence threat-list destination, an attempt on a decoy port, or a candidate answered "Look into it", and `normal` to `unclear` when a source is not being collected from or there were no connections. `counts`, `elsewhere`, and `evidence` (at most 4) come only from the Hub's records. Decoy-port attempts and candidate answers are never sent to the provider.
- `verdict.numbers` says which numbers in the answer this Hub's own figures bear out (null when the answer has none to compare; missing for older answers). Each of up to 30 `items` has its position (`where`, `start`, `end`), the text (`said`), and a `status`: `match` (with the `facts` it equals), `calculated` (a share, change, ratio or average the Hub worked out), `differs`, `notGiven` (an amount of data, when the AI was given none), `received` (an amount received, which is never given), `earlier` (only in the conversation so far), or `unknown`. `total` and `open` count all of them and those not borne out. Addresses, ports, dates and small numbers that match nothing are left out. The answer itself is not changed, and nothing more is sent to the AI.
- `GET /api/ai/usage/monthly` accepts the browser `timezoneOffset` in minutes and returns current/previous local-calendar-month request and token totals. Its `pricing` object includes the catalog version, effective date, and source URLs. `pricedTokens`, `unpricedTokens`, and grouped `unpricedModels` make clear when estimated USD is only a partial total. Successful Ollama, Anthropic, OpenAI, and Bedrock calls are appended to v7 SQLite with the provider/model and the price-table version and rates used at invocation time, so later catalog updates do not recalculate prior months. `unknownPriceRequests` and provider responses without usage (`usageMissingRequests`) remain distinct and are never mislabeled as USD 0; add-on charges such as Bedrock Guardrails are excluded. Conversation retrieval joins `usageInputTokens`, `usageOutputTokens`, `usageTotalTokens`, `estimatedCostUsd`, and `pricingVersion` from the same request onto assistant messages; history created before usage recording keeps provider/model with null usage instead of inferred values. The UI uses `$` in English and explicit `USD` notation in Japanese without currency conversion.
- `GET /api/ai/pricing/diagnostics` accepts `timezoneOffset` and returns the selected model's catalog status plus grouped unpriced models for the current and previous local month. It exposes model IDs and usage totals, never API keys or prompt/network contents.
- `POST /api/ai/chat` accepts a `message` of at most 4,000 characters, a range, and optional `conversationId` and `requestId`. It appends the user row to v6 SQLite before calling AI, then appends an assistant row on success or a body-free failure row. The same `requestId + role` is never duplicated.
- Every generation path reserves a durable UTC-day budget before provider work. The default principal/provider request and recorded-token limits are documented in `.env.example`; exhausted limits return `429`, and a failed provider call still consumes one request reservation.
- `GET /api/ai/conversations` returns at most 100 conversations plus stored counts and body bytes. `GET /api/ai/conversations/:id` returns at most 500 messages in append order, while `DELETE /api/ai/conversations/:id` is the only explicit conversation deletion path. Restart and configuration changes never update or truncate existing rows.

Provider configuration is disabled by default. Anthropic and OpenAI use their fixed official API endpoints; only Ollama accepts a custom HTTP(S) endpoint. Bedrock uses a region and the Converse API, delegating authentication to the AWS SDK default credential chain (no key entry or storage). Bedrock support ships as a standard dependency (`@aws-sdk/client-bedrock-runtime` and `@aws-sdk/client-bedrock`); no extra install. See `docs/setup-bedrock.md`.

Restore is fail-closed: EgressView validates the source, confirms a safety backup, restores and reopens all database users, verifies the result, and rolls back on failure. Active browser sessions are revoked after a successful restore.

## Endpoint catalog

All 131 implemented HTTP endpoints are listed below. **Public** means no browser or API token is required. Protected endpoints accept the documented legacy/scoped `X-Admin-Token`, browser HttpOnly session cookie, or Agent bearer; cookie-authenticated mutations additionally require `X-CSRF-Token`.

| Area | Method and path | Access |
|---|---|---|
| Authentication | `POST /api/auth/login` | Public |
| Authentication | `POST /api/admin/verify` | Public |
| Authentication | `GET /api/auth/status` | Public |
| Authentication | `GET /api/auth/methods` | Public |
| Authentication | `GET /api/auth/oidc/start` | Public |
| Authentication | `GET /api/auth/oidc/callback` | Public |
| Authentication | `POST /api/auth/logout` | Protected |
| Authentication | `GET /api/auth/sessions` | Protected |
| Authentication | `POST /api/auth/sessions/:id/revoke` | Protected |
| Authentication | `POST /api/auth/sessions/revoke-all` | Protected |
| Authentication | `POST /api/auth/change-password` | Protected |
| Authentication | `POST /api/admin/regenerate-token` | Protected |
| Authentication | `GET /api/auth/two-step` | Protected |
| Authentication | `POST /api/auth/two-step/setup` | Protected |
| Authentication | `POST /api/auth/two-step/enable` | Protected |
| Authentication | `POST /api/auth/two-step/backup-codes` | Protected |
| Authentication | `POST /api/auth/two-step/disable` | Protected |
| Authentication | `GET /api/auth/security-config` | Protected |
| Authentication | `POST /api/auth/security-config` | Protected |
| Authentication | `POST /api/auth/oidc/test` | Protected |
| Authentication | `GET /api/auth/api-identities` | Protected |
| Authentication | `POST /api/auth/api-identities` | Protected |
| Authentication | `POST /api/auth/api-identities/:id/revoke` | Protected |
| Authentication | `GET /api/auth/audit-events` | Protected |
| Authentication | `GET /api/hub-access` | Protected; `audit.read`. Sources whose requests this Hub refused without a sign-in between `from` and `to` (milliseconds): IP address, country, network owner, reverse DNS name, `User-Agent`, what was asked for, what it was looking for (`aims`), products and CVE numbers it may have been aimed at (`vulnerabilities`), and whether the source signed in afterwards. Up to 100 sources, kept for 90 days |
| Agent | `POST /api/agents/enrollment-tokens` | Protected; `auth.admin`, returns the code once |
| Agent | `POST /api/agent/enrollment-requests` | Public; applies with a six-character code. **Returns no token** |
| Agent | `POST /api/agent/enrollment-requests/claim` | Public; collects the token once, after approval |
| Agent | `GET /api/agents/transport` | `auth.admin`; reports whether agent traffic is encrypted and what plaintext would expose |
| Agent | `POST /api/agents/transport` | `auth.admin`; records the operator's acceptance of unencrypted agent traffic |
| Agent | `GET /api/agents/enrollment-requests` | `auth.admin`; pending requests awaiting a decision |
| Agent | `POST /api/agents/enrollment-requests/:requestId/approve` | `auth.admin`; approves and mints the token |
| Agent | `POST /api/agents/enrollment-requests/:requestId/reject` | `auth.admin`; rejects the request |
| Agent | `GET /api/agents` | Protected; `auth.admin`, never returns credential hashes |
| Agent | `GET /api/agents/ingest-metrics` | Protected; `auth.admin`, aggregate counters and limits only |
| Agent | `GET /api/agents/app-bytes` | Protected; `auth.admin`. `days` is `1` or `7` (default `1`). Per enrolled Agent, the applications that sent most to non-private addresses (up to 10), the private-address total with the part no application was named for, and how many flows carried a sent-bytes count. Counted per hour as the Hub receives observations, so nothing before `startedAt` is included |
| Agent | `GET /api/agents/details` | Protected; `auth.admin`. Per enrolled Agent, the addresses its flows left from in the hour before its last delivery (newest first, up to 8, loopback and link-local left out) and the collectors that saw them. An address the routers' device list knows carries its MAC address, maker, names and first/last seen |
| Agent | `GET /api/daily-changes` | Protected; `auth.admin`. `from` and `to` (milliseconds) give one day (25 hours at most, within the last 14 days). Per device only a router sees: the countries, ports and sites first seen that day, beside the countries and ports before it. A device is its MAC address; those with under 7 days of records and the like are only counted, in `notCompared`. Per enrolled Agent: apps not in its records before, and apps that sent at least 100 MiB and three times their busiest earlier day (needs 5 days of app records). `shared` lists addresses no device had used before that two or more devices (with 7 days of records) started using that day, routers' and Agents' records together: `destination` when at most 9 devices had used the address's owner before (a large cloud's regional names count as one owner), `port` when the owner is a common one but the port is new to at least two of the devices; up to 12 beside their `count`. Ordinary ports at common owners and port 123 are left out. `joined` names devices counted as one because they often start on the same new addresses within minutes; `agentsBehind`, Agents whose records of that day may still be on their way |
| Agent | `GET /api/volume-changes` | Protected; `auth.admin`. `from` and `to` give one day as above; `against` is the start of the day to compare with (1 to 28 days earlier, same length). For all routers together: connections, destinations, and the organizations contacted much more or less. For each device only a router sees: the same, from its own hourly record (kept 35 days, starting with the release that added it). Per enrolled Agent, and for the 12 applications that sent most (`apps`): bytes sent beyond private addresses. Router connections are counted once in every five minutes they were seen in. A listed change differs by at least 100 and by a factor of two, up to 12 each way beside the full count. `comparable` is false when under 95% of either day is on record; a day still under way is cut at the last whole hour, and so is the other |
| Agent | `GET /api/agents/recent-traffic` | Protected; `auth.admin`. Up to 10 apps over all enrolled Agents, by bytes of the connections that ended or were recorded in the last 30 minutes: received, sent, how much of it was on the LAN or similar, connections, and how many of those have a byte count |
| Agent | `GET /api/agents/app-destinations` | Protected; `auth.admin`. Where one application (`agentId`, `app` = its process name) sent and received data between `from` and `to` (milliseconds; up to 7 days, within what the Hub keeps). One entry per holder of the IP address, per device on the LAN, and per destination on a threat list, which come first; weak matches (`confidence: low`) share one entry (`kind: review`), each of its targets with its own `evidence`. Per entry: bytes, connections, `busy` (the short time in which at least 80% was carried, if there is one) and up to 10 host names. At most 40 by each of sent and received; `rest` adds up the others. `previous.state`: `full` (the same length before, in all respects), `sent` (only the total sent), `short` (under 20 hours, not compared), `notKept`, or `silent` (the Agent delivered nothing for more than 5% of the period, at its end). `silentSince`: when the Agent last delivered, if that was more than 15 minutes before `to`. Amounts are counted when a connection ends |
| Agent | `GET /api/device-destinations` | Protected; `auth.admin`. For a device only a router sees (`mac`, `from`, `to` as above, cut to whole hours): connections by holder of the IP address, counted once in every five minutes, beside the period before. A router records no amounts, so none are given. `recorded` is null for a device without records |
| Agent | `GET /api/agents/uptime` | Protected; `auth.admin`. `days` is `1` or `7` (default `7`). Per enrolled Agent, from the period start or its enrollment if later: how many five-minute slots had a delivery, and the gaps of 15 minutes or more (count, total, the five longest). A gap that began at a delivery the quiet-Agent detector named is marked `agentStopped`: a router saw the computer while the Agent sent nothing. An Agent sends only when it has flows, so a closed laptop also shows as a gap. `delivery` gives, for the same period, the uploads the Hub received from the Agent (`requests`, including refused and replayed ones), their total declared size in bytes (`bytes`; `requestsWithoutSize` had none), the observations the Hub left out as older than it keeps (`expired`), and when the Hub began counting (`countedFrom`). What an Agent leaves out before sending is not included |
| Agent | `GET /api/agents/inbound-probes` | Protected; `auth.admin`. Per enrolled Agent, the LAN senders that reached 10 or more of its computer's ports in the last 14 days (the detection log's threshold): up to 20 senders, with the total before that cut |
| Agent | `GET /api/agents/outbound-candidates` | Protected; `auth.admin`. What each enrolled Agent chose to share of its outbound candidates and answers |
| Agent | `PUT /api/agents/outbound-candidates/:agentId/:candidateId/answer` | Protected; `auth.admin`. Answers one of an Agent's listed candidates on the Hub: `{ "answer": "expected" \| "investigate" \| null, "note"?: string }` (`null` takes the answer back). A note is accepted only when that Agent shares notes (otherwise `409`, `code: notes_not_shared`). Raises the Agent's answer version; the Agent takes the answer in after its next delivery. Audited with the answer and whether a note was given, never the note |
| Agent | `POST /api/agents/:agentId/revoke` | Protected; `auth.admin` |
| Agent | `POST /api/agent/token/rotate` | Agent bearer; `agent.ingest` only |
| Agent | `POST /api/agent/registration/revoke` | Agent bearer; revokes only the authenticated Agent |
| Agent | `POST /api/agent/ingest` | Agent bearer; `agent.ingest`, max 200 observations and 512 KiB uncompressed JSON. Observations last seen more than 7 days ago are left out and the rest stored; the reply counts them in `duplicate` (nothing more to send) and in `expired` (not stored). A batch whose `sentAt` is itself that old is refused with `422` as a clock error, as is any observation in the future |
| Agent | `GET /api/agent/capabilities` | Agent bearer; accepted schema versions and batch limits, so an agent can pick a version both sides speak |
| Agent | `GET /api/agent/geo-cache` | Agent bearer; the whole location cache, so an agent can place its own destinations on a map without telling the Hub which ones it cares about. `ETag`/`304` supported. The `X-EgressView-Geo-Cursor` response header (also on a `304`) says where `geo-changes` continues from |
| Agent | `GET /api/agent/geo-changes` (`?since=<cursor>`) | Agent bearer; only the locations that moved since the cursor, so a newly reached place can be shown within seconds of the Hub placing it. The agent still does not say which destination it is waiting for; any other parameter is refused with `400`. `entries` are `[ip, lat, lon, countryCode, city]`, `removed` are addresses the Hub can no longer place, and `cursor` is the next `since`. `reset: true` means the Hub cannot continue from that cursor (it restarted, was restored, or more than 10,000 addresses moved): fetch `geo-cache` again |
| Agent | `GET /api/agent/threat-intel` | Agent bearer; every threat indicator, so an agent can match its own destinations locally without telling anyone which ones it is asking about. `available: false` when the Hub runs without feeds, which an agent must not read as "no threats found". `ETag`/`304` supported |
| Agent | `PUT /api/agent/outbound-candidates` | Agent bearer; what the Agent found worth a look against its own usual traffic and the person's answers, sent only when the person turned sharing on in the Agent's settings. Notes come only with a second, separate switch. Each send replaces that Agent's list; `sharing: false` deletes it. Up to `maxOutboundCandidates` entries (150) from `GET /api/agent/capabilities`; a Hub without that field takes 20. The body is read after authentication, up to 512 KiB |
| Agent | `GET /api/agent/outbound-candidates/answers` | Agent bearer; the answers given on the Hub to this Agent's listed candidates, with the current answer version. Notes only when the Agent shares notes. Each ingest reply carries `outboundAnswersVersion`; the Agent asks here when it changes |
| Agent | `GET /api/agent/notification-mutes` | Agent bearer; the mutes of notifications the Hub holds for this Agent, removals included, when the person at the Agent chose to share them. Each ingest reply carries `notificationMutesVersion`; the Agent asks here when it changes |
| Agent | `PUT /api/agent/notification-mutes` | Agent bearer; mutes made or taken back at the Agent since it last told the Hub, sent only when the person turned sharing on. `sharing: false` deletes what the Hub holds. Answers with a result for each change and everything held. A request older than the last one taken changes nothing (`409`, `stale: true`). Audited with counts, never names. Rules and samples: `protocol/agent-notification-mutes/v1`. The body is read after authentication, up to 512 KiB |
| Router setup | `POST /api/nonce` | Protected |
| Router setup | `POST /api/yamaha/detect` | Protected |
| Router setup | `POST /api/cisco/detect` | Protected |
| Router setup | `POST /api/login` | Protected, legacy setup flow |
| Routers | `GET /api/routers` | Protected |
| Routers | `POST /api/routers/detect` | Protected |
| Routers | `POST /api/routers` | Protected |
| Routers | `PUT /api/routers/:id` | Protected |
| Routers | `DELETE /api/routers/:id` | Protected |
| Connections | `GET /api/connections` | Protected |
| Connections | `GET /api/connections/memory` | Protected |
| Connections | `GET /api/connections/summary` | Protected |
| Connections | `GET /api/connections/new-nodes` | Protected |
| Connections | `GET /api/connections/threat-connections` | Protected |
| Connections | `GET /api/connections/threat-counts` | Protected |
| Connections | `GET /api/connections/export` | Protected |
| Devices | `GET /api/devices` | Protected |
| Devices | `GET /api/devices/merge-candidates` | Protected |
| Devices | `POST /api/devices/merge` | Protected |
| Devices | `POST /api/devices/reject` | Protected |
| Devices | `POST /api/devices/archive` | Protected |
| Devices | `POST /api/devices/unarchive` | Protected |
| Notes | `GET /api/notes` | Protected |
| Notes | `POST /api/notes` | Protected |
| Notes | `POST /api/notes/draft` | Protected |
| Backup | `GET /api/backup/list` | Protected |
| Backup | `POST /api/backup/create` | Protected |
| Backup | `GET /api/backup/download/:name` | Protected |
| Backup | `POST /api/backup/restore` | Protected |
| Backup | `POST /api/backup/upload` | Protected |
| Backup | `POST /api/backup/config` | Protected |
| Backup | `POST /api/backup/prune` | Protected |
| Backup | `GET /api/backup/prune/:jobId` | Protected |
| Backup | `DELETE /api/backup/prune/:jobId` | Protected |
| Process health | `GET /healthz` | Public; minimal liveness only |
| Process health | `GET /readyz` | Public; minimal readiness only |
| General configuration | `GET /api/status` | Protected |
| General configuration | `POST /api/config/general` | Protected |
| Data sources | `GET /api/config/datasources` | Protected |
| Data sources | `POST /api/config/datasources` | Protected |
| Slack | `GET /api/config/slack` | Protected |
| Slack | `POST /api/config/slack` | Protected |
| Notifications | `GET /api/config/detection-notifications` | Protected |
| Notifications | `POST /api/config/detection-notifications` | Protected |
| Notifications | `GET /api/notification-mutes` | Protected. Slack messages asked not to come for a while: those active, and those that ended in the last 30 days. Includes mutes made on the computers of Agents that share theirs (`madeOn: agent`); `computer` says whether notifications on that computer stop too |
| Notifications | `GET /api/notification-mutes/candidate` | Protected. `notificationId`: what muting that detection-log row would cover, and until when it is already muted |
| Notifications | `POST /api/notification-mutes` | Protected. `notificationId`, `days` (1, 7 or 30) and an optional `note`. Threats, cloud credentials, honeypot ports and LAN scans only; the detection log keeps recording |
| Notifications | `DELETE /api/notification-mutes/:id` | Protected. Sends the messages again from now on |
| Notifications | `GET /api/vuln-watch` | Protected |
| Manual threat investigation | `GET /api/config/manual-threat` | Protected; returns key-set flags, never key values |
| Manual threat investigation | `POST /api/config/manual-threat` | Protected; saves API keys, cache, and provider cooldown |
| Manual threat investigation | `POST /api/threat/manual-lookup` | Protected; explicitly sends one public IP to selected providers |
| AI configuration | `GET /api/config/ai` | Protected; returns key-set flags, never key values |
| AI configuration | `POST /api/config/ai` | Protected; saves provider, models, endpoint, and cloud keys |
| AI configuration | `POST /api/ai/models` | Protected; discovers Bedrock model/profile IDs without inference |
| AI configuration | `POST /api/ai/pricing/check` | Protected; checks embedded pricing coverage without provider access |
| AI configuration | `POST /api/ai/guardrails` | Protected; discovers Bedrock guardrails without inference (fail-open) |
| AI configuration | `POST /api/ai/test` | Protected; retrieves model IDs without sending network data |
| AI insights | `GET /api/ai/facts` | Protected; local facts and prior-period comparison only |
| AI insights | `GET /api/ai/usage/monthly` | Protected; current and previous local-month token usage and approximate USD cost |
| AI insights | `GET /api/ai/pricing/diagnostics` | Protected; selected-model status and grouped unpriced usage |
| AI insights | `POST /api/ai/analyze` | Protected; manually analyzes aggregates (incl. destination IPs, hostnames, device names, MAC); cloud requires double consent |
| AI notifications | `GET /api/ai/notification-config` | Protected; returns schedule, trigger, destination, and runtime status |
| AI notifications | `POST /api/ai/notification-config` | Protected; saves validated scheduling and automation consent settings |
| AI notifications | `GET /api/ai/notification-events` | Protected; returns up to 200 append-only delivery records |
| AI notifications | `POST /api/ai/notification-test` | Protected; tests UI/Slack delivery without invoking AI |
| AI notifications | `POST /api/ai/notification-run-now` | Protected; explicitly runs the configured analysis range |
| AI chat | `POST /api/ai/chat` | Protected; appends the question first and stores an answer or failure row |
| AI chat | `GET /api/ai/conversations` | Protected; conversation list and storage usage |
| AI chat | `GET /api/ai/conversations/:id` | Protected; message history preserved across restarts |
| AI chat | `DELETE /api/ai/conversations/:id` | Protected; explicit conversation-level deletion |
| Slack | `POST /api/slack/test` | Protected |
| Slack | `POST /api/slack/verify` | Protected |
| Slack | `POST /api/slack/lookup-user` | Protected |
| Detection log | `GET /api/notification-log` | Protected |
| Beacons | `GET /api/beacons` | Protected |
| Beacons | `GET /api/beacons/config` | Protected |
| Beacons | `POST /api/beacons/config` | Protected |
| Beacons | `POST /api/beacons/:id/dismiss` | Protected |
