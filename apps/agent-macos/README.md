# EgressView Agent for macOS

Your router shows you what leaves the house. It cannot show you **which app on
your Mac** sent it. This agent fills that gap: it reports the process behind each
outbound connection to your EgressView Hub, so a connection to an address you do
not recognise comes with the name of the program that made it.

It reads connection metadata: addresses, ports, process names, and byte counts
when available. **It never reads application payloads or blocks traffic.** If
you enable destination-name capture, it decrypts only the QUIC Initial message
needed to read the name, not the subsequent conversation. Missing byte counts
are shown as unavailable rather than guessed at.

It also shows you that traffic: where it went on a globe, which application sent
it where, when it happened, and whether the destination appears on a threat
feed. **The threat check happens on your Mac.** Asking a service "is this address
dangerous?" would tell that service exactly which addresses worry you, so the
indicators come here and the questions never leave.

The host app and its Network Extension run inside the macOS App Sandbox. The
host is allowed to initiate outbound connections for Hub delivery, update
checks, and the optional services described below; the extension is not given
general outbound or inbound network access. Both share only the dedicated
EgressView App Group storage. No
filesystem exception grants access to your home directory or AWS CLI files.

## Is this for you?

**One requirement, and it is the only one that can stop you.**

| You need | Why |
|---|---|
| **macOS 13 or newer** | The System Extension used for network monitoring |

**A Hub is not required.** Run the agent alone and it watches this Mac's
outbound connections, names the application behind each one, draws them, and
keeps the record on this Mac. Sending anything to a Hub is off until you turn
it on.

Roughly five minutes on your own, most of which is macOS asking you to approve
things.

### What a Hub adds, if you have one

Everything here is optional. Skip this section entirely if you only want to
watch one Mac.

| If you want | You need |
|---|---|
| This Mac's observations stored alongside your router's, as one record | **A Hub you administer, running 1.9.0 or newer.** **Hub 1.8.0 and older cannot accept this agent at all** — they have no agent endpoint |
| Threat information supplied by the Hub | **Hub 1.10.0 or newer.** Without it the screen says so rather than showing "no threats" |
| To enrol this Mac at all | **Access to that Hub's settings.** Registration is completed by an administrator approving your Mac, not by the Mac itself |

**Without a Hub you can still have threat information**: there is a standalone
setting that downloads the same public lists directly. It is off by default and
described under [What leaves your Mac, and when](#what-leaves-your-mac-and-when) below, including what
the feed operators learn.

## Install

1. Download `egressview-agent-<version>.pkg` from
   [dl.egressview.com](https://dl.egressview.com/) and open it.
2. Follow the installer. It puts the agent in **Applications** and starts it for
   you. The agent lives in the menu bar and has no window of its own.
3. Choose **Network monitoring** from its menu. macOS will ask you to allow a
   System Extension; this opens System Settings, where you approve it once.

**That is the whole installation.** The agent is now recording this Mac's
outbound connections and keeping them here. Open its window from the menu to
watch.

### Installing with Homebrew instead

If you manage apps with Homebrew, the same signed package is available as a
cask. Homebrew still runs the same installer, so step 3 above -- approving the
System Extension -- is still yours to do once.

```bash
brew tap yo1t/egressview
brew trust yo1t/egressview
brew install --cask egressview-agent
```

`brew trust` is needed because recent Homebrew (checked with 7.0.6) refuses
casks from a tap you have not trusted, with "Refusing to load cask ... from
untrusted tap". Run these as yourself, not with `sudo`; the installer asks for
an administrator password when it needs one.

**Updates still come from the agent,** exactly as for a package installed by
hand. The cask is marked `auto_updates`, so a plain `brew upgrade` leaves the
agent alone rather than reinstalling a version it already updated to (only
`brew upgrade --greedy` would). To remove it, use the agent's own **Uninstall**
first (below), then `brew uninstall --cask egressview-agent`.

A Mac that was installed from the package is not known to Homebrew:
`brew upgrade --cask egressview-agent` there says the cask is not installed.
That is expected; keep updating it from the agent.

### Connecting it to a Hub, if you have one

Only if you want this Mac's observations stored alongside the rest of your
network. No observations are delivered to a Hub until you enrol and enable
delivery. Update checks and any optional services you enabled are separate.

4. In the Hub's settings, under the L3/L4 data source, choose **Issue an
   enrolment code**. You get six characters.
5. Back in the agent menu, choose **Hub delivery...**, enter the Hub's address
   and the six characters, and request access.
6. Approve the request in the Hub. Your Mac appears once you do — **it does not
   appear before**, which is the point: a machine cannot add itself.

Hub observation delivery is off until you enrol and enable it. The agent shows
you the destination and fields before that delivery starts.

If the Hub is down for a while, what this Mac records waits here and is sent,
oldest first, once the Hub answers. Up to 210,000 connections wait, about 200 MB;
on the busy Mac it was measured on that is a little under two days. Beyond that
the oldest are not sent to the Hub, nor is anything older than seven days, which
the Hub does not accept. Both are counted on the screen, and the history on this
Mac is not affected. **Settings > Hub** also lists the times delivery stopped for
five minutes or more: from when to when, why, and how much was waiting.

If the code is refused, it has probably expired — they last ten minutes. Issue
another one.

Once installed, the agent updates itself: a notification and a line across the
window say when a new version is ready, and you open the installer from there. The System Extension does not need approving again.

## What leaves your Mac, and when

The main destinations are listed below. Optional third-party services are
described immediately afterward and in the [privacy details](../../docs/agent-privacy.md).

| | Goes to | Contains |
|---|---|---|
| **Observations** | Your Hub, only with delivery enabled | This Mac's host name; local/remote addresses and ports; protocol; process name and ID; bundle ID when available; timestamps; byte counts; collector and confidence. A destination host name is included only if observed and the Hub advertises support for it |
| **Update checks** | The signed distribution host | An HTTPS request with the agent and OS versions, but no observation data |
| **Threat indicators and locations** | Your Hub | **Nothing about your traffic.** The whole list comes down and the matching happens here |

Threat-feed matching is local. Location lookup is different: the optional
`ipwho.is` setting below sends unresolved destination IP addresses there.

### Two things you can turn on, both off by default

Without a Hub the agent has no locations and no threat feeds, so it can offer to
fetch them itself. Both are off unless you switch them on, in Settings.

- **Location lookups** send destination IP addresses to `ipwho.is`, at most 500
  a day, and only for addresses your Hub could not place. This setting sends
  observed destination addresses to a third-party location service, which is
  why it is off. (Through 0.5.68 this setting named `ip-api.com`, whose free
  tier answers over plain HTTP only; macOS refused every such request, so no
  lookup ever happened and no address ever left the Mac.)
- **Threat feed downloads** fetch public block lists from `abuse.ch` and
  `spamhaus.org`. These are plain downloads, not lookup services: **no address of
  yours is sent**. What they learn is that your Mac asked at all. You download
  from them directly, so their terms are linked next to the setting — you are
  the one agreeing to them.

You can also configure a local GeoLite2 country table, which downloads the
database using your MaxMind credentials without sending observed destinations.
If you choose OpenAI, Anthropic or Amazon Bedrock and submit an AI question,
the provider receives what the Insights tab shows, which you can read beside
the question before sending, and your question. Neither
cloud AI nor a third-party location lookup is required to monitor traffic.

**With a Hub, the standalone feed setting is not offered.** A separate,
explicit long-outage fallback is described below; it does not silently switch
to public feeds on a brief Hub outage.

**The agent never switches to public feeds on its own.** A Hub that goes down
for an hour must not change what your Mac sends while you are not looking. The
rule that picks the source is given whether you are enrolled and whether you
opted in, and **is not given whether the Hub answered** — measured, not
asserted: the Hub was stopped for three and a half minutes with the agent
restarted, forcing a fetch that failed, and it contacted no feed operator.

### If your Hub stays down, you can allow a fallback — and only you can

Threat information that is weeks old is not much use, so there is a way out of a
long Hub outage. It is off unless you turn it on, and it is deliberately hard to
trigger by accident:

- **The Hub is always tried first**, every time.
- Automatic fallback runs only when the stored indicators are **at least 24
  hours old**. A brief outage uses what is already on your Mac and contacts
  nobody.
- There is also a **"fetch once from public feeds"** button, for when you want
  it now and nothing else.
- The settings screen names **the source currently in use** — Hub, saved cache,
  or public feeds — so you can always see which one you are on.

As with the standalone setting: no destination of yours is sent, and what the
feed operators learn is that your Mac connected.

### If a feed cannot be read, the screen says which

Turning threat feeds on and seeing a number is not the same as being protected.
Four lists are fetched, and if any of them cannot be read — the site is down, or
its format changed — the settings screen names them:

> 22,329 indicators, but threatfox, urlhaus could not be read. Destinations are
> checked against the rest.

This exists because the opposite happened. Until August 2026 three of the four
feeds silently produced nothing, and the screen showed a total as though all was
well: destinations were being checked against a quarter of the list, and the
agent said it had checked. A quiet feed and a broken one must not look alike.

Feodo Tracker is excluded from that warning. It has published an empty list
since March 2026, which is a fact about the world rather than a fault, and a
warning that never clears is one nobody reads.

### Knowing the country without asking anyone (MaxMind GeoLite2)

**What you get**: destinations are placed in a country by a table on this Mac.
Neither your Hub nor any third party is told the address being watched.

**Who can skip this**: anyone with a Hub who is content to let it answer.
Nothing changes if you leave this off.

**How long it takes**: about five minutes, including making a free MaxMind
account.

#### Why it uses your own account

GeoLite2 is free, but **the licence is between you and MaxMind**. If EgressView
shipped a copy, we would take on its obligations — adopt each new build
promptly, destroy anything more than thirty days behind it — on behalf of every
installation. With your own account, the agreement stays where it belongs.

#### Steps

1. **Make an account** at https://www.maxmind.com/en/geolite2/signup and set a
   password from the email.
2. **Generate a licence key**: "Manage License Keys" → "Generate new license
   key". Any description will do. **The key is shown once.**
3. **Download the `GeoIP.conf`** offered on that page. It already contains your
   `AccountID` and `LicenseKey`.
4. In EgressView Agent, open **Settings → Enrichment** and switch on **Use a
   country table on this Mac**.
5. Press **Read GeoIP.conf…** and choose the file. Only the account ID and the
   licence key are read from it, and the download starts.

That file is the only way in. There is no field for typing the key: forty
characters carried by hand from a page you cannot revisit is a step that goes
wrong quietly. Whether it is set shows as the account ID alone — "Using MaxMind
account 1411827." — and never the key.

#### After that

- **It refreshes weekly.** MaxMind publishes a new build each week, and the
  licence does not allow using one more than thirty days old.
- **A table older than thirty days stops answering**, rather than quietly
  breaking the terms it arrived under. The other routes carry on.
- **A refusal shows MaxMind's own words**, so a mistyped key and an account
  without access to that edition read differently.
- You can delete `GeoIP.conf` afterwards. The credentials live in the Keychain.

#### What leaves the Mac

**Only your account ID and licence key are sent to MaxMind.** No watched
address is sent — that is the entire point of keeping a table locally.

#### What the country edition cannot do

The free country edition knows **which country**, not where inside it. So a
destination placed only by this table:

- **colours the map**, and glows on arrival
- **does not get a point on the globe**. It is counted among the traffic the
  globe could not place, rather than disappearing from the total.

Where coordinates are needed, locations from your Hub are used as before.

#### Attribution

The licence requires it, so the settings screen carries:

> This product includes GeoLite Data created by MaxMind, available from https://www.maxmind.com

### Asking Amazon Bedrock, if your organization uses IAM Identity Center

Lets you ask models in your own AWS account (Claude, Nova, Llama and others
offered by Bedrock) about this Mac's traffic, billed to that account, without
an Anthropic or OpenAI key.

**Not for you** if your AWS account has only IAM users and access keys: the
Agent deliberately does not accept access keys or Bedrock API keys. Ask your
administrator to enable IAM Identity Center, or use Anthropic or OpenAI.

What you need:

- The AWS access portal URL (`https://d-xxxxxxxxxx.awsapps.com/start` or your
  alias) and the Region Identity Center runs in.
- A permission set whose role allows `bedrock:InvokeModel` for the model.
  `bedrock:ListFoundationModels` and `bedrock:ListInferenceProfiles` let the
  Agent list models; without them, type the model or inference profile id.
- Model access granted in the Bedrock console for that Region.

In **Settings > AI**, choose **Amazon Bedrock** and follow the three steps:

1. **Sign in to AWS.** If you already use `aws sso login`, press **Read from
   AWS CLI settings…** and pick `~/.aws/config`: the portal URL, Region,
   account and role are filled in from the profile you choose. Only those four
   values are read, and only from the file you pick; the CLI's token cache and
   `~/.aws/credentials` are never read. Otherwise enter the portal URL (the
   `d-xxxxxxxxxx` part is enough) and pick the Identity Center Region. Then
   press **Sign in with AWS**.
   AWS's own page opens; check that it shows the same code as the Agent and
   allow access.
2. **Choose the account and role.** Chosen for you when there is only one.
3. **Choose a model and test it.** Bedrock starts in the Identity Center
   Region and the models are listed for you, with one already picked.
   Confirm the consent and press **Save and test**.

How the sign-in is kept:

- You sign in on AWS's page. The Agent never sees your password.
- Keychain holds only the Identity Center sign-in (its refresh token), on this
  Mac only and readable only while the Mac is unlocked.
- Each Bedrock call uses role credentials that expire within hours and live
  only in memory; they are never written to disk.
- **Sign out of AWS** deletes the Keychain item. Revoking the session in
  Identity Center also stops the Agent, without touching this Mac.
- Requests go only to `oidc.<region>.amazonaws.com`,
  `portal.sso.<region>.amazonaws.com`, `bedrock.<region>.amazonaws.com` and
  `bedrock-runtime.<region>.amazonaws.com`, and redirects are refused.

What has been checked: request signing matches AWS's published test vectors
and the AWS CLI's signature for the same Converse request; the sign-in and
error paths are covered by tests against recorded responses. A sign-in
against a live Identity Center instance is not yet part of the automated
tests.

## Reading the screen

- **Network status** — the globe, the flow diagram, the timeline, and how much of
  the period was actually monitored.
- **Threats** — destinations that appear on a feed, and which application reached
  them. When nothing has been checked it says so; **an empty list is never shown
  as "nothing found"** unless something was actually looked at.
- **Connection log** — every connection in the period, sortable and filterable by
  column, exportable as CSV.

**Connections already open when monitoring starts are never seen**, and periods
the Mac slept through are marked as sleep rather than counted as gaps. The
screen says what it does not know.

The globe also keeps a record of which countries this Mac has reached, so a
first-time destination is visible as one.

### The globe's frame rate is yours to choose

3, 5, 15 or 30 frames a second, starting at 30. The graphics chip turns the
globe, so 30 took about 3% of one core on the Mac it was measured on; choose
fewer to use less. Where the graphics chip cannot be used it draws at most 5 a
second. It stops entirely when the window is closed or another tab is showing — a globe nobody
can see does not need to turn.

In any period longer than an hour, the lines to places this Mac connected to in
the last hour are brighter than the rest, so what is happening now stands out
from what happened earlier.

## Being told when something is wrong

The agent can notify you, and each kind is a separate switch: a destination on a
threat feed, monitoring stopping, delivery to the Hub failing, the threat
information changing, recovery, and a new version being ready. There is a **test notification**, so you can
check the path works without waiting for something to break.

Two things keep notifications from becoming noise you learn to ignore:

- **An hour's cooldown per event**, so nothing repeats itself at you.
- **A daily budget** — five, twelve, twenty-five, or unlimited — defaulting to
  twelve.

**Monitoring alerts are exempt from that budget.** "Nothing is being recorded"
is the one message this agent exists to send, and it must not be crowded out by
a busy day of threat notifications. The hourly cooldown still applies to it.

### Rehearsing the alarm

The message that matters most is the hardest to see working, because producing
it honestly means stopping collection and waiting half an hour — which costs you
the record the alarm exists to protect. So you can ask for it directly:

```sh
defaults write ~/Library/Containers/com.egressview.agent.macos/Data/Library/Preferences/com.egressview.agent.macos \
  diagnosticsForceNotRecording -bool YES
```

The next health check picks it up, shows the warning, and **clears the trigger**
— it fires once and cannot be left switched on by accident. Collection is never
affected: the rehearsal makes the agent claim it has stopped recording when it
has not, so it errs towards warning you, never towards reassuring you.

This exists because the alarm shipped once without ever having fired.

## Uninstall

Do not move the app to Trash first. Open **Settings > Uninstall** in EgressView
Agent and review the removal summary. The guided flow:

1. stops Hub delivery and asks the enrolled Hub to revoke this Mac;
2. removes the network filter configuration and System Extension;
3. disables launch at login and deletes the Hub credential and pending queue;
4. optionally deletes local connection history; and
5. shows the app in Finder so you can quit it and move it to Trash.

Local history is kept unless you explicitly select its deletion. Observations
already accepted by a Hub are not deleted from that Hub. If the Hub cannot be
reached, the agent keeps its credential so you can retry. You may continue the
local removal only after acknowledging that the registration must then be
revoked manually in the Hub's Agent settings. macOS may require approval or a
restart to finish removing the System Extension.

## Building from source

The sections below are for working on the agent itself. **You do not need them
to use it.**

**A build of your own still checks `dl.egressview.com` for updates.** The origin
is compiled in, not a setting, and pointing an agent elsewhere means editing
`AgentUpdateChecker.defaultOrigin` and rebuilding. That is deliberate: a
settable update origin is a settable way to be handed a different binary, and
this agent watches its own outbound traffic — where it phones home has to be
something anyone can read off the source. The distribution CDK stack takes the
domain as context, so hosting your own is otherwise supported.

## Development

```sh
cd apps/agent-macos
swift test
swift run egressview-agent-spike --summary
```

Activating the network monitoring path requires a Developer ID certificate,
Network Extension entitlement, an Xcode app/System Extension host, and explicit
macOS user approval. Do not bypass System Integrity Protection or other macOS
security controls for development.

## Host app

Open `EgressViewAgent.xcodeproj` in Xcode. The shared `EgressView Agent` scheme
builds a menu-bar host app and embeds
`com.egressview.agent.filter.systemextension` under
`Contents/Library/SystemExtensions`.

The app starts paused. In an official sandboxed build, the user-facing choices
are Network monitoring and Pause. Network monitoring activates the System
Extension. The libproc-based lightweight collector remains available only to
non-sandboxed development builds and is not offered in release UI. A rejected
or incomplete approval never silently falls back to another collector.

The **Launch at login** menu option is off by default and is independent of the
selected monitoring mode. Enabling it registers the signed main app with
macOS only after an explicit click. If macOS requires renewed consent, the menu
shows **Approval required** and opens **System Settings > General > Login
Items** instead of repeatedly attempting registration. Registration errors are
shown in the menu and do not change or stop monitoring.

Choose **Open connection activity...** from the menu bar to view the latest
locally stored observations. The System Extension keeps observations in a
bounded memory queue. The signed host retrieves them over a named XPC endpoint,
whose listener rejects clients that do not have the expected bundle identifier
and signing team, and writes them to the user's App Group JSON Lines journal.
The journal uses `0700` directory and `0600` file permissions, rotates at 10
MiB, keeps one archive, tolerates an isolated malformed line, and displays at
most 500 deduplicated recent connections. It stores only connection metadata;
payloads are never collected.

Choose **Hub delivery...** to enroll this Mac with a Hub. Delivery is opt-in and
off by default. The confirmation screen shows the exact destination and the
metadata that will and will not be sent before enrollment or delivery can be
enabled. The Mac always initiates the connection; the Hub never polls the Mac.

Pending observations are stored locally with private permissions in bounded,
idempotent batches. A lost acknowledgement or restart resends the same batch
identifier. When the Mac is away from the Hub network, it waits for macOS to
report restored connectivity and uses full-jitter exponential backoff capped at
15 minutes rather than polling aggressively. **Send now** provides a manual
retry. The window displays pending/dropped counts, the oldest pending time, and
the last acknowledged time. Transport uses HTTPS with normal platform trust
validation; plaintext HTTP is accepted only on loopback for development.

The v1 Hub endpoint intentionally rejects compressed request bodies. The Agent
therefore sends at most 200 observations per request and spaces batches to stay
within the Hub rate limit. Compression requires an explicit protocol capability
and is deferred rather than being enabled unilaterally.

The activity window reports local record count, time range, and storage usage.
History remains under the existing storage limit by default. Users can opt into
a 1, 7, 30, or 90 day retention period; selecting a finite period requires
confirmation before older records are removed. **Delete History...** also
requires confirmation, deletes only the local journal, and does not stop
monitoring.

Unsigned Debug builds cannot access the production App Group container, so the
host uses its Application Support directory for local UI development. Release
builds fail closed when App Group access is unavailable; they do not silently
switch to a different storage location.

An unsigned compile can verify the project structure:

```sh
xcodebuild \
  -project EgressViewAgent.xcodeproj \
  -scheme 'EgressView Agent' \
  -destination 'platform=macOS' \
  CODE_SIGNING_ALLOWED=NO ONLY_ACTIVE_ARCH=YES build
```

Unsigned builds cannot activate the System Extension. Before real activation,
configure a Developer ID team and obtain Apple's Network Extension entitlement
for both bundle identifiers documented in the Xcode project.

The project keeps development and direct-distribution entitlements separate.
Debug builds use Apple's standard `content-filter-provider` value with an Apple
Development profile. Release builds use the `-systemextension` value required
for Developer ID distribution. Supply your own team at build or archive time;
the project does not embed a maintainer-specific Team ID.

Release archives use manual signing so the host and embedded System Extension
can select their respective Developer ID profiles without storing maintainer
credentials in the project. Both Release targets enable Hardened Runtime as
required for Developer ID notarization. Build and verify the final bundle with:

```sh
EGRESSVIEW_DEVELOPMENT_TEAM="$APPLE_TEAM_ID" \
EGRESSVIEW_HOST_PROFILE="$HOST_PROFILE_NAME" \
EGRESSVIEW_FILTER_PROFILE="$FILTER_PROFILE_NAME" \
./scripts/build-release.sh
```

Set `EGRESSVIEW_NOTARY_PROFILE` to a credential profile previously stored with
`xcrun notarytool store-credentials` to submit, staple, and Gatekeeper-check the
same package. Without it, the script creates a signed ZIP ready for submission.
It refuses to overwrite an existing `dist/EgressViewAgent.zip`.

Then package the installer people actually download:

```sh
EGRESSVIEW_NOTARY_PROFILE="$NOTARY_PROFILE_NAME" \
EGRESSVIEW_INSTALLER_IDENTITY="$INSTALLER_IDENTITY" ./scripts/build-agent-pkg.sh
```

### A look at real hardware does not need a new version

`installd` refuses a package whose **`CFBundleVersion`** matches what is
installed. It does not look at `CFBundleShortVersionString`. Measured
2026-08-22: 0.5.29 build 91 installed cleanly over 0.5.29 build 90.

So raise `CFBundleVersion` alone to check something on the machine. The short
version is what people see, and is spent when something is published.

Rebuilding the same short version moves the previous file aside rather than
stopping to ask, and an unsigned build is written to a `-unsigned.pkg` name so
it can never take the place of a published one (P3-32).

It reads the version from the built app and writes
`dist/egressview-agent-<version>.pkg`, notarised and stapled in its own right —
stapling the app alone is not enough, because a first install from an unstapled
package asks Apple over the network, and a new user's first impression should
not depend on their connection. Without a notary profile or an installer
identity it still builds a package, prints that it must not be published, and
means it.

A package, not a disk image, because a disk image cannot work here: macOS marks
everything a sandboxed application writes and refuses to launch an app taken
from it, so an agent that hands its user a disk image is handing over something
that cannot be opened. `installd` performs a package install, and nothing the
agent wrote is involved. `build-agent-dmg.sh` remains for reference only.

The two profile names are local Apple Developer resources. Do not commit Team
IDs, downloaded profiles, certificates, private keys, or notarization secrets.
