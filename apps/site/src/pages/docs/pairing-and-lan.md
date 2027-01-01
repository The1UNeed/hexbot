---
layout: ../../layouts/Docs.astro
title: Pairing and LAN
description: Pair a phone or desktop app with a daemon on your local network.
---

A fresh daemon listens only on its own computer. Turn on "Allow other devices" before pairing over your local network.

## On the daemon computer

Open Settings, Devices, Pair a device and enable **Allow other devices**. On a [Headless](/docs/install/#headless) daemon, run `hexbot lan on`.

Create a pairing code there, or use the CLI.

```sh
hexbot lan on
hexbot pair
```

**Pair a device** shows the daemon's local addresses, a short code, and a QR or pairing link. The CLI prints a reachable address and terminal QR code. The code expires after ten minutes and works once. Creating a code does not enable LAN access. Choose the LAN address when a VPN or Tailscale address also appears.

Enabling LAN access makes the daemon listen on all network interfaces. Your router still decides whether devices can reach one another. Guest Wi-Fi networks often block local device traffic.

Direct LAN HTTP does not encrypt sign-ins or conversations. A browser's session
cookie can be reused by someone who intercepts it. Use a trusted LAN,
[Tailscale](/docs/tailscale/), or HTTPS, including [Hex Connect](/docs/connect/),
when the network is not trusted. Device proof keys reduce token replay but do
not encrypt the connection.

Turning LAN access on or off moves the daemon to its new address without restarting it. Open apps and browsers reconnect, and running bot turns continue.

A [Headless](/docs/install/#headless) daemon has no app on its computer. The installer turns LAN access on; run `hexbot pair` over SSH. `hexbot status` lists the addresses other devices can use.

## Check a connection

In **Settings**, open **Devices**. Choose a device and open **Connection** to see its active connections and the last time Hexbot saw it. **Revoke** disconnects a paired device and removes its saved grants. Pair it again before using it.

## On the other computer

Open the pairing link in a browser, then choose "Open in Hexbot." You can also open Hexbot, choose "Connect to a daemon," and enter the host, port, and code by hand.

The app exchanges the one-time code for a device token. It stores that token locally and presents it on later connections. The pairing code itself is not reused.

Chat links in the app open in your default browser.

## On iPhone

Hexbot for iPhone is open to everyone on TestFlight. Install it from [the public link](https://testflight.apple.com/join/byKAKWMW), tap **Scan QR code**, check the address and tap **Pair**. Choose **Continue locally** or set up [Hex Connect](/docs/mobile/#use-hex-connect). The iPhone app is a client: your bots keep running on the daemon computer. See [Mobile app](/docs/mobile/#connect-locally).

## On Android

Hexbot for Android is an APK on the [download page](/download/). Install it, then pair it the same way as an iPhone. See [Mobile app](/docs/mobile/#get-hexbot-for-android).

## Revoke a device

The daemon owner can view paired devices in settings and revoke any device. Revocation invalidates its token, closes its connection, and returns the app to the connect screen. Pair that device again if you want to restore access.

## What this device keeps

The app and browser keep the roster and a bounded recent history on this device
to shorten the wait when opening a conversation. They show it only after a new
connection signs in and verifies the daemon. A fresh offline launch waits for
that check. It keeps up to 50 chat histories and logs for the 20 most recently
active rooms, each capped at 500 rows and 512 KiB. Other room logs and older
messages remain on the daemon and load when you open the conversation.

When this device learns that its access was revoked, it clears the kept roster,
user details, room logs, and chat history. Pair it again to restore access.

## Troubleshooting

- Confirm both computers are on the same network.
- Use the numeric LAN address if a `.local` hostname does not resolve.
- Check the daemon port and local firewall.
- Generate a new code if ten minutes have passed.
- Do not forward the daemon port on your router. Use [Tailscale](/docs/tailscale/) for remote access.

## Browser on the daemon computer

A daemon started by hand in a terminal (`hexbot serve`) prints a one-time
sign-in link when it starts. Open it in a browser on the same computer: it
works once, expires after ten minutes, and keeps that browser signed in. Open
the link from the terminal or paste it into the address bar; a link followed
from another website shows the sign-in page instead, where you can enter its
code. A browser that is already signed in stays on its session. For
another browser, run `hexbot pair` and enter the code on the sign-in page, or
use the Hexbot app, which signs in on its own. A daemon run by the app, as a
service, or with its output in a log prints no link; use a pairing code there.

If you serve the browser through an HTTPS reverse proxy, set
`dashboard.public_url` to that public address and preserve its Host header.
Browser session cookies then require HTTPS, including when the proxy runs on
another LAN host.
