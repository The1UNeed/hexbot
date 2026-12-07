---
layout: ../../layouts/Docs.astro
title: Calendars, your Mac and your phone
description: Connect any CalDAV calendar, share Calendar, Reminders, Contacts, Notes, Mail and Messages on a Mac, and share your phone's calendar and location.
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

- **The Mac Hexbot runs on**: open **Settings**, **Computers**, then turn apps on under **Mac apps** from any app, your phone included.
- **Another Mac of yours**: open Hexbot there, turn on **Let bots work here** in **Settings**, **Computers**, then turn apps on under **Mac apps**. That Mac asks before it shares each one, and shares only while Hexbot is open there.

macOS asks once for each app the first time a bot uses it. Messages needs **Full Disk Access** for Hexbot in **System Settings**, **Privacy & Security**, because macOS keeps your messages in a protected database.

**Mail and Messages never send by themselves.** A draft appears in the bot's chat as a card: change it, then choose **Send**. A message goes to the conversation the bot chose, which the card shows and can't change.

## Your phone

The mobile app can share your phone's calendar and where it is. Open **Settings** in the app, then under **This phone** turn on **Share its calendar with bots** or **Share where it is with bots**. The phone asks first. Then turn on **Phone calendar** or **Location** for a bot in **Settings**, **Plugins**.

- **Phone calendar** reaches every calendar the phone syncs, such as iCloud, Google or Exchange, in the phone's own time zone. As with CalDAV, a repeating event's time changes only in the phone's calendar app.
- **Location** gives the phone's position and the place around it, read when a bot asks and never kept. Hexbot never tracks your phone in the background.

A phone is reachable only while Hexbot is open on it. When it isn't, a bot says so.
