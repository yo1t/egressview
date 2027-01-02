# What EgressView can and cannot tell you, mapped to MITRE ATT&CK

[日本語](attack-mapping.ja.md)

If you work with [MITRE ATT&CK](https://attack.mitre.org/), this page lists the signs EgressView can show today, the technique each one relates to, and the cases each one misses. To just see where your traffic goes, start with the [overview](../README.md) instead.

EgressView does not decide that something is malware, and it does not block anything. It reads connection metadata, not packet contents, so it cannot tell what was sent or whether an attack worked. Backups, cloud sync and updates can look like several of the signs below. A technique listed here means EgressView can show a sign related to it, not that it detects every use of it. MITRE has not evaluated EgressView. It does not replace a DLP, EDR or firewall.

## The signs at a glance

"Router" means a Yamaha RTX or Cisco IOS router that the Hub reads.

| What you see | ATT&CK | What it needs |
|---|---|---|
| [Connection to a listed bad destination](#connection-to-a-listed-bad-destination) | T1071, T1105 | Hub or Agent |
| [Beacon candidates](#beacon-candidates) | T1071 | Hub and a router |
| [Unusual outbound traffic](#unusual-outbound-traffic) | T1041 | Agent |
| [Worth a look (last 14 days)](#worth-a-look-last-14-days) | T1567, T1030 | Agent |
| [Router firmware with a published vulnerability](#router-firmware-with-a-published-vulnerability) | T1190 | Hub and a router |
| [Ways in left open on a router](#ways-in-left-open-on-a-router) | T1190, T1133 | Hub and a router |
| [Connection to a relay service](#connection-to-a-relay-service) | T1572, T1567.004 | Hub; Agents to name the program |
| [A quiet device behaving differently](#a-quiet-device-behaving-differently) | T1071, T1571 | Hub and a router |
| [LAN scanning by a program on this computer](#lan-scanning-by-a-program-on-this-computer) | T1046, T1018 | Hub and Agents |
| [One program reaching several devices' admin ports](#one-program-reaching-several-devices-admin-ports) | T1021 | Hub and Agents |
| [Another LAN device probing this computer](#another-lan-device-probing-this-computer) | T1046 | Hub and Agents |
| [EgressView Honeypots: one attempt on a port nobody should need](#egressview-honeypots-one-attempt-on-a-port-nobody-should-need) | T1021, T1046 | Hub and Agents |
| [No reports from an Agent](#no-reports-from-an-agent) | T1562.001 | Hub, a router and Agents |

## Connection to a listed bad destination

Related: [T1071 Application Layer Protocol](https://attack.mitre.org/techniques/T1071/) for known command-and-control servers, and [T1105 Ingress Tool Transfer](https://attack.mitre.org/techniques/T1105/) for known malware download hosts.

- Rule: the destination address or host name is on abuse.ch Feodo Tracker, URLhaus or ThreatFox, or on Spamhaus DROP. The Hub and both Agents check this and notify.
- Checked: automated tests (`test/unit/threat-intel.test.js`, Mac `ThreatMatcherTests`). Running on the maintainer's own network.
- Misses: anything not on the lists yet. A match on a shared service, such as a release download host, is shown as low confidence.

## Beacon candidates

Related: [T1071 Application Layer Protocol](https://attack.mitre.org/techniques/T1071/), for regular check-ins to a command-and-control server.

- Rule: at least 4 connections with the same source, destination, port and protocol, a median gap between 1 minute and 4 hours, and a coefficient of variation of 0.5 or less. Computed from router data only. Candidates are listed in the Hub; there is no notification.
- Checked: automated tests (`test/unit/beacon-detector.test.js`).
- Misses: check-ins with random gaps, gaps under 1 minute or over 4 hours, and traffic that does not pass the router. Plenty of normal apps also check in on a schedule.

## Unusual outbound traffic

Related: the large-volume part of [T1041 Exfiltration Over C2 Channel](https://attack.mitre.org/techniques/T1041/).

- Rule: a finished 15-minute window sends more than all of these: 100 MiB, 3 times this computer's median, and the median plus the larger of 16 MiB and 6 × MAD. The Agent starts judging after 24 hours of history and skips windows where fewer than 80% of connections had a byte count. It notifies.
- Checked: automated tests (Mac `OutboundAnomalyDetectorTests`). On a Mac in everyday use, it fired and notified in September 2026.
- Misses: anything below the threshold, sending spread over many windows, and traffic with no byte count (see [What EgressView cannot see](#what-egressview-cannot-see)).

## Worth a look (last 14 days)

Related, as leads to look into: [T1567 Exfiltration Over Web Service](https://attack.mitre.org/techniques/T1567/) and [T1030 Data Transfer Size Limits](https://attack.mitre.org/techniques/T1030/).

- Rule: after 168 hours of monitoring, any of these: an app and destination pair seen for the first time sends 1 MiB or more in its first 7 days; a known pair sends 10 MiB or more in a day and at least 5 times its usual 90th percentile; the whole computer sends more than 1.5 times its usual 99th percentile in 24 hours. Shown in the Agent's Insights tab (Mac 0.5.139 or later, Windows 0.1.165 or later). No notification.
- One more on both (Mac 0.5.172, Windows 0.1.215 or later): an app that sends 1 MiB or more in an hour of the day it was not seen at on any monitored day of the last 14, and at least 5 times the 90th percentile of its hours. On the Mac a connection counts only if it also began at such an hour; Windows records bytes as they are sent, so it needs no such rule. On one Mac this gave 3 items in about a week that could be judged, all from ordinary apps; on one Windows PC, 2 items in 14 days. It misses sending at the hours an app usually runs, and apps that run around the clock. It is not sent to the Hub.
- A destination counts by its name, or by its address when no name was learned. On Windows from 0.1.241, an address is not listed as new when the same app used one already known name at that same address. It stays listed when what was sent there, added to that name, is more than usual for it, or when a day of 10 MiB or more has fewer than 3 earlier days to compare with. On one Windows PC this left out 14 of 28 new pairs in 14 days.
- Answering (Mac 0.5.141, Windows 0.1.181 or later): each item can be answered "expected" or "investigate", with an optional note. The list and answers go to the Hub only if the person turns that on in the Agent's settings (off by default; notes have a second switch; on Windows from 0.1.184). From Mac 0.5.147 and Windows 0.1.181, a day answered "expected" also joins that pair's usual level, so a pair whose sending has really grown stops appearing every day. One answered day does not move the 90th percentile; a few do. "Investigate" and unanswered days are kept out of it.
- Checked: both Agents pass the shared cases in `test/fixtures/outbound-candidates-cases.json`. On one Mac the list matched a replay of the same data. Not yet checked on a real machine: a Mac list of 11 or more, and small windows.
- Misses: new pairs under 1 MiB a week, known pairs under 10 MiB a day, new pairs from browsers and virtual machines (left out on purpose), LAN destinations, and sending split so that each pair stays under the limits.
- On one Mac over nine days, about one item a day appeared. All came from apps the owner uses.
- On the same Mac over 14 days (2026-11-14 to 11-27), 30 items appeared, one to three a day. Of the 24 answered, all were "expected" and none "investigate". 19 of the 30 were three pairs listed day after day, which is what the change in 0.5.147 is for.

## Router firmware with a published vulnerability

Related: [T1190 Exploit Public-Facing Application](https://attack.mitre.org/techniques/T1190/), as a way in to close before it is used. This is not a sign of an attack.

- Rule: once a day the Hub reads the router's release. A Yamaha RTX is compared with Yamaha's advisories, and a Cisco IOS router with the affected releases Cisco publishes for vulnerabilities on CISA's KEV list. It notifies on a match.
- Checked: automated tests (`test/unit/router-firmware.test.js`). On the maintainer's network it found two listed vulnerabilities on a Cisco C841M in December 2026.
- Misses: whether the vulnerable feature is in use, vulnerabilities published after the bundled tables were made, and other makes of router.

## Ways in left open on a router

Related: [T1190 Exploit Public-Facing Application](https://attack.mitre.org/techniques/T1190/) and [T1133 External Remote Services](https://attack.mitre.org/techniques/T1133/), as ways in to close before they are used. This is not a sign of an attack.

- Rule: every hour the Hub reads the router's settings with `show` commands and lists port forwards and devices exposed as a whole. On a Yamaha RTX it also lists UPnP; on Cisco IOS, the SSH, Telnet, HTTP(S) and SNMP services of the router itself. It notifies when one is added. The first reading is shown but not notified. The router returns only the lines asked for, so passwords and keys are not read.
- Checked: automated tests (`test/unit/router-exposure.test.js`) and one read-only reading of a Yamaha RTX and a Cisco C841M on the maintainer's network. Other models and PPPoE settings have not been tried on real equipment.
- Misses: whether an entrance can really be reached from outside, IPv6, ports a device opened through UPnP, what an incoming filter allows, and other makes of router. If the router refuses to show its settings, the card says so.

## Connection to a relay service

Related: [T1572 Protocol Tunneling](https://attack.mitre.org/techniques/T1572/) for tunnels such as ngrok and trycloudflare, and [T1567.004 Exfiltration Over Webhook](https://attack.mitre.org/techniques/T1567/004/) for receivers such as webhook.site and interact.sh. Reports on the AI-driven ARTEX framework name several of these services.

- Rule: a device connects to a name belonging to one of the listed services (`src/relay-service-detector.js`). The Hub notifies once a week per device and service. Services you use yourself can be ignored in the settings.
- Checked: automated tests (`test/unit/relay-service.test.js`). None of these names appeared in about 6 months of connections on the maintainer's network, so it has not yet fired on real traffic.
- Misses: services not on the list, an attacker's own server, and connections whose host name is not known. In one week, an Agent knew the name for 98% of a Mac's TCP 443 connections but 31% on Windows computers. A router knows it only from its DNS log or reverse DNS.

## A quiet device behaving differently

Related: [T1071 Application Layer Protocol](https://attack.mitre.org/techniques/T1071/) and [T1571 Non-Standard Port](https://attack.mitre.org/techniques/T1571/), from a device with no Agent, such as a NAS or camera.

- Rule: a device that reached at most 50 destinations in the past 7 days connects to a country or port it never has, or to 20 or more new destinations in an hour. The Hub notifies.
- Checked: automated tests (`test/unit/quiet-device-detector.test.js`). Over 14 days of real data the rule matched 4 times; none was known to be an attack.
- Misses: devices seen for under 7 days, devices that normally talk to many destinations, and new destinations on common ports in a country the device already used.

## LAN scanning by a program on this computer

Related: [T1046 Network Service Discovery](https://attack.mitre.org/techniques/T1046/) and [T1018 Remote System Discovery](https://attack.mitre.org/techniques/T1018/).

- Rule: within 2 minutes, one program connects to 30 or more LAN addresses, or to 10 or more ports on one LAN address. The Hub works this out from what Agents send it, and notifies.
- Checked: automated tests (`test/unit/lan-scan-detector.test.js`). A deliberate sweep was caught end to end on a Mac and on a Windows PC.
- Misses: slower scans, scans from devices with no Agent, and addresses outside the private ranges.

## One program reaching several devices' admin ports

Related: [T1021 Remote Services](https://attack.mitre.org/techniques/T1021/), moving from one computer to the next.

- Rule: within 10 minutes, one program connects to the administration ports (SSH, Telnet, RPC, file sharing, Remote Desktop, VNC, WinRM) of 4 or more LAN addresses. The Hub works this out from what Agents send it, and notifies.
- Checked: automated tests (`test/unit/lan-scan-detector.test.js`). In 12 days of real data no program reached more than 2, so normal use did not trigger it. Not yet tried end to end on a real machine.
- Misses: 3 or fewer devices, slower movement, movement from devices with no Agent, and whether a login succeeded. Admin tools that manage many computers trigger it too.

## Another LAN device probing this computer

Related: [T1046 Network Service Discovery](https://attack.mitre.org/techniques/T1046/).

- Rule: one LAN sender reaches 10 or more of this computer's ports within 2 minutes. The Hub notifies and names the sender. On a Mac this needs packet-header counting, which is off by default.
- Checked: automated tests (Mac `InboundProbeTests`). Caught end to end on a Mac and on a Windows PC, over TCP and UDP.
- Misses: slower probes, probes of only a few ports, and any probe of a Mac with packet-header counting off.

## EgressView Honeypots: one attempt on a port nobody should need

Related: [T1021 Remote Services](https://attack.mitre.org/techniques/T1021/) and [T1046 Network Service Discovery](https://attack.mitre.org/techniques/T1046/), from a device with no Agent, such as a phone or camera.

- Rule: a LAN device tries TCP 23, 2323, 3389, 5985 or 5986 (Telnet, Remote Desktop, Windows remote management) on a computer with an Agent, even once. The Hub records it in the alert log at most once a day per sender and computer. Sending it to Slack is off until you turn it on. EgressView opens no port and sends no answer, unlike a honeypot that runs fake services. It needs Agents released after December 2026, and on a Mac packet-header counting, which is off by default.
- Checked: automated tests (`test/unit/decoy-ports.test.js`, Mac `InboundProbeTests`, Windows Agent tests). One attempt each on a Mac and two Windows PCs reached the Hub's alert log (2026-12-20). How often ordinary devices do this has not been measured.
- Misses: other ports, a Windows PC where that service is really on, and computers without an Agent. Network monitors and apps that list devices can trigger it.

## Connection to a cloud credential address

Related: [T1552.005 Unsecured Credentials: Cloud Instance Metadata API](https://attack.mitre.org/techniques/T1552/005/).

- Rule: a device connects to an address where a cloud server or container picks up its own temporary credentials (`169.254.169.254`, `169.254.170.2`, `169.254.170.23`, `fd00:ec2::254`, `fd00:ec2::23`). The Hub works this out from router or Agent records. Slack is told only the first time for each device and program, and again after 30 days without a connection; the alert log gets at most one entry a day.
- Checked: automated tests (`test/unit/cloud-metadata.test.js`). On a real network several devices connect to this address almost daily; the program that could be named was an AWS development tool.
- Misses: whether any credentials were handed out, and connections inside a cloud server that no router or Agent reports. Cloud development tools looking for credentials trigger it too.

## No reports from an Agent

Related, as one possible cause: [T1562.001 Impair Defenses: Disable or Modify Tools](https://attack.mitre.org/techniques/T1562/001/).

- Rule: the Agent sends nothing for 15 minutes while the router records 3 or more new connections from that computer. The Hub notifies.
- Checked: automated tests (`test/unit/agent-silence-detector.test.js`). Production data showed that sleep and shutdown do not trigger it. It has not yet caught a real outage.
- Misses: everything on a Hub without a router. In practice the usual cause is an app that did not restart after an update or a crash, not an attack.

## What EgressView cannot see

- Computers with no Agent, and traffic that never passes the router. Traffic between devices on the LAN usually stays off the router. The router also cannot tell which app sent something.
- Byte counts for many connections on a Mac, unless packet-header counting is on. The volume-based signs skip such traffic on Mac and Windows alike.
- Anything while the Agent is stopped, asleep, or not yet back after an update. Each Agent judges only its own computer.
- Signs the Hub works out (LAN scanning, probes, silent Agents) when Agents do not send to it. Sending is opt-in.
- What was sent. EgressView never reads contents, encrypted or not.
- The difference between an attack and ordinary work such as backups, cloud sync, large uploads, updates and new apps.

## Planned

Comparing outbound traffic across several Agents on the Hub. This page will not claim it until it ships and has been checked on real machines.

## Related pages

- [Manual threat investigation](manual-threat-investigation.md): what to do after a threat notification
- [What Agent for Mac sends](agent-privacy.md) · [What Agent for Windows sends](agent-privacy-windows.md)
