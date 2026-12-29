# How to see where the apps on your Windows PC connect

Where does an app connect in the background? Which program sent a lot last night? Windows includes tools for inspecting current connections. Looking back requires a record made beforehand.

| What you want to know | Method | Extra installation |
|---|---|---|
| Apps communicating now and their destinations | Resource Monitor | None |
| Current TCP connections and process IDs | `netstat` and `tasklist` | None |
| Destinations, times and byte counts by app, looking back | EgressView Agent for Windows | Required |

## Method 1: inspect current activity in Resource Monitor

Search the Start menu for **Resource Monitor**, open it, and choose **Network**. You can also press `Win + R`, enter `resmon`, and run it.

Select an app under **Processes with Network Activity**, then inspect **Network Activity** or **TCP Connections** for addresses. The send and receive rates help identify apps communicating heavily right now.

This is a view of current activity, not a history of what happened last night.

## Method 2: match a connection to a process ID

In Terminal or Command Prompt, run:

```powershell
netstat -ano
```

**Foreign Address** is the remote address and port; **PID** identifies the associated process. **ESTABLISHED** is a connected TCP session. **LISTENING** is a socket waiting for connections, not evidence of an outbound transfer. The UDP entries may not identify a remote destination.

If a row of interest has PID `1234`, run the following at the same time:

```powershell
tasklist /fi "PID eq 1234"
```

Replace `1234` with the number on your screen. PIDs can be reused after a process exits, so an old PID alone cannot identify an app reliably.

These commands inspect the current state. They do not provide historical byte counts or recover short connections that have already ended. See Microsoft's [netstat](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/netstat) and [tasklist](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/tasklist) references for the options.

## Method 3: keep a local record and look back by app

EgressView Agent for Windows records this PC's outbound connections with the app name. It needs neither a Hub nor a supported router. It is open source, does not record packet contents, and does not block traffic.

**Requirements:** Windows 10 or later, x64 or ARM64. The distributed MSI is currently not Authenticode-signed. **On Windows 11 with Smart App Control on, the Agent window does not open.** There is then no way to view the history on that PC. Do not assume you need to weaken your protection settings; read the [limitations and options](https://github.com/yo1t/egressview/blob/main/apps/agent-windows/README.en.md#pcs-with-smart-app-control-on) before installing.

### Install it and check an app

1. Choose Windows on the [official download page](https://dl.egressview.com/) and get the MSI matching your PC.
2. Verify its SHA-256 checksum using the instructions there, then install it.
3. Open the Agent and choose an app in **Connection log**. Check its destinations, times and available byte counts.
4. In **Insights**, check **What was different today**. An insufficient baseline means it is still learning; a new destination alone does not mean danger.

Connections made before recording began cannot be recovered. Observation records stay on this PC unless you enable Hub delivery. Read [what the Agent sends](agent-privacy-windows.md) for the information sent when you choose optional AI or outside lookups.

## When you do not recognize a destination

Updates, backups and cloud synchronization also produce unfamiliar destinations and large transfers. Check whether you recognize the app, whether the time matches your activity, and whether the amount differs from its usual behavior. A country's name or an unfamiliar host alone does not establish data theft.

## What these methods cannot tell you

- **The transmitted content.** You cannot see file names or HTTPS bodies.
- **Every app or destination name.** Unavailable information remains unknown. Chrome, Edge and similar apps often look names up without Windows; their destinations are then shown as addresses, unless you turn on reading names from connections in Settings ([details](agent-privacy-windows.md#is-that-enough)).
- **What happened while monitoring was off.** A stopped PC or Agent does not prove there was no traffic.
- **Other computers or IoT devices.** The Agent observes only its own PC.

## Read next

- [Detailed Windows Agent installation guide](https://github.com/yo1t/egressview/blob/main/apps/agent-windows/README.en.md)
- [How to see where Mac apps connect](guide-mac-apps.md)
- [Where devices behind a Yamaha RTX connect](guide-yamaha-rtx.md)
