# Configuration

**What you get from this page:** the settings you cannot reach from the settings screen — the ones that have to be in place before the process starts, such as which port to listen on and where to keep the database.

**You can skip this** if EgressView is running on its default port with its database beside the program, and you do not need the ThreatFox and URLhaus threat feeds (they need `ABUSE_CH_AUTH_KEY`, below). Everything else — routers, data sources, notifications, authentication — is configured in Settings in the browser, and nothing here is needed to get there.

## Where settings live

Settings are stored in `.egressview.json`, created automatically next to the program and excluded from git. It holds what you set in the browser, so **you do not normally edit it by hand**.

Environment variables exist for the settings that have to be decided before the process starts. Where both exist, the environment variable wins.

| Variable | Default | What it decides |
|----------|---------|-----------------|
| `PORT` | `3000` | The port the web interface listens on. Change it when something else already uses 3000 |
| `SUBPATH` | — | Serve under a path such as `/egressview` instead of the root, so a reverse proxy can host several applications on one hostname |
| `EGRESSVIEW_DB` | `.egressview.db` | Where the history database lives. Point this at a larger or more durable disk before history grows |
| `EGRESSVIEW_NOTES_PATH` | beside the database | Where device notes are kept. When `EGRESSVIEW_DB_PATH` or `EGRESSVIEW_DB` moves the database, notes follow it to the same directory (from 1.12.1); set this only to put them somewhere else |
| `EGRESSVIEW_HISTORY_HOT_MAX` | `100000` | How many recent connections stay in memory. Lowering it reduces memory use; **history is not lost either way**, because everything retained is in SQLite |
| `POLL_INTERVAL_MS` | `60000` | How often the routers and the ASUS access point are polled, in milliseconds. Values below 10000 are raised to 10000 |
| `ROUTER_IP` | `192.168.1.1` | The ASUS address used before you set one in Settings |
| `YAMAHA_IP` / `YAMAHA_USER` / `YAMAHA_PASS` | — | Lets a Yamaha router be configured without opening Settings — useful when deploying from a script |
| `YAMAHA_NAT` | `100` | The NAT descriptor to read. Auto-detect fills this in for you, so you rarely set it here |
| `LOG_LEVEL` | `info` | `error` / `warn` / `info` / `debug`. Raise it to `debug` while diagnosing a router that will not connect |
| `ABUSE_CH_AUTH_KEY` | — | Lets the Hub download abuse.ch's ThreatFox and URLhaus lists, which have needed a free Auth-Key since 2026-10-22 (create one at https://auth.abuse.ch/). **Without it those two feeds are skipped**, and threat matching uses Feodo Tracker, Spamhaus DROP, and whatever was cached from earlier downloads |

Agent ingest and API rate limits have their own variables, described in the [authentication guide](authentication.md).

## What the Hub sends out to look up destinations

To show the name, organization, and country of a destination, the Hub **sends the destination's IP address to the services below. This is on from the start.** It covers destinations read from routers and those reported by Agents.

| What it finds | Asked | What is sent | Encrypted |
|---|---|---|---|
| Name | The DNS server configured on the Hub's machine (reverse lookup) | Destination IP address | Depends on that machine's DNS setup |
| Organization | `rdap.arin.net`, and the regional registry it redirects to (RDAP) | Destination IP address | Yes (HTTPS) |
| Country and location | `ip-api.com` | Destination IP address | **No (HTTP)** |

- **Not sent:** which device connected, when, on which port, or how much. Addresses on your LAN are never sent to `rdap.arin.net` or `ip-api.com`.
- **What the services learn:** your connection's own IP address, and the addresses looked up from it. Requests to `ip-api.com` are not encrypted, so anyone who can see the traffic on the way can read them too.
- **How often:** an organization or country that was found is kept for 30 days, and the same address is not asked about again in that time.

**To stop it**, start the Hub with `EGRESSVIEW_OFFLINE_MODE=true`. All three stop, and names, organizations, and countries no longer appear except those already saved. Other features that use outside services, such as threat lists and cloud AI, stop too. There is no setting yet that stops only the country lookup. See [Offline mode](deployment-profiles.md#offline-mode).

## Checking memory use

`GET /api/connections/memory` reports current RSS, heap usage, hot-cache size, the configured limit, and the number of persisted rows, so you can tell whether `EGRESSVIEW_HISTORY_HOT_MAX` needs to come down before the machine runs short. It requires an administrator credential and **returns counts only — no traffic details**.
