# How to see where the apps on your Mac connect

"Is this app connecting somewhere in the background?" To see what is happening now, the tools that come with macOS are enough. To check later, you need a record.

| What you want to know | How | Install |
|---|---|---|
| Which apps use the network most | Activity Monitor | Not needed |
| Where apps connect **right now** | `lsof` and `nettop` in Terminal | Not needed |
| Which app connected where and when, **looking back** | EgressView Agent | Needed (about 5 minutes) |

## Method 1: find the busiest apps in Activity Monitor

Open **Applications → Utilities → Activity Monitor** and choose **Network**. It lists how much each app has sent and received.

This is the quickest way to find out which app is slowing down your connection. The list does not say where the traffic goes.

## Method 2: see current destinations in Terminal

Run this in Terminal.

```bash
lsof -nP -iTCP -sTCP:ESTABLISHED
```

`COMMAND` on the left is the program, and `NAME` on the right reads `this Mac->destination`. It shows TCP connections of programs running as your user. To include the system's own, put `sudo` in front.

To keep watching as things change, use the following. Press `q` to quit.

```bash
nettop
```

Both show only what happens while you are looking. You cannot use them later to find a connection made overnight, or one that lasted a moment.

## Method 3: record connections and look back by app

EgressView Agent keeps recording the connections your Mac makes, each with the name of the app. It can answer "where was this app connecting last Tuesday?"

It is free and open source, and the record stays on this Mac. It does not record the contents of the traffic, and it does not block anything.

**What you need:** a Mac with Apple silicon and macOS 13 or later. No router or server is needed.

### Install it

1. Get the `.pkg` from the [download page](https://dl.egressview.com/) and open it.
2. Choose **Network monitoring** from the menu bar icon.
3. macOS asks you to approve a System Extension. Allow it. This happens only the first time.

Recording starts here. Connections made before you installed it cannot be shown.

### Where to look first

- **Network status:** "Which application went where" shows how apps and destinations are linked.

  ![Network status in the Mac Agent: a globe, which app went where, and when there was traffic](https://www.egressview.com/assets/shot-agent-en.png)

- **Connection log:** filter by app name to list that app's destinations and times. Filters search the whole period you selected and show up to 500 matching connections, newest first (version 0.5.193 or later). A good start is to pick one app you wonder about.
- **Insights:** "What was different today" lists first-time destinations and apps that sent far more than usual. To learn what is usual, it needs 168 hours (7 days) of monitoring in total while the Mac is running.

### When you find a destination you do not know

An unfamiliar name is not necessarily a problem. Many apps check for updates, or load images from companies that deliver content for others. Going through these in order helps.

1. **Do you know the app?** Did you install it, or is it part of macOS?
2. **When does it connect?** While you were using the app, or at night when you were not?
3. **How much does it send?** A simple check sends very little.

A program you do not recognize that sends a lot while you are away is worth looking into. Backups and cloud sync look the same, though.

## What the record cannot tell you

- **The contents of the traffic.** You can see which app connected where, and when. Nothing more.
- **Some destination names.** When the name is not known, the IP address is shown. Turning on "Destination names" in **Settings** finds more of them (off at first).
- **The size of some connections.** macOS reports some as 0. Turning on "Count them from packet headers" in **Settings → Data Enrichment** counts them (off at first; uses a little more CPU).
- **Individual connections from long ago.** By default, single connections are kept for 14 days. Older ones become hourly totals, kept for up to 30 days.
- **Other devices.** You see only the Mac it is installed on. For a TV or a camera, [look from the router](guide-yamaha-rtx.md).

## What it sends out

Your connection record does not leave this Mac unless you set it up to. Checking for updates sends only the Agent and macOS versions to the download server. [What the Mac Agent sends](agent-privacy.md) lists everything the optional features send.

## Read next

- [Mac setup guide](https://github.com/yo1t/egressview/blob/main/apps/agent-macos/README.md)
- [How to see where Windows apps connect](guide-windows-apps.md)
