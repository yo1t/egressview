# What the EgressView Agent for macOS sends, and where

This page lists the outbound services the macOS agent uses. For
Windows, see [the other one](agent-privacy-windows.md). They are the same
product, but **they read destination names differently**.

> [Japanese / 日本語](agent-privacy.ja.md)

The agent watches outbound connections on your Mac. A tool with that job has to
be specific about its own outbound connections, because "trust us" is not an
answer a person can check.

This page lists the agent's service destinations, why it contacts them, and what
leaves your machine. It is the prose counterpart to the
`PrivacyInfo.xcprivacy` manifest shipped inside both the app and its system
extension.

## The short version

- **Observations are stored on your hardware by default.** Connection metadata
  is written to a store inside the app group container on your Mac. The same
  store keeps a summary of this Mac's usual outbound traffic (bytes per hour,
  and application and destination-domain pairs with their bytes per day). The
  summary never leaves the Mac, and follows the local history's retention and
  deletion. Enrolment with your own Hub, optional destination-location lookups, and cloud AI can
  send selected data off-device as described below.
- **There is no developer telemetry.** The agent has no analytics endpoint or
  crash reporter. Optional third-party lookups and cloud AI have separate,
  explicit controls below.
- **Payloads are never read.** The system extension is a content filter that
  passes every flow through unmodified; it records who connected to what, not
  what was said. If you turn on **Settings → Data volume**, the agent counts
  the size of connections macOS reports as zero from packet **headers** — see
  [Counting bytes from packet headers](#counting-bytes-from-packet-headers).
- **If you enrol with a Hub, observations go to that Hub — which is yours.**
  You run it. The developer has no access to it.

The host app's `PrivacyInfo.xcprivacy` declares data types that can be retained
by the distribution CDN or optional external providers: other data (including
request and destination IP addresses and connection aggregates), browsing
history (websites in an AI context), other user content (AI questions and
conversation), and user IDs (provider accounts). These are **possible** data
flows, not a claim that all optional services are enabled. The system
extension has a separate manifest with no collected data types: it passes
observations to the host app locally and does not make these external requests.
Sending observations to a Hub that you run yourself is not a transfer to the
developer or an external service operated for the developer.

## Every outbound connection the agent makes

| Host | When | What is sent | What comes back |
|---|---|---|---|
| **Your Hub** (the address you entered) | Only after you enrol, and only if delivery is on. The "worth a look" list has its own switch, off by default ([below](#the-worth-a-look-list-only-if-you-turn-it-on)), and so do muted notices ([below](#muted-notices-only-if-you-turn-it-on)) | This Mac's host name and observed connection metadata: local/remote addresses and ports, protocol, process name and ID, bundle ID when available, timestamps, byte counts, collector and confidence, and the destination host name when one was observed | Acknowledgement; threat feed data; map locations for addresses you have already observed; while the "worth a look" list is shared, the answers the Hub's administrator gave to it ([below](#the-worth-a-look-list-only-if-you-turn-it-on)); while muted notices are kept the same, those muted on the Hub |
| **`dl.egressview.com`** | Update check on a schedule, and when you press Check for Updates | An HTTPS GET with the agent and OS versions. No identifier, no account, no observation data | A release manifest, and the `.pkg` if you choose to install |
| **`feodotracker.abuse.ch`, `threatfox-api.abuse.ch`, `urlhaus-api.abuse.ch`, `www.spamhaus.org`** | **Only if you turn on direct feed download**, which is off when a Hub supplies feeds. ThreatFox and URLhaus are requested only if you have saved an abuse.ch Auth-Key | An ordinary HTTPS GET for the whole public list. For ThreatFox and URLhaus, the abuse.ch Auth-Key you saved is part of the address. **Your observations are not sent** — matching happens on your Mac, against the downloaded list | The public indicator lists |
| **`download.maxmind.com`** | Only if you configure a local GeoLite2 country table | Your MaxMind account ID and licence key; no observed destination address | The GeoLite2 database |
| **`ipwho.is`** | Only if you enable fallback location lookups | Observed destination IP addresses, up to 500 a day | Location for each queried address |
| **`api.openai.com`, `api.anthropic.com`** | Only if you configure that cloud AI provider and submit a question | The bounded context the app shows you beside the question ([what is in it](#what-an-ai-question-carries)), your question, and conversation context | The model's answer |
| **`oidc.<region>.amazonaws.com`, `portal.sso.<region>.amazonaws.com`** | Only if you choose Amazon Bedrock and sign in with IAM Identity Center, and when the sign-in or the temporary role credentials are renewed | The access portal URL; the sign-in token; the account and role you chose. No observation data | Sign-in tokens, the accounts and roles you may use, and role credentials that expire within hours |
| **`bedrock.<region>.amazonaws.com`, `bedrock-runtime.<region>.amazonaws.com`** | Only if you choose Amazon Bedrock: listing models, Save and test (which also runs by itself when you change the Region or model on the Insights tab after agreeing to send), and each question you submit | For a question: the bounded context the app shows you beside the question ([what is in it](#what-an-ai-question-carries)), your question, and conversation context. Listing and testing send no observation data | The model list; the model's answer |

These are the configured service categories, not an allowlist of every network
hostname: for example, a download host may redirect to a CDN. Report an
unexpected connection so its purpose can be checked.

### The one thing this table cannot hide

Contacting `dl.egressview.com` reveals your IP address to that host's CDN, the
same way visiting any website does, and CloudFront writes access logs. That is
a property of making an HTTPS request at all, not something the agent adds. It
is listed here because a privacy page that only mentions the flattering facts is
not worth reading.

The request includes the agent and OS versions in its User-Agent, but no
installation ID, account, or observation data. The CDN's access log retains
the requester's IP address; absence of an installation ID does not make that
log anonymous.

Cloud AI is opt-in, but that does not mean its inputs are transient. OpenAI's
Responses API retains response state by default, and Anthropic's API normally
retains inputs and outputs after processing. The context can include visited
websites and connection aggregates; a question can contain whatever the user
types. The host manifest therefore declares these possible data types even if
the user never enables cloud AI. Amazon Bedrock is different in who can keep
the data: under Bedrock's standard data protection, AWS does not store prompts
and answers or use them to train models, but **the administrator of the AWS
account you sign in to can turn on model invocation logging**, which keeps
every prompt and answer in that account's S3 bucket or CloudWatch Logs. Ask
them if it matters to you. The `ipwho.is` fallback sends observed
destination IPs only when enabled; its retention policy has not been verified,
so the manifest conservatively covers those IPs too. The MaxMind account ID
is sent only when the user configures a local GeoLite2 download.

Apple's "collected data" definition depends on whether the developer or a
third-party partner can access readable data beyond the time needed to serve
the request; merely making a network request is not sufficient. The manifest
is not a per-provider retention guarantee. For the current policies, see
[Apple's App Privacy Details](https://developer.apple.com/app-store/app-privacy-details/),
[OpenAI's API data controls](https://platform.openai.com/docs/models/default-usage-policies-by-endpoint),
[Anthropic's retention policy](https://privacy.anthropic.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data),
and [Amazon Bedrock data protection](https://docs.aws.amazon.com/bedrock/latest/userguide/data-protection.html).

### The fields sent to a Hub

The table above says what is sent in words. These are the JSON field names
actually sent. **The macOS and Windows agents send the same ones.**

`schemaVersion`, `batchId`, `sentAt`, `agent` (`hostName`, `platform`, `osVersion`, `agentVersion`), `observations` (`observationId`, `networkProtocol`, `localAddress`, `localPort`, `remoteAddress`, `remotePort`, `processID`, `processName`, `bundleID`, `firstObservedAt`, `lastObservedAt`, `bytesIn`, `bytesOut`, `collector`, `confidence`)

`remoteHostname` is added only when the Hub advertises support for it. `agent` also carries `manufacturer` and `model`
(the maker and model of this computer, such as Apple and Mac14,2) only when the
Hub lists them in its capabilities; the Hub's device list shows them when the
router cannot tell who made the device. The
credential is sent as a Bearer token to that Hub.

This is the same list the agent shows before enrolling. Enrolment cannot start
until you confirm you have read it.

### The "worth a look" list, only if you turn it on

Separately from observations, and **off unless you turn it on** in Settings >
Hub (macOS agent 0.5.141 and later, with a Hub that accepts it): the
"worth a look" list of the last 14 days and your answers to it. Your notes go
only if you also turn on **Include your notes**. Turning sending off removes
the list from the Hub. The Hub's administrator can read what was sent.

`schemaVersion`, `sharing`, `generatedAt`, `state`, `total`, `entries` (`candidateId` — a SHA-256 of the item, not its text — `kind`, `day`, `application`, `destination`, `bytesOut`, `usualBytesOut`, `answer`, `answeredAt`, `note`), and `notesShared` (whether your notes are included) to a Hub that can answer the list

From macOS agent 0.5.144, with a Hub that can, the Hub's administrator can
also answer the list on the Hub: "expected", "look into it", or take an answer
back. While sending is on, this Mac takes those answers in, usually within
seconds, and marks them "Answered on the Hub". Whoever answered last wins, on
this Mac or on the Hub. Notes travel both ways only when **Include your notes**
is on; otherwise the Hub has no note of yours to show or change, and your note
here is kept. Nothing comes back while sending is off.

Individual connections, addresses and ports are not part of it. From macOS
agent 0.5.172 and Windows agent 0.1.215 there is one more kind of candidate, "much sent at an unusual
hour". It and its answer are **not** sent to the Hub.

### Muted notices, only if you turn it on

You can mute one notice for 1, 7 or 30 days on the Mac, and one Slack message
on the Hub. From macOS agent 0.5.195, with a Hub that can, you no longer have
to do it twice: turn on **Keep muted notices the same as on the Hub** in
Settings > Hub. It is **off unless you turn it on**, and it needs sending to the
Hub to be on. Skip it if you do not use a Hub or its Slack messages.

- **Sent:** for each threat or honeypot notice you mute, the application and
  the destination (for a honeypot, the address of the device and the ports),
  when you muted it, and until when. Taking one back is sent too. Turning it on
  also sends the ones muted at that moment.
- **Not sent:** your notes, how many notices were held back, and muted outbound
  anomalies, which stay on this Mac.
- **Comes back:** what the Hub's administrator muted for this Mac, or took back.
  It then holds back this Mac's notice as well. Detection and recording go on.
- **Turning it off** ends what came from the Hub on this Mac, and has the Hub
  delete what came from this Mac. Until the Hub has been reached, the setting
  says it has not been told yet.

One mute does not always reach both sides. When the Hub cannot tell the
application and destination of a connection for certain, its Slack message still
comes. The Hub's administrator can read what was sent.

`schemaVersion`, `requestNumber`, `sharing`, `sentAt`, and `changes` (`changeId`, `subject` with `kind`, `application`, `destination`, `device`, `ports`, then `state`, `changedAt`, `expiresAt`, `baseRevision`)

### What an AI question carries

Only when you ask. For a cloud provider, up to macOS agent 0.5.184 and
Windows agent 0.1.225, the app also asks you to confirm each question. From
macOS agent 0.5.185 and Windows agent 0.1.226 it does not: the question goes as
soon as you ask it. On the Mac, the line under the question box names where it
goes. Cloud providers stay off until you
turn one on in Settings. **See what is sent** beside the question shows the
very text (up to macOS agent 0.5.171 and Windows agent 0.1.214, **AI context
preview** on the same tab).

- Totals for the period and the one before: connections, applications, destinations, bytes.
- The ten applications and ten destinations with the most connections, by name (a destination without a name is its address).
- What stood out in the last 14 days, up to 20 items, with your answers and **your notes**.
- From macOS agent 0.5.172 and Windows agent 0.1.215, the rest of the Insights tab: how the names above compare with the period before, up to 20 applications seen today at an hour they are not usually active, and up to 10 attempts on the honeypot ports with **the address each came from**, which can be a device on your own network.
- From macOS agent 0.5.177 and Windows agent 0.1.215, the destinations of the period found on a **threat list**, with the application that connected to each.

Connection rows, packet contents, credentials, account names, file paths and
the notes you put on devices are never in it.

## Counting bytes from packet headers

macOS reports how many bytes each connection carried when it closes, but for
connections made through Network.framework — which includes URLSession and so
many apps, and the QUIC (HTTP/3) connections they make — that report
is zero in both directions even when megabytes moved. To record those
connections' real size, the system extension can also run a **packet
filter**.

**Off unless you turn it on**, in Settings → Data volume. While it is off the
app does not name the packet filter in the filter configuration, macOS does
not start it, and no packet reaches the extension. It costs CPU: macOS hands
the filter every packet one at a time, and on a test Mac the monitor went from
about 0.1 % to about 1.2 % of one core on average — more on heavy traffic.

What it does, and what it does not:

- **It reads headers, not contents.** For each packet it reads the IP header
  and the TCP or UDP header: protocol, source and destination address and
  port, and lengths. From those it computes how many payload bytes the packet
  carried. The bytes after the headers are not read, copied or stored.
  Encrypted traffic stays encrypted; nothing is decrypted.
- **It keeps numbers, in memory, briefly.** Per connection (protocol,
  addresses and ports, as seen from this Mac) it keeps four numbers — bytes
  and packets in each direction — in the system extension's memory. When the
  connection closes, the count is taken and removed. Entries no packet has
  touched for ten minutes are dropped, and at most 65,536 are kept.
- **It is used only where macOS has no number.** The count replaces the
  report only when macOS says zero both ways. A connection macOS counts keeps
  macOS's number.
- **Byte counts go where they always went.** The result is the same
  `bytesIn` / `bytesOut` fields the agent already records and, if you enrol,
  sends to your Hub. No packet or header is written to disk, logged or sent.
- **It also counts how a LAN device probes this Mac.** For incoming
  connection requests (TCP SYN) and UDP datagrams, both to ports below this
  Mac's ephemeral range (49152), it counts, per LAN sender, how many distinct ports
  were reached in two minutes. Answers to UDP this Mac sent (DNS replies,
  device discovery) are not counted: for that, the filter remembers in memory,
  for two minutes, which LAN address and port this Mac sent UDP to and from
  which local port. That list is never written to disk or sent.
  Multicast and broadcast are not counted. A
  sender that reached five ports or more is sent to your Hub (only if the Hub
  says it accepts it) as: the sender's address, this Mac's address, TCP or
  UDP, the number of ports and packets, and up to ten of the port numbers.
  A sender that tried even one of five ports nobody should need on this Mac
  (TCP 23, 2323, 3389, 5985 and 5986: Telnet, Remote Desktop and Windows remote
  management) is sent the same way, if the Hub says it accepts that too. The
  agent opens no port for this.
  Attempts on those five ports are also kept on this Mac, with or without a
  Hub: the sender's address, the time and the ports, the newest 20 for up to
  30 days. They are shown under "Honeypots" (EgressView Honeypots) at the top of the window, and a
  notification says that a device tried, without its address. Which of those
  attempts you have looked at is kept on this Mac as well, and is not sent.
  You can turn this off on its own (Settings > Data Enrichment > Watch the
  honeypot ports). An attempt is then not kept, announced or sent. A device
  that reached five ports or more is still reported, without these five ports
  among the example numbers.
  No packet content is read. This is how a phone probing devices on the LAN
  is noticed.
- **It counts connection requests that reach this Mac from the internet, on
  this Mac only.** For incoming TCP SYNs to ports below 49152 whose sender is on
  the internet, it keeps in memory, for one hour, the senders' addresses and how
  many requests each port got. The app receives only the numbers (requests,
  senders, port numbers, the time of the last one and which of this Mac's
  addresses it was sent to) and shows them on the honeypot card. It tells you
  once on each network, and remembers the first part of this Mac's address on
  up to 50 networks for that. The notice keeps those numbers in the notification
  history. No sender's address is written to disk, and none of this is sent to
  your Hub or to AI. Senders that share the first 56 bits of this Mac's IPv6
  address are taken for devices in the same home and left out. To say whether
  this Mac is directly on the internet, the app reads the addresses of its own
  network interfaces and asks no outside service. "Watch the honeypot ports"
  turns off the display and the notice.
- **It shows which apps are busiest now.** The same four numbers are added up
  per application every second and handed to the app, which draws the top ten
  of the last 30 minutes above the connection log. That half hour is kept in
  memory and not sent to your Hub. When the app quits, it is written to one file
  beside the records, so that an update or a restart does not empty the chart.
  The next start reads that file and deletes it. If you never start the app
  again, the file stays until you remove the app's data. Deleting all local
  history, or the last 30 minutes of it, also clears the chart.
- **Every packet passes.** The filter never blocks, delays or changes a
  packet; it allows each one after reading its headers.

The count is of payload bytes, so it is close to, but not the same as, the
size of what an app downloaded: for a 78,450,688-byte file over QUIC it
recorded 79,840,999 bytes, the difference being QUIC's own framing and
encryption overhead. Over TCP, on connections macOS also counts, it matched
macOS's figure exactly in most cases (79 of 107 in a 30-minute sample) and
within 0.1 % in total.

## Reading the destination name, and the one thing that is decrypted

Off unless you turn it on. The name it recovers is used in the local history
and on this Mac's own screens, and **is also sent to your Hub when that Hub
says it accepts one** (P3-14 stage 2, agent 0.5.59 and later). An older Hub
is never sent one: the agent asks first, and sends nothing extra if there is
no answer.

Over TLS, the client says where it is going in the clear, before any key is
agreed. Nothing is decrypted to read that.

**Over QUIC that message is encrypted, and this decrypts it.** Saying otherwise
would be false, and the claim is the whole reason the setting is worth
trusting. What makes it possible is that the keys for a QUIC *Initial* packet
are derived from the connection ID, which travels in the clear, by a procedure
published in RFC 9001 — **anyone watching the network can do this.** It reveals
nothing that was protected from an observer.

It reaches the first message only. Every later packet is protected with keys
derived from the TLS handshake, which an observer does not have. **The agent
cannot read a QUIC conversation and never will be able to.**

A browser's ClientHello often does not fit in one Initial packet and **arrives
in two**, so reading continues until that first message is complete and stops
there. Measured 2026-08-24: 27 flows produced 56 callbacks, 28 of them the
second packet. **What is read is still the first message; the reach has not
grown.**

When monitoring restarts, for example after an update, a connection that was
already open does not say its name again. From 0.5.194 the agent shows the name
**already in this Mac's history** for that same connection (same connection ID,
program, destination and port, at most a day old). Nothing more is read, and
nothing is carried over while the setting is off.

The history on this Mac also keeps how each name was learned: whether macOS gave
it, because the app asked macOS to connect to that name, or it was read from the
connection's first message. The connection log says so for the row you select.
This begins in the version after 0.5.199; names saved before it show as "not
recorded". It reads nothing new, is not sent to the Hub, and is not in exported
CSV files.

### A name that was read is not always the destination

On a connection using **ECH (Encrypted Client Hello)**, the name given in the
clear is a **public name shared by many sites** — `cloudflare-ech.com`, for
example. The real destination is encrypted inside it and **cannot be read, by
anyone watching the network.**

**The agent also cannot tell whether a given name is one of these.** Chrome
sends the same extension on connections that do not use ECH (GREASE), so an
observer cannot distinguish real ECH from GREASE — **that is what ECH is for.**
Marking names as uncertain on that basis would put a wrong mark on the great
majority of names that are exactly what they appear to be.

**Names known to be shared are marked.** From 0.5.192 the agent shows "The real
destination is hidden" beside `cloudflare-ech.com` and `public.tls-ech.dev`,
the two names seen in place of another site in a controlled test. Any other
public name is still shown without a mark.

It is rare in practice: on this Mac, 8 of 521,575 named observations carried
`cloudflare-ech.com` — 0.002%. **Rare is not a reason to leave it unwritten:
without this, such a name reads as the place the traffic went.**

## Threat matching happens on your Mac

The agent does not ask anybody whether an address is malicious. It downloads
(or receives from your Hub) the public indicator lists and compares locally.
**The addresses you talked to are never sent to a threat-intelligence provider**,
because that would hand the thing being protected to a third party in order to
protect it.

## Locations on the globe

The globe places destinations you have already observed. It can use your
**own Hub** at `api/agent/geo-cache` or a locally downloaded GeoLite2 country
table. Between full downloads it asks the Hub only for locations that changed, at
`api/agent/geo-changes`. That request says how far the agent has read, never
which destination it is waiting for. If you opt in to fallback lookups, an unresolved destination IP can be
sent to `ipwho.is`. Without a location source, the globe cannot place it;
the agent does not silently query a third party.

## Required-reason API declarations

Apple asks apps to declare a reason for a small set of APIs that have been used
for fingerprinting. The agent declares two categories, and this is what it uses
them for:

| Category | Reason code | What the agent actually does |
|---|---|---|
| User defaults | `CA92.1` | Reads and writes its own settings — window state, refresh rate, language |
| User defaults | `1C8F.1` | Shares settings with the system extension through the app group both belong to |
| File timestamp | `C617.1` | Reads the **size** of files it wrote itself: the observation journal and store in the app group container, and a downloaded update package in the app's temporary directory |

The agent does not use the disk-space, system-boot-time, or active-keyboard
categories. A repository test fails the build if a call to one of those appears
in the source without a matching declaration, so this table cannot quietly go
stale.

## What you can check yourself

Everything above is observable without trusting this page:

```bash
# The manifest inside the installed app
plutil -p "/Applications/EgressView Agent.app/Contents/Resources/PrivacyInfo.xcprivacy"

# The same manifest inside the system extension
plutil -p "/Applications/EgressView Agent.app/Contents/Library/SystemExtensions/com.egressview.agent.filter.systemextension/Contents/Resources/PrivacyInfo.xcprivacy"

# That the app is notarised by Apple and unmodified since signing
spctl -a -vvv -t install "/Applications/EgressView Agent.app"
codesign --verify --deep --strict --verbose=2 "/Applications/EgressView Agent.app"
```

And, fittingly, you can point EgressView at the Mac running the agent and watch
what the agent itself connects to.
