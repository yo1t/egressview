# EgressView Code Quality Report

- **Assessment date**: 2026-12-12
- **Baseline**: previous report at `fa8b93e6`; this cycle evaluates through `5883f870` (486 commits, 227 excluding merges)
- **Version**: Hub 1.12.0 · Agent for Mac 0.5.152 · Agent for Windows 0.1.190 (**publicly distributed**) · EgressView pack 2.2.0
- **Node.js**: >=22 (CI: 22, 24, and 26 on Linux, plus 22 on Windows); **macOS agent**: Swift 6 toolchain, minimum macOS 13; **Windows agent**: .NET 10 (C#), WPF tray UI, Windows service
- **Method**: automated tests, V8 coverage, static analysis, dependency/secret scans, browser smoke tests, parser fuzzing, and manual review. Each client is judged against the expectations of *its own* platform: the macOS agent against a Mac-application framework (§6), the Windows agent against a Windows-application framework (§7)

> SonarQube and OpenSSF scores are repository-based estimates; neither official scanner was run. No penetration test was performed. The Windows build, MSI and service behaviour run only on `windows-latest`, so §7 is evaluated from source and CI evidence rather than by execution. The Hub suite and the macOS agent's Swift suite were both executed on macOS for this review.

---

## Overall Assessment

**Overall grade: A**

No Critical or High defects were found. The previous cycle was the one in which the agents met real machines and real data; this one is the one in which **the Hub began to receive and use what the agents see**. Three things stand out.

First, **the Hub now has a view of each computer.** The new Agent tab shows, for each Agent, how much of the time its reports arrived, what it sent and what it left out for age, which applications sent the most, LAN scans aimed at that computer, and what the Hub knows of the computer (name, OS, maker, model). Both agents learned the computer's usual outbound traffic by monitored hour and list traffic well above it as candidates "worth a look". When the user chooses to share, those candidates reach the Hub, and an answer given on the Hub goes back to the Agent. **Neither direction is on by default.**

Second, **dependency advisories are now found without waiting for a pull request.** A daily production-dependency audit (`dependency-audit.yml`) has run since 2026-10-22 and opens an issue when a new advisory appears. Production dependencies were updated five times since. Two were high-severity denial of service: `body-parser`, reachable from the internet on a Hub that publishes MCP, because that endpoint parses JSON before authentication; and `engine.io`/`ws`, through which a client could exhaust the real-time connection's memory.

Third, **no release was withdrawn.** The previous report rated "Windows release verification has not kept up with release cadence" as a medium risk. This cycle shipped 35 Windows versions (0.1.155 → 0.1.190) and 24 Mac versions (0.5.128 → 0.5.152), and nothing was added to the withdrawn-releases registry. Defects were still first found on a user's PC: 0.1.188 failed to sign in to AWS where an organization-instance portal URL names a different Region (fixed in 0.1.189), and on 2026-11-28 the daily notification limit swallowed the new-version notices for 0.1.186 and 0.1.187 (fixed in 0.1.190).

**Coverage improved.** `npm run test:coverage` reports **87.17% → 88.12% lines, 81.23% → 81.58% branches, 83.65% → 84.65% functions**, 5.1 / 2.6 / 4.7 points above the CI gate of 83/79/80 (previously 4.2 / 2.2 / 3.7). The Hub suite is **3,359 tests** (3,357 pass, 0 fail, 2 skipped); the macOS agent's is **1,065** (1,055 XCTest with 3 skipped, plus 10 swift-testing; 0 fail).

The two things that moved the wrong way are the same two as last time. The published Windows MSIs are **still unsigned**, and that now costs one more thing: on a PC with Smart App Control on, the Agent's window does not open. And **the Hub now has seven modules over 1,000 lines** (five last cycle); the new ones are `src/routes/agents.js` (789 → 1,123) and the new Agent tab's `public/js/agent-view.js` (1,016).

| Framework | Result | Interpretation |
|---|---:|---|
| OWASP ASVS Level 1 | 14 of 14 areas pass or mitigated | Full compliance |
| OpenSSF Scorecard | approximately 9.6/10, estimated | Unchanged; remaining points need OSS-Fuzz and a second reviewer |
| ISO/IEC 25010 | 9.0/10 average | High quality; maintainability fell a further point |
| Node.js Best Practices | 47/50 | Excellent; one point lost to module size |
| Mac application quality (Apple platform) | approximately 9.2/10, estimated | Strongly platform-conformant |
| Windows application quality (Microsoft platform) | approximately 8.7/10, estimated | No withdrawals; the artifact the chain protects is still unsigned |
| SonarQube-equivalent gate | Pass, coverage A | No High-or-above blockers |

## Review Findings

### Changes since the previous report (`fa8b93e6`)

486 commits (227 excluding merges). By area, among non-merge commits: the Mac agent has 20 features, 13 fixes and 26 releases; the Windows agent 15 features and 21 fixes; the Hub 24 features, 37 fixes and 3 performance changes; dependency updates 25.

| Theme | What changed | Evidence |
|---|---|---|
| The Hub's Agent tab | Per-Agent report arrival, bytes sent and left out for age, sending applications, LAN scans aimed at the computer, and computer details; usable at phone width | `public/js/agent-view.js`, #908-#916, #935 |
| Outbound candidates (P3-194) | Both agents learn usual outbound traffic by monitored hour and list traffic well above it. Sent to the Hub only when the user chooses; answers on the Hub go back to the Agent | `src/agent-outbound-candidates.js`, `PUT /api/agent/outbound-candidates` |
| LAN scans (P3-191) | The Hub records and notifies when a program on an Agent's computer probes the LAN, or LAN devices probe that computer; the notification limit survives restarts | `src/lan-scan-detector.js`, `src/agent-inbound-probes.js` |
| Notice of a quiet Agent | Notifies when an Agent has delivered nothing for 15 minutes while a router still sees its computer; the answer to a Mac recording nothing for 13 hours on 2026-08-18 | #882 |
| Threat matching | ThreatFox domain and URL indicators; abuse.ch Auth-Key support, skipping the two keyed feeds without one and carrying on; a low-confidence match reported once a day | `src/threat-intel.js`, #852, #854, #849 |
| AI Insights | Amazon Bedrock through IAM Identity Center (both agents), analysis of the period a question names, model lists grouped by inference profile, Claude 5 pricing | #990-#996, #1018 |
| Watching dependencies | A daily production audit opens issues; five production-dependency updates followed | `dependency-audit.yml`, #846, #851, #869, #899, #989 |
| Old observations | A batch holding observations older than the Hub keeps is accepted without them instead of refused whole, so an Agent offline for over a week resumes without updating | #922 |

### Key Improvements

- **What the agents see is now readable on the Hub.** Agent observations used to arrive only as rows mixed into the connection log and device list. The Agent tab puts one computer's "is it arriving", "what sent the most" and "who probed it" on one card. Saying which period the numbers cover (#916), calling it a "computer" rather than a "Mac" (#982), and showing Windows Agents' candidates and LAN scan counts (#978) were each found and fixed after the first version shipped.
- **The new data flows keep the "off by default" promise.** Outbound candidates describe what left a user's PC and how much. Sharing starts on neither agent until it is explicitly turned on, and answers given on the Hub return only to the agents whose users chose to share. The agent privacy documents (`docs/agent-privacy.md`, `docs/agent-privacy-windows.md`) now list this flow and the AWS hosts contacted for Bedrock.
- **A fault is reported from outside the place where it happened.** A stopped Agent cannot report that it stopped. #882 detects it on the Hub as a disagreement between two kinds of evidence: the router still sees the computer, the Agent delivers nothing. Without a router, this notice does not work.
- **Changes in external services are met without stopping.** When abuse.ch began refusing keyless downloads with 410, the Hub skips those two feeds when no key is set and keeps matching with Feodo Tracker, Spamhaus DROP and what it cached. Both agents also stopped discarding held indicators on a partial download.
- **Advisories are seen before a pull request trips over them.** Previously an advisory became visible only when the next pull request's release safety checks failed. Since the daily audit began opening issues, the fixing pull request has landed the day the advisory appeared or the next.

### Residual Risks

- **Medium — the published Windows MSIs are unsigned.** The asset is still named `EgressView-Agent-Windows-0.1.190-x64-unsigned.msi` and the signed manifest still says `install: "manual"`. This cycle found one more cost: on a PC with Smart App Control on, the Agent's window does not open (now stated in the README, the website and the setup guide). There is also a mitigation: the Windows agent now announces a newer version across the top of its window and with a Windows notification (from 0.1.190 not counted against the daily notification limit), so users learn an update exists. Installing it is still manual, and the self-update chain was again never exercised.
- **Low — defects still surface first on a user's PC.** No release was withdrawn, but the 0.1.188 sign-in failure and the missing 0.1.186/0.1.187 notices were both found on a user's PC. The first came from an input shape the tests did not have: an organization-instance portal URL.
- **Low — a CI security scan runs on rules that are not pinned.** ASH itself is pinned at v3.5.7, but its semgrep rules (`p/owasp-top-ten`) are fetched fresh on every run. On 2026-12-12 the rules changed, reported four false positives in two unchanged Windows files, and failed CI on main and every pull request for about four hours. Suppressions with reasons are in place (#1019). *Fixed after this assessment:* the rules now come from a pinned commit of semgrep/semgrep-rules (`.ash/semgrep-pin.json`).
- **Low — Windows test rigour still trails the rest.** 6,834 test lines against 25,922 source lines, a ratio still at 26%. The runner is still a plain `Program.cs` (6,214 lines) that stops at the first failure; only the Bedrock tests moved to their own file (`BedrockTests.cs`).
- **Low — platform-specific validation.** The Windows build, MSI and service behaviour run only on `windows-latest`, so §7 is evaluated from source and CI.
- **Low — maintainability keeps moving the wrong way.** Seven Hub modules now exceed 1,000 lines (five last cycle): `src/db-migrate.js` (1,416), `server.js` (1,317), `src/devices.js` (1,229), `src/routes/agents.js` (1,123), `public/js/log.js` (1,065), `src/history-queries.js` (1,017) and `public/js/agent-view.js` (1,016). `db-migrate.js` grows by design. `server.js`, named last time, grew a further 16%, and `src/routes/agents.js` grew 42% taking this cycle's new features.
- **Low — one concern in two implementations.** `WindowsCredentialVault.cs` exists in both `EgressView.Agent.Core` and `EgressView.Agent.Ui` and touches the same store. Unchanged.
- **Low — distribution outside the App Store.** The macOS agent ships as a Developer ID-signed, notarized PKG and self-updates from `dl.egressview.com`.
- **Low — router-specific collection is still fixture-dependent.** The conntrack path is collected from a real table in CI; the Yamaha, Cisco and ASUS paths are still verified against recorded output.
- **Low — supply chain.** `npm audit` cannot detect SQLite CVEs in `better-sqlite3`'s amalgamation; the blind spot is documented with manual verification steps. Install scripts remain disabled.

**The previous report's medium risk, "Windows release verification has not kept up with release cadence", is removed.** This cycle shipped 35 versions with no withdrawal, against three withdrawals in about 50 versions the cycle before. Defects found on users' PCs remain, so the concern is restated above as a low risk.

---

## Measured Results

| Check | Result |
|---|---|
| Hub unit tests | **3,357 of 3,359 pass, 0 fail, 2 skipped** (721 suites), run for this review. The two skips inspect open file handles in a way macOS does not permit; they run on Linux in CI |
| macOS agent tests | **1,065 tests, 0 failures** (1,055 XCTest with 3 skipped, plus 10 swift-testing), `swift test` run on macOS for this review |
| Windows agent tests | **1,016 assertions** in a single console runner (`Program.cs`, `BedrockTests.cs` and one fixture), run on `windows-latest` in CI only; passed at the assessed commit |
| V8 coverage (`npm run test:coverage`, instrumented server-side tree) | **88.12% lines, 81.58% branches, 84.65% functions** |
| CI coverage floors | 83% lines, 79% branches, 80% functions; passed (margins 5.1 / 2.6 / 4.7 points) |
| Parser fuzz tests | **32 pass, 0 fail** (short campaign; a 20-minute continuous campaign also runs every 6 hours and commits findings to the corpus) |
| Playwright browser smoke | CI gate passed, including phone-width checks (320, 375 and landscape) |
| ESLint + frontend HTML-insertion audit | Passed; 0 `innerHTML` / `insertAdjacentHTML` |
| Production dependency audit | **0 vulnerabilities**; a daily audit also opens an issue on a new advisory |
| Windows NuGet audit | CI gate parsing `dotnet package list --vulnerable`, **run against a vulnerable fixture it must reject** |
| Secret scan | No high-confidence secrets or environment-specific LAN IPs; tracked-database and tracked-symlink checks pass |
| ASH (Automated Security Helper) | **0 actionable findings** (153 suppressed), from CI at the assessed commit |
| GitHub Actions SHA pinning | **44/44** pinned to full commit SHAs, 0 unpinned |
| Hub portability | Unit suite on Linux (Node 22/24/26) **and Windows** (Node 22); offline-runtime distribution and offline portability in separate CI lanes |
| Production image | Built and started, `/readyz` awaited, database confirmed on the volume and absent from the image |
| Hardware-path integration | conntrack collection verified over SSH against a real conntrack table in a privileged container |
| macOS agent CI | `macos-agent.yml` (macOS): `swift test`, unsigned `xcodebuild` of app + System Extension, System Extension identity gate |
| Windows agent CI | `windows-latest`: `dotnet build`, NuGet audit, **unsigned MSI build**, gates refusing a second build of one version and a withdrawn version, PowerShell syntax check of every script, the core test runner, chart render check, render-cost budget |
| Release verification | `release-gate.yml` checks published releases on publish, edit and weekly; `release:publish` verifies assets as downloaded and leaves a draft on failure; `publish-agent-release.js` refuses a registered withdrawn version and a version already out with other bytes |

### Codebase Metrics

| Metric | Value |
|---|---:|
| Hub source lines (`server.js`, `src`, `public/js`) | 50,429 (45,506) |
| Hub test lines (unit, integration, smoke, fuzz, portability) | 56,372 (52,041) |
| macOS agent source lines (Swift, `Sources` + `Xcode`) | 36,038 (29,529) |
| macOS agent test lines / files | 18,517 / 110 (15,401 / 97) |
| Windows agent source lines (C#, `src`) | 25,922 lines / 115 files (20,052 / 92) |
| Windows agent test lines (C#) / assertions | 6,834 / 1,016 (5,214 / 790) |
| Windows agent XAML / PowerShell lines | 861 / 617 (652 / 617) |
| Windows agent projects | 3 (`Core`, `Service`, `Ui`) + 3 tools + 1 test |
| Unit test files (Hub) | 287 (267) |
| `src/` modules | 173 (159) |
| Hub modules over 1,000 lines | **7** (5) |
| HTTP routes (permission matrix) | 119 (111) |
| MCP tools | 11 |
| Permission matrix entries | 130 (122) |
| Route access breakdown | permission 100, authenticated 1, agent 8, public 10 |
| Agent-authenticated routes | ingest, token rotation, registration revoke, capabilities, geo-cache, threat-intel, outbound candidates in and answers out |
| Production dependency packages | 13 |
| Markdown documents under `docs/` | 47 (45) |
| DB schema version | 31 (31) |
| CI workflows / jobs in `ci.yml` | 8 / 11 (7 / 11) |
| `eval` / `new Function` · `innerHTML` / `insertAdjacentHTML` | 0 · 0 |
| CI Node.js versions | 22, 24, 26 (Linux); 22 (Windows) |
| macOS agent version | **0.5.152**, minimum macOS 13 |
| Windows agent version | **0.1.190**, .NET 10 |

Values in parentheses are at the previous baseline `fa8b93e6`. This time the baseline was recounted with the same commands used for this review, so Hub test lines (previously reported as 52,142) and Windows assertions (previously 781) differ slightly from the previous report. The Windows tool count includes the icon generator.

---

## 1. OWASP ASVS Level 1

**Interpretation: full compliance (14 of 14 areas pass or mitigated).**

| Area | Status | Evidence |
|---|---|---|
| Authentication | Pass | Versioned scrypt with KDF migration, timing-safe comparison, 256-bit session tokens, delayed failures, per-IP lockout, Google OIDC with PKCE. Agent bearer secrets hashed with peppered HMAC-SHA256. macOS keychain `AfterFirstUnlockThisDeviceOnly`; the Windows agent keeps its bearer in Credential Manager. The agents sign in to AWS with IAM Identity Center device authorization; no password reaches the agent |
| Session management | Pass | Hashed tokens, sliding expiry, revocation, password-change handling, periodic pruning, role-bound sessions |
| Access control | Pass | Of 119 HTTP routes, 100 are permission-gated, 1 authenticated-only, 8 agent-authenticated, 10 public; the same deny-by-default boundary on the WebSocket handshake; 130 matrix entries. The two outbound-candidate routes reuse the existing agent authentication rather than opening a new access kind |
| Input validation | Pass | 64 KB JSON limit, strict Zod at endpoint modules, unknown keys rejected, string/range limits, SSRF guard. Agent observations validated by Zod at entry and SQLite CHECK constraints at rest; the candidate list is bounded in entry count and per-field size at entry |
| Cryptography | Pass | `randomBytes`/UUID for secrets and correlation, SHA-256 for session/TOFU/principalHash, HMAC-SHA256 for agent credentials, timing-safe equality, RS256 JWT for MCP, KMS Ed25519 for Hub release signing. Agent update manifests use an embedded Ed25519 key on both platforms, each checked against the published fingerprint before use |
| Error handling | Pass | Generic 500s, no stack exposure, request-correlated server logs. A batch resent while still being written is answered as a replay, not a 500 (#933) |
| Data protection | Pass | Config, backups and TLS keys at mode 0600; secrets excluded from public config and logs; credentials stored as hashes only. The abuse.ch Auth-Key is read only from the environment and never logged. Agent candidate sharing is off by default |
| Communication | Pass | HTTPS/HSTS support, secure-redirect enforcement on OIDC callbacks, MCP OAuth over HTTPS JWKS. Agent update checks use an ephemeral cookieless session, a minimal User-Agent and no device identifiers; the Windows client pins package URLs to the manifest's own origin |
| Malicious code | Pass | No eval; frontend HTML-insertion audit enforced in CI. Bold text in AI answers is built with DOM APIs, not inserted as HTML |
| File handling | Pass | Bounded uploads, backup-name validation, traversal checks, fail-closed restore/migration; update downloads bounded by declared size, running total and an absolute cap |
| API security | Pass | Method-specific routes, strict schemas, response size/time limits, authenticated exports, MCP rate limiting; agent ingest is idempotent, including a resend mid-write. The HTTP surface is described by an OpenAPI document generated from the permission matrix, with a test that fails on drift |
| Configuration | Pass | No hardcoded credentials, example config, secret scan, demo-mode refusal in production; agent release builds refuse forbidden entitlements at build time |
| Business logic | Pass | CSRF-protected HttpOnly cookies, explicit permission tokens for API identities, admin-approved enrollment with attempt limits, deny-by-default enforcement |
| Audit and logging | Pass | Append-only audit_events with pseudonymised actorHash/principalHash, 180-day retention on a 24-hour cycle, a separate MCP audit store keyed by client address |

---

## 2. OpenSSF Scorecard (estimated)

**Estimated score: 9.6/10.**

| Check | Score | Evidence |
|---|---:|---|
| Pinned dependencies | 10 | All 44 GitHub Actions references pinned to full commit SHAs. The semgrep rules ASH fetches at run time are not pinned (see residual risks) |
| Token permissions | 10 | Read-only default; the deploy workflow widens only what it needs |
| Dangerous workflow | 10 | No `pull_request_target` |
| Binary artifacts | 10 | No committed binaries |
| Security policy | 10 | `SECURITY.md` with private vulnerability reporting |
| License | 10 | AGPL-3.0-only |
| SAST | 10 | ASH, secret scan, ESLint, HTML-insertion audit, npm audit, and a NuGet audit for the Windows agent |
| Vulnerabilities | 10 | Production `npm audit` and `dotnet package list --vulnerable` in CI, plus a daily production audit that opens issues; 0 found for this review |
| Dependency updates | 10 | Weekly Dependabot for npm and Actions, with an install-time floor via npm `min-release-age`. *After this assessment:* Dependabot also covers the Windows agent's NuGet packages and the container base images (majors held for a by-hand move), and the daily audit scans the eight Windows NuGet lock files with OSV-Scanner |
| CI tests | 10 | Unit/coverage, parser fuzz and browser smoke (including phone widths) on every PR; Node 22/24/26 on Linux and 22 on Windows; a production-image lane, real-conntrack integration, and a dedicated macOS workflow with a System Extension identity gate |
| Maintained | 10 | Active release and PR history through the assessed commit |
| Code review | 8 | PR workflow with required checks; RBAC and the permission matrix enforce review criteria |
| Fuzzing | 7 | Parser fuzzing on every PR, a 20-minute campaign every 6 hours, findings persisted to the corpus; no coverage-guided feedback, so the remaining points stop here |
| Signed releases | 9 | Hub releases carry a detached signature and SLSA Build L2 provenance, are verified as downloaded, and are published through one command that the release gate rechecks on publish, edit and weekly. The macOS agent is Developer ID-signed and notarized; both platforms' update manifests are Ed25519-signed. The Windows **package** is unsigned (§7) |

Unchanged from the previous estimate. The daily dependency audit reinforces a check already at 10. The remaining points need coverage-guided fuzzing, a second reviewer, and a signed Windows package.

---

## 3. ISO/IEC 25010

| Characteristic | Score | Strengths | Remaining gap |
|---|---:|---|---|
| Functional suitability | 9 | Multi-router collection, two endpoint agents with per-process attribution, agent/router correlation, the Hub's Agent tab, outbound candidates and answers round-tripped, LAN-scan detection, local threat matching (including ThreatFox domains and URLs), AI Insights (including Bedrock), export, MCP + OAuth | No Linux agent |
| Performance efficiency | 9 | Dedicated DB thread, WAL, batching, bounded summaries, covering indexes, daily rollups. This cycle the history snapshot is written in small adaptive slices, and the startup quick check and weekly full check moved out of startup | A single writer is still the capacity ceiling |
| Compatibility | 9 | Node 22/24/26 on Linux and 22 on Windows, JA/EN, Yamaha/Cisco/ASUS/conntrack, macOS 13+ and Windows agents, a Cognito compatibility profile, correct behaviour under a subpath proxy | Yamaha, Cisco and ASUS collection still verified against recorded output |
| Usability | 9 | Responsive UI with phone-width smoke tests, setup guides, auto-detection, health diagnostics, per-detection notification switches, the Agent tab, an AI chat that analyzes the period a question names; an open page is told when the Hub has been updated | Router-side configuration remains the real onboarding cost |
| Reliability | 9 | Fail-closed migration/restore/config/notes, health/readiness, cancel, request IDs, rate limiting, notice of a quiet Agent, partial acceptance of batches with old observations, replay answers for resends. No withdrawn release this cycle | Defects still found first on users' PCs (the 0.1.188 sign-in, the 2026-11-28 notices) |
| Security | 10 | OIDC/PKCE, RBAC, deny-by-default permissions, CSRF, HttpOnly cookies, hash-only credentials, admin-approved enrollment, MCP OAuth/JWKS, audit trail, rate limits, SSRF guard, a unified signed-release process, a daily dependency audit | -- |
| Maintainability | **7** | 173 Hub modules, a well-split Swift agent, a three-project Windows solution, thick tests in all three, the permission matrix, parser fuzzing | **Down one point.** Modules over 1,000 lines went from five to seven; `server.js` grew a further 16% and `src/routes/agents.js` 42% |
| Portability | 10 | Cloud-neutral profiles, KMS-signed portable source bundle, offline mode, versioned rollback, a production container image verified in CI, a committed systemd unit, and the Hub's own tests running on Windows | -- |

**Average: 9.0/10.** Down from 9.1 by the one point in maintainability. More features is good; the files that took them grew without being split.

---

## 4. Node.js Best Practices

**Compliance: 47/50 (94%).**

- Responsibilities are separated across domain, route, poller adapter, agent ingest/correlation/threat-intel/candidate/probe modules, DB bootstrap, auth middleware and browser rendering. This cycle's features each arrived as their own module (`agent-outbound-candidates.js`, `agent-inbound-probes.js`, `lan-scan-detector.js`).
- Database work runs on a dedicated thread; this cycle the AI context, notifications and the new-nodes list moved their reads there too. The event-loop watchdog stays as the last line, not the first.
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

Points are deducted for module size (seven files over 1,000 lines; one point more than last time) and for router-specific collection paths that depend on recorded fixtures rather than hardware.

---

## 5. SonarQube-equivalent Quality Gate

| Metric | Result | Rating |
|---|---:|---|
| Reliability | No known Critical/High Hub defects. No withdrawn release this cycle. The one defect recorded on the production Hub was a single 500 on a resent batch (no data lost; fixed in #933) | A |
| Security | No high-confidence secret or dependency findings; complete RBAC, auditing, SSRF protection, KMS Hub signing, a unified signed-release process, a daily dependency audit | A |
| Maintainability | Growth keeps outpacing decomposition: files over 1,000 lines went from five to seven | A (trending down) |
| Coverage | 88.12% lines / 81.58% branches / 84.65% functions (the scope the CI gate checks) | A |
| Duplication | No significant new duplication found by manual/static review, except the two `WindowsCredentialVault` implementations | A (estimated) |

**Quality gate: Pass.**

### Main maintainability hotspots (Hub)

| File | Lines | Assessment |
|---|---:|---|
| `src/db-migrate.js` | 1,416 (1,416) | Schema migrations v1--v31; no migration this cycle |
| `server.js` | 1,317 (1,135) | Bootstrap and dependency wiring; **grew a further 16%** |
| `src/devices.js` | 1,229 (1,068) | Device identity, persistence, merge lifecycle; grew 15% naming and excluding agent-derived rows |
| `src/routes/agents.js` | 1,123 (789) | Agent enrollment, approval, ingest, capabilities, geo-cache, threat-intel and candidate routes; **grew 42%** and crossed 1,000 |
| `public/js/log.js` | 1,065 (1,065) | Pagination, filtering and rendering together; unchanged |
| `src/history-queries.js` | 1,017 (1,017) | Unchanged |
| `public/js/agent-view.js` | 1,016 (--) | **New.** The Agent tab's rendering; over 1,000 lines in its first version |
| `src/history.js` | 956 (894) | Store orchestration |
| `src/agent-ingest-store.js` | 922 (763) | Agent observation persistence and rollup maintenance |
| `src/threat-intel.js` | 840 (723) | Feed fetching, parse scheduling, persistence, verdicts; grew with the Auth-Key and ThreatFox domains/URLs |
| `src/routes/connections.js` | 791 (791) | Connection log, summary and threat-count routes |
| `src/pollers/yamaha.js` | 742 (710) | Stateful SSH lifecycle around the adapter parser |

`log.js` and `history-queries.js`, named last time, did not grow, but were not split either. The files that grew are the ones that took this cycle's features: `src/routes/agents.js` and `public/js/agent-view.js`. The agent routes carry three surfaces of different character in one file (enrollment, ingest, candidates), and the seams are plain.

---

## 6. Mac application quality (Apple platform)

This section assesses the macOS agent **as a Mac application**, against what Apple expects of a Mac app distributed outside the App Store. Scores are repository-based estimates; the macOS-only build and signing pipeline was checked from source and CI, not executed. The Swift suite **was executed** on macOS for this review.

**Estimated score: 9.2/10.**

| Dimension | Score | Evidence | Gap |
|---|---:|---|---|
| App Sandbox & hardened runtime | 10 | Both the host app and the content-filter extension declare `app-sandbox = true`; release builds are signed with `--options runtime`; the shared app group is the only IPC surface | -- |
| Entitlement minimization | 9 | The host holds only `network.client`, `system-extension.install`, `files.user-selected.read-write` (CSV export) and the content-filter NE key; forbidden entitlements refused at build time and again after a ZIP round trip | User-selected-file access is unavoidable for export |
| Signing & notarization | 10 | `build-release.sh` archives, re-signs inside-out, submits to `notarytool --wait`, staples, runs `spctl --assess`, and re-verifies the round-tripped bytes | macOS-only; not executed for this review |
| Network/System Extension | 10 | A **pass-only** `NEFilterDataProvider` that never holds or blocks traffic. This cycle it also records outbound attempts that failed before getting a local port; every verdict is still `.allow()` | -- |
| Update integrity | 9 | Embedded Ed25519 key with a DNS-anchored fingerprint, signature verification *before* JSON parsing, strictly newer versions only, size + SHA-256 checks. macOS checks the package's signature and notarization when it opens it. The app now tells the user when it did not start after an update | Outside the Mac App Store, it owns its update-integrity chain |
| Privacy by design & privacy manifest | 10 | No decryption and no reading of connection contents by default. Sharing candidates with a Hub must be turned on explicitly. `docs/agent-privacy.md` lists the AWS hosts the Mac contacts for Bedrock. Both app and extension ship `PrivacyInfo.xcprivacy`, and a test fails the build on an undeclared API | -- |
| HIG & accessibility | 8 | An `LSUIElement` menu-bar app, template icons distinguished by shape, VoiceOver accessibility labels, en/ja; Bedrock setup reorganized into three numbered steps | A deeper accessibility audit remains future work |
| Reliability & observability | 9 | Detects a silent "recording stopped"; says why delivery stopped in the screen's language; holds delivery when the clock is wrong; keeps held indicators on a partial feed download | Full behavioural verification is macOS-only |
| Testability | 9 | **110 Swift test files (18,517 lines); 1,065 tests executed on macOS for this review** (1,055 XCTest with 3 skipped, plus 10 swift-testing) | Signing, notarization and on-device behaviour cannot be unit tested |

**What stands out.** This cycle's features (the candidate list, sharing it with a Hub, Bedrock through IAM Identity Center) all landed inside the existing promise that nothing leaves the Mac by default. Bedrock sign-in uses device authorization, so no password reaches the agent, and an ended sign-in can be renewed from the Insights screen with the question and settings kept.

**Room to go further.** A universal arm64 + x86_64 build went in at the end of October and was reverted the same day, because no Intel Mac on macOS 13 or later was available to verify the universal package. Releases stay Apple silicon only, and Intel Mac users are not served.

---

## 7. Windows application quality (Microsoft platform)

This section assesses the Windows agent **as a Windows application**, against what the platform expects of a desktop agent delivered by installing a service. It is deliberately a *different* framework from §6, not a re-scoring of it.

**Estimated score: 8.7/10.** Every row keeps its previous score. What improved (no withdrawals, the update notice) and what got worse (Smart App Control keeps the window from opening) both sit around the same gap: there is still no signature.

| Dimension | Score | Evidence | Gap |
|---|---:|---|---|
| Service identity & least privilege | 10 | Installed as **`NT AUTHORITY\LocalService`**; collection needs no administrator rights, so none are requested | -- |
| IPC boundary | 9 | ACLs on the named pipes: the Network SID explicitly denied, then read/write/synchronize granted to the one SID passed in | The 0.1.125 lesson (the test passed the same SID to client and server) is recorded; no recurrence this cycle |
| Credential storage | 9 | The Hub bearer and the abuse.ch Auth-Key go to **Windows Credential Manager** | Still two vault implementations touching the same store (`Core` and `Ui`) |
| Installer correctness | 9 | WiX, `Scope="perMachine"`, explicit `ServiceInstall`/`ServiceControl`, the data directory closed to every account but the service's, administrators and the Agent's own user (read only); CI builds the MSI on every PR and refuses a second build of one version | Built unsigned |
| Service resilience | 9 | `util:ServiceConfig` configures Windows' own failure recovery; the delivery queue's overflow is set aside rather than deleted (from 0.1.171) | The measurement script is run by hand, not in CI |
| Authenticode & update chain | 6 | The update client is complete and fail-closed. A newer version is announced across the top of the window and with a Windows notification, and from 0.1.190 that notice does not count against the daily limit | **The MSI is still unsigned.** The manifest says `install: "manual"`, so the self-update chain has never been exercised; on a PC with Smart App Control on, the window does not open |
| Privacy by design | 10 | The same restraint as the Mac agent and the same boundary in the Hub; candidate sharing off by default; diagnostics' privacy safety asserted by tests | -- |
| Windows UX & accessibility | 8 | A WPF tray app with a Fluent theme, en/ja. For English text shared with the Mac, a test pins the Japanese to match too (it caught one mismatch this cycle). Defects found in an acceptance pass at 125% scaling in dark mode were fixed | No automated UI Automation / screen-reader assertions |
| Testability | 8 | 6,834 test lines and **1,016 assertions**, 26% of 25,922 source lines, as before | The runner is still a plain `Program.cs` that stops at the first failure |

**What stands out.** This cycle shipped 35 versions with no withdrawal. The previous cycle's three withdrawals were each found only after installing on a user's PC. This cycle also had defects found on users' PCs, but each was fixed in the next version, and no version had to be barred from installation.

**Room to go further.** Signing remains the largest item. With a signature, the finished self-update chain would start working, and the window would open on Smart App Control PCs. After that: turning the test runner into a real framework, and merging the two `WindowsCredentialVault` implementations.

---

## Conclusion

At the assessed commit, main is suitable for its documented self-hosted deployment model and has strong multi-user security controls. Data-changing operations fail closed, complete deny-by-default RBAC is enforced, MCP access is OAuth-protected with rate limiting and auditing, and no Critical or High issue remains. Coverage rose to 88.12/81.58/84.65, the Hub suite is at 3,359 tests and the macOS agent's at 1,065.

This cycle is the one in which the Hub began to use what the agents see: the Agent tab, outbound candidates and their answers round-tripped, LAN-scan detection, and the notice of a quiet Agent. Every new data flow is off by default. For dependencies, a daily audit now finds advisories without waiting for a pull request. For releases, 35 Windows and 24 Mac versions shipped with no withdrawal.

The two things that moved the wrong way are the same as last time. The unsigned Windows MSI leaves a finished self-update chain idle and now also keeps the window from opening on Smart App Control PCs. The Hub went from five to seven modules over 1,000 lines; the growth is in the files that took this cycle's features, and the seams are plain.

The clear remaining improvements are Authenticode signing for Windows, splitting `server.js` and `src/routes/agents.js` among the seven large modules, turning the Windows runner into a real test framework, pinning ASH's semgrep rules, coverage-guided fuzzing, and hardware validation of the Yamaha, Cisco and ASUS collection paths. Only the first is close to a release concern; the rest are hardening according to requirements. The standing caveat is about verification: Windows tests, MSI builds and service behaviour run only on Windows, so §7 is evaluated here from source and CI rather than by execution.
