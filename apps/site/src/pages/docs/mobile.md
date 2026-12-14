---
layout: ../../layouts/Docs.astro
title: Mobile app
description: Get Hexbot for iPhone on TestFlight, build it for Android, and connect to your daemons.
---

The Expo app in `apps/mobile` runs on iOS and Android. Its controls cover bots,
their chats, rooms, approvals, models, memory, scheduled jobs and paired
devices.
Bots run on your daemon's computer while your phone is asleep.

## Get Hexbot for iPhone

Hexbot for iPhone is open to everyone on TestFlight, Apple's app for beta
apps; you need no invite. On your iPhone or iPad, open
[the public TestFlight link](https://testflight.apple.com/join/byKAKWMW),
install TestFlight if asked, then install Hexbot and pair it with your daemon
as described in [Connect locally](#connect-locally). Every nightly reaches
TestFlight once Apple has reviewed it, and TestFlight installs it for you.

iOS 26 uses native Liquid Glass for floating controls. Older iOS uses system
blur. Android and Reduce Transparency use solid controls. The app follows
light and dark appearance and supports larger text.

One list holds every bot and room. Your initials open Settings, + makes a bot
or a room, and the grid button beside Search opens Bots & jobs. On iPhone Duo
open and on iPad, the list sits beside the chat, like Messages. On iPhone and
on iPhone Duo closed, a chat opens over the list with the system's back
button, and on the closed Duo its buttons sit in the rail by the clock. It
works in portrait and landscape.

## Build from source

There is no App Store or Play Store release yet, so Android is built from
source. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm mobile:ios
pnpm mobile:android
```

The iOS command needs Xcode and a simulator or signed device. Android needs
Android Studio, its SDK and a device or emulator. `apps/mobile/eas.json` also
provides development, internal preview and production build profiles.

## TestFlight builds

The iOS app is distributed through TestFlight. For nightly releases, after
checks pass, the GitHub Release action builds the exact release commit on a
macOS runner with `eas build --local` and uploads it through Expo with
`eas submit`. The upload then goes to the internal group, through automatic
distribution, and to the external group `Website0`, which holds the public
link, after Apple's Beta App Review. Stable releases currently skip iOS.
Ordinary pushes to `main` do not release iOS. GitHub needs the `EXPO_TOKEN`
repository secret.

From the repository root, `pnpm mobile:testflight` builds in Expo's cloud
instead, using one of the 15 iOS builds a month on Expo's free plan, and
waits for its result. If uploading fails after a successful build,
`pnpm mobile:testflight:upload --input build_id=YOUR_EAS_BUILD_ID` retries
the upload without rebuilding. Both workflows show their stages and logs in
Expo. Apple decides when a reviewed build reaches public testers. Maintainer
setup is in
`AGENTS.md`, Releases.

## Connect locally

Enable local connections on your daemon. Open Settings, Devices, Pair a device on an
existing client, or run `hexbot pair` on that computer. Enter its LAN or
Tailscale address and the one-time code on your phone. A `hexbot://pair` link
opens the installed app with the address filled in. Check the host shown above
Pair and tap to confirm. Allow the iPhone's local network permission.

Use the computer's reachable address rather than `localhost` on a physical
phone. Pairing works independently of Hex Connect.

## Use Hex Connect

Choose Sign in with Hex Connect, sign in in the system browser, then select
an online registered daemon. The app verifies its pinned identity when supplied
by Connect and exchanges a device-bound grant directly with that daemon.
Chat travels to the daemon rather than through Connect.

The app saves credentials and its proof key in native secure storage. Tap the
daemon's name above Bots to switch daemons, add one, or forget one. Revoking
the phone from Devices returns it to pairing.

## Control a daemon

Bots lists each bot with its role and description. Tap a bot to open your chat
with it; each bot has one, which keeps going. Long-press a chat in the list to
pin it, mark it as read, rename it, or open its settings. A chat or room with
messages you have not seen shows how many beside its last line. Pinned chats sit above
the list as large faces; the primary bot starts pinned. Chats and rooms open on
the newest messages. Scroll up to load earlier messages automatically. Chats you
opened before show at once, even right after the phone closed the app, and only
what is new comes from the daemon. The button at the top
right of a chat also opens its settings, where you pick its model and thinking
level from the providers you have connected, and turn on fast mode where the
model offers it. A new model applies from the chat's next message.

Rooms shows one room at a time, with a switcher when you have several. Daemon shows what your bots are doing now and
opens settings, models, plugins (connectors, MCP servers, skills and built-in tools), jobs, About you, usage, bot
activity, devices, network, Hex Connect and updates. Settings and
editors open as cards over the screen you came from. One person owns the daemon; paired devices access that person’s bots and rooms.

The message field and Send stay above the keyboard as you type.
Rooms take messages while bots work. A bot's chat takes one at a time, so Stop
replaces Send until its bot finishes. Removing a room's last bot deletes the
room, and the app asks first.

Job details show the last status, error and up to 12,000 characters of output
saved on the daemon. The + next to the message field attaches photos and
videos from your phone, a photo or video you take with the camera, or any
file. Each file uploads as soon as you pick it and shows how far it is; Send
waits until every file is up, and a tap on one previews it. Attachments can be
sent without text. The app asks the bot to review the files and keeps
attachment chips until the send succeeds. A
message carries only the files picked for it, and files picked for a chat you
leave without sending are removed from the daemon. Older
daemons show an update notice for unavailable attachment or job controls.

## On a weak connection

You can switch chats while the app reconnects. If a connection drops or
your phone sleeps briefly, the app picks up where it left off and retries
pending sends. It tries for 30 seconds. A new message sent during that time
gets a fresh 30 seconds. If the app cannot confirm a send, retry the
unchanged message to keep its ID. An up-to-date daemon uses that ID to
prevent duplicates in chats and rooms. If you started typing a second
message while the first was sending, that draft stays in the message field.
Retry the first message or close the notice and confirm you want to discard
it before sending the next one. Keep the app running until it confirms the send.

The words in a reply appear while its pictures load. You can reopen photos
you send from another paired app. If a picture or a [visual](/docs/visuals)
fails to load, the app tries again and then offers a reload button.

## Notifications

When a bot's [heartbeat](/docs/bots-and-sections#heartbeat) writes to you, a
bot finishes a reply nobody has seen within a few seconds on any device, or a
bot has waited 30 seconds for your approval or answer, the phone gets a
notification, if you allowed notifications, the bot's Notify me is on and the
daemon is on Hex Connect. The app's icon shows how many messages are unread.
While the app is open, a reply or heartbeat message in another chat, or a bot
speaking in a room, shows at once with the bot's name and its words, which
never leave the phone. A reply counts as read only once you look at it: a
computer whose Hexbot window sits behind another app does not count. Settings,
Notifications shows whether this phone takes them, sends a test, and has each
bot's Notify me; while they are off, a banner over the chat list offers to
turn them on. The notification from the daemon only says one of your
bots has a message;
the message stays on your daemon until you open it. Tap it to open that bot's
chat, on the right daemon if you have several.

If Hex Connect cannot accept a notification for an unread reply, a heartbeat
or a scheduled job's message, the daemon retries for up to six hours, even
after a restart. Reading the reply on any client stops its retries. A chat
behind a settings page or on a disconnected phone stays unread.

Each bot's checklist is under
Heartbeat in its profile. The app does not
provide computer power controls. For development checks and native simulator flows,
see `AGENTS.md`, Verify, in the repository.
