# Changelog

All notable changes to EgressView are documented here.

## [Unreleased]

### Changed

- **Slack hears of a cloud credential connection once, not every day.** The
  same few devices made up about a third of the detection messages on one
  network, which buried the ones worth reading. Slack is now told the first time
  for each device and program, and again after 30 days without a connection. The
  alert log still gets one entry a day, and says why Slack was not told. Devices
  reported in the 30 days before the upgrade count as told.
- **A place you reach for the first time appears on the globe sooner.** The Hub
  had usually placed it within seconds, but agents only received the whole list
  of locations, which the Hub builds at most every five minutes. Agents can now
  ask for just the locations that changed, without telling the Hub which
  destination they are waiting for. The Mac agent does so from its next version;
  older agents keep working as before.
- **The Hub is ready sooner after a restart or an upgrade.** On a Hub with a
  million stored connections it kept people and agents waiting for 10 to 16
  seconds. Three jobs take less of that time. Comparing the stored connections
  with who observed them now runs a minute after the start, in a process of its
  own, and still writes its result to the log. Checking which cached addresses
  are public takes about half as long. The device list is filled with one write
  per address instead of one per connection.

### Fixed

- **New places also appear sooner on a Mac that uses its own country table.**
  The table answered the country of a new destination at once, so the Mac agent
  0.5.198 never asked the Hub for its position, and the globe did not show it
  until the daily download. It now asks for the locations that changed in that
  case too. As before, the request does not say which destination it is for.
- **The Hub reconnects to an ASUS router by itself.** When the router ended the
  Hub's session early, the Hub stopped reading connected devices, speeds and the
  mesh until someone reconnected it in Settings or restarted it, although it had
  the login saved. It now signs in again at once, and keeps trying while the
  router does not answer. If the router refuses the login, the Hub tries once
  more after ten minutes and then stops, so that it does not lock you out of the
  router. When nothing could be read for 15 minutes, or the login is refused
  twice, it tells you in Slack and in the notification log, and again when the
  router is back. Each can be switched off under the detection notifications.
- **Opening webhook.site is no longer reported as certain malware.** Anyone can
  have a page there, and one listed page made every visit a high-confidence
  "malware distribution" alert. It is now a weak match, like GitHub: the alert
  says that something was reported on that service and to check the path, and
  repeats at most once a day per device. The separate notice about tunnel and
  callback services is unchanged.
- **One connection to a tunnel or callback service gives one notice, with the
  program that made it.** A computer with an Agent could be announced twice, once
  by name and once by address, and the notice could name the system's name
  resolver and the DNS server instead of the program and where it connected.
- **A Hub or Agent used in English no longer shows Japanese for why a threat
  match is weak.** A match on a shared service such as GitHub carried the note
  "正規サービス — 要パス確認" in the logs, in Slack, in the CSV export and in
  the lists handed to the Agents. The note is now stored in English and shown in
  the language of the screen or the Slack message, for alerts recorded before
  this version too.

## [2.3.0] - 2026-12-31

**EgressView 2.3.0 = Hub 1.13.0.** The agents are released on their own (Agent
for Mac 0.5.195, Agent for Windows 0.1.243 at the time of this release) and are
not part of this bundle.

**If you run your own Hub, upgrade.** The version of `ws` in 1.12.2 has four
high-severity denial-of-service advisories, and the part of the Hub that uses it
answers before anyone signs in. The database schema is unchanged (v31), so the
upgrade runs no migration.

### Security

- **ws 8.23.4** (GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr, GHSA-8862-65x6-997w,
  GHSA-25qv-j4h4-x525, high): crafted WebSocket traffic could exhaust memory,
  stop the process or keep it busy. The Hub uses ws, through Socket.IO, for the
  real-time connection to its web page. Two of the four need message
  compression, which the Hub does not turn on. (#1267)
- **hono 4.13.26** (GHSA-fchq-xxfc-3c5m, low, through the MCP SDK): affects only
  its AWS Lambda adapters. (#1267)
- When the daily dependency audit finds an advisory in an npm package, it now
  also prepares a pull request with the fixed version. A person still merges it.
  (#1269)

### Know who is trying to get in

- **Two-step sign-in for the Hub's web page.** Until now the administrator
  password was all it took to open the Hub, including one reachable from the
  internet. Settings → General can now also ask for the six-digit code from an
  authenticator app, with eight single-use backup codes for a lost phone. It is
  off until you turn it on. The API token and Google sign-in are not covered.
  See [Two-step sign-in](docs/authentication.md#two-step-sign-in). (#1209)
- **Hear about a sign-in that may not be yours.** The Hub tells you, in Slack
  and in the alert log, when a right password was stopped at the two-step code
  and nobody signed in from there within ten minutes, when a sign-in succeeded
  after three or more failures, and when someone signed in from a place not used
  in the last 30 days. It is on from the start, and the last one can be turned
  off alone. See
  [Notices about sign-ins worth a look](docs/authentication.md#notices-about-sign-ins-worth-a-look).
  (#1268)
- **See who probed the Hub without signing in.** Alert Log → Access to this Hub
  lists each source with its country and network owner, what it was looking for,
  the known vulnerabilities a request may have been aimed at, and whether the
  same source signed in afterwards. The address alone does not prove an attack,
  and the screen says so. (#1252, #1260-#1262)

### See what was different from usual

- **One card per device, for yesterday or any of the last 14 days**, without AI:
  a new country, port or many new sites beside what that device used before. For
  computers with an Agent, applications that sent far more than usual. (#1183)
- **Destinations several devices started using on the same day.** Each device
  may send too little to stand out; together they do. (#1232, #1235)
- **More or less traffic than another day.** Compare a day with the one before,
  or with the same weekday a week earlier: all routers, each organization, each
  device, and what each Agent's computer sent. When part of a day is missing
  from the records, the Hub says it cannot compare. Records by device start with
  this release. For this, the Hub keeps each Agent's hourly sent bytes by
  application for 35 days instead of 7. (#1224)
- **Which app is using the line now, and where its traffic goes.** The ten apps
  with most traffic in the last 30 minutes are above the connection log, and
  pressing an app shows its destinations with amounts. Needs an Agent; routers
  do not report sizes per connection. (#1184, #1240)

### Notices about the devices on your network

- **Vulnerabilities in what you own.** The Hub checks router releases against
  published advisories, lists Cisco releases affected by vulnerabilities known to
  be exploited, and tells you when CISA adds one for a maker whose device it saw.
  A maker match does not mean that your model is affected. (#1040-#1042, #1044)
- **Ways in left open on your routers.** Port forwards, VPN endpoints, UPnP and
  the router's own services, read every hour from its settings, with a notice
  when one is added. Whether they can be reached from outside is not tested, and
  IPv6 is not covered. (#1048)
- **EgressView Honeypots.** A device that tries a port nobody should need (such
  as Telnet or Remote Desktop) on a computer with an Agent is recorded at the
  first attempt. No port is opened. Slack notices are off until you turn them on.
  (#1049, #1063)
- **Relay services, and one program reaching several admin ports.** Both can
  follow a break-in, and both also happen in ordinary development. The message
  says so. (#1047)
- **Lookups of cloud credentials** are named as such, once a day, instead of as
  "malware distribution". (#1052)
- **Mute one repeated notice for 1, 7 or 30 days.** Only the Slack message stops;
  detection and the log go on, and what is muted stays visible. An Agent that
  offers it can share its mutes with the Hub, so one mute holds on both sides.
  (#1188, #1255, #1259, #1263)

### AI Insights

- **Each answer starts with a view**: something to check, nothing stands out, or
  not enough to judge, with the records behind it one click away. (#1203)
- **Numbers in an answer are held against the Hub's records.** A figure that does
  not agree, or that the AI was never given, is marked. (#1237)
- **"How much did this computer send, and which application?"** is answered from
  the records for computers with an Agent. A cloud provider receives those names
  and amounts only if you turn that on in Settings; it is off at first. (#1239)
- Refreshing a week of one Agent's computer no longer groups all its records
  again each time, and a period is compared only with one that is on record.
  (#1249)

### Threat matching

- A failed feed is asked for again after 5 and 15 minutes, and a verdict no
  longer changes back and forth when one feed fails. (#1168, #1170)
- The Hub gets the whole URLhaus list when the server sends it uncompressed and
  cuts it off part way. (#1215)
- npm, jsDelivr, Hugging Face, Discord and Steam Community are rated low
  confidence like GitHub already was: they carry other people's files, so a match
  on one says little. (#1190)

### Fixed

- **Devices on a 172.16.0.0/12 LAN behind a Yamaha router were missing.** Only
  192.168.* and 10.* were kept. (#1111)
- A device no longer takes the name or maker of the one that had its address
  before. (#1057)
- Settings buttons stay inside the pane on phones. (#1046)

### Faster, and fewer pauses

- The Statistics maps used about 93% of a CPU core for as long as the tab was
  open, and now use about 10% (one Mac, 200 destinations). (#1162)
- The Hub could stop answering for 3 to 12 seconds a few minutes after a restart
  on a large database. The log write-back that caused it now stays on the
  database thread. (#1242)
- The nightly backup and database check take turns instead of competing for the
  disk. (#1254)
- "Different from usual" is prepared before anyone opens it, and the connection
  log of one computer no longer groups its records again for every page. (#1246,
  #1264)
- A device update is no longer lost when the database is busy. (#1045)

## [2.2.2] - 2026-12-13

**EgressView 2.2.2 = Hub 1.12.2.** Agents unchanged (Agent for Mac 0.5.152,
Agent for Windows 0.1.190).

**Who this is for:** Hubs that run the remote MCP endpoint over HTTP and keep
the database outside the program directory (`EGRESSVIEW_DB_PATH`, as the
offline bundle does). Everyone else gets only dependency updates.

**The remote MCP endpoint's audit trail follows the data directory.** Its
store (`.egressview-mcp-audit.db`) was written to the program directory even
when `EGRESSVIEW_DB_PATH` moved the database out, so an offline-bundle
`upgrade` started a new, empty trail and left the earlier one in the previous
release. It now sits beside the database (or where `MCP_AUDIT_DB_PATH` says),
and on first start the MCP server copies an earlier store it finds, including
the previous release's, with SQLite's `VACUUM INTO`. Only Hubs that run the MCP
server over HTTP keep this store.

**Dependencies.** `@modelcontextprotocol/server` and `client` 2.5.0, and
`@aws-sdk/client-bedrock` / `client-bedrock-runtime` 3.1188.0. MCP SDK 2.5.0
changes two behaviours this Hub does not use (tool results with only
`structuredContent`, and `x-mcp-header` arguments); its new OpenTelemetry
dependency stays off.

## Agent for Mac 0.5.30 – 0.5.82 - shipped

These entries were written under Unreleased while the Mac agent was released
on its own schedule, and were never moved out. Every change below shipped no
later than Agent for Mac 0.5.82 (tag `agent-macos/v0.5.82`, 2026-09-21); some
intermediate versions were built but not published as a GitHub release. They
are not part of any Hub release. Later Mac agent versions are described in
their own GitHub releases (`agent-macos/v*`).

### Agent for Mac 0.5.82

**The update check runs more than once.**

"Checked once per day" meant "checked once per launch". The check ran when the
app started and never again on its own, so an agent left running -- which is
how this one is meant to be used -- checked once and then not again until the
Mac was restarted. A Mac left up for a week checked once in that week.

The twenty-four hour rule was never the problem: it decides whether a check is
allowed, not when one happens, and nothing was asking. There is now a schedule
that asks, so a day passing is enough for the check to run.

It still only tells you. Nothing is installed without you, because an update
that silently stops the monitoring is worse than one you have not installed
yet.

### Agent for Mac 0.5.81

**Network status keeps up with the hour you are watching.**

While the tab is in front and traffic is arriving it re-read every five
seconds, whatever period was showing. Measured against a real store, one
refresh costs 4.3 ms for an hour and 151.7 ms for a week -- thirty-five times
apart -- so a single interval was either too slow for the short view or too
expensive for the long one.

It now follows the period: one second for the last hour, three seconds for six
hours and a day, five for a week and a month. Nothing is read for a screen
nobody is looking at, exactly as before.

### Agent for Mac 0.5.80

**What the country table works out now lasts.**

The daily fetch of locations from your Hub cleared the table first, which also
removed every country the table on this Mac had placed. Those countries
disappeared once a day and were worked out again the next time each address was
seen -- on one Mac, 593 answers had left eleven of them. The daily fetch now
replaces only what your Hub supplies.

**One way to set up the MaxMind account.** The account ID and licence key fields
are gone; the GeoIP.conf that MaxMind gives you is the way in. Which account is
in use is shown, and never the key.

### Agent for Mac 0.5.79

**Hand the country table setting MaxMind's own file.**

The licence key is forty characters and MaxMind shows it once. Settings can now
read the `GeoIP.conf` that MaxMind gives you when you create the key, instead
of asking you to carry the key across by hand. Typing the two values still
works.

Both READMEs now carry the whole procedure -- what it gets you, who can skip
it, the five steps, the weekly refresh, and the thirty-day limit the licence
sets.

### Agent for Mac 0.5.78

**When MaxMind turns the download down, it now says why.**

The country table setting reported "MaxMind refused that account ID and licence
key" whatever had happened, which cannot tell a mistyped key from an account
without access to that edition. MaxMind answers with one plain sentence, and it
now reaches the screen.

A refusal also used to be retried every hour for as long as it lasted, because
only a success moved the weekly clock. A failed attempt now waits six hours.
The button in Settings still tries immediately -- pressing it means now.

### Agent for Mac 0.5.77

**The unusual-traffic notice now says what sent it, and where.**

The first real detection on a Mac read "845.6 MB in 15 minutes, compared with a
usual 674 KB" and stopped there. It was a speed test and a film, but two
numbers gave no way to tell that from something worth investigating.

The notice now adds the application that sent most of it, how much, the
destination it went to, and how many destinations there were in total. A
destination with no name appears as its address. It still says plainly that
this is a change in behaviour and not a verdict about malware.

### Agent for Mac 0.5.76

**A country table you can keep on this Mac, so the question stops leaving it.**

Until now, a country the cache did not hold was fetched from your Hub -- which
asks a service of its own -- or, if you chose it, from a third party that is
told the address being watched. A tool for seeing what leaves your machine was
asking someone else about it.

Settings can now use a MaxMind GeoLite2 country table stored on this Mac. It
answers first, and anything it cannot place still falls through to exactly the
routes that worked before. It is off until you turn it on, because it uses your
own free MaxMind account -- that way the licence stays between you and MaxMind.
Only your account ID and licence key are sent; no watched address leaves the
Mac. A table more than thirty days old stops answering rather than quietly
breaking the terms it came under.

The country edition knows which country, not where inside it, so those
destinations colour the map without placing a point on the globe -- and their
traffic is still counted as unplaced rather than disappearing from the total.

### Agent for Mac 0.5.75

**How much left this Mac, and how much came back.**

The overview counted connections and said nothing about volume. It now carries
three more cards — Received, Sent, and Outbound anomalies — which follow the
period selector like the rest of the screen.

A connection that never reported its byte counters is unknown, not zero, so
the totals read as a lower bound rather than quietly presenting missing
reports as no traffic. The anomaly count comes from the detector's own record,
so a notification limit or a settings toggle cannot change the number shown.

Measured on a copy of a real store: the one-time database upgrade takes 0.19
seconds and adds 36 KB.

### Agent for Mac 0.5.74

**Quitting no longer looks like a pause you never chose.**

Quitting stops monitoring — an agent that is not running has no business
leaving a filter inspecting traffic with nothing on screen to show for it. But
until now that was indistinguishable from picking Pause: nothing recorded what
you had asked for, so the next login read the filter's state as your wish and
monitoring stayed off, with Settings showing 一時停止 as though you had
selected it.

The monitoring mode is now a setting. Quitting leaves it alone, so the next
launch puts monitoring back. Pause stores itself and stays paused. Closing the
window still changes nothing.

### Agent for Mac 0.5.73

**Nothing on the network tab is cut off when the window is narrow.**

At the smallest window size the globe's speed controls sat outside the card
that holds them -- the Stop button was clipped by the window's own edge -- and
"Packet contents are never collected." fell out of the bottom of the summary
card.

The controls now fold as the card narrows, keeping the button that stops a
moving globe until last. The summary scrolls only when it does not fit, so it
still lines up with the globe beside it. The smallest the window can be made
is now a size that reads comfortably rather than one that merely opens.

### Agent for Mac 0.5.72

**You can see how many location lookups today has left.**

The setting that asks a third party where a destination is has a daily
ceiling. Until now that number was invisible, which is how 0.5.69 spent 400 of
its 500 requests on this Mac's own LAN in about two minutes without anything on
the screen saying so. The defect was fixed in 0.5.70; this is the part that let
it run unseen.

The figure appears under that setting only. Running out reads as a limit rather
than a failure, and says that lookups resume tomorrow.

### Agent for Mac 0.5.71

**The network view keeps up with the traffic it is showing.**

"This period at a glance" and "Which application went where" redrew on a
15-second timer, so a connection you had just made could be missing from a
screen you were watching. They now follow arrivals instead: the collector
already reports when observations land, and the view reads once per five
seconds at most, however many arrive in that time. A burst — a page load is
dozens of flows inside a second — is still one read.

The timer stays as the floor, because an idle network still has to move "the
last hour" forward. When the app is not in front, the pace stays at 20 seconds
and arrivals do not drive a redraw: nobody is reading numbers they cannot see.

This is affordable now because of a fix that shipped in 0.5.0. The view used to
cost over a second of database work per refresh, which is why the timer was 15
seconds; the hourly chart table took that to 31 ms.

**Destination names moved to Data Enrichment.**

The setting sat under General, next to the monitoring mode and launch-at-login,
where it was the only setting about the observed data rather than about the
app. Naming a destination, placing it and judging it are the same question —
what else is known about this address — so they are now in one place, in that
order.

### Agent for Mac 0.5.70

**Your own network is no longer sent to a location service.**

0.5.69 asked `ipwho.is` about addresses your Hub could not place. It did not
check which addresses those were, so it asked about the local network:
routers, private subnets, link-local `fe80::` addresses, multicast. Measured on
one Mac minutes after installing, **400 of the day's 500 lookups were already
gone** and one address had been placed. Nothing was learned, the allowance was
spent, and the addresses of a private network were sent to a third party.

The Hub has always refused these -- private, loopback, link-local, multicast
and the other ranges nothing outside a network can place. The agent now uses
the same list. Such an address is never queued and never asked about, of
anyone, including your Hub; the ones already queued are removed on upgrade.

An address that *was* asked about and could not be placed is now remembered and
left alone for a week, instead of being re-sent on every run. A queue read
newest-first meant one unplaceable destination could consume an entire day's
allowance by itself.

**If you had the setting on, upgrading stops the sending and clears the
backlog. Payloads were never involved: this was addresses, one at a time.**

### Agent for Mac 0.5.69

**The location setting works, and says less in the way of error dumps.**

0.5.68 added a setting for looking a country up when the cache does not have
one, and named `ip-api.com`, as the README had for months. That service
answers over plain HTTP on its free tier, macOS refuses plain HTTP, and the
settings screen showed the refusal as a paragraph of `NSError` before anyone
had touched it. **No lookup ever happened and no address ever left the Mac.**

Lookups now ask `ipwho.is` over HTTPS, at most 500 addresses a day, and only
for addresses your Hub could not place. A failure goes to the log instead of
onto the screen; the addresses stay in the queue for the next try.

### Agent for Mac 0.5.68

**A country you have never reached before appears on the map right away.**

The agent learned countries only by downloading the Hub's whole cache once a
day, so a destination in a country you had not visited stayed blank -- for up
to 24 hours, which is precisely when you are looking at it. Measured on one
Mac: the agent held 75,363 locations against the Hub's 78,884.

Settings now offer three choices for an address the cache cannot place: do not
look it up, ask your Hub, or ask your Hub and then ip-api.com. Asking a third
party is the only way a watched address leaves your machine, it is not the
default, and the setting says so. The previous "look up locations without a
Hub" switch carries over to the matching choice.

### Agent for Mac 0.5.67

**A connection that is happening right now shows its destination by name.**

The agent could already read the name for 99.8% of QUIC connections -- it just
did not save it until the connection ended. So the screen showed an address
for exactly the connections you open it to look at, and for the roughly one in
ten that never report an ending, the name was read and then thrown away.

Measured on one Mac: 4,568 names read, and a name stored for 72.8% of
connections. Closed connections had one 99.9% of the time; connections still
open, 18.0%.

### Agent for Mac 0.5.66

**Countries light up as your Mac reaches them.** On the expanded map, a country
glows when traffic arrives and fades over six seconds -- so a map of everywhere
you have ever been also shows what is happening now. Nothing is drawn when
nothing is fading, and the countries are only looked up while that map is open.

**The corner of the map says how many countries.** Counted the same way the
globe card counts them, so the two cannot disagree -- and destinations whose
country could not be determined are no longer counted as a country, which is
why the number is one lower than before.

### Agent for Mac 0.5.65

**Every country your Mac has reached, on one map.** The destination-country
list sat in a narrow card and read one row at a time, and the globe beside it
keeps half the world behind the sphere. There is now an Expand button: press
it and the map fills the window below the tabs, with the same country cards
down the right.

The map is drawn with the Equal Earth projection, which keeps areas true -- a
country shaded here takes the share of the picture that it takes of the world.
A projection that inflates the far north would make a handful of northern
destinations look like most of the planet.

**Connections that have not been reported as finished now say "end not seen"
rather than "still running".** The agent is told when a connection opens and
when it closes, and roughly one closing report in ten never arrives, so a row
could sit there claiming a connection was alive long after it had ended. The
word now says what is known: the end has not been seen, which may mean either.

### Agent for Mac 0.5.64

**The connection log follows traffic as it happens.** It used to re-read
everything every fifteen seconds, so "what is going out right now" was
answered with a picture up to fifteen seconds old. It now re-reads when
connections actually arrive, at most once a second -- which is as often as
this Mac's records can arrive at all.

**A Pause button stops the table moving while you read it.** While paused the
screen reads nothing and counts what is waiting, so pausing costs nothing to
run. Only the screen stops; collection carries on exactly as before.

**The log says what it is doing** -- following, with the time of its last
read, or stopped with the number of connections it has not shown you. A table
that has quietly stopped updating looks exactly like a quiet network, and that
is the reading worth preventing.

New rows still arrive by re-reading the page rather than being added to it,
and there is no control that holds your place while they do. Pausing is what
there is for now.

### Agent for Mac 0.5.63

**The connection log has a State column, and it now tells the truth.**

0.5.62 marked a row as still running when its last observation was a few
seconds old. On this Mac that is the opposite of the truth, twice: the agent
reports a connection when it opens and again when it closes, and nothing
moves the time in between. A connection open for an hour was called finished,
and one that ended a second ago was called running.

Whether a connection has ended is now decided by whether its data volume has
arrived, because that arrives with the end and only then. A row with no data
volume has not been reported as ended -- which is what the charts already say
about open connections.

The state is also its own column rather than a word beside the time. One cell
holding a timestamp and a state sorts by neither, and copying it out carries
the pair glued together.

### Agent for Mac 0.5.62

**A row in the connection log now says what period it covers.** There was one
time column, headed "Observed", holding the time the connection was last seen.
A row in that table is an aggregate that keeps being updated while the traffic
continues, so the single number could not say whether the row was a moment or
an hour -- and a connection that had finished looked exactly like one still
running.

There are now two columns, first observed and last observed, and a row still
being seen when the window last read the records says so beside its time.

Neither column is when the connection opened or closed. The agent samples the
socket table rather than watching connections start and end, so these are the
first and last samples that found it. Saying "end time" would claim something
the agent never saw.

This is the first step of a longer change. The window still re-reads every 15
seconds; showing new rows as they arrive comes later.

### Agent for Mac 0.5.61

**The vertical axis stops clumping when the window is small.** The timeline
drew three values -- nothing, half, and the tallest bucket -- at fixed
fractions of the plot, whatever height the card had. In a short card the three
ran into each other: measured at 420x40 the gaps were 2px and 1px, and at
420x34 they merged into a single block. Readable, and no help, because the
axis is where the chart says how far it goes.

How many labels there is room for now follows the height. What is given up as
the card shrinks, in order: the middle tick, then the zero. The top is never
given up -- it is the only place the chart says how big the tallest bucket is.

Found in a rendered PNG rather than on a Mac, by the machinery 0.5.60 shipped.

### Agent for Mac 0.5.60

**No change you can see, and that is the point of the release.** The four
charts moved out of the application into a library so that a command-line tool
and an automated test can draw them without opening the window. Both now do:
the test fails if an axis label is drawn outside the plot, and the tool renders
every chart in both languages at four window sizes so a layout defect shows up
before a build reaches a Mac.

The last four chart defects were all constants nobody had checked -- which end
of a truncated name differs, how many rows fit, what to measure CPU with, how
many gaps an HStack puts between its children. Every one of them was invisible
in the code and obvious in a picture, and every one reached a device first.
This release is the machinery for catching the next one earlier; the charts
themselves are unchanged, which is what the install is meant to confirm.

### Agent for Mac 0.5.59

**A destination now carries the name your Mac actually used.** The Hub could
already put a name to an address by looking it up backwards, and for a CDN
that lookup is wrong in the ordinary case — it answers with whatever the
address block is registered as, not with the service you reached. The agent
has always known better, because the name is right there in the connection it
observed, and until now it kept that to itself.

Measured on one Mac over 547,600 observations before the change was written:
a name is available for **65.8% of connections to public addresses**. The
figure across all connections is 44.9%, and that number misleads — 60% of the
unnamed are your own LAN and link-local addresses, where an address is the
only honest answer.

**It is sent only to a Hub that says it reads it.** The agent asks first. A
Hub that has not been updated is never sent the field, and the batch it
receives is byte-for-byte what it always was. [What the agent sends, and
where](docs/agent-privacy.md) lists it.

**The top figure on the timeline is readable.** The y-axis labels sit centred
on their gridline, and the topmost one had half its glyphs above the edge of
the drawing — clipped at every window size, in both metrics. It is the only
place the chart says how big the tallest hour was.

### Agent for Mac 0.5.57

**The application-to-destination diagram grows with the window.** It was
given ten rows and kept them however large you made the card, so a bigger
window bought blank space. How many names you see is now whatever the height
allows, and the rest is a scroll away.

**Two destinations no longer read the same.** Long host names are shortened to
fit the column, and the characters that separate one CDN node from another
were exactly the ones being dropped — four rows reading `ipv6-c…ideo.net`
between them, 1.04 GB, and no way to tell which was which. Names are now
shortened around the part that differs.

This took four attempts, each of which passed its tests and failed on the
screen, and the notes on that are in the repository rather than here.

**A quiet day is visible behind a busy hour.** In the data-volume view a
single 1.71 GB hour set the scale and flattened the other twenty-three to
nothing. Confirmed over a week containing a 1.74 GB peak: the rest of the
week reads.

### Agent for Mac 0.5.52

**An outage that lasted is now reported.** The agent told you when it could
not reach your Hub, then said nothing for the rest of the outage — and when
the Hub came back, congratulated you on a recovery from a problem it had
never mentioned. A rate limit was dropping the first report and nothing
retried it, so **the longer the outage, the less likely you were to hear about
it.** Verified across a deliberate eighty-eight minute outage and a seven and
a half hour one.

**A recovery notice now means observations moved.** It used to mean the
connection state had changed, which is not the same thing: 7,981 observations
sat queued while the agent reported eight times that delivery had resumed.

### Agent for Mac 0.5.50

**The agent can explain what it sees, on models you choose.** Local analysis
through Ollama stays on this Mac. OpenAI and Anthropic are available for
people who would rather use them, off unless you turn one on, and what is
sent is stated before you do.

**A threat finding means the same thing here as on the Hub.** The two judged
confidence differently, so the same destination could be flagged in one place
and not the other.

---

Agent for Mac 0.5.31 through 0.5.49, 0.5.51, 0.5.53 through 0.5.56 and 0.5.58
were built and are not listed: each was either a step toward the release above
it or was withdrawn before publication because it did not work on a real Mac.
Nothing was installable from them.

### Agent for Mac 0.5.30

**You can now hand over what is needed to explain a fault.** Until now, when
the agent misbehaved on your Mac the recovery procedure was somebody reading
logs over your shoulder. **Save diagnostics...** — in the menu bar, and in
Settings under Diagnostics — writes a file with which build is running,
whether the extension answered, when the last observation actually landed,
and what the installer did.

It writes rather than sends: a send would add a destination to the short list
of things this agent promises about. **It contains no destination address, no
process name and no host name**, and it is plain text so you can read all of
it before passing it on.

Four things in it were wrong when it was first tried on a real Mac, and all
four are fixed here. It reported the extension build as unknown on every
healthy machine, because it asked a probe that only runs once collection has
gone quiet. It said the installer log was absent when the log existed and the
agent simply cannot read `/var/log` from inside its sandbox — **"could not be
read" and "there is nothing" send a reader to different places.** It reported
no folded hours on a Mac holding eighty-two thousand of them, by merging two
different aggregates into one figure.

**The charts can be read by VoiceOver.** The globe already could; the
application-to-destination diagram and the timeline could not, and no unit
test could have told us — the labels were there, and VoiceOver still had
nothing to land on. Verified on a real Mac this time.

**Lighter to leave open.** The screen used to re-aggregate every time a
connection arrived. It now refreshes on the same fifteen-second beat it always
had, and nothing about what is recorded changes.

**It says what it does and does not collect, in a form a machine can read.**
The app and its system extension both carry a privacy manifest: no tracking,
no tracking domains, and an empty collected-data list — accurate rather than
merely short, because nothing is transmitted anywhere we can reach.

## [2.2.1] - 2026-12-12

**EgressView 2.2.1 = Hub 1.12.1.** Agents unchanged (Agent for Mac 0.5.152,
Agent for Windows 0.1.190).

**If you installed the Hub from the offline bundle, upgrade with this one, not
with 2.2.0.** Device notes were kept inside the release directory, so `upgrade`
with any bundle up to 2.2.0 left them in the old release: the Hub showed none
after the upgrade, and showed them again after `rollback`. Nothing was deleted.
Hubs updated in place (a git checkout or a copied directory) were not affected.

- Notes now follow `EGRESSVIEW_DB_PATH` (or `EGRESSVIEW_DB`) to the data
  directory; `EGRESSVIEW_NOTES_PATH` names a different file. The first start
  moves notes left in the program directory there. Installs that keep the
  database beside the program keep their notes where they are.
- `upgrade` copies the running release's notes into the new release before
  switching, so upgrading from 1.12.0 or earlier keeps them.
- Already upgraded and missing notes: [copy them back from the old release](docs/offline-distribution.md#device-notes-missing-after-an-upgrade-to-1120-or-earlier).

Found by upgrading the signed 1.11.1 bundle to 1.12.0 in a Linux container
after 2.2.0 was published. Database (schema v31), configuration, login and
rollback were intact; only the notes were out of view.

## [2.2.0] - 2026-12-12

**EgressView 2.2.0 = Hub 1.12.0.** The agents are released on their own
(Agent for Mac 0.5.152, Agent for Windows 0.1.190 at the time of this release)
and are not part of this bundle.

**If you run your own Hub, upgrade.** 2.1.1 is two months old, and five
dependency updates since then fix advisories that reach a running Hub, two of
them high-severity denial of service. The database schema is unchanged (v31),
so the upgrade runs no migration.

### Before you upgrade: ThreatFox and URLhaus need an Auth-Key

Since 2026-10-22 abuse.ch answers keyless downloads of ThreatFox and URLhaus
with 410 Gone. Create a free Auth-Key at https://auth.abuse.ch/ and set
`ABUSE_CH_AUTH_KEY` ([Configuration](docs/configuration.md)). Without it the
Hub skips those two feeds and matches against Feodo Tracker, Spamhaus DROP,
and whatever it cached earlier; it does not stop or fail. (#852)

### Security

- **body-parser 2.4.0** (GHSA-27r3-jxmh-p828, high): trailing bytes after a
  compressed request body could tie up the Hub. The public MCP endpoint parses
  JSON before authentication, so this was reachable from the internet where
  MCP is published. (#851)
- **engine.io 6.6.13 and ws 8.23.1** (GHSA-v775-f652-7rv6, GHSA-37g9-w4hg-h9qr,
  high): a client could make the real-time connection exhaust memory or throw
  on a bad upgrade. (#989)
- **follow-redirects 1.16.2** (high): credential headers could follow a
  cross-origin redirect on the Hub's outbound fetches. (#846, #869)
- **hono and @hono/node-server** (moderate and low, through the MCP SDK). (#846,
  #869, #899)
- A daily production-dependency audit now opens an issue when a new advisory
  appears, instead of waiting for the next pull request. (#847)

### See each Agent's computer on the Hub

A new **Agent** tab shows, for each enrolled Agent: how much of the time its
reports arrived, what it sent and what it left out for age, which applications
sent the most, LAN scans aimed at that computer, and what the Hub knows of the
computer (name, OS, maker and model). It works on a phone. (#908-#916, #935,
#947-#949, #952, #978, #982)

- **Outbound candidates.** When an Agent's user chooses to share it, the Agent's
  "worth a look" list (outbound traffic well above that computer's usual level)
  appears on the card, and you can answer each one as expected or not from the
  Hub; the answer goes back to the Agent. (#906, #944)
- **The Hub tells you when an Agent goes quiet while its computer is on.** On
  2026-08-18 a Mac recorded nothing for 13 hours after an update and nothing
  said so. The Hub now notifies when an Agent has delivered nothing for 15
  minutes while a router still sees the computer on the network. (#882)
- **LAN scans.** When a program on an Agent's computer probes the LAN, or LAN
  devices probe that computer, the Hub records it and can notify, with an
  hourly limit that survives restarts. (#827, #830, #838, #844, #845, #879)

### Threat matching

- ThreatFox domain and URL indicators are matched, not only IP addresses. (#854)
- A low-confidence match is reported once a day, not once per connection. (#849)
- URLhaus hosts and Spamhaus ranges are counted once each, and GitHub release
  downloads are treated as a shared service rather than a match. (#860, #936)
- A restored feed keeps its status after a failed fetch. (#853)

### AI Insights

- A chat question that names a period ("the past week", "yesterday", "last
  week") is analyzed for that period, up to the Hub's 14-day cap, and each
  answer shows the period it used. (#996)
- Bold text in answers is shown as bold. (#1000)
- Amazon Bedrock: models are grouped by the inference profiles AWS returns,
  speech-only models are left out, a refused model says why, and settings save
  behind a WAF. Input tokens are reported as Bedrock read them. (#990-#995,
  #998, #1009)
- The usage card prices Claude 5 models and Amazon Ergo 1.0, directly and
  through Bedrock, and keeps its counts on one line on a phone. Costs are
  stored when a call is made, so calls from before this release keep the cost
  they were stored with. (#1018)

### Devices

- IPv4 and IPv6 are shown in one address column, with the reason when a device
  has no IPv6 address. (#953, #956, #963)
- Device rows are named after their Agent, and rows that are not devices
  (virtual adapters, broadcasts, reversed Agent flows) are left out. (#951,
  #957, #968)
- MCP `get_devices` returns the Agent's computer name, OS, maker and model, and
  `get_alerts` returns the threat details it was dropping. (#848, #967)

### Reliability and performance

- An Agent that was offline for more than a week delivers again as soon as it
  is back, without updating the Agent: observations older than the Hub keeps
  are left out instead of refusing the whole batch. (#922)
- A batch sent again while it is still being written is answered as a replay,
  not a 500. (#933)
- The history snapshot is written in small, adaptive slices; the AI context,
  notifications and the new-nodes list are read on the read thread; the
  new-nodes list is answered from covering indexes. (#799, #803, #813, #819,
  #839)
- The startup quick check runs after startup when the last stop was orderly,
  and the full database check runs nightly in the background, not at startup.
  (#823, #828)
- An open page is told when the Hub has been updated. (#835)
- The Hub's unit tests run on Windows in CI. (#801, #805)

## [2.1.1] - 2026-10-10

**EgressView 2.1.1 = Hub 1.11.1.** One fix, for anyone running their own Hub.

### The Hub no longer stops for a second every hour

Once an hour the Hub refreshes its threat feeds, and for 0.7-1.1 s every
screen and every agent upload waited: URLhaus's recent list is a 7.7 MB CSV of
about 33,000 lines, and it was parsed, and then written to the restart cache in
one transaction, on the thread that answers requests.

- The feeds are now parsed on a worker thread; only the resulting indicators
  are applied on the main thread. (#786)
- The restart cache is written 2,000 rows at a time, with requests answered in
  between, and not at all when a feed has not changed. (#784)

Measured on the production Hub: the apply went from 381-643 ms to 33-80 ms, and
no stall over 500 ms has been recorded since (2.1.0 logged one every hour).

## [2.1.0] - 2026-10-09

**EgressView 2.1.0 = Hub 1.11.0.** The agents are released on their own
(Agent for Mac 0.5.119, Agent for Windows 0.1.142 at the time of this release)
and are not part of this bundle.

**If you run your own Hub, upgrade.** 2.0.3 is seven weeks old, and three of the
changes since are security fixes that only reach you through this release.

### Security

- **`proxy-addr` 2.0.8** (GHSA-jqcg-44mw-7w3h, critical). An IPv4-mapped IPv6
  address could pass for an address inside a trusted proxy subnet. The Hub uses
  `trust proxy` and limits requests per `req.ip`, so behind a proxy a client
  could choose the address its requests were counted against. (#756)
- **A restore no longer brings in the backup's API tokens and sign-in
  sessions.** Both are stored as plain SHA-256 hashes, so a crafted backup could
  carry the hash of a token its author held, and after the restore that token
  would have administrator rights. A restore now keeps the tokens and sessions
  of the Hub it replaces, and refuses a file that contains triggers or views,
  which no Hub database has. (#766)
- **An agent can only move its own rows.** When an agent's closing report fills
  in a source address that was `0.0.0.0` or `::`, only the agent that reported
  the row can move it, and only when no router observation shares it. (#764)
- A ceiling on AI spend, and a floor under the audit trail. (#301)

### Upgrading

- **The database schema moves from 17 to 31 on the first start.** A verified
  backup of the database is taken before any change; if there is not room for
  it, the upgrade stops without touching the database. **Free space of twice
  the database's size is required** (the copy, plus room for the migration).
- On a large database the first start can take minutes. The startup page says
  how far the database check and the migration have got, instead of the Hub
  appearing not to answer. (#660, #679)

### The Hub stops less

On a Hub holding a few gigabytes of history, a single request could stop every
screen and every agent upload for seconds to minutes. The heavy reads now run
on separate database threads:

- Deleting expired agent observations no longer stops the Hub every night for
  about eleven minutes, or for one to two seconds every thirty. (#727, #730)
- The connection log, the threat-filtered log, the detection log, the AI cards
  and application names on a log page are read off the thread that answers
  requests. (#735, #738, #741, #748, #749)
- Two narrowed reads that scanned whole tables now use their indexes: the
  detection log for one device went from 97.7 s to 0.13 s, and naming the
  applications on a page for one Mac from 17 s to 0.15 s. (#750)
- The write-ahead log is bounded, and an agent upload is written in pieces.
  (#578, #604)
- When the Hub does stop, the log says for how long and what was running.
  (#562, #570)

### What the record says

- **One connection is one row.** A flow's closing report completes the row its
  opening report made, fills in a local address the opening report did not
  have, and moves a row off a `0.0.0.0` / `::` source. (#674, #690, #762)
- The timeline shows when traffic happened, at the resolution the record has,
  and marks the five-minute windows in which nothing was recorded. (#589-#600,
  #630)
- LAN, loopback and CGNAT destinations are named in the log. (#685)
- A source that is offline says for how long. (#403)
- Threat indicators survive a restart, and the screen says which threat feeds
  answered. (P3-54)

### Backups

- One backup at a time; a backup gets its name only once it is complete. (#644)
- A damaged database is never deleted before a backup is verified. (#643)
- Copying and checking a backup happen off the main thread, and a restore from
  the settings screen no longer stops the Hub. (#647, #661)
- The next backup is due from the last one, not from the last start. (#684)

### Agents

- The Hub accepts the Windows agent's observations, and keeps the agent each
  connection came from across every view. (#320)
- An agent's successful uploads are one audit row an hour, not one per upload.
  (#682)

### API

- The routes the Hub serves, and their responses, are declared in a contract
  that CI checks; `docs/openapi.json` is generated from it. (#309-#317)

## [2.0.3] - 2026-08-22

**EgressView 2.0.3 = Hub 1.10.0 (unchanged) + Agent for Mac 0.5.29.**

### The offline bundle now extracts on Linux

**Every signed bundle this project has published fails to unpack on the Linux
hosts it is built for.** The bundles were created on a Mac, and bsdtar wrote
macOS extended attributes into every member — 268 of them in 2.0.2, 269 in
1.9.0. GNU tar exits non-zero on those, so `tar -xzf` fails on the machine
where the Hub is meant to be installed.

Nothing was compromised and no content was wrong; the archive was written in a
form the target platform refuses. It went unnoticed because **no published
bundle had ever been verified on Linux** — the offline-distribution test in CI
builds its own bundle on Linux and verifies that, which never exercised an
artifact built on a Mac.

The build strips extended attributes, and the verifier now refuses an artifact
that carries them, so the property no longer depends on who ran the build.
**Use 2.0.3 rather than 2.0.2 or 1.9.0 for an offline install.**

### Releasing and signing are one act

2.0.0, 2.0.1 and 2.0.2 were published with no signed assets at all. The signing
pipeline never failed — it was never run, because releasing and signing were two
separate things a person had to remember to do in order.

`npm run release:publish` is the release now. It refuses to start unless the
checkout is the tag and the tree is clean, proves three tamper cases fail,
checks the key fingerprint against the DNS anchor as well as the registry,
uploads to a **draft**, verifies the assets **as downloaded from the release
page**, and only then publishes. A failure anywhere leaves a draft rather than
a public release with nothing to verify.

A workflow checks published releases on publish, on edit, and weekly, so a
release made another way or altered afterwards is caught too. It found the
extended-attribute defect above on its first real run.

### The Mac agent declares its privacy promise in a form a machine can read

The app and its system extension both ship a `PrivacyInfo.xcprivacy`: no
tracking, no tracking domains, and an **empty collected-data list** — accurate
rather than merely short, because nothing is transmitted anywhere the developer
can reach. [What the agent sends, and where](docs/agent-privacy.md) lists every
host it contacts, including the fact that reaching `dl.egressview.com` reveals
the client IP to a CDN that keeps access logs.

### Agent for Mac 0.5.29

**When an update fails to restart the agent, that now leaves a trace.** On
2026-08-18 a Mac recorded nothing for thirteen and a half hours; the outage
began at an install and ended at the next one, and the installer's relaunch
failing is the most likely reason — but the script discarded the result, so
there was nothing to examine afterwards.

The installer now writes to `/var/log/egressview-agent-install.log`: which user
it tried to launch as, what the launch returned, and whether the expected build
is running two seconds and ten seconds later. One check cannot tell "never
started" from "started and died at once"; two can.

**A failed relaunch still does not fail the install.** The app is in
Applications and opening it by hand works, and turning a fixable state into an
unfixable one helps nobody.

### Agent for Mac 0.5.28

**The rehearsal switch fires once and clears itself.** Asking for the
"nothing is being recorded" warning used to leave a flag set until someone
remembered to remove it, and a forgotten flag means the warning is on screen
during work that has nothing to do with it — it was still showing in the first
screenshots taken for the download page. The trigger is now consumed by the
health check that acts on it. Collection is never affected either way: the
rehearsal makes the agent claim it has stopped when it has not, so it errs
towards warning you rather than reassuring you.

**You can be told when something is wrong, and choose what counts as wrong.**
Notifications gain kinds — a destination on a threat feed, monitoring stopping,
delivery to the Hub failing, threat information changing, recovery — each a
separate switch, with an hour's cooldown per event and a daily budget defaulting
to twelve. A test notification checks the path works without waiting for
something to break.

**Monitoring alerts do not consume that budget.** "Nothing is being recorded" is
the message this agent exists to send, and a busy day of threat notifications
must not crowd it out. That would be the same ending as the outage the alarm was
written for, reached another way.

**A Hub that stays down no longer leaves you stuck with old indicators.** An
explicit fallback to the public feeds can be switched on. It is deliberately
awkward to trigger: off unless you turn it on, the Hub tried first every time,
and automatic use only once the stored indicators are at least 24 hours old — so
a brief outage uses what is already here and contacts nobody. The settings
screen names the source in use: Hub, saved cache, or public feeds.

This revises a decision in P3-30, which said the standalone setting is never
shown to a Hub-enrolled agent. The reason for that decision — an hour of
downtime must not silently change what leaves the Mac — is unchanged, and is
what the three conditions protect. Both READMEs said "with a Hub, neither is
offered"; they now describe what is actually there.

**The globe's frame rate is a setting** — 3, 5 or 15 fps, starting at 5 — and it
keeps a record of which countries this Mac has reached, so a first-time
destination is visible as one.

**Whether QUIC could give up destination names is now being counted rather than
guessed.** Reading the TLS handshake added seven names and left Chrome, Slack
and Codex at zero, because their unnamed traffic is udp/443. Instead of writing
a decoder to find out whether one would help, the agent classifies those
callbacks structurally and keeps counters. No packet bytes, addresses or process
identity leave the callback, nothing is decrypted, and nothing new is read — the
counting happens only where the handshake opt-in already delivers bytes.

**Changing the interface language no longer depends on rebuilding one picker.**
Both windows take a locale from the language choice, which is what SwiftUI
already uses to decide what to re-render.

### Agent for Mac 0.5.6

**The agent could stop recording for hours without saying so.** On 2026-08-18 a
Mac recorded nothing for 13 hours 27 minutes. The health check ran about 800
times during it and reported "healthy" every time, because it only ever asked
whether an update was waiting for a restart — and no update was.

It now also reports the case where macOS says everything is correct and nothing
arrives anyway. It waits half an hour and counts only time the Mac was awake, so
an ordinary night and the minute after a wake do not trip it. While nothing is
being recorded, the menu bar spells that out instead of relying on an icon it
shares with "awaiting approval" and "starting".

The notification itself had never been reached: the health check produced no
verdict, so nothing ever asked for one to be shown. It now tells "never
asked" from "refused" and reports whether the message will be seen.

**Verified on a real machine in 0.5.6.** The notification appears, the menu bar
spells the state out, nothing is reported while monitoring is paused, and the
warning clears when observations resume.

Getting there found two further faults, both real: macOS does not always answer
the request that asks which extension is running -- four attempts in a row
produced no reply at all, and the check waited forever and said nothing -- and
a warning could be cancelled by data arriving a second later. Both are fixed in
0.5.5 and 0.5.6.

### Agent for Mac 0.5.2

Two faults introduced by 0.5.0, both found by looking at the screen.

**The timeline showed spikes with nothing between them.** The hourly aggregate
was being read into six-minute buckets, putting a whole hour into one of them
and leaving the other nine empty — a chart that looked like the Mac had stopped
talking. Below an hour a bucket is now filled from the individual records, which
are always kept for periods that short.

**A coverage session could stay closed while the agent was still collecting.**
It opened only when the collector first reported activity, so anything that
closed one closed it for good, and the screen would report a monitored period
as unwatched. Arriving data is what opens a session now, because it is the only
evidence that bears on the question.

The "monitored 8%" reading that prompted this was investigated and turned out to
be **correct** — nothing had been recorded — so this is a fault found while
looking, not the cause of that reading. See Agent for Mac 0.5.3.

### Agent for Mac 0.5.1

**Turning on "read the name from the TLS handshake" did nothing** until the
network extension happened to restart, while the settings screen said it applied
to new connections. The extension read the setting once, when it was created —
which is when it launches.

It reads the setting for each connection now, and the screen says what actually
happens.

### Agent for Mac 0.5.0

**Destinations can now be named for applications that bring their own
networking** — about half of all connections on a real machine, including every
browser measured. macOS supplies the name only for applications that use its
networking; the rest showed as addresses, so choosing "Destinations by: Name"
appeared not to work.

**Off unless you turn it on.** With it on, the agent reads the first message of
a connection — the one in which the client says where it is going, in the clear,
before there is a key. Nothing is decrypted, nothing after that message is read,
and the name stays on this Mac. The name macOS supplies is never overwritten.

**Charts are served from an hourly aggregate.** A thirty-day diagram went from
473 ms to 31 ms on this machine's history. Periods do not line up with hours, so
the aggregate answers only for whole hours strictly inside the period and the
raw records answer for the ragged ends — otherwise the count would be wrong by
up to an hour at each edge.

### Also

- Third-party notices for the vendored browser assets are served at
  `/THIRD_PARTY_NOTICES.txt` and linked from the interface.
- The product site is published at `www.egressview.com`, and the bare domain
  redirects to it.


## [2.0.2] - 2026-08-18

**EgressView 2.0.2 = Hub 1.10.0 (unchanged) + Agent for Mac 0.4.2.**

Updating the Mac agent works, and charts covering more than a fortnight show
more than a fortnight. Both were meant to be true in 2.0.0 and were not, which
is why this is a patch release: nothing here is a new capability.

The agent is distributed as an installer package now. Updating means pressing
Check now, then Open installer — the package stops monitoring, replaces the app
and starts it again. Nothing is dragged, nothing is quit by hand, and the
network extension is not approved a second time.

**Nothing needs doing to the Hub.**

### Agent for Mac 0.4.2

**Charts covering more than a fortnight were showing a fortnight.**
Observations are folded into hourly totals after two weeks and then deleted, so
the two halves of the history live in different tables — and the sankey, the
timeline and the globe read only the raw half. A thirty-day chart drew fourteen
days while the period selector said thirty, with nothing to notice.

Both halves are read now. Three things genuinely change about the older half,
and the screen says so: destinations exist only as addresses, nothing shorter
than an hour is distinguishable, and the count of connections whose volume was
never measured is gone.

The band marking sleep on the timeline was grey, and grey already meant the
remainder series in the same chart. It is blue now, with an edge, because two
greys with different meanings left the reader unable to tell whether the band
had appeared at all.

### Agent for Mac 0.4.1

No functional change from 0.4.0. It exists so the in-app install can be tried
against something: an agent handles an update with the code it is already
running, and 0.4.0 is the first release that installs one itself. The cost of
this pattern is recorded in P3-32.

### Agent for Mac 0.4.0

**Updating is one button again**, and this time the path was measured rather
than reasoned about.

Yesterday's conclusion was that a sandboxed agent cannot hand its user
something installable. That was true of a disk image and not true in general:
macOS marks everything such an agent writes and refuses to **launch** an app
taken from it, but installing a package is not launching an app. `installd`
does it, and a package carrying the same mark installs normally.

So the agent downloads the update again, checks it byte for byte against the
hash in a manifest signed with the release key, and opens it. The installer
stops monitoring, replaces the app and starts it again — the user is not asked
to quit anything, drag anything, or approve the network extension a second
time.

The distribution now carries `.pkg`.

## [2.0.1] - 2026-08-16

**EgressView 2.0.1 = Hub 1.10.0 (unchanged) + Agent for Mac 0.3.8.**

Everything here is the Mac agent. Most of it comes from following the in-app
update path on a real machine for the first time, which broke four times in a
row -- and every one of those faults had passing tests. The last of them was not
a bug but a mistaken premise: a sandboxed application cannot hand the user
something the user is then allowed to launch.

**Nothing needs doing to the Hub.** Agents on 0.3.0 or newer will offer 0.3.8
when they next check.

### Agent for Mac 0.3.8

**The agent no longer downloads its own updates.** It could not work: macOS
marks everything a sandboxed application writes and refuses to launch an app
taken from it, so the downloaded package produced "the application cannot be
opened" no matter what it contained.

Checking for updates is unchanged, and the address it offers still comes from a
manifest signed with the EgressView release key. The download itself now opens
in the browser, which puts it back on the ordinary path where macOS checks
notarisation at first launch.

Installing still means quitting the agent and replacing it by hand. That is not
a finished feature; a proper installer is being considered separately.

### Agent for Mac 0.3.7

No functional change from 0.3.6. An agent handles an update with the code it is
already running, so each fix to the update path needs a newer release to be
tried against. Three faults have come out of following that path on a real
machine, none of which any test caught.

### Agent for Mac 0.3.6

**The menu offered an update to an older version.** Two faults, found by
installing a build by hand while a newer one was already downloaded.

- A verified package downloaded earlier stayed on disk and was offered even
  after the app had been updated some other way. The version check refuses to
  move backwards when it runs, but nothing re-examined what had already been
  stored.
- The menu is built from the monitoring status, so it was only rebuilt when
  that changed. An update that appeared, or was cleared, stayed on the menu
  until something unrelated redrew it.

### Agent for Mac 0.3.5

No functional change from 0.3.4. An agent handles an update with the code it is
already running, so each fix to the update path needs a newer release to be
tried against.

### Agent for Mac 0.3.4

**The last step of an in-app update could not be completed.** The verified
installer opened, and dragging the app to Applications failed with "the item is
in use" — macOS will not replace a running application, and the error does not
say what to do about it.

The agent now offers to quit at the moment the installer opens, saying why the
drag would otherwise fail and that nothing is recorded between quitting and
opening the new copy.

### Agent for Mac 0.3.3

The first release an installed agent can actually update itself to. 0.3.2
carries the fix that makes verification work from inside the sandbox, but an
agent verifies with the code it is already running -- so the fix had to be
installed before it could check anything, and there had to be something newer
to check.

No functional change from 0.3.2.

### Agent for Mac 0.3.2

**In-app updates could not be installed at all.** Every attempt failed with
"macOS refused the downloaded package: internal error in Code Signing
subsystem".

The agent shelled out to `spctl --assess` to ask Gatekeeper about the
download. This app is sandboxed, so `spctl` inherited the sandbox and could not
reach `syspolicyd`. Confirmed by assessing the same file at the same path from
an unsandboxed shell, where it is accepted.

The check is now done in-process: the package's signature is validated and its
Team ID compared with the running build's, so an update still has to come from
whoever signed what is already installed. Notarisation is checked by macOS when
the image is opened, as it is for any download — asking in advance bought a
tidier error message at the cost of the feature working at all.

### Agent for Mac 0.3.1

Two things the threats tab got wrong on the screen.

- **The detail pane shrank when a row was selected**, which moves the table
  under the pointer that just clicked it, so the next click lands on a
  different row than the one aimed at.
- **The measure and destination-unit controls did nothing on that tab** and now
  say so by being disabled, as they already are on the connection log.

## [2.0.0] - 2026-08-16

**EgressView 2.0.0 = Hub 1.10.0 + Agent for Mac 0.3.0.** The release number
belongs to the pack; each component keeps its own. Nothing about the Hub is a
breaking change, which is why it is 1.10.0 and not 2.0.0.

The Mac agent stopped being a source of rows and became something you can look
at. It draws where this Mac's traffic goes, which application sent it, when, and
whether the destination appears on a threat feed -- and it does the last one
without telling anyone which addresses it asked about.

**Upgrading the Hub from 1.9.0 requires no migration.** The agent's own database
migrates on launch (schema 4 → 7), append-only, preserving history.

### Added

- **Threat information for the agent.** New `GET /api/agent/threat-intel` hands
  the whole indicator set to an enrolled agent, which matches destinations
  locally. Asking "is this address dangerous?" by sending the address would tell
  the other end exactly what the user was worried about, so the questions never
  leave the Mac. Around 9,500 indicators, ~580 KiB, `ETag`/`304`.
- **Standalone agents may download the same public lists themselves**, opt-in and
  off by default. These are plain downloads rather than lookup services: no key,
  and no destination is sent. The choice between Hub and direct download is never
  made automatically -- a Hub-enrolled agent is not offered the setting, so Hub
  downtime cannot start contacting third parties on its own.
- **A map, a flow diagram and a timeline in the agent**, sharing one period.
  Traffic is drawn as great-circle arcs leaving this Mac; the globe turns, and
  can be stopped or slowed.
- **CSV export** of the selected period, and a connection log that sorts and
  filters by column, with country, data volume and port.
- **The agent records when it was actually watching**, and says what share of a
  period it could not see -- and separately how much of that was the Mac asleep,
  which is not a fault.

### Fixed

- **The agent said "Network monitoring active" while recording nothing.** Four
  updates in a row stopped collection silently. Status now means traffic has
  arrived, and the app asks macOS every minute which copy of the extension it is
  running.
- **The connection log ignored the name/address setting** and always showed
  addresses.
- **Export CSV did nothing when pressed.** An accessory application has nothing
  to put a modal panel in front of.
- **The agent used a fifth of a CPU core while its window was open.** It now
  loads only what the visible tab shows, and refreshes less often.

## [1.9.0] - 2026-08-13

A router shows what left the house but not which application sent it. This
release closes that gap: EgressView now accepts observations from an agent
running on a Mac, so a connection to an address you do not recognise arrives
with the name of the program that reached for it. It also repairs a defect that
made the web interface unusable for several minutes at a time.

**Upgrading from 1.8.0 runs database migrations** (schema 12 → 16). They are
append-only and fail-closed: free space is checked, a verified backup is taken,
and the resulting database is validated before the process continues. Existing
history is preserved. Restart is all that is required.

### Added

- **EgressView Agent for macOS**, distributed as a notarised
  `egressview-agent-0.1.16.dmg` on the release page. It reports the process
  behind each outbound connection from that Mac — metadata only, never
  payloads, and it never blocks anything. Full monitoring uses a System
  Extension; a lightweight mode needs no approval and sees less. Local history
  has retention controls and a delete action, launch-at-login is off by default,
  and the menu bar shows state as an icon rather than a text label that occupied
  70–130 px. **It requires this release or newer; Hub 1.8.0 has no agent
  endpoint at all.**
- **Enrolment by approval.** A machine applies with a six-character code and
  becomes an agent only when an administrator approves it in Settings → L3/L4.
  Both halves are needed: approval alone would let anyone file a request that
  looks legitimate, since the host name in an application is claimed by the
  client and the approval screen says so. Codes are single-use, expire in ten
  minutes, and are rate limited per address. Duplicate host names can be
  replaced or added as a separate device.
- **Agent delivery is idempotent and always outbound.** The Hub never polls a
  machine, so a laptop away from home needs no inbound path. Re-sending a batch
  after a lost acknowledgement creates no duplicates, and flows a router and an
  agent both saw are stored once with both observers preserved.
- **Plaintext HTTP for agents behind an explicit opt-in.** Refused by default
  off loopback. The settings screen lists what accepting it exposes — the
  connection inventory, the credential sent with every batch, and the ability to
  submit forged observations — and how to turn on HTTPS instead.
- **A collection source selector** across the views, so you can look at what one
  router saw, or one Mac, without the others in the way. AI conversations record
  the scope they were asked under.
- **Router names detected from SSH prompts**, so a registered router carries the
  name it calls itself rather than one you have to invent.
- **`GET /api/agents/ingest-metrics` reports event loop delay**, which is what
  separates "the Hub is busy" from "the Hub is stuck", and
  `scripts/benchmark-agent-ingest.js` reproduces the measurement.
- **[Configuration guide](docs/configuration.md)** for the settings that must be
  decided before startup.

### Fixed

- **Selecting a Mac in the Detection Log froze the entire web interface.** The
  agent-scoped query ran a correlated lookup with no supporting index, and
  SQLite is synchronous: one request held the event loop, so the site returned
  504s and collection stopped until someone restarted the process. An index on
  `agent_observations(agentId, localAddress, remoteAddress, remotePort)` takes
  the same query from over 30 seconds to about 1.1. An event-loop watchdog now
  restarts the process if anything else ever holds the loop for two minutes.
- **Flows only an agent saw were never checked against the threat feeds.** They
  were stored and listed, but threat matching, enrichment, device tracking and
  notifications all run over connections, which they never became — so the
  interface listed the traffic and never said any of it was dangerous, which on
  screen is indistinguishable from having checked and found it safe. Agent
  batches now enter the same path a router poll uses.
- **The connection log stops guessing when it does not have to.** It inferred
  the application from the port number even when the agent had reported the
  actual process, so a row could read "HTTPS" while the Hub held "Google Chrome
  Helper". The inference remains for flows no agent saw.
- **An agent no longer appears in the router list.** Recording an agent flow
  fell through to a placeholder and created a `legacy-agent` router row.
- Agents arriving from one address are no longer capped at four. Ingest had to
  share the general write budget of 120 requests per minute while each agent may
  send 30, which put a hard ceiling on any deployment behind NAT. It now has its
  own per-address budget, and authentication runs before the 512 KiB body is
  read, so a caller without a credential is refused after the headers.
- The startup log no longer opens with a rotating third-party advertisement.
  `dotenv` v17 prints one on load; in a security tool's log it read as an
  injected line and was reported as one.

### Changed

- **The README was rewritten around what the reader gets**, from 438 lines to
  175. Features are stated as consequences, the material that guides already own
  is linked rather than restated, and `What's new in vX.Y.Z` is gone — it
  duplicated this file and needed rewriting every release. HTTPS moved into the
  authentication guide and the environment variables into a new configuration
  guide.
- The architecture document now includes the agent: the ingest path, why agent
  batches join the same normalization path rather than sitting beside it, and
  the security boundaries specific to endpoint agents.

## [1.8.0] - 2026-08-06

### Added

- Added independent Slack and history switches for threat detection and new
  node detection. Both were previously raised unconditionally: the Slack send
  was gated only by the global Slack toggle and the history callback sat
  outside that gate entirely, so silencing new-node notifications meant turning
  Slack off for everything and the in-app history could not be silenced at all.
  Slack and history are separate on purpose — a new device appearing on the
  network is worth recording even when no direct message is wanted. Settings
  are persisted under a new `detectionNotifications` config section.
- Added AWS KMS signing to the offline distribution build
  (`--kms-key-id`, `--region`). The release key is an asymmetric KMS key
  (`ECC_NIST_EDWARDS25519`) whose private half cannot be exported, and signing
  is restricted to a dedicated release principal by key policy. The verifier is
  unchanged: a raw Ed25519 signature over the checksum file, verifiable with
  only `openssl` and the published public key, with no AWS account and no
  network access. The active key's fingerprint is published in `SECURITY.md`,
  both project site pages, both distribution guides, and a DNS TXT record.
- Added a dependency-free seeded fuzzing suite over the 19 functions that parse
  router CLI output, syslog lines, and conntrack tables. Each run prints its
  seed so a failure can be reproduced with `FUZZ_SEED=<value>`.
- Added Node 26 to the CI test matrix, alongside 22 and 24.

### Changed

- Upgraded `better-sqlite3` from 12.11.1 to 13.0.3, lifting the pin placed in
  1.7.0. The pin existed because the 13.0.2 `linux-arm64` prebuild required
  `GLIBC_2.38`, which the aarch64 deployment host does not provide; 13.0.3
  builds that prebuild against `GLIBC_2.34`. The bundled SQLite moves from
  3.53.2 to 3.53.4.
- Disabled dependency install scripts (`ignore-scripts=true` in `.npmrc`, and
  `npm_config_ignore_scripts` in the offline installer, which cannot read
  `.npmrc` because `npm pack` strips it). better-sqlite3 13.x ships a
  `binding.gyp` with no install script, and npm treats a bare `binding.gyp` as
  an implicit `node-gyp rebuild` — so it would compile SQLite from source on
  every install despite bundling a prebuilt binary, and a host without Python
  and a C++ toolchain could not install at all. Installing now requires a
  bundled prebuild for the host platform: darwin, linux, linuxmusl, and win32
  on arm64 and x64. `ssh2` and `fsevents` lose optional native builds and fall
  back to pure JavaScript.
- Set `min-release-age=7` so a version published less than seven days ago is
  not resolved, matching the existing Dependabot cooldown at install time.
  `npm ci` against a committed lockfile is unaffected.
- Split the MCP surface into focused modules: tool definitions, HTTP
  middleware, and publication constants and evidence now live separately from
  the server and the publication gate.
- Raised the coverage gate to 83% lines, 79% branches, and 80% functions to
  match what the suite actually covers.

### Fixed

- Fixed the MCP audit store never pruning on a schedule. Retention was applied
  only at startup, so a long-running process kept audit rows past their
  retention window indefinitely.
- Pinned patched `hono` (ReDoS) and `socket.io-parser` (memory exhaustion)
  through `overrides`, since no parent package version carried the fixes.
- Stopped rate-limit tests straddling a fixed-window boundary. The limiter
  keys on wall-clock minutes, so two calls either side of a minute edge landed
  in different windows and failed intermittently in CI.

## [1.7.0] - 2026-08-02

### Added

- Added `EGRESSVIEW_OFFLINE_MODE` for air-gapped and egress-filtered
  deployments. Internet-dependent features are decided and disabled before
  startup rather than attempted and timed out: RDAP, GeoIP, threat feeds, the
  OUI vendor database, manual threat lookup, Google OIDC, and the
  Anthropic/OpenAI/Bedrock providers. Cloud provider SDK clients are never
  constructed, so no credential resolution or connection setup occurs. Router
  SSH collection, SQLite, the web UI, and stdio/private HTTP MCP are
  unaffected. Internal DNS/PTR and a self-hosted Ollama endpoint stay disabled
  until explicitly configured with a loopback or private IP address.
  The API and settings report which features are off and why.
- Self-hosted D3 7.9.0, TopoJSON client 3.1.0, and world-atlas 2.0.2 at pinned
  versions and removed every external origin from the CSP and HTML. The map and
  graph now render with no CDN request, which also removes a third-party
  dependency from every ordinary page load.
- Added a mandatory offline portability gate for Linux hosts and a generic
  Debian container. It denies and audits external DNS/socket attempts while
  exercising Web startup/restart, Cisco and conntrack fixtures, SQLite
  backup/restore, stdio MCP, authenticated private HTTP MCP, and MCP audit.
- Added a signed portable source distribution with a CycloneDX SBOM, exact
  dependency lock, per-file manifest, SHA-256 checksum, Ed25519 signature,
  credential/runtime-data exclusion gate, and atomic install/upgrade/rollback.
  Install and upgrade may use the npm registry; runtime remains offline.
- Added a staged OAuth Resource Server mode for remote MCP testing:
  RFC 9728 metadata and challenges, authorization-server discovery, RS256
  JWKS validation, exact issuer/audience/expiry/scope checks, bounded caches,
  unknown-key refresh, and fail-closed provider errors.
- Added a fail-closed pre-publication gate for staged MCP deployments. It
  verifies unpublished DNS, TLS and OAuth metadata, invalid/expired/audience
  rejection, read/write scope separation, rate limiting, audit correlation,
  and continuing local router collection. It never publishes DNS or changes
  infrastructure; a pass only permits a separate manual DNS review.
- Added a cloud-neutral deployment-profile contract for local stdio, private
  HTTP, private OAuth, and public OAuth. Conflicting transport/auth settings now
  fail before MCP startup, with English/Japanese threat, TLS, identity, and
  outbound-dependency matrices documenting the staged air-gapped path.

### Security and Reliability

- Public MCP audit rows now carry a keyed hash of the client address. It is the
  only identifier available when a request fails before authentication, where
  subject and client id are necessarily null, so a flood from one source can
  finally be told apart from ordinary retries. The raw address is never stored,
  and `MCP_TRUST_PROXY` names the proxies allowed to set it — otherwise the
  socket address is used, so a caller cannot forge `X-Forwarded-For` to poison
  the trail. Existing audit databases gain the column in place; historical rows
  stay null rather than being backfilled with a guess.
- HTTP token mode now requires a dedicated `MCP_TOKEN` and no longer falls
  back to the full-access `EGRESSVIEW_TOKEN`. Existing private HTTP users must
  set a separate endpoint token before upgrading; stdio mode is unchanged.
- OAuth provider scopes now map to the shared `network.read` and `notes.write`
  permissions. Read-only tokens cannot discover or call `set_device_note`, and
  insufficient write scope returns a step-up-compatible `403` challenge.
- OAuth MCP API calls now require a dedicated, expiring `egv_...` service
  identity with only `network.read` and `notes.write`; the browser/admin token
  is rejected and never used as a fallback.
- Public OAuth MCP now applies global, per-subject, and per-client rate limits,
  a concurrency cap, bounded request bodies and deadlines, and a dedicated
  append-only HMAC-pseudonymized audit trail.
- Migrated the MCP server to the stable SDK v2 package split. One server
  factory now supports both the legacy `2025-11-25` initialize flow and the
  stateless `2026-07-28` discover flow with the same 11 tools.
- Extended the DNS-unpublished publication gate with dual-era discovery,
  identical tool-inventory checks, standard modern protocol-error probes, and
  versioned real-client evidence. Server-side probes still require both
  protocol revisions; client releases may use either supported revision.
  Cognito evidence can record Copilot's random-loopback callback limitation
  without claiming that client is compatible.
- Made refresh replay evidence provider-neutral: the gate accepts either
  immediate replay rejection with family continuity or replay-triggered family
  revocation, while requiring access tokens to expire within 15 minutes.
- Hardened private HTTP MCP with the same fail-closed audit, rate/concurrency
  limits, bounded bodies, deadlines, and scoped service identity used by OAuth.
  HTTP remains loopback-only by default; non-loopback bind requires an explicit
  deployment profile and a separate approval setting.
- Added least-privilege browser roles. Local login remains `admin`, an explicitly
  allowed Google email becomes `operator`, and a domain-only match becomes
  read-only `viewer`. Authentication allowlists no longer imply administrator
  access.
- Existing local sessions remain administrators during migration. Existing
  OIDC and unknown sessions are revoked once and must reauthenticate so their
  role is derived from a newly verified allowlist match.
- Kept provider-billed AI execution admin-only. Operators may update device
  notes but cannot run AI, change settings or credentials, restore backups, or
  manage authentication.

## [1.6.0] - 2026-07-26

### Added

- Added request correlation for every HTTP response through `X-Request-Id`, with safe caller-provided IDs, generated UUID fallbacks, asynchronous logger context, and correlated slow/error logs.
- Added unified inventory and capacity diagnostics for normal and pre-migration SQLite backups, including schema, integrity, disk headroom, and next-migration readiness.
- Added dry-run and confirmed cleanup for verified backup generations, with optional explicit auto-prune and configurable storage limits.
- Moved AI list prices into a validated, versioned data catalog with required effective dates and source URLs, so price updates no longer require pricing-logic changes.
- Added separate diagnostics for unknown model prices and successful calls where the provider returned no token usage.
- Added official GPT-5.5 standard API pricing so future token usage contributes to the estimated USD total instead of remaining explicitly unpriced.
- Added pricing coverage for major OpenAI text-generation models, model-level coverage checks in AI settings, grouped unpriced-usage diagnostics, and explicit partial-total USD labels.
- Added production Bedrock guidance for least-privilege IAM, invocation logging, PrivateLink, and standard versus adaptive AWS SDK retries.
- Added unauthenticated, minimal `/healthz` liveness and `/readyz` bootstrap-readiness endpoints for monitoring and deployment gates.

### Security and Reliability

- **Google OIDC domain allowlists now warn that every matching user becomes a full administrator.** EgressView authenticates users but does not separate permissions yet, so any account passing the allowlist can read all captured traffic, change router credentials, rotate secrets, and restore backups. A domain allowlist extends that to everyone in the domain, including accounts created after it was configured. The warning appears in the server log at startup, in Settings while any domain is present — saved or still being typed — and again in a confirmation prompt when an enabled configuration with a domain allowlist is saved. Both READMEs, the project site, and the authentication guide document the risk and how to move to an explicit email allowlist without losing access. Existing configurations keep working unchanged — EgressView never disables an allowlist for you, because silently locking out remote users would be worse than the risk being reported. Prefer an explicit email allowlist until role-based access control ships.
- Settings now describes the local administrator accurately for the configuration in use: it is presented as the ordinary sign-in path while Google OIDC is disabled, and as the emergency fallback that survives an IdP outage once OIDC is enabled. The account itself is unchanged and remains always available. Wording switches on the saved OIDC setting alone — EgressView does not infer whether it is reachable from the internet, because a port forward or unknown reverse proxy would defeat that guess.
- Restored saved ASUS polling automatically after service restarts and coalesced overlapping polls to avoid duplicate token renewals and API request bursts.
- Started a fresh append-only AI conversation automatically when the configured provider or model changes, preserving the previous conversation instead of rejecting the next question.
- Preserved AI chat questions when provider generation fails after server-side persistence, and restored unsent questions to the input when a request fails before persistence.
- Made every device-note write path fail closed: failed writes restore the previous runtime snapshot, suppress success notifications, and prevent dependent device merges from starting.
- Replaced ambiguous 8-second literals with domain-owned timeout and input-limit constants while preserving existing values, abort behavior, and error contracts.
- Completed strict Zod request validation across all 13 endpoint-bearing route modules. Unknown fields, arrays or objects supplied for scalar parameters, and oversized values are rejected before route logic runs while existing SSRF checks, defaults, limits, and error shapes are preserved.
- Backup cleanup always protects at least two normal generations and the latest migration generation, never removes corrupt or unverified files, and regenerates plus reverifies the plan immediately before deletion.
- Disk warnings now appear before deployment-time migration failures while the existing fail-closed migration and restore paths remain unchanged.
- Isolated demo runtime databases and backups in one ignored directory and refreshed the committed demo snapshot to prevent migration backups accumulating in the repository root.
- Historical AI usage keeps the rates recorded at invocation time; later catalog updates do not recalculate prior estimates.
- Moved verified backup cleanup planning and execution to a single-concurrency worker job with progress, cancellation, timeout, and status APIs so multi-gigabyte integrity checks do not block collection or HTTP.

## [1.5.1] - 2026-07-20

### Fixed

- Restored the shared connected-device list on AI Insights and every other tab after making AI Insights the default start page.
- Populated the device list directly from bounded summary data without requiring the hidden graph renderer or the initial Socket.IO snapshot to complete.

### Testing

- Added desktop and mobile browser coverage that verifies the connected-device list across all six tabs.
- Added startup coverage with live Socket.IO transport unavailable and preserved configured URL subpaths in deployed smoke tests.
- Verified the fix through the production `/egressview` reverse-proxy path on EC2 with live Yamaha and Cisco data.
- Added separate English and Japanese AI Insights screenshots with IP and MAC addresses redacted, and promoted them to the first README and GitHub Pages screenshots.

## [1.5.0] - 2026-07-19

### Added

- Added an AI Insights start page with local live metrics, bounded manual analysis, and append-only chat through Ollama, Anthropic, OpenAI, or Amazon Bedrock.
- Added schema v7 append-only AI token usage, current/previous monthly totals, versioned USD estimates, and per-answer provider/model/token/cost metadata. Unknown model prices remain explicitly unpriced rather than guessed.
- Added Bedrock model/inference-profile and Guardrail discovery, geo-aware selection, Converse-based connection testing, and AWS default credential-chain authentication without storing AWS keys.
- Added runtime CPU profiling and per-stage router polling diagnostics for production performance analysis.

### Changed

- Made AI Insights the leftmost default view while retaining all existing Graph Map, Statistics, Connection Log, Devices, and Detection Log workflows.
- Placed monthly AI usage at the end of the Insights page so live posture, generated analysis, and chat remain the primary workflow.
- Made estimated-cost formatting language-aware: English uses dollar notation and Japanese uses explicit `USD` notation; no exchange-rate conversion is implied.
- Restored bounded five-minute live graph detail while retaining summary rendering for larger ranges, extended enrichment cache lifetimes, throttled stale refresh work, and batched router poll persistence to reduce steady-state CPU and API load.

### Security and Reliability

- Cloud AI providers remain explicit opt-in and require saved plus per-request consent. AI context is bounded, credentials and router management details are excluded, and provider failures cannot stop collection.
- Schema v7 preserves all earlier migrations and uses the existing verified fail-closed pre-migration backup path.

### Upgrade Notes

- Existing databases migrate automatically from schema v6 to v7. Startup first creates and verifies a full pre-migration backup and stops without changing the database if free space, checkpoint, copy, or integrity verification fails.
- Amazon Bedrock uses the AWS SDK default credential chain. Foundation-model access or Marketplace subscription may still be required for the selected model; see the Bedrock setup guide.

## [1.4.0] - 2026-07-18

### Added

- Added CSV and JSON export for filtered connection history.
- Added explicit, rate-limited threat investigation through AbuseIPDB, VirusTotal, and AlienVault OTX, with server-side caching and no automatic external submission.
- Added a Linux conntrack router preview over SSH, including command/procfs parsers and Docker integration coverage. Physical router validation remains pending.
- Added a responsive mobile monitoring view for router health, Graph Map, Statistics, Connection Log, Devices, and Detection Log.
- Added English and Japanese REST API and architecture references, plus a dedicated GitHub Pages deployment workflow.
- Added an operational observation-consistency monitor for validating multi-router data before schema contraction.

### Changed

- Completed the schema v5 expand-contract migration by removing the legacy `connections.source` column after a consistency gate; router observations now use `connection_observations` exclusively.
- Unified browser and server translations in one catalog and split large graph, statistics, settings, history, and authentication modules into focused components.
- Replaced frontend HTML-string rendering with DOM APIs and removed the remaining inline-style CSP exception.
- Added schema-based validation to HTTP routes and made graph summaries available independently of the Statistics view.
- Reduced summary-query work through bounded aggregation and caching while preserving complete SQLite history.

### Security and Reliability

- Database restore now fails closed: the upload, safety backup, restored database, and post-restore state are integrity-checked before the service accepts the restore.
- Configuration writes now report failures to callers and roll back in-memory state instead of reporting a false success.
- Schema v5 migration requires a verified pre-migration backup and aborts on observation inconsistency; existing v1-v4 migrations remain available for older databases.
- Expanded failure-path, browser smoke, route validation, migration, export, and responsive-layout coverage.

### Upgrade Notes

- Upgrading an existing database is automatic. Startup creates and verifies a backup before schema v5 is applied; if backup or consistency verification fails, startup stops without modifying the database.
- Linux conntrack support is a preview validated in Docker, not yet a claim of physical-router compatibility. Yamaha RTX and Cisco IOS remain the physically validated router integrations.

## [1.3.5] - 2026-07-14

### Added

- Multi-router monitoring for up to 10 Yamaha RTX and Cisco IOS routers in any combination, with per-router settings, status, and graph identity.
- Generic router registry and scheduler with staggered polling, a three-poll concurrency limit, timeout/backoff handling, and per-router failure isolation.
- SQLite schema v4 observation junction table, retaining every observing router while storing duplicate connections only once.
- Authenticated memory diagnostics endpoint and `EGRESSVIEW_HISTORY_HOT_MAX` configuration for bounded in-memory history.

### Changed

- Router pollers are now multi-instance factories, separating router type from persistent router identity.
- Existing single Yamaha/Cisco settings migrate automatically to deterministic `yamaha1` / `cisco1` router records with a verified configuration backup.
- Full connection history remains in SQLite while memory keeps the newest 100,000 entries by default; cold entries are hydrated on re-observation without losing `firstSeen` or observer data.
- Database initialization now has an explicit bootstrap boundary so schema migration completes before sessions, devices, enrichment, and beacon connections open the database.
- Documentation and GitHub Pages now describe formal Cisco-only, Yamaha-only, and mixed multi-router support and its physical-validation boundary.

### Reliability

- Pre-migration backups now fail closed: migrations stop on insufficient disk space, busy WAL checkpoints, copy failures, or failed backup integrity checks.
- Migration completion verifies database integrity and schema version, with a clear backup-and-old-binary rollback path on failure.
- Added a deterministic 10-router load gate covering 10,000 observations, concurrency limiting, deduplication, and continued collection when one router fails.
- Replaced timing-dependent scheduler tests with injected timers.

### Validation

- Supplementally tested one physical Cisco and one physical Yamaha registered under two router IDs each, confirming parallel collection and duplicate-observer tracking. This does not claim physical HA or failover validation.
- On the production-sized EC2 database, bounded history reduced RSS from approximately 995 MB to 604 MB while retaining all 216,000+ persisted connections.

## [1.3.0] - 2026-07-12

### Added

- Formal Cisco IOS support, physically validated on C841M-4X-JSEC/K9 with IOS 15.5(3)M9.
- Cisco verbose NAT creation-age and measured-TTL ingestion, with automatic plain-output fallback.
- Redacted physical-device fixtures for ARP, empty NDP, interface discovery, NAT statistics, and multiline verbose NAT output.

### Changed

- Cisco LAN IP auto-detection now prefers the interface reported as NAT inside.
- L3/L4 header status aggregates enabled routers: green when all are ready, yellow when partially ready, and red when none are ready.
- L3/L4 and L2 header indicators no longer display a misleading single IP address.

### Security

- Physically verified SSH host-key TOFU persistence and mismatch rejection.
- Physically verified automatic reconnect and continued NAT collection.

## [1.2.2] - 2026-06-28

### Added

- **Yamaha auto-detect diagnostic display**: when "Connect & Auto-detect" fails, the UI now shows the specific SSH error reason (connection refused, timeout, authentication failed, host key mismatch) with a troubleshooting hint for each case. If SSH succeeds but NAT is not found, the display lists which NAT descriptor candidates were tried and suggests entering the number manually.
- **Yamaha SSH troubleshooting guide**: expanded `docs/setup-yamaha.md` and `docs/setup-yamaha.ja.md` with a full troubleshooting section covering each SSH failure type, the host-key TOFU mechanism, and a security warning for unexpected host-key changes.
- **Dependabot**: automatic weekly dependency updates for npm packages and GitHub Actions.
- **Node.js 24 CI**: CI now runs tests against both Node.js 22 and 24 in parallel.
- **Frontend unit tests**: 53 new unit tests for frontend pure functions (graph layout, statistics, connection panel, auth socket helpers).

### Changed

- **Frontend migrated to ES modules**: all client-side JavaScript now uses native `import`/`export`. Eliminates implicit global-scope dependencies and makes module boundaries explicit.
- **CSP hardened**: split `style-src` into `style-src 'self'`, `style-src-elem 'self'`, and `style-src-attr 'unsafe-inline'` to reduce the scope of the inline-style exception. `script-src` remains nonce-protected.
- **Server error messages internationalised**: all server-side error strings are now routed through the i18n layer, ensuring Japanese/English language selection is respected consistently.

### Fixed

- Fixed GitHub Actions workflow using non-existent action versions.
- Fixed two hardcoded Japanese strings in device identification that bypassed i18n.
- Fixed password whitespace validation ordering relative to the rate-limit check.
- Fixed Yamaha settings fallback when SSH configuration is partially missing.

## [1.2.1] - 2026-06-21

### Changed

- Raised minimum Node.js requirement from 18 to 22 (active LTS). Node 18 and 20 are past their end-of-life dates (April 2025 and April 2026 respectively). If you are running Node 18 or 20, please upgrade to Node.js 22 before updating EgressView.

## [1.2.0] - 2026-06-20

### Added

- Added `get_device_notes` MCP tool: lists all devices with memo notes, or returns the note for a specific device by IP.
- Added `set_device_note` MCP tool: sets, updates, or deletes a device memo note by IP address (empty string deletes).

### Fixed

- Increased login lockout duration from 30 s to 5 minutes.
- Applied brute-force rate limiting to `/auth/change-password` and `/admin/regenerate-token`.
- Added upper bound (1440 min / 24 h) to Slack notification `cooldownMinutes` to prevent silent suppression.
- Fixed `groupDstByTimeRange` `GROUP BY dst, dstHost` duplicate-counting bug; now uses `MAX(dstHost)`.
- Fixed sort-after-limit bug in `/connections/threat-connections` (collect all → sort → slice).
- Fixed `queryNewNodes` returning wrong results when `from`/`to` is null.
- Added `revokeAll` after backup upload restore to invalidate stale sessions.
- Added try-catch to async route handlers in `backup.js` and `slack.js`.
- Unified `parseInt` radix to base 10 across `threat-intel.js`, `utils.js`, `yamaha.js`, `asus.js`.
- Extracted `createAuthMiddleware` in `mcp-server.js` for testability; guarded entry point with `require.main === module`.
- Added `.env.mcp.example` to `package.json` files array.
- Fixed stale `docs/nginx-mcp.conf` reference in `mcp-server.js` comment.
- Fixed deviceId-keyed memo display in the side panel and note modal for notes set through MCP/API.
- Added brute-force protection to `/admin/verify`.
- Rendered backup action buttons without inline event-handler HTML.

## [1.1.0] - 2026-06-20

### Added

- Added Model Context Protocol (MCP) server support for AI assistants to query EgressView network data.
- Added MCP setup documentation for local stdio mode and HTTP mode behind Apache / nginx.
- Added MCP configuration examples for Claude Desktop, Claude Code, Cursor, Zed, and custom MCP clients.

## [1.0.1] - 2026-06-20

### Fixed

- Stabilized GitHub Actions browser smoke tests for the authenticated UI and statistics map.
- Updated GitHub Actions dependencies to avoid Node.js 20 runtime deprecation warnings.

## [1.0.0] - 2026-06-20

### Added

- Initial public release candidate for Yamaha RTX based home/SOHO egress monitoring.
- Browser login sessions, API token support, HTTPS option, and security reporting policy.
- Graph Map, Statistics, Connection Log, Devices, Detection Log, and Settings views.
- Threat intelligence matching, Slack notifications, connection history, backups, and optional ASUS AP/data-source integrations.
- OSS project templates, release safety checks, npm package allow-list, and documentation in English and Japanese.

### Fixed

- Period-filter refresh paths for graph, log, and statistics views.
- Log pagination/filter behavior for server-side and client-side-only filters.
- Security hardening around error messages, backup validation, and public package contents.
