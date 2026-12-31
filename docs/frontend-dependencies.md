# Frontend JavaScript dependencies

This note tracks the frontend ES module graph. `main.js` is the single HTML
entry point; imports determine evaluation order and cache-busted asset URLs.

## Current load order

1. `i18n.js`
2. `utils.js`
3. `connections-panel.js`
4. `display-scope.js`
5. `auth-socket.js`
   - `api-response.js` — turns an HTML page from in front of the Hub (WAF,
     reverse proxy) into a JSON error that says what happened
6. `graph.js`
7. `settings.js`
   - `settings-backup.js`
   - `settings-sessions.js`
   - `settings-beacons.js`
   - `settings-legacy-routers.js`
   - `settings-slack.js`
   - `settings-manual-threat.js`
   - `settings-threat-feeds.js` — which threat feeds answered, and which the
     Hub is matching without (P3-54)
   - `settings-ai.js`
   - `settings-agents.js`
   - `settings-detection.js`
   - `settings-security.js`
   - `settings-two-step.js` — two-step sign-in for the local administrator
     (P3-226); draws its QR code with `qr.js`, inside the page
8. `router-settings.js`
9. `map-common.js`
10. `stats.js`
11. `time-filter.js`
12. `view-tabs.js`
13. `log.js`
14. `beacon.js`
15. `threat-popup.js`, `threat-tag.js`
16. `devices.js`
17. `notif-log.js`
   - `vuln-watch-status.js` — the vulnerability watch status shown above the
     alert log: router firmware verdicts, KEV, quiet-device check (P3-201..P3-203)
18. `ai-insights.js` — the AI panel, split by responsibility (P2-97):
    - `ai-format.js` — numbers, dates and identifiers
    - `ai-providers.js` — which provider is in use and what to call it
    - `ai-usage.js` — tokens and estimated cost; everything that spends budget
      asks for it to be redrawn, so it imports none of the others
    - `ai-notification-settings.js` — when the Hub speaks on its own
    - `ai-question-range.js` — the period a chat question names ("past week",
      "昨日"), so the chat analyzes that period instead of the dashboard's
    - `ai-inline-format.js` — shows the `**bold**` runs of an AI answer as
      bold, with text nodes and `<strong>` only, never as HTML
    - `ai-verdict.js` — whether an answer reads the traffic as ordinary, above
      the answer, and the connections behind it (P3-216); opens the log through
      `daily-changes.js`
    - `ai-numbers.js` — which numbers in the answer the Hub's records bear out,
      marked in the text and listed below it (P3-216); opens the log through
      `daily-changes.js`
    - `ai-insights.js` — facts, chat, and the panel's lifecycle
19. `agent-view.js` — the Agent tab: whether each enrolled Agent is delivering,
    and the "worth a look" list its user chose to share (P3-194)
20. `daily-changes.js` — what each device did that day that it had not done
    before, and what several devices started using on the same day, above the AI
    analysis (P3-216, P3-195)
    - `volume-changes.js` — how much more or less than another day, for the day
      chosen in that list; opens the log through it
    - `app-destinations.js` — where one app's traffic went and how much, or whom
      a device without an Agent contacted (P3-216). It has no tab: the lists that
      name an app send it an `egressview:destinations` event
21. `recent-app-traffic.js` — the top 10 apps by traffic in the last 30 minutes,
    above the connection log (P3-216)
22. `notif-mutes.js` — the muted Slack notifications above the detection log, and
    the sheet that mutes one; `notif-log.js` asks it for each row's button (P3-216)
    - `hub-access.js` — who tried this Hub without being signed in, beside the
      detection log in the same tab; `notif-log.js` loads it
23. `main.js`

`socket.io`, D3, and topojson are loaded before the app scripts.

`display-scope.js` owns the browser-persisted collection-source selection and
safe router/Agent labels. It does not own collection or storage behavior;
read APIs consume the selected stable source ID as the filtering work is added.

## Shared translation catalog (P2-29)

Client and server translations have a single source of truth in
`src/data/i18n.json`. The server reads the JSON directly. For the browser,
`http-app.js` safely serializes the same catalog as the virtual ES module
`/js/i18n-data.js`; `i18n.js` imports that module with the application asset
version. This keeps the no-build deployment model while preventing client and
server translation dictionaries from drifting apart.

## Extracted submodules (P2-25 / P2-28)

`graph.js` and `stats.js` delegate to focused submodules; each is imported by
its parent (and re-exported there for legacy importers), so load order is
resolved by the ES module graph rather than script tags:

- `graph-helpers.js` — pure graph data transforms (no DOM/D3)
- `graph-panels.js` — tooltip and side-panel rendering; owns filter-tab state
- `graph-render.js` — D3 force simulation and node/link drawing; owns the
  simulation and SVG groups
- `stats-helpers.js` — pure stats aggregation/layout helpers (no DOM/i18n)
- `stats-charts.js` — pie / timeline / bar chart rendering; owns the
  stack/line chart-mode toggle
- `stats-map.js` — globe and flat-map rendering; owns all map state
  (projection, rotation, spin, particles, zoom/pan, resize bookkeeping)
- `stats-globe-gl.js` — draws the globe on the graphics card; keeps no page
  state. Where a browser has no card for it, or takes it away,
  `stats-map.js` draws its SVG globe instead

## Settings sections (P2-39)

`settings.js` coordinates the modal, data sources, and general settings.
Backup/restore, authentication sessions, Agent enrollment, beacon detection, manual threat lookup,
and the legacy Yamaha/Cisco/ASUS controls each own their listeners and API calls in a focused section module.
The parent passes only the shared status renderer, avoiding circular imports.

## Reviewed HTML sinks (P2-27)

`npm run lint:innerhtml` audits every `innerHTML` assignment under
`public/js/`. P2-27 reduced the inventory to zero, and the empty allowlist in
`scripts/frontend-innerhtml-allowlist.json` makes any reintroduction fail CI.

New rendering code should use `textContent`, `createElement`, and explicit DOM
attributes. Translation strings must also remain plain text; line breaks and
emphasis belong in fixed HTML structure and CSS classes. If an HTML insertion
API ever becomes unavoidable, it requires an explicit security review and a
documented exception rather than silently widening the empty allowlist.

The connection log, notification log, device inventory, and threat detail
markup must not use inline `style` attributes. Their modules use CSS state
classes for visibility, sorting, and filtering; only runtime `top` and `left`
popup coordinates may use the style API. `test/unit/frontend-lint.test.js`
enforces this boundary.

## Temporary public API

The following APIs are intentionally mirrored under `window.EgressView.api`
while the frontend is still migrating toward modules:

- `apiFetch`
- `socket`
- `lookupNote`
- `showStatus`
- `buildGraph`
- `buildGraphFromConnections`
- `resizeGraph`
- `scheduleGraphAutoFit`
- `stopGraph`
- `updateStats`
- `initStatsMaps`
- `updateStatsMaps`
- `applyTimeFilter`
- `refreshCurrentTimeFilterView`
- `switchView`
- `updateLogView`
- `loadDevicesView`
- `renderDevicesTable`
- `loadNotifLog`

Initializers are registered under `window.EgressView.init`:

- `graph`
- `stats`
- `timeFilter`
- `viewTabs`
- `log`
- `devices`
- `notifLog`
- `main`

## Module migration notes

- Keep `main.js` last until socket handlers can import explicit dependencies.
- Move one area at a time: graph, stats, time filter, tabs, log, devices,
  notification log, then main.
- Preserve the smoke tests for major tabs and notification detail open/close
  during the migration.
- Remove `window.EgressView` mirrors only after all call sites use imports.
