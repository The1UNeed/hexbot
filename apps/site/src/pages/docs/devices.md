---
layout: ../../layouts/Docs.astro
title: Calendars, your Mac and your phone
description: Connect any CalDAV calendar, share Calendar, Reminders, Contacts, Notes, Mail and Messages on a Mac, and share your phone's calendar, location and Apple Health summary.
---

Beyond [Google and Microsoft](/docs/google-and-microsoft/), bots can reach any calendar that speaks CalDAV, the apps on your Mac, and your phone. Each is a plugin you turn on for the bots you choose in **Settings**, **Plugins**. The Mac and phone plugins are on the **On your devices** shelf, and each device also decides for itself what it shares.

These plugins work in a bot's own chat and its scheduled jobs, never in rooms or in threads between bots.

## CalDAV calendar

**CalDAV calendar** connects iCloud Calendar, Fastmail, Yahoo Calendar, Nextcloud, or any CalDAV server of your own, through the same calendar tool as Google Calendar and Outlook Calendar. Open **Settings**, **Plugins**, choose **CalDAV calendar**, and enter:

- **User name**: usually your email address, such as `ana@icloud.com`.
- **App password**: most services want a password made for Hexbot in their security settings. iCloud requires one.

Hexbot knows the servers of iCloud, Fastmail and Yahoo. For any other, open **Show advanced** and enter the **CalDAV server (optional)**, such as `https://cloud.example.com/remote.php/dav`. Every request uses HTTPS, except to a server on the daemon's own computer.

A bot sees what's on every calendar, and adds, changes and deletes events, as your approval mode allows. Times are each calendar's own local time. A new title, place or notes on a repeating event changes every occurrence, and its time changes only in your calendar app, so moving one date never moves the rest.

## Mac apps

When Hexbot runs on a Mac, or the app is open on one of your Macs, that Mac can share its apps with bots:

| App | What a bot can do |
| --- | --- |
| **Calendar** | See and change events in every calendar the Mac shows. A repeating event's time changes only in Calendar. |
| **Reminders** | See, add, complete and delete reminders. |
| **Contacts** | Look people up. Bots only read. |
| **Notes** | Find, read and write notes. Locked notes stay closed. |
| **Mail** | Search and read the inbox, and draft email. |
| **Messages** | Read conversations and draft messages. |
| **Location** | Find where the Mac is, when a bot asks. |

A bot needs both: the plugin turned on for it (**Apple Calendar**, **Reminders**, **Contacts**, **Apple Notes**, **Apple Mail**, **Messages** or **Location**), and a Mac that shares the app.

- **The Mac running the daemon** can share apps from **Settings → Environments → Mac apps** on any client.
- **A paired Mac** can share apps while Hexbot is open there. On that Mac, turn on **Share terminal** in **Settings → Environments**, then choose the apps under **Mac apps**. The Mac asks before it shares each one.

macOS asks for permission the first time a bot uses an app. Messages also needs **Full Disk Access** for the app that reads it. If the daemon runs as a login service on this Mac, the guide offers the daemon executable instead. For permissions with a list in System Settings, drag the app from Hexbot's floating guide into the list and turn on its switch. Reopen the app if macOS asks.

**Mail and Messages never send by themselves.** A draft appears in the bot's chat as a card: change it, then choose **Send**. A message goes to the conversation the bot chose, which the card shows and can't change.

## Your phone

Open **Settings → Environments → This phone**. Turn on what to share, answer the phone's permission request, then choose the bots beneath each item. These bot switches also appear in **Settings → Plugins**. Each applies to every device sharing that kind of information with this daemon.

- **Phone calendar** reaches the calendars the phone syncs, such as iCloud, Google and Exchange. Change the time of a repeating event in the phone's calendar app.
- **Location** supplies the phone's position and nearby place on request. Hexbot does no background tracking.
- **Apple Health** on iPhone lets a bot read today's steps, active energy and average heart rate in your chat with it. This includes Apple Watch readings synced to Health. Choose which readings to allow in Health. If a reading is missing or private, Hexbot leaves it out.

Keep Hexbot open in the foreground for a request. Shared information goes to your daemon and the bot's model provider and can appear in chat history. Turn off a switch under **This phone** to stop sharing from this phone, or turn off a bot's plugin to take its access away across devices. Each pairing starts with sharing off. If you shared location or calendar before pairing-specific settings were introduced, turn it on again for the daemon you choose.
