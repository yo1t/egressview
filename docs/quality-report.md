# EgressView Code Quality Report

- **Assessment date**: 2026-12-31
- **Baseline**: previous report at `5883f870`; this cycle evaluates through `c9ca9bff` (562 commits, 298 excluding merges)
- **Version**: Hub 1.13.0 · Agent for Mac 0.5.195 · Agent for Windows 0.1.243 (**publicly distributed**) · EgressView pack 2.3.0
- **Node.js**: >=22 (CI: 22, 24, and 26 on Linux, plus 22 on Windows); **macOS agent**: Swift 6 toolchain, minimum macOS 13; **Windows agent**: .NET 10 (C#), WPF tray UI, Windows service
- **Method**: automated tests, V8 coverage, static analysis, dependency/secret scans, browser smoke tests, parser fuzzing, and manual review. Each client is judged against the expectations of *its own* platform: the macOS agent against a Mac-application framework (§6), the Windows agent against a Windows-application framework (§7)

> SonarQube and OpenSSF scores are repository-based estimates; neither official scanner was run. No penetration test was performed. The Windows build, MSI and service behaviour run only on `windows-latest`, so §7 is evaluated from source and CI evidence rather than by execution. The Hub suite and the macOS agent's Swift suite were both executed on macOS for this review.

---

## Overall Assessment

**Overall grade: A**

No Critical or High defects are known at the assessed commit. The previous cycle was the one in which the Hub began to use what the agents see. This one is the one in which **EgressView began to say what is worth a look, and to say how far its own answer can be trusted.** Three things stand out.

First, **what was unusual is now listed instead of left to be noticed.** The Hub and both agents list what a device or an application did today that it normally does not, each beside its usual level. The Hub also watches what it could not see before: known-exploited vulnerabilities in what is on the network, ways in a router leaves open, a LAN device trying a port nobody should need, and visitors who probe the Hub itself without signing in.

Second, **AI answers are held against the records.** An answer now opens with a view (something to check, nothing stands out, or not enough to judge) and links to the records behind it. The Hub compares the numbers in an answer with the figures it gave the AI, and marks the ones that do not agree or were never given. This does not make an answer right; it makes a made-up figure visible.

Third, **the released Hub had to be patched for an advisory in a part that answers before sign-in.** Four high-severity advisories for `ws` were published at the end of 2026-12-30 (UTC). The daily audit found them and the fix was on main within a day (#1267). **Hub 1.12.2, the release this one replaces, still has the vulnerable version**, so anyone running their own Hub should upgrade. The audit now also prepares the fixing pull request itself (#1269); that step has been reproduced by script, but not yet run against a real advisory on GitHub.

**Coverage improved.** `npm run test:coverage` reports **88.12% → 89.99% lines, 81.58% → 83.27% branches, 84.65% → 86.98% functions**, 7.0 / 4.3 / 7.0 points above the CI gate of 83/79/80 (previously 5.1 / 2.6 / 4.7). The measurement now leaves out `public/vendor/`: a new globe test loads the bundled d3 library, whose unused functions were otherwise counted as this project's (functions 64.73%) and failed the gate on Node 26. The Hub suite is **3,915 tests** (3,913 pass, 0 fail, 2 skipped); the macOS agent's is **1,278** (1,268 XCTest with 3 skipped, plus 10 swift-testing; 0 fail).

What did not improve is the same as last time. The published Windows MSIs are **still unsigned**. And although the number of Hub modules over 1,000 lines **stayed at seven**, all but one of them grew.

| Framework | Result | Interpretation |
|---|---:|---|
| OWASP ASVS Level 1 | 14 of 14 areas pass or mitigated | Full compliance |
| OpenSSF Scorecard | approximately 9.6/10, estimated | Unchanged; remaining points need coverage-guided fuzzing and a second reviewer |
| ISO/IEC 25010 | 9.0/10 average | High quality; unchanged |
| Node.js Best Practices | 47/50 | Excellent; points lost to module size and fixture-dependent router paths |
| Mac application quality (Apple platform) | approximately 9.2/10, estimated | Strongly platform-conformant |
| Windows application quality (Microsoft platform) | approximately 8.7/10, estimated | No withdrawals; the artifact the chain protects is still unsigned |
| SonarQube-equivalent gate | Pass, coverage A | No High-or-above blockers |

## Review Findings

### Changes since the previous report (`5883f870`)

562 commits (298 excluding merges). By area, among non-merge commits: the Mac agent has 36 features and 20 fixes; the Windows agent 35 features, 54 fixes and 3 performance changes; the Hub 28 features, 26 fixes and 5 performance changes. 43 Mac versions (0.5.153 to 0.5.195) and 53 Windows versions (0.1.191 to 0.1.243) were released, and none was withdrawn.

| Theme | What changed | Evidence |
|---|---|---|
| What was different from usual | The Hub lists new countries, ports and sites per device and day, destinations several devices started using on one day, and changes in volume. Both agents list what was different today | `src/daily-changes.js`, #1183, #1224, #1232 |
| Vulnerability watch | Router releases checked against published advisories, Cisco releases against the affected lists of known-exploited vulnerabilities, and new CISA KEV entries for makers seen on the LAN | #1040-#1044 |
| Ways in, and attempts at them | Openings a router leaves, read hourly from its settings; EgressView Honeypots on both agents, without opening a port; connection requests from the internet | #1048, #1049, #1205 |
| Who probes the Hub | Sources that tried without signing in, what they looked for, and the CVEs a request may have been aimed at | #1252, #1260-#1262 |
| Sign-in | Two-step sign-in for the web page, and notices about sign-ins worth a look | #1209, #1268 |
| AI answers | A view first, the records behind it, and numbers held against those records | #1203, #1237, #1239 |
| Repeated notices | One notice can be muted for 1, 7 or 30 days; detection goes on; mutes can be shared between an agent and the Hub | #1188, #1255 |
| Pauses of the Hub | The log write-back no longer stops the main thread after a restart; the backup and the database checks take turns | #1242, #1254 |
| Dependencies | `ws`, `hono`, ssh2 2.0; Dependabot and OSV-Scanner now cover the Windows agent's NuGet packages; the audit prepares fixes | #1267, #1269 |

### Key Improvements

- **A notice says what it does not know.** A maker match in the vulnerability watch says that the model may not be affected. A probe "may have been aimed at" a CVE, because the address alone does not prove it. A volume comparison says "cannot compare" when part of a day is missing from the records, instead of showing a false rise.
- **Fewer notices that mean nothing.** Lookups of a cloud server's own credentials were reported as "malware distribution", 1,389 times in seven days on one network; they are now named as what they are, once a day (#1052). Five large services that carry other people's files are rated low confidence, as GitHub already was (#1190). A verdict no longer changes back and forth when one threat feed fails (#1170).
- **The production Hub stops less.** On one Hub, 10 of 20 restarts in a week were followed by a pause of 3 to 12 seconds, during which nothing was answered; no records were lost. The cause was five modules that opened the database without the shared settings (#1242).
- **A gap in the main collection path was found by writing a guide.** Devices on a 172.16.0.0/12 LAN behind a Yamaha router had never appeared in the Hub, although setup succeeded (#1111).
- **New data flows still start off or are listed.** Sharing mutes, reading destination names on Windows, and two-step sign-in are off until turned on. What a question to an AI carries has grown (amounts per application, honeypot attempts, threat matches), and the exact text can be seen beforehand. Since Mac 0.5.185 and Windows 0.1.226, a question goes to the chosen cloud provider without a second confirmation; choosing the provider is the consent.

### Residual Risks

- **Medium — the published Windows MSIs are unsigned.** The asset is still named `…-unsigned.msi` and the manifest still says `install: "manual"`, so the self-update chain has never been exercised, and on a PC with Smart App Control on, the Agent's window does not open. Signing and self-update are on hold for reasons of cost.
- **Low — defects still surface first on a user's PC.** No release was withdrawn, but these were found after release: the update check did not run while the window stayed open (6.5 days without one; fixed in 0.1.191), a reused process ID gave traffic an earlier app's name (0.1.194), and a connection right after start lost its app name and split into two rows (0.1.239). On the Mac, a connection lost its name when monitoring restarted (fixed in 0.5.194).
- **Low — automatic preparation of dependency fixes is unproven in place.** The script reproduces the lock file of a real fix exactly, but the GitHub job has not yet met a real advisory. It never merges.
- **Low — Windows test rigour still trails the rest.** 9,532 test lines against 37,178 source lines, still about 26%. The tests are now spread over 18 files, but one console runner still stops at the first failure.
- **Low — platform-specific validation.** The Windows build, MSI and service behaviour run only on `windows-latest`, so §7 is evaluated from source and CI. Reading destination names on Windows was measured on one Windows 11 PC; use with a VPN and on Windows 10 is unverified.
- **Low — unverified on real hardware or networks.** Connection requests from the internet were tested with made-up packets, not on a computer directly on the internet.
- **Low — maintainability.** Seven Hub modules exceed 1,000 lines, the same seven as last time: `src/db-migrate.js` (1,416), `server.js` (1,395), `src/devices.js` (1,331), `src/history-queries.js` (1,206), `src/routes/agents.js` (1,202), `public/js/log.js` (1,097) and `public/js/agent-view.js` (1,024). `src/history.js` is at 999.
- **Low — one concern in two implementations.** `WindowsCredentialVault.cs` exists in both `EgressView.Agent.Core` and `EgressView.Agent.Ui` and touches the same store. Unchanged.
- **Low — distribution outside the App Store.** The macOS agent ships as a Developer ID-signed, notarized PKG and self-updates from `dl.egressview.com`.
- **Low — router-specific collection is still fixture-dependent.** The conntrack path is collected from a real table in CI; the Yamaha, Cisco and ASUS paths are verified against recorded output, which is how the 172.16.0.0/12 gap stayed unseen.
- **Low — supply chain.** `npm audit` cannot detect SQLite CVEs in `better-sqlite3`'s amalgamation; the blind spot is documented with manual verification steps. Install scripts remain disabled. *Resolved since last time:* the semgrep rules ASH uses are pinned to a commit.

---

## Measured Results

| Check | Result |
|---|---|
| Hub unit tests | **3,913 of 3,915 pass, 0 fail, 2 skipped** (839 suites), run for this review. The two skips inspect open file handles in a way macOS does not permit; they run on Linux in CI |
| macOS agent tests | **1,278 tests, 0 failures** (1,268 XCTest with 3 skipped, plus 10 swift-testing), `swift test` run on macOS for this review |
| Windows agent tests | **1,339 assertions** in 18 files, run by a single console runner, run on `windows-latest` in CI only; passed at the assessed commit |
| V8 coverage (`npm run test:coverage`, without `public/vendor/`) | **89.99% lines, 83.27% branches, 86.98% functions** |
| CI coverage floors | 83% lines, 79% branches, 80% functions; passed (margins 7.0 / 4.3 / 7.0 points) |
| Parser fuzz tests | **32 pass, 0 fail** (short campaign; a 20-minute continuous campaign also runs every 6 hours and commits findings to the corpus) |
| Playwright browser smoke | **140 pass, 1 skipped** in CI (88 last time), including phone-width checks (320, 375 and landscape) |
| ESLint + frontend HTML-insertion audit | Passed; 0 `innerHTML` / `insertAdjacentHTML` |
| Production dependency audit | **0 vulnerabilities**; a daily audit also opens an issue on a new advisory and prepares a fix for a person to merge |
| Windows NuGet audit | CI gate parsing `dotnet package list --vulnerable`, **run against a vulnerable fixture it must reject** |
| Secret scan | No high-confidence secrets or environment-specific LAN IPs; tracked-database and tracked-symlink checks pass |
| ASH (Automated Security Helper) | **0 actionable findings** (171 suppressed), from CI at the assessed commit |
| GitHub Actions SHA pinning | **47/47** pinned to full commit SHAs, 0 unpinned |
| Hub portability | Unit suite on Linux (Node 22/24/26) **and Windows** (Node 22); offline-runtime distribution and offline portability in separate CI lanes |
| Production image | Built and started, `/readyz` awaited, database confirmed on the volume and absent from the image |
| Hardware-path integration | conntrack collection verified over SSH against a real conntrack table in a privileged container |
| macOS agent CI | `macos-agent.yml` (macOS): `swift test`, unsigned `xcodebuild` of app + System Extension, System Extension identity gate |
| Windows agent CI | `windows-latest`: `dotnet build`, NuGet audit, **unsigned MSI build**, gates refusing a second build of one version and a withdrawn version, PowerShell syntax check of every script, the core test runner, chart render check, render-cost budget |
| Release verification | `release-gate.yml` checks published releases on publish, edit and weekly; `release:publish` verifies assets as downloaded and leaves a draft on failure; `publish-agent-release.js` refuses a registered withdrawn version and a version already out with other bytes |

### Codebase Metrics

| Metric | Value |
|---|---:|
| Hub source lines (`server.js`, `src`, `public/js`) | 64,053 (50,429) |
| Hub test lines (unit, integration, smoke, fuzz, portability) | 66,322 (56,473) |
| macOS agent source lines (Swift, `Sources` + `Xcode`) | 47,893 (36,038) |
| macOS agent test lines / files | 22,592 / 130 (18,517 / 110) |
| Windows agent source lines (C#, `src`) | 37,178 lines / 169 files (25,922 / 115) |
| Windows agent test lines (C#) / assertions | 9,532 / 1,339 (6,834 / 1,016) |
| Windows agent XAML / PowerShell lines | 1,657 / 725 (861 / 617) |
| Windows agent projects | 3 (`Core`, `Service`, `Ui`) + 3 tools + 1 test |
| Unit test files (Hub) | 333 (287) |
| `src/` modules | 213 (173) |
| Hub modules over 1,000 lines | **7** (7) |
| HTTP routes (permission matrix) | 137 (119) |
| MCP tools | 11 |
| Permission matrix entries | 148 (130) |
| Route access breakdown | permission 116, authenticated 1, agent 10, public 10 |
| Agent-authenticated routes | ingest, token rotation, registration revoke, capabilities, geo-cache, threat-intel, outbound candidates in and answers out, muted notices in and out |
| Production dependency packages | 13 |
| Markdown documents under `docs/` | 53 (47) |
| DB schema version | 31 (31) |
| CI workflows / jobs in `ci.yml` | 8 / 11 (8 / 11) |
| `eval` / `new Function` · `innerHTML` / `insertAdjacentHTML` | 0 · 0 |
| CI Node.js versions | 22, 24, 26 (Linux); 22 (Windows) |
| macOS agent version | **0.5.195**, minimum macOS 13 |
| Windows agent version | **0.1.243**, .NET 10 |

Values in parentheses are at the previous baseline `5883f870`, recounted with the same commands, so Hub test lines differ slightly from the previous report (56,372). The Windows tool count includes the icon generator.

---

## 1. OWASP ASVS Level 1

**Interpretation: full compliance (14 of 14 areas pass or mitigated).**

| Area | Status | Evidence |
|---|---|---|
| Authentication | Pass | Versioned scrypt with KDF migration, timing-safe comparison, 256-bit session tokens, delayed failures, per-IP lockout, Google OIDC with PKCE, optional two-step sign-in (TOTP with single-use backup codes) for the web page's administrator. The API token and Google sign-in are outside two-step sign-in. Agent bearer secrets hashed with peppered HMAC-SHA256. macOS keychain `AfterFirstUnlockThisDeviceOnly`; the Windows agent keeps its bearer in Credential Manager. The agents sign in to AWS with IAM Identity Center device authorization; no password reaches the agent |
| Session management | Pass | Hashed tokens, sliding expiry, revocation, password-change handling, periodic pruning, role-bound sessions |
| Access control | Pass | Of 137 HTTP routes, 116 are permission-gated, 1 authenticated-only, 10 agent-authenticated, 10 public; the same deny-by-default boundary on the WebSocket handshake; 148 matrix entries. The two routes for muted notices reuse the existing agent authentication rather than opening a new access kind |
| Input validation | Pass | 64 KB JSON limit, strict Zod at endpoint modules, unknown keys rejected, string/range limits, SSRF guard. Agent observations validated by Zod at entry and SQLite CHECK constraints at rest; the candidate list is bounded in entry count and per-field size at entry |
| Cryptography | Pass | `randomBytes`/UUID for secrets and correlation, SHA-256 for session/TOFU/principalHash, HMAC-SHA256 for agent credentials, timing-safe equality, RS256 JWT for MCP, KMS Ed25519 for Hub release signing. Agent update manifests use an embedded Ed25519 key on both platforms, each checked against the published fingerprint before use |
| Error handling | Pass | Generic 500s, no stack exposure, request-correlated server logs. A batch resent while still being written is answered as a replay, not a 500 (#933) |
| Data protection | Pass | Config, backups and TLS keys at mode 0600; secrets excluded from public config and logs; credentials stored as hashes only. The abuse.ch Auth-Key is read only from the environment and never logged. Sharing candidates or muted notices is off by default on the agents. The record of who probed the Hub keeps no query strings or bodies |
| Communication | Pass | HTTPS/HSTS support, secure-redirect enforcement on OIDC callbacks, MCP OAuth over HTTPS JWKS. Agent update checks use an ephemeral cookieless session, a minimal User-Agent and no device identifiers; the Windows client pins package URLs to the manifest's own origin |
| Malicious code | Pass | No eval; frontend HTML-insertion audit enforced in CI. Bold text in AI answers is built with DOM APIs, not inserted as HTML |
| File handling | Pass | Bounded uploads, backup-name validation, traversal checks, fail-closed restore/migration; update downloads bounded by declared size, running total and an absolute cap |
| API security | Pass | Method-specific routes, strict schemas, response size/time limits, authenticated exports, MCP rate limiting; agent ingest is idempotent, including a resend mid-write. The HTTP surface is described by an OpenAPI document generated from the permission matrix, with a test that fails on drift |
| Configuration | Pass | No hardcoded credentials, example config, secret scan, demo-mode refusal in production; agent release builds refuse forbidden entitlements at build time |
| Business logic | Pass | CSRF-protected HttpOnly cookies, explicit permission tokens for API identities, admin-approved enrollment with attempt limits, deny-by-default enforcement |
| Audit and logging | Pass | Append-only audit_events with pseudonymised actorHash/principalHash, 180-day retention on a 24-hour cycle, a separate MCP audit store keyed by client address. Sources that tried without signing in are listed for the administrator, and sign-ins worth a look are notified |

---

## 2. OpenSSF Scorecard (estimated)

**Estimated score: 9.6/10.**

| Check | Score | Evidence |
|---|---:|---|
| Pinned dependencies | 10 | All 47 GitHub Actions references pinned to full commit SHAs. The semgrep rules ASH uses come from a pinned commit |
| Token permissions | 10 | Read-only default; the deploy workflow widens only what it needs |
| Dangerous workflow | 10 | No `pull_request_target` |
| Binary artifacts | 10 | No committed binaries |
| Security policy | 10 | `SECURITY.md` with private vulnerability reporting |
| License | 10 | AGPL-3.0-only |
| SAST | 10 | ASH, secret scan, ESLint, HTML-insertion audit, npm audit, and a NuGet audit for the Windows agent |
| Vulnerabilities | 10 | Production `npm audit` and `dotnet package list --vulnerable` in CI, plus a daily production audit that opens issues and prepares fixes; 0 found for this review |
| Dependency updates | 10 | Weekly Dependabot for npm and Actions, with an install-time floor via npm `min-release-age`. Dependabot also covers the Windows agent's NuGet packages and the container base images (majors held for a by-hand move), and the daily audit scans the eight Windows NuGet lock files with OSV-Scanner |
| CI tests | 10 | Unit/coverage, parser fuzz and browser smoke (including phone widths) on every PR; Node 22/24/26 on Linux and 22 on Windows; a production-image lane, real-conntrack integration, and a dedicated macOS workflow with a System Extension identity gate |
| Maintained | 10 | Active release and PR history through the assessed commit |
| Code review | 8 | PR workflow with required checks; RBAC and the permission matrix enforce review criteria |
| Fuzzing | 7 | Parser fuzzing on every PR, a 20-minute campaign every 6 hours, findings persisted to the corpus; no coverage-guided feedback, so the remaining points stop here |
| Signed releases | 9 | Hub releases carry a detached signature and SLSA Build L2 provenance, are verified as downloaded, and are published through one command that the release gate rechecks on publish, edit and weekly. The macOS agent is Developer ID-signed and notarized; both platforms' update manifests are Ed25519-signed. The Windows **package** is unsigned (§7) |

Unchanged from the previous estimate. Pinning the semgrep rules and widening Dependabot reinforce checks already at 10. The remaining points need coverage-guided fuzzing, a second reviewer, and a signed Windows package.

---

## 3. ISO/IEC 25010

| Characteristic | Score | Strengths | Remaining gap |
|---|---:|---|---|
| Functional suitability | 9 | Multi-router collection, two endpoint agents with per-process attribution, agent/router correlation, the Hub's Agent tab, what was different from usual, the vulnerability watch, router ways in, honeypots, who probed the Hub, LAN-scan detection, local threat matching (including ThreatFox domains and URLs), AI Insights (including Bedrock) with numbers held against the records, export, MCP + OAuth | No Linux agent |
| Performance efficiency | 9 | Dedicated DB thread, WAL, batching, bounded summaries, covering indexes, daily rollups. This cycle threat matching runs in slices, the backup and the database checks take turns, and the statistics maps went from about 93% to about 10% of a CPU core in the browser | A single writer is still the capacity ceiling; on a 5 GB database a nightly check can still slow answers |
| Compatibility | 9 | Node 22/24/26 on Linux and 22 on Windows, JA/EN, Yamaha/Cisco/ASUS/conntrack, macOS 13+ and Windows agents, a Cognito compatibility profile, correct behaviour under a subpath proxy | Yamaha, Cisco and ASUS collection still verified against recorded output |
| Usability | 9 | Responsive UI with phone-width smoke tests, setup guides, auto-detection, health diagnostics, per-detection notification switches, the Agent tab, an AI chat that analyzes the period a question names; one notice can be muted without turning a kind off | Router-side configuration remains the real onboarding cost |
| Reliability | 9 | Fail-closed migration/restore/config/notes, health/readiness, cancel, request IDs, rate limiting, notice of a quiet Agent, partial acceptance of batches with old observations, replay answers for resends; failed threat feeds are asked for again. No withdrawn release this cycle | Defects still found first on users' PCs (see residual risks) |
| Security | 10 | OIDC/PKCE, RBAC, deny-by-default permissions, CSRF, HttpOnly cookies, hash-only credentials, admin-approved enrollment, MCP OAuth/JWKS, audit trail, rate limits, SSRF guard, a unified signed-release process, a daily dependency audit, optional two-step sign-in | -- |
| Maintainability | **7** | 213 Hub modules, a well-split Swift agent, a three-project Windows solution, thick tests in all three, the permission matrix, parser fuzzing | Unchanged. New features arrived as 40 new modules, and the number of modules over 1,000 lines stayed at seven, but six of the seven grew; `src/history-queries.js` by 19% |
| Portability | 10 | Cloud-neutral profiles, KMS-signed portable source bundle, offline mode, versioned rollback, a production container image verified in CI, a committed systemd unit, and the Hub's own tests running on Windows | -- |

**Average: 9.0/10.** Unchanged. The new features were kept out of the large files more than last time, but none of the large files was split.

---

## 4. Node.js Best Practices

**Compliance: 47/50 (94%).**

- Responsibilities are separated across domain, route, poller adapter, agent ingest/correlation/threat-intel/candidate/probe modules, DB bootstrap, auth middleware and browser rendering. This cycle's features each arrived as their own module (for example `daily-changes.js`).
- Database work runs on a dedicated thread; this cycle the write-back of its log moved there for every connection. The event-loop watchdog stays as the last line, not the first.
- External async work is bounded by timeouts/AbortSignal. Threat-feed parsing is isolated on a worker, and a restored feed keeps its status when a fetch fails.
- The logger adds a safe `X-Request-Id` via `AsyncLocalStorage` and never logs query strings.
- Graceful shutdown, readiness, schema migration, config rollback, persistence failure and permission enforcement are tested.
- The HTTP surface is described in `docs/openapi.json`, generated from the permission matrix; adding a route without regenerating fails a test.
- A production `Dockerfile` and `deploy/egressview.service` unit are provided, and CI builds and starts the image.
- ESLint, V8 coverage, Node 22/24/26 on Linux and 22 on Windows, Playwright, parser fuzzing, ASH, secret scan and dependency audit (per PR and daily) are gates.
- Untrusted input is validated in layers: Zod at entry and SQLite CHECK constraints at rest for agent observations.
- SSRF protection resolves outbound endpoints, rejects link-local/metadata/multicast/broadcast, and pins the connection to the checked IP against DNS rebinding.
- Release integrity anchors a KMS-held key in a DNS TXT record outside the repository; the withdrawn-releases registry stops a bad version being rebuilt or republished.
- Dependency install scripts are disabled; the native-dependency audit blind spot is documented with manual verification steps.

Points are deducted for module size (seven files over 1,000 lines, as last time) and for router-specific collection paths that depend on recorded fixtures rather than hardware.

---

## 5. SonarQube-equivalent Quality Gate

| Metric | Result | Rating |
|---|---:|---|
| Reliability | No known Critical/High Hub defects. No withdrawn release this cycle. On one production Hub, pauses of 3 to 12 seconds after half of its restarts (no records lost) were traced and fixed in #1242 | A |
| Security | No high-confidence secret or dependency findings; complete RBAC, auditing, SSRF protection, KMS Hub signing, a unified signed-release process, a daily dependency audit that prepares fixes | A |
| Maintainability | Seven files over 1,000 lines, as last time; six of them grew | A (trending down) |
| Coverage | 89.99% lines / 83.27% branches / 86.98% functions (the scope the CI gate checks) | A |
| Duplication | No significant new duplication found by manual/static review, except the two `WindowsCredentialVault` implementations | A (estimated) |

**Quality gate: Pass.**

### Main maintainability hotspots (Hub)

| File | Lines | Assessment |
|---|---:|---|
| `src/db-migrate.js` | 1,416 (1,416) | Schema migrations v1--v31; no migration this cycle |
| `server.js` | 1,395 (1,317) | Bootstrap and dependency wiring; grew 6% |
| `src/devices.js` | 1,331 (1,229) | Device identity, persistence, merge lifecycle; grew 8% by not carrying a name over to an address's next holder |
| `src/history-queries.js` | 1,206 (1,017) | Read queries of the connection log and summaries; **grew 19%**, the most of the seven |
| `src/routes/agents.js` | 1,202 (1,123) | Agent enrollment, approval, ingest, capabilities, geo-cache, threat-intel, candidate and mute routes; grew 7% |
| `public/js/log.js` | 1,097 (1,065) | Pagination, filtering and rendering together |
| `public/js/agent-view.js` | 1,024 (1,016) | The Agent tab's rendering |
| `src/history.js` | 999 (956) | Store orchestration; just under the threshold |
| `src/response-contracts.js` | 985 | Response shapes checked against the API |
| `src/notifier.js` | 972 | Notification texts and delivery |
| `src/threat-intel.js` | 963 (840) | Feed fetching, retry, parse scheduling, persistence, verdicts |
| `src/agent-ingest-store.js` | 942 (922) | Agent observation persistence and rollup maintenance |

None of the seven was split. The seams named last time are still there: `src/routes/agents.js` carries enrollment, ingest, and what the agents and the Hub share, in one file. `src/history.js` will be the eighth at its next change.

---

## 6. Mac application quality (Apple platform)

This section assesses the macOS agent **as a Mac application**, against what Apple expects of a Mac app distributed outside the App Store. Scores are repository-based estimates; the macOS-only build and signing pipeline was checked from source and CI, not executed. The Swift suite **was executed** on macOS for this review.

**Estimated score: 9.2/10.**

| Dimension | Score | Evidence | Gap |
|---|---:|---|---|
| App Sandbox & hardened runtime | 10 | Both the host app and the content-filter extension declare `app-sandbox = true`; release builds are signed with `--options runtime`; the shared app group is the only IPC surface | -- |
| Entitlement minimization | 9 | The host holds only `network.client`, `system-extension.install`, `files.user-selected.read-write` (CSV export) and the content-filter NE key; forbidden entitlements refused at build time and again after a ZIP round trip | User-selected-file access is unavoidable for export |
| Signing & notarization | 10 | `build-release.sh` archives, re-signs inside-out, submits to `notarytool --wait`, staples, runs `spctl --assess`, and re-verifies the round-tripped bytes | macOS-only; not executed for this review |
| Network/System Extension | 10 | A **pass-only** `NEFilterDataProvider` that never holds or blocks traffic. Every verdict is still `.allow()` | -- |
| Update integrity | 9 | Embedded Ed25519 key with a DNS-anchored fingerprint, signature verification *before* JSON parsing, strictly newer versions only, size + SHA-256 checks. macOS checks the package's signature and notarization when it opens it. A newer version is announced by a notification and across the top of the window | Outside the Mac App Store, it owns its update-integrity chain |
| Privacy by design & privacy manifest | 10 | No decryption and no reading of connection contents by default. Sharing candidates or muted notices with a Hub must be turned on explicitly. `docs/agent-privacy.md` lists the AWS hosts the Mac contacts for Bedrock. Both app and extension ship `PrivacyInfo.xcprivacy`, and a test fails the build on an undeclared API | -- |
| HIG & accessibility | 8 | A menu-bar app that joins the Dock and Command-Tab, with its own menus, while a window is open; copy and paste throughout; template icons distinguished by shape, VoiceOver accessibility labels, en/ja | A deeper accessibility audit remains future work |
| Reliability & observability | 9 | Detects a silent "recording stopped"; says why delivery stopped in the screen's language; holds delivery when the clock is wrong; keeps up to 200,000 more connections for a Hub that is down and lists when delivery stopped | Full behavioural verification is macOS-only |
| Testability | 9 | **130 Swift test files (22,592 lines); 1,278 tests executed on macOS for this review** (1,268 XCTest with 3 skipped, plus 10 swift-testing) | Signing, notarization and on-device behaviour cannot be unit tested |

**What stands out.** Disk writes and CPU use were treated as defects of a resident app. The globe is drawn from an image instead of line by line, and long periods refresh less often. The app also stopped being only a menu-bar item: while a window is open it behaves like an ordinary Mac app, and Command-Q closes the windows without stopping the record.

**Room to go further.** Releases stay Apple silicon only: no Intel Mac on macOS 13 or later is available to verify a universal package. VoiceOver has labels and tests, but no full pass on the running app.

---

## 7. Windows application quality (Microsoft platform)

This section assesses the Windows agent **as a Windows application**, against what the platform expects of a desktop agent delivered by installing a service. It is deliberately a *different* framework from §6, not a re-scoring of it.

**Estimated score: 8.7/10.** Every row keeps its previous score. The largest gap is unchanged: there is still no signature.

| Dimension | Score | Evidence | Gap |
|---|---:|---|---|
| Service identity & least privilege | 10 | Installed as **`NT AUTHORITY\LocalService`**; collection needs no administrator rights, so none are requested | -- |
| IPC boundary | 9 | ACLs on the named pipes: the Network SID explicitly denied, then read/write/synchronize granted to the one SID passed in | The 0.1.125 lesson (the test passed the same SID to client and server) is recorded; no recurrence |
| Credential storage | 9 | The Hub bearer and the abuse.ch Auth-Key go to **Windows Credential Manager** | Still two vault implementations touching the same store (`Core` and `Ui`) |
| Installer correctness | 9 | WiX, `Scope="perMachine"`, explicit `ServiceInstall`/`ServiceControl`, the data directory closed to every account but the service's, administrators and the Agent's own user (read only); CI builds the MSI on every PR and refuses a second build of one version | Built unsigned |
| Service resilience | 9 | `util:ServiceConfig` configures Windows' own failure recovery; the delivery queue's overflow is set aside rather than deleted (from 0.1.171) | The measurement script is run by hand, not in CI |
| Authenticode & update chain | 6 | The update client is complete and fail-closed. A newer version is announced across the top of the window and with a Windows notification; from 0.1.191 the check also runs while the window stays open | **The MSI is still unsigned.** The manifest says `install: "manual"`, so the self-update chain has never been exercised; on a PC with Smart App Control on, the window does not open |
| Privacy by design | 10 | The same restraint as the Mac agent and the same boundary in the Hub; sharing candidates and muted notices, and reading destination names, off by default; diagnostics' privacy safety asserted by tests | -- |
| Windows UX & accessibility | 8 | A WPF tray app with a Fluent theme, en/ja. For English text shared with the Mac, a test pins the Japanese to match too; the main cards now fit a low screen without scrolling | No automated UI Automation / screen-reader assertions |
| Testability | 8 | 9,532 test lines in 18 files and **1,339 assertions**, about 26% of 37,178 source lines, as before | One console runner still stops at the first failure |

**What stands out.** Destination names can now be read from the first message of a connection, without a browser extension and without keeping what was sent. It is off until turned on. On one Windows 11 PC, 99.9% of the connections that sent to the internet on port 443 in about 15 hours got a name. During very fast downloads some names are missed. 53 versions shipped without a withdrawal.

**Room to go further.** Signing remains the largest item. With a signature, the finished self-update chain would start working, and the window would open on Smart App Control PCs. After that: turning the test runner into a real framework, and merging the two `WindowsCredentialVault` implementations.

---

## Conclusion

At the assessed commit, main is suitable for its documented self-hosted deployment model and has strong multi-user security controls. Data-changing operations fail closed, complete deny-by-default RBAC is enforced, MCP access is OAuth-protected with rate limiting and auditing, and no Critical or High issue is known. Coverage rose to 89.99/83.27/86.98, the Hub suite is at 3,915 tests and the macOS agent's at 1,278.

This cycle is the one in which EgressView began to say what is worth a look: what was different from usual, vulnerabilities in what is on the network, ways in, and who probes the Hub. It also began to say how far its answers can be trusted, by holding an AI's numbers against the records. Anyone running Hub 1.12.2 or earlier should upgrade for the `ws` fix.

What did not improve is the same as last time: the Windows MSI is unsigned, and seven Hub modules stay over 1,000 lines without any being split.

The clear remaining improvements are Authenticode signing for Windows, splitting `src/routes/agents.js` and `src/history-queries.js`, turning the Windows runner into a real test framework, coverage-guided fuzzing, and hardware validation of the Yamaha, Cisco and ASUS collection paths. Only the first is close to a release concern; the rest are hardening according to requirements. The standing caveat is about verification: Windows tests, MSI builds and service behaviour run only on Windows, so §7 is evaluated here from source and CI rather than by execution.
