---
layout: ../../layouts/Docs.astro
title: Mobile app
description: Get Hexbot for iPhone on TestFlight or for Android as an APK, and connect to your daemons.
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

On iOS 26, messages and list rows blur gradually as they scroll behind the
Liquid Glass controls. Older iOS uses system blur. Android and Reduce
Transparency use solid controls with a soft fade underneath. The app follows
light and dark appearance and supports larger text.

One list holds every bot and room. On a phone, the list fills the screen.
Tap a chat or room to open it full screen, then tap Back to return to the
list. Your initials open Settings, + makes a bot or a room, and Search stays
above the keyboard as you type. It searches every chat and room, not only their
names. On an open iPhone Duo or an iPad, the list sits beside the chat when
there’s room.

## Get Hexbot for Android

1. On your phone, open the [download page](/download/) and download the APK.
2. Open the file. If Android asks, allow your browser to install apps.
3. Open Hexbot and pair it with your daemon as described in
   [Connect locally](#connect-locally).

The APK is a nightly build and does not update itself. To update, install a
newer APK over the one you have; your pairings and settings stay. There is no
Play Store release yet.

A copy you built from source is signed with a different key. Uninstall it
before installing the APK, then pair again.

## Build from source

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm mobile:ios
pnpm mobile:android
```

The iOS command needs Xcode and a simulator or signed device. Android needs
Android Studio, its SDK and a device or emulator. `apps/mobile/eas.json` also
provides development, internal preview, production and APK build profiles.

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

## Android builds

After checks pass, the nightly GitHub Release action builds the APK on a Linux
runner with `eas build --local`, checks its signing certificate and publishes
it with the desktop packages. Expo keeps the signing key. Stable releases
currently skip Android. A build from source has no notifications while the app
is closed unless `apps/mobile/google-services.json` is present.

## Connect locally

1. Join the same trusted network as the computer running your bots.
2. On HexbotOS, use the setup QR code. In Hexbot, open **Settings → Devices →
   Pair a device**, allow other devices and create a code. On a Headless
   computer you can run `hexbot pair`.
3. On your phone, tap **Scan QR code** and allow camera access. Check the
   address and tap **Pair**. Allow local network access if asked.
4. Choose **Continue locally** to start using your bots without a Hex Connect
   account. You can set up remote access later.

Each code works once and expires after ten minutes. If you can't use the
camera, choose **Address and code** or **Pairing link**. Use the computer's
LAN or Tailscale address. A phone can't reach that computer at `localhost`.

## Use Hex Connect

After pairing, tap **Set up Hex Connect** or open **Settings → Hex Connect**.
In the browser, sign in, check that the codes match, approve the daemon and
return to Hexbot. If the daemon is already registered, choose **Use Hex Connect**.
Stay on the local network until the app verifies remote access.

The phone keeps one entry for the daemon. It can reconnect through the verified
tunnel when you're away, even after closing the app. In **Settings → Hex Connect**,
**Use local network only** removes the remote route from this phone.
**Disconnect Hex Connect** turns off the daemon's tunnel for every device.
Revoking the paired phone in Devices ends its access over both routes.

You can also choose **Hex Connect** on the connection screen, sign in through
the system browser and select an online registered daemon. This creates a separate
sign-in that you can revoke independently. The app verifies the daemon's pinned
identity when supplied by Connect and exchanges a device-bound grant with it.

The app saves credentials and its proof key in native secure storage. Tap the
daemon's name above Bots to switch daemons, add one, or forget one. Revoking
the phone from Devices returns it to pairing.

## Control a daemon

Bots lists each bot with its role and description. Tap a bot to open your chat
with it; each bot has one, which keeps going. Long-press a chat in the list to
pin it, mark it as read, rename it, duplicate its bot, or open its settings. A
chat or room with messages you have not seen shows how many beside its last
line. Pinned chats sit above the list as large faces; the primary bot starts
pinned. Chats and rooms open on the newest messages. Scroll up to load earlier
messages automatically. Chats you opened before show at once, even right after
the phone closed the app, and only what is new comes from the daemon. The
button at the top right of a chat also opens its settings, where you pick its
model and thinking level from the providers you have connected, and turn on
fast mode where the model offers it. A new model applies from the chat's next
message.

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

While Hexbot is open, you get an alert as soon as a bot writes to you in
another chat or room, has a question, needs approval or stops with an error.
The alert shows the bot’s name and its message. Tap it to open the right
conversation, even if you use several daemons.

In **Settings → Notifications**, allow notifications, send a test and
[choose a sound for each event](/docs/bots-and-sections#choose-your-sounds).
Your choices apply to every daemon paired with this phone. If a daemon is
offline when you save, the phone retries when it can reach that daemon.
Turning off **Notify me** for a bot silences that bot on all your devices.

With Hex Connect, your phone can also alert you while the app is closed.
A new message gets four seconds for you to read it on any device.
Questions and approvals get 30 seconds for you to answer.
These alerts keep the bot’s name and message private. The app icon shows
your unread count.

If Hex Connect cannot deliver an alert for a chat or room message, the
daemon retries for up to six hours, even after a restart. It skips phones
that already received the alert. Reading a reply on any device stops its
retries. For a room question, answering it stops the retries. A chat behind
a settings page or on a disconnected phone stays unread.

Each bot's checklist is under
Heartbeat in its profile. The app does not
provide computer power controls. For development checks and native simulator flows,
see `AGENTS.md`, Verify, in the repository.
