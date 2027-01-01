---
layout: ../../layouts/Docs.astro
title: Hex Connect
description: Reach a self-hosted Hexbot daemon from anywhere, in the app or a browser, without opening a router port.
---

Hex Connect is the optional service at [connect.hexbot.app](https://connect.hexbot.app) for reaching your daemon outside its local network. It gives the daemon a Cloudflare Tunnel and a hostname of 16 random characters, and it signs you in so your devices can prove they are yours. Chat traffic goes from your device to your daemon through the tunnel and never through Connect's servers. Cloudflare decrypts it at its edge to route it, so for traffic Cloudflare cannot see, use LAN pairing or Tailscale. LAN pairing and [Tailscale](/docs/tailscale/) work without it. Connect is free during the beta.

## Create an account

Go to [connect.hexbot.app](https://connect.hexbot.app) and create an account with an email address, a passkey, or a Google or GitHub account. One account owns any number of daemons and signs in from any number of devices.

## Register a daemon

On the machine that runs your bots, run:

```sh
hexbot connect
```

It prints an address and an eight-character code. Open the address, sign in, and approve the code. A code approves one daemon; approving it a second time says it is already approved. If approving stalls, try again after two minutes or run `hexbot connect` again for a new code. Revoking the daemon while it is still registering wins: the daemon gets no credentials. The daemon stores its Connect credentials in `~/.hexbot/connect.json`, and starts its tunnel whenever `hexbot serve` runs. Give the daemon a different name with `hexbot connect --name "Studio Mac"`. On a [Headless](/docs/install/#headless) daemon, run it over SSH; Connect does not need "Allow other devices".

The daemon downloads a pinned, checksum-verified `cloudflared` binary for its tunnel.

Your daemons page checks each daemon's address when you open it: a daemon is online when its address answers, and offline otherwise.

If the tunnel disappears on Cloudflare's side, the daemon proves its tunnel credentials to Connect, repairs it, and keeps the same address. Tunnels registered before credential proofs were introduced, or before the service signing key was rotated, need `hexbot connect` again if repair fails. A daemon registered before owner pinning ignores its old registration and asks you to run `hexbot connect` again.

You can also register from the app: open Settings, choose Connect, and press **Sign in and register**. The app shows the same code and starts the tunnel as soon as you approve it.

`hexbot connect status` shows the registration and tunnel. `hexbot connect disconnect` stops the tunnel, removes the local credentials, and asks Connect to revoke the registration. If Connect cannot be reached, the daemon forgets the registration anyway and it stays on your daemons page. You can revoke a daemon there too, at connect.hexbot.app; revocation blocks new sign-ins and deletes its tunnel, and the daemon keeps working on its own network. If cleanup fails, the page shows "Removing…" with a **Retry** action until the tunnel is removed. Hexbot on the current version notices within about ten minutes of its tunnel being deleted (after a **Retry** if cleanup failed) and forgets its registration; older versions stop working but keep the setting until you run `hexbot connect disconnect` on them.

## Set up from a paired phone

After [scanning a pairing code](/docs/mobile/#connect-locally), choose **Set up Hex Connect**.
You can also start from **Settings → Hex Connect**. Approve the matching code
in your browser and return to Hexbot. If the daemon is already registered,
choose **Use Hex Connect**. The app verifies the tunnel and
remembers it for this pairing. You can turn remote access off on the phone
without disconnecting the daemon for everyone else.

## Open a daemon in a browser

On your daemons page, press **Open in browser** next to an online daemon. Connect sends the browser to the daemon, which asks Connect to confirm who you are, and you land in your bots and rooms. Nothing to install: this works on a phone, a tablet, or someone else's computer.

Hex Connect reuses your current browser session when you are already signed in. The browser appears in that daemon's Settings under Devices with a name like "Safari on iPhone", and you can revoke it there like any paired device. Going straight to the daemon's address shows a sign-in page with the same **Sign in with Hex Connect** button.

Starting browser sign-in from a LAN, Tailscale, or localhost address first redirects to the daemon's tunnel hostname. Sign-in finishes on that hostname.

## Sign in from the app

On a computer without a daemon, or in the client-only package, open Hexbot, choose **Sign in with Hex Connect**, and finish signing in in your system browser. Check that the code on the page matches the one Hexbot shows, choose **Authorize**, then return to Hexbot, which lists your daemons; pick one and you are connected over TLS. The app appears under **Apps signed in with your account** on connect.hexbot.app, where you can sign it out.

Behind the scenes the app receives a short-lived, single-use login grant and exchanges it directly with the daemon for a normal revocable device token. The daemon owner can revoke that device as with a LAN-paired device.

New apps can bind a device token to a key kept in the app profile, so copying
the token alone does not grant access. This requires an updated daemon and
working browser key storage. Older apps, older daemons, and browser cookie
sessions keep their existing sign-in behavior. Cloudflare can still read the
traffic; key binding does not add end-to-end encryption.
Current daemons keep an Ed25519 identity key, and Connect stores its public
key. When that key is known, Connect checks a signed response before showing
the daemon as online, and the app checks it before sending a login grant.
This detects misrouting and impostors that cannot reach your daemon. Cloudflare
terminates TLS, so Cloudflare or whoever controls the Connect Cloudflare account
or API token can relay a real daemon's signature. The check cannot detect that
active relay. Apps proceed without verification when no key is known or the
browser does not support Ed25519. With a known key, a missing or invalid proof
stops sign-in, including when the endpoint returns 404.

The daemon keeps its identity key in `connect-identity.key`, separately from
`connect.json`, so an older daemon rewriting its tunnel settings cannot erase
it. If Settings reports a different key in Hex Connect, disconnect and register
again. A key error leaves the daemon and tunnel running, but sign-in checks
remain blocked until the key is recovered. The app then says "<name> is running
but could not prove it is your daemon." Settings refreshes while the Connect
panel is open and shows tunnel and identity problems separately. Enrollment
is attempted once per daemon start, best effort.

## What Connect holds

Connect stores your sign-in identity (through Clerk), the names, hostnames, and public identity keys of your daemons, hashed service tokens, the device names of apps and browsers that signed in, and recent check-in times. It uses these records to list your daemons, issue login grants, and manage tunnels. The [privacy policy](/privacy/#connect) lists every record and how long it is kept.

Connect never receives your conversations, bot memory, provider keys, files, tool results, or long-lived device tokens. It is not in the path your chat takes. The [security policy](/security/) explains the design.

## Self-host Connect

The Connect service is Apache-2.0 software in `apps/connect`. Running your own instance requires a Clerk application, a Postgres database such as Neon, a Cloudflare account with a tunnel zone of its own, a Cloudflare API token scoped to tunnels and that zone's DNS, a service signing key, and a Vercel deployment or compatible Next.js host. PostHog is optional.

Point a daemon at your instance with the `HEXBOT_CONNECT_URL` environment variable before running `hexbot connect` and `hexbot serve`. Point the app at it by setting `hexbot.connect.url` in the web bundle's local storage, or `VITE_HEXBOT_CONNECT_URL` when building the bundle. Self-hosting the daemon alone does not require any of these services.

To deploy it, create a Neon Postgres database, a Clerk application, and a Cloudflare zone of its own (never the zone your daemons' users browse), then set these variables from `apps/connect/.env.example`:

| Variable | Source |
| --- | --- |
| `CONNECT_BASE_URL` | your instance's address |
| `CONNECT_DOMAIN` | the tunnel zone, a registrable domain of its own |
| `DATABASE_URL` | Postgres connection string |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` | Clerk production instance |
| `CF_API_TOKEN` | Cloudflare token with Tunnel: Edit and DNS: Edit on the tunnel zone only |
| `CF_ACCOUNT_ID`, `CF_ZONE_ID` | the tunnel zone |
| `CONNECT_SIGNING_KEY_JWK` | one line from `node scripts/make-signing-key.mjs` in `apps/connect` |

Run `pnpm --filter ./apps/connect run migrate` against the database before the first deploy and after schema changes, then confirm `/api/health` returns `ready: true`. Never set `DEV_USER_ID` in production. Locally, `pnpm connect:dev` runs with an in-memory store, fake tunnels and a development sign-in.
