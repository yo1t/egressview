# What the EgressView Agent for Windows sends, and where

This page lists **every** outbound connection the Windows agent makes.
For macOS, see [the other one](agent-privacy.md). They are the same product,
but **they read destination names differently**, and that difference is the
centre of this page.

## The short version

- **Observations are stored on this PC by default.** Connection metadata is
  written to a SQLite database here. The same database keeps a summary of
  this PC's usual outbound traffic (bytes per hour, and application and
  destination-domain pairs with their bytes per day). The summary never leaves
  the PC, and follows the local history's retention and deletion. Enrolment
  with your own Hub, optional
  location lookups, and cloud AI can send selected data off-device as below.
- **Other people who use this PC cannot open those records.** The installer
  (version 0.1.204 and later) limits the Agent's data folder to Windows itself,
  administrators, the service, and the person who installed the Agent, who may
  read it. Earlier versions left it readable by every account on the PC;
  installing a newer version closes it, including the files already there.
- **There is no developer telemetry.** There is no analytics endpoint or crash
  reporter. Optional third-party lookups and cloud AI are listed below.
- **The content of your traffic is not read.** Monitoring uses ETW (Event Tracing
  for Windows), which reports who connected where and not what was said. One
  setting, **off unless you turn it on**, reads the first message of
  connections to port 443 for the destination's name and keeps only that name
  ([details](#reading-names-from-the-connection-off-by-default)).
- **It shows which apps are busiest now.** Bytes in, bytes out and the number
  of sends and receives are added up per application, and the top ten of the
  last 30 minutes are drawn above the connection log. Windows reports sends and
  receives, not packets, and one can hold several packets. That half hour is
  kept in the service's memory and not sent to your Hub. When the service stops,
  it is written to one file beside the records, so that an update or a restart
  does not empty the chart. The next start reads that file and deletes it. If
  the service never starts again, the file stays in the data folder. Deleting
  all local history, or the last 30 minutes of it, also clears the chart.
- **If you enrol with a Hub, observations go to that Hub — which is yours.**
  You run it. The developer has no access to it.

## Every outbound connection the agent makes

| Host | When | What is sent | What comes back |
|---|---|---|---|
| **Your Hub** (the address you entered) | Only after enrolling, and only while delivery is enabled | This PC's host name and the connection metadata it observed | An acknowledgement, threat feed data, map positions for addresses already observed |
| **`dl.egressview.com`** | On the periodic update check, and when you press "Check for updates" | An HTTPS GET with the Agent and Windows versions in its User-Agent. No installation ID, account, or observations | The release manifest |
| **`feodotracker.abuse.ch` / `threatfox-api.abuse.ch` / `urlhaus-api.abuse.ch` / `www.spamhaus.org`** | **Only if you enable public feed downloads**. ThreatFox and URLhaus are requested only if you have saved an abuse.ch Auth-Key | An ordinary HTTPS GET for the whole public list. For ThreatFox and URLhaus, the abuse.ch Auth-Key you saved (kept in Windows Credential Manager) is part of the address. **None of your observations are sent** | The published indicator lists |
| **`download.maxmind.com`** | **Only if you enable the country table** | Your MaxMind account ID and licence key. **No observed destination is sent** | The GeoLite2-Country database |
| **`ipwho.is`** | **Only if you choose "Ask the Hub, then ipwho.is"** | **The IP addresses of destinations you observed**, at most 500 a day | The country and coordinates for that address |
| **`api.openai.com` / `api.anthropic.com`** | **Only if you allow a cloud AI provider in Settings, and only when you ask (up to 0.1.225, only after you also confirm each question)** | The bounded preview shown on screen, your question, and conversation context | The answer |
| **`oidc.<region>.amazonaws.com`, `portal.sso.<region>.amazonaws.com`, `bedrock.<region>.amazonaws.com`, `bedrock-runtime.<region>.amazonaws.com`** | Only if you choose Amazon Bedrock: signing in, listing accounts, roles and models, Save and test (from 0.1.231 also by itself when you change the Region or model on the Insights tab after agreeing to send), and each question you ask | For a question: the bounded preview shown on screen, your question, and conversation context. Signing in, listing and testing send no observation data | The sign-in, the lists, the answer |

These are service categories, not an allowlist of every network hostname:
downloads can redirect to a CDN. Report an unexpected connection so its
purpose can be checked.

### Two things this table cannot hide

**First.** The `ipwho.is` row sends observed destination IPs to a location
service. Cloud AI can also receive destination aggregates included in the
context sent when you ask. From 0.1.230, if your question names a period such as
"yesterday", that context covers it (30 days at most) instead of the period
selected in the window. Neither is enabled by default. The location setting
settings screen offers it as one of three choices, in a warning colour, with
the sentence saying so and the remaining daily allowance beside it. Unless you
choose it, no destination IP is sent to that location service.

**Second.** Connecting to `dl.egressview.com` tells that host's CDN your IP
address, exactly as visiting any website does, and CloudFront writes an access
log. **That is a property of making an HTTPS request at all, not something the
agent adds.** It is written here because a privacy page that only lists the
convenient facts is not worth reading.

There is no installation ID, account, or observation data attached. The CDN's
access log still retains the requester's IP address; absence of an installation
ID does not make the log anonymous.

Cloud AI is optional, but its inputs are not necessarily discarded after the
reply. OpenAI's Responses API retains response state by default, and
Anthropic's API normally retains inputs and outputs after processing. The
preview can include destination aggregates and websites; the question can
contain whatever the user types. `ipwho.is` receives observed destination IPs
only when enabled; its retention policy has not been verified. Your own Hub is
separate: it is not operated for or accessible to the developer. See
[OpenAI's API data controls](https://platform.openai.com/docs/models/default-usage-policies-by-endpoint)
and [Anthropic's retention policy](https://privacy.anthropic.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data).

### The fields sent to a Hub

These are the JSON field names actually sent. **The macOS and Windows agents
send the same ones.**

`schemaVersion`, `batchId`, `sentAt`, `agent` (`hostName`, `platform`,
`osVersion`, `agentVersion`), `observations` (`observationId`,
`networkProtocol`, `localAddress`, `localPort`, `remoteAddress`, `remotePort`,
`processID`, `processName`, `bundleID`, `firstObservedAt`, `lastObservedAt`,
`bytesIn`, `bytesOut`, `collector`, `confidence`)

Connection attempts that failed are sent too, as observations with no bytes,
so a program sweeping the LAN can be noticed. When the Hub advertises support
for it, `inboundProbes` is sent as well: per LAN sender and two-minute window,
how many of this PC's closed ports it tried (`windowStart`, `windowSeconds`,
`localAddress`, `sourceAddress`, `networkProtocol`, `distinctPorts`, `packets`,
`samplePorts`). From 0.1.229 this includes TCP connections to a port a program
listens on that a filter such as Windows Firewall refused, and repeats of one
connection request count once. No contents. A sender is included from five ports up, or from
one attempt on TCP 23, 2323, 3389, 5985 or 5986 (Telnet, Remote Desktop and
Windows remote management) if the Hub advertises support for that too. The agent
opens no port for this. Attempts on those five ports are also kept on this PC,
with or without a Hub (`decoy-attempts.json` beside the database: the sender's
address, the time and the ports, the newest 20 for up to 30 days). They are
shown under "Honeypots" (EgressView Honeypots) at the top of the window, and a notification says
that a device tried, without its address. Which of those attempts you have
looked at is kept on this PC as well, and is not sent. You can turn this off on
its own (Settings > Data enrichment > Watch the honeypot ports). An attempt is
then not kept, announced or sent. A device that reached five ports or more is
still reported, without these five ports in `samplePorts`. The counts from the
internet described next stop too.

From 0.1.229 the agent also counts, on this PC only, TCP connection requests
from the internet that Windows turned away. For ports below 49152 the service
keeps the senders' addresses and ports in memory for one hour. The window
receives the number of requests and senders, the port numbers, the time of the
last one, the first part of this PC's address (to tell networks apart) and
whether this PC is directly on the internet. They are shown under "Honeypots",
and a notification is sent once on each network. To send it only once, the first
part of this PC's address on up to 50 networks is kept on this PC. The
notification history keeps the counts, the port numbers and the time. No
sender's address is written to disk, and none of this is sent to your Hub or to
AI. Senders that share the first 56 bits of this PC's IPv6 address are taken for
devices in the same home and left out. Whether this PC is directly on the
internet is judged from the addresses of its own network adapters; no outside
service is asked.

`remoteHostname` is added only when the Hub advertises support for it. `agent` also carries `manufacturer` and `model`
(the maker and model of this computer, such as Apple and Mac14,2) only when the
Hub lists them in its capabilities; the Hub's device list shows them when the
router cannot tell who made the device. The
credential is sent as a Bearer token to that Hub.

From 0.1.243 you can turn on **Keep muted notices the same on the Hub**
(Settings > Notifications; off until you turn it on). While it is on, each
notice you muted that the Hub can mute too is sent when you mute or unmute it:
the application and destination of a threat match, or the address and ports of a
device that tried a honeypot port, with when it was muted or unmuted, when it
ends, and a random number for the change. The reason you wrote, and how many
notices were held back, are not sent. The Hub sends back what it holds for this
PC, so what is muted there is muted here. Turning it off deletes all of this
from the Hub and removes from this PC what was muted on the Hub. If the Hub
cannot be reached, the agent keeps trying to tell it.

This is the same list the agent shows before enrolling. **Enrolment cannot
start until you confirm you have read it.**

## How destination names are read

**This is the largest difference from the macOS agent.**

The macOS agent reads the first message of a connection. Over TLS that message
is in the clear, but **over QUIC it is encrypted and the macOS agent decrypts
that one packet**. It does so because macOS tells applications almost nothing
about where a connection is going, and without it no browser destination could
be named at all.

**As installed, the Windows agent decrypts nothing and reads no packet.** A
setting that is off by default changes that; it is described
[below](#reading-names-from-the-connection-off-by-default).

Instead it reads the events Windows' own DNS client writes to ETW
(`Microsoft-Windows-DNS-Client`, event 3008) and correlates the name that was
looked up with the addresses in the answer, inside this PC. **What it reads is
metadata Windows itself emitted, not the content of your traffic.**

The history on this PC also keeps how each name was learned, and the connection
log says so for the connection you select. Many sites can share one address, so
the log also says when another name the same application looked up led there
too. This note is not sent to the Hub, and is not in exported CSV files.

### Is that enough?

**For most applications, yes. For browsers, often not.** Chrome, Edge and other
applications built on Chromium can look names up themselves, without Windows'
DNS client. No ETW event is written then, so the agent cannot know the name and
the destination stays an address.

Measured on one PC with Windows 11 (12–29 December 2026, connections to port
443, browser and Windows DNS settings left as they were). A VPN was running in
the first part of the period and stopped on 20 December:

| Named | While the VPN ran | After it stopped |
|---|---|---|
| Chrome | 95% | **0%** |
| Edge | 97% | **0.4%** |
| Four desktop apps that look names up the same way | 99% | **5.5%** |
| All other applications | 94% | 90% |

Chromium leaves the lookup to Windows while, for example, a VPN or a proxy is
set up, and otherwise asks the DNS server itself. **On a PC without a VPN,
expect most browser destinations to have no name.** This is one PC; Firefox was
not measured.

An earlier version of this page said that 80% of Chrome's destinations were
named, and that only DNS over HTTPS lowers it. That was too favourable: most of
the lookups seen here were ordinary DNS.

### Where this approach stops working

- **The application looks names up itself**, as above, with ordinary DNS or
  with DNS over HTTPS (Secure DNS).
- **There is no name to find**, as for the multicast addresses `224.0.0.251`
  and `ff02::fb`.

The agent does not guess: an address without a name is shown as an address. It
still shows which application connected, where to and when. **Threat matching by
domain cannot check a destination without a name.**

**Threat matching by address, locations and countries are unaffected**, because
those are derived from the address.

This reading is **on by default** and can be switched off in settings. With it
off, destinations are shown as addresses and threat matching by domain has
nothing left to match.

From 0.1.240, when the agent restarts, for example after an update, connections
that stayed open keep the name already saved for them in the local history. A
name is carried over only within five minutes of the stop, and only for the same
connection of the same process. With this reading off, none is; with the setting
below off, none that was read from a connection is.

### Reading names from the connection (off by default)

From 0.1.234 you can turn on **Also read names from the first message of a
connection** (Settings > Data enrichment). It names the destinations of browsers and
other applications that look names up themselves. **It is off until you turn it
on**, on new installations and after an update.

While it is on:

- **What is read.** Windows' own Packet Monitor hands over packets to and from
  port 443, up to 4,096 bytes of each. The agent uses the first message of each
  new connection, and discards the other packets in memory without examining
  what they carry.
- **What is decrypted.** Over TLS the first message is in the clear. **Over QUIC
  it is encrypted, and the agent decrypts it.** The key is made from a value in
  the same packet, so anyone on the network path can do this. It does not open
  anything sent after that message, and the agent has no key that could.
- **What is kept.** Only the destination name, on the connection's record in the
  local history. No packet and no other part of the message is written to disk.
- **Where the name goes.** The same places as a name from Windows DNS. **If you
  send observations to your Hub, these names go to it as well**
  (`remoteHostname`). They are also used for threat matching by domain, and are
  included where destination names are, as in cloud AI requests and exports.
- **What does the reading.** Packet Monitor answers only administrators and
  Windows itself. A second, small service (`EgressViewAgentNames`) runs with
  SYSTEM rights for this; the rest of the agent keeps its limited account. That
  service opens no network connection, writes no file, and passes names to the
  agent's service only. It starts when you turn the setting on and ends when you
  turn it off, pause monitoring or stop the agent.

Some names stay unknown: those hidden with Encrypted Client Hello, those of
connections that were open before reading began, and those on ports other than
443. From 0.1.242, a connection that gave `cloudflare-ech.com` or
`public.tls-ech.dev` in place of its real destination is marked "Hidden
destination" beside its address. Those are the two names seen standing in for
another site in a test. The stand-in name is not kept, only that the destination
was hidden. Other stand-in names cannot be told apart and may be shown as if
they were the destination. During a very fast download, Windows cannot hand over every packet: in one
test at about 1.7 Gbps, Chrome's destinations were named for 5 of 12 sites, and
for all 12 without the download. Turning the setting off stops the reading at once. Names already in the
history stay there until you delete that history.

## Threat matching happens on this PC

Threat feeds arrive **as whole lists** and the matching happens here. Whether
the feeds came from a Hub or from the public sources, **the check itself never
leaves this machine.** There is no path that asks anyone "is this address
dangerous?".

## Positions on the globe

Three paths can place a destination on the map. **Only the first two are used
by default.**

1. **The Hub's location cache** — fetched whole, once a day, and from 0.1.250
   also within a minute or so of reaching a destination that has no location
   yet. From 0.1.251, if the Hub supports it, those later requests bring only
   the locations that changed, every 15 seconds or so for about two minutes and
   then about once a minute. They say how far this PC has read, never which
   address it is waiting for. **Your destinations are not part of any of these
   requests.**
2. **A country table on this PC** (optional) — MaxMind's GeoLite2-Country kept
   on this machine and read locally. **Only your account details go to
   MaxMind; no destination does.** It gives countries only, so it cannot place
   a pin on the globe.
3. **A lookup at `ipwho.is`** (optional, off by default) — **sends the IP
   addresses of destinations you observed.** Only if you choose it. With a Hub,
   from 0.1.250 a new destination is sent only after the Hub has had about six
   minutes to place it.

Even when 3 is chosen, **this network's own addresses are never sent**:
`10.0.0.0/8`, `192.168.0.0/16`, `172.16.0.0/12`, loopback, link-local,
carrier-grade NAT, multicast and the documentation ranges. Nothing outside can
place them, and sending them would hand over the shape of your own network for
nothing.

## What you can check yourself

All of the above can be observed without trusting this page.

The agent records its own connections. Filter for
`EgressView.Agent.Service` and `EgressView.Agent.Ui` and compare what you see
against the table above. **This tool watches itself too.**

With an outside tool:

```powershell
Get-NetTCPConnection -State Established |
  Where-Object { $_.OwningProcess -in (Get-Process EgressView.Agent.* ).Id }
```

## About signing

**The Windows builds are not currently code-signed.** SmartScreen will warn
that the publisher is unknown when you download one. On Windows 11 with Smart
App Control on, the Agent's window will not open
([setup guide](../apps/agent-windows/README.en.md#pcs-with-smart-app-control-on)).

Check it against the SHA-256 published on the download page.

```powershell
Get-FileHash -Algorithm SHA256 $HOME\Downloads\EgressView-Agent-Windows-<version>-<arch>.msi
```

This is not a substitute for a signature. **While the builds are unsigned, the
in-app update will not install anything** — it refuses what it cannot verify.
The agent still tells you when a newer version exists; downloading and running
it is yours to do.
