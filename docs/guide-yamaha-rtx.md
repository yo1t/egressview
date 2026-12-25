# How to see where devices behind a Yamaha RTX router connect

A TV, a camera, a NAS, a game console: you cannot install software on them, but the router knows where they connect. A Yamaha RTX keeps every outgoing connection in its NAT table.

This page covers two ways to read it.

| What you want to know | How | What you need |
|---|---|---|
| Where devices connect **right now** | A command on the router | A login on the router |
| Which device connected where, **looking back** | Record it with EgressView Hub | A computer or server that stays on (Node.js 22 or later) |

**Models covered:** RTX1200, RTX1210, RTX1220, RTX1300, RTX810, RTX830, NVR500, NVR510, NVR700W

**This page is not for you if** something other than the router does the NAT (DS-Lite, for example), or if you want to see what devices do over IPv6. Neither appears in the router's NAT table, so neither method here can show it.

## Method 1: see current connections with a router command

First, find the NAT descriptor number.

```
show nat descriptor
```

If it prints something like `100: masquerade`, the number is `100`. Use it to list the connections.

```
show nat descriptor address 100 detail
```

Each line is one connection. The addresses below are made up.

```
TCP 192.168.1.10.52344 203.0.113.20.443 3 600
UDP 192.168.1.20.41234 198.51.100.8.53  3 30
```

The first line says that the device at `192.168.1.10` is connected to port 443 (usually HTTPS) at `203.0.113.20`.

This shows only the connections that exist when you run the command. Finished ones disappear from the table. Destinations are IP addresses, so finding the company or country is up to you.

To answer "where was the camera connecting last night?", you need a record.

## Method 2: record connections and look back by device

EgressView Hub reads the same table over SSH every 60 seconds and keeps a history. For each device you can see the destination's name, country, and organization, the port, and when it was last seen.

It is free and open source, and the record stays on your own computer or server. It only reads from the router: it does not change the router's settings or block traffic.

### Look at the screens first

You can try it with sample data, without connecting to a router.

```bash
git clone https://github.com/yo1t/egressview.git
cd egressview
npm install
DEMO_MODE=true DEMO_ADMIN_TOKEN=my-token npm start
```

Open `http://localhost:3000` in a browser and sign in with `my-token`.

### Connect it to your router

1. **Turn on SSH on the router.** Create a dedicated user, enable SSH, and save. The commands are in the [Yamaha RTX setup guide](setup-yamaha.md).
2. **Start the Hub.** Stop the demo if it is running, then run `npm start`. The first administrator password is shown once in the terminal.
3. **Add the router.** Open `http://localhost:3000`, go to **Settings → L3/L4**, and enter the router's address and the user from step 1.
4. **Press "Connect & Auto-detect".** Save once it confirms the SSH connection and the NAT table.

Connections start to appear after about a minute. The Hub records only while it is running, so to keep watching, [run it as a service](running-as-a-service.md).

### Where to look first

- **Graph Map:** lines show which device connects where, across the whole network.
- **Conn Log:** filter by device or destination. A good start is to pick one device you wonder about and look for destinations you do not recognize.
- **Alerts:** lists events such as a device that normally contacts only a few destinations reaching a new country or port. This needs 7 days of records. It is a lead to follow up, not a verdict that something is an attack.

## What it cannot show

- **The contents of the traffic.** You can see which device connected where, and when. Nothing more.
- **Which app on a PC made the connection.** The router cannot tell. On a [Mac](guide-mac-apps.md) or [Windows PC](guide-windows-apps.md), an Agent shows this by app.
- **Some short connections.** One that starts, ends, and leaves the table between two 60-second reads is not recorded. Feeding the Hub the router's INSPECT log fills in some of these.
- **IPv6 traffic.** It does not pass through NAT, so it is recorded only for PCs that run an Agent.
- **Devices on `172.16.` to `172.31.` addresses, in older versions.** Packaged versions up to Hub 1.12.2 leave them out of what they read from a Yamaha router. The version you get from GitHub with the steps above records them.

## What it sends out

To find a destination's name, organization, and country, the Hub **sends the destination's IP address to outside services**: DNS, the public registry of IP addresses (RDAP), and the location service ip-api.com. Requests to ip-api.com are not encrypted (HTTP). It does not send which device made the connection. [What the Hub sends out to look up destinations](configuration.md#what-the-hub-sends-out-to-look-up-destinations) has the details. To stop these lookups, start the Hub with the environment variable `EGRESSVIEW_OFFLINE_MODE=true`. Destination names, countries, organizations, threat list downloads, and cloud AI stop as well.

AI features are optional. Only if you use a cloud AI are traffic summaries and similar data sent to the service you chose.

## Read next

- [Yamaha RTX setup guide](setup-yamaha.md): SSH settings, and what to do when it does not connect
- [What triggers each sign, and what it misses](attack-mapping.md)
- [Choosing between the Hub, Mac, and Windows](https://www.egressview.com/products.html)
