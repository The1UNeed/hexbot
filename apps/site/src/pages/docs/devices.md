---
layout: ../../layouts/Docs.astro
title: Calendars, your Mac and your phone
description: Connect any CalDAV calendar, share Calendar, Reminders, Contacts, Notes, Mail and Messages on a Mac, and share your phone's calendar, location and Apple Health data.
---

Beyond [Google and Microsoft](/docs/google-and-microsoft/), bots can reach any calendar that speaks CalDAV, the apps on your Mac, and your phone. Each is a plugin you turn on for the bots you choose in **Settings**, **Plugins**. Find Mac and phone plugins in **Discover** under **On your devices**. When you share a service it appears in **My plugins** under **Device services**.

These plugins work in a bot's own chat and its scheduled jobs, never in rooms or in threads between bots.

## Choose a device for each bot

In **Settings**, open **Devices**. Map shows the daemon, the bots’ computer and paired devices. List shows what each one shares.

Desktop apps, including Client, show the computer’s hostname even when sharing is off. If you rename the computer, reconnect to refresh its name. A custom label stays in place with the hostname alongside it. Phones use the device name the operating system provides.

Choose a device and open **Sharing**. For example, share Notes on your MacBook, then turn on Owl under **Apple Notes**. Owl can now use Notes on the MacBook from a chat on your phone. You can leave terminal and screen sharing off, and keep Notes on your Mac mini private.

Hexbot remembers each sign-in by its installation key and address. You can keep a LAN pairing and a Hex Connect sign-in on the same phone and revoke either one separately. Look under **Other sign-ins** for offline browsers and older sign-ins from the same installation or with the same default name. Live devices and devices with sharing or access configured stay in the main view. Search includes both groups. Choose a sign-in and open **Connection** to review it or revoke access.

You can also choose devices from the plugin or the bot's settings. When a device goes offline or stops sharing, its saved grants are paused. You can still remove them. Revoke the device under **Connection** to disconnect it and remove its grants.

When more than one device shares a service, open it under **Sharing** and turn on **Prefer this device**. For example, prefer your iPhone for Location. Bots with access use it first when available. Naming another device in chat takes priority. A preference alone gives no bot access.

Older grants marked **All sharing devices** include future devices. Turning one source off for that bot keeps access on other devices that share the service, including those currently offline. Newly paired devices need a separate grant. Hexbot asks you to confirm this change.

## Choose a connection

Open **Connection** to see the current route and its latency. A paired app can compare the daemon’s LAN, Tailscale and Hex Connect addresses. It checks the daemon’s signature at each address and chooses a fast verified route when connecting or reconnecting. Standby routes are alternatives for that pairing. An open chat stays on its current connection.

If you paired over HTTPS, **Allow direct LAN from Hex Connect** is off by default. Turn it on only on networks you trust. A direct LAN route may carry chat and device data without encryption. This setting applies on the next connection. The app checks the current permission with the daemon before sending credentials over a direct route. Browser sessions using a sign-in cookie stay on their original address.

## Pause sharing or change one bot

Open **Bot access** on a device and search for a bot. **Custom** uses the individual choices under **Sharing**. **Full Access** includes everything this device shares now and later, including folders shared with other bots. **No access** suspends this bot’s permissions. Return to **Custom** to restore your earlier choices.

Turn off **Allow bots to use this device** to pause all bots at once. You can revoke individual permissions while sharing is paused or the device is offline. Turning sharing back on restores the remaining permissions. You can also stop sharing a particular app at its source. Operating system permissions and your approval mode still apply.

**Activity** shows recent requests, the bot, time and outcome since the daemon started. Search by bot, service, time or outcome. Choose **Stop** while a paired device request is running to cancel the request. Work already done on the device can’t be undone.

## Ask from chat

Choose **+**, then **Choose a device** to add an online device’s name and ID to your draft. This tells the bot which device to use for that message without changing permissions. For example, ask for nearby restaurants and let the bot get your location from your iPhone while you chat on your laptop.

You can search for an offline device, but you can’t select it until it reconnects. Open Hexbot on that device and keep the picker open. The list updates automatically.

If the paired computer is sharing its screen, a bot with **Computer Use** can ask for access in your private chat. **Allow once** shares one screenshot or list of open windows. **Always allow** lets that bot see and control the screen until you turn it off under **Devices → Sharing → Computer Use**. The usual app approvals still apply. Neither choice changes terminal access. **Deny** stops the request.

When a bot needs to read a shared service it lacks, it can ask in your private chat, even in Bypass. Review the operation and its scope, including the time range for Calendar and Health. A phone sharing Calendar supplies its time zone so the default week starts at midnight there. **Allow once** approves that read. **Always allow** saves access to that service on the named device. **Deny** refuses the request. If you ask it to wait for an offline service, it checks again after 10, 20, 30, 40 and 50 seconds and can resume sooner when the device reconnects. It never resends an operation that has already gone out.

### Share a result with another bot

If Owl needs information from your phone to help Fox, Owl can ask in your private chat. Check the sender, recipient, service, device and scope. **Allow once** shares this result in the conversation between the bots. When Owl already has access, **Always allow** lets Owl share future reads of this service on this device with Fox. Fox cannot start a read through that permission. Remove it under **Devices**, the source device, **Bot access**, **Sharing between bots**. Revoking access does not erase results already shared.

Heartbeat and private Dreaming can read data you have already allowed for that bot. Scheduled jobs keep their own tool restrictions. A one-time approval stays with that request.

## Files and folders

**Attach files** on desktop and **Files** on mobile send copies. To work with originals, open **+**, **Share a folder** in a bot’s chat. Browse the Mac or Linux computer running Hexbot from any connected app. Check the path and bot, then share. The permission takes effect immediately, even if you discard the draft.

For a paired desktop, open the chat in the Hexbot app on that computer. Choose **+**, **Share a folder**, then **Choose a folder on this computer**. The native picker makes the folder available to this pairing. Use **Share with** to grant access to the selected bot. Once offered, the folder is also available under **Share a folder** from a phone or another connected app. Leave the desktop app open. You can share a folder with Terminal and Computer Use off.

Revoke a bot’s grant in its settings or in **Devices** on any client. To withdraw the folder from everyone, open **Devices** on the source computer and choose **Stop sharing** beside it. The tray’s Stop action also removes folder offers.

The bot can list nested folders and read and write text files up to 256 KiB, including files added later. Links cannot lead it outside the selected folder. Auto and Manual still protect credentials and Git metadata. In those modes, folders shared by a Windows app are read-only. On the computer running Hexbot, a bot can also ask for one file by its full path. Allow once reads it once. Always allow grants read and write access to that file alone. Full Access includes these shares. To remove a direct grant, open **Devices** on the daemon computer or **Tools** in the bot’s settings and choose **Revoke**. Remove the last grant to stop sharing it entirely.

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

- **The Mac Hexbot runs on**: open **Settings**, **Devices**, select the Mac and turn apps on under **Mac apps** from any app, your phone included.
- **Another Mac of yours**: open Hexbot there, open **Settings**, **Devices**, choose that Mac and turn apps on under **Mac apps**. That Mac asks before it shares each one, and shares only while Hexbot is open there.

macOS asks for permission the first time a bot uses an app. Messages also needs **Full Disk Access** for the app that reads it. If the daemon runs as a login service on this Mac, the guide offers the daemon executable instead. For permissions with a list in System Settings, drag the app from Hexbot's floating guide into the list and turn on its switch. Reopen the app if macOS asks.

**Mail and Messages never send by themselves.** A draft appears in the bot's chat as a card: change it, then choose **Send**. A message goes to the conversation the bot chose, which the card shows and can't change.

## Apple Health

On an iPhone or iPad, open **Settings → Devices**, choose this device and tap **Apple Health**. Turn on **Share Apple Health**. A new pairing starts with no categories selected.

Turn on a category and review the iOS prompt. Under **Share with**, choose which bots can read it. For example, you can share steps with one bot and sleep with another. Heart rate, workouts, active energy, walking and running distance, weight and **Today’s summary** each have their own switch. Bots with Full Access on this device can read every category you turn on.

Turn off **Share Apple Health** to pause all categories for this pairing. Your choices are saved. You can still remove bots under **Saved access** while sharing is off.

Reads happen on demand while Hexbot is open. The bot can request up to 31 days and receives at most 500 recent samples per read. The data goes to the daemon and the bot’s model provider. An empty result can also mean iOS withheld the data. Hexbot cannot write to Health. You can change iOS permissions in Health.

## Your phone

Calendar, location and Health switches belong to a single pairing. If you previously shared your calendar or location using a global switch, turn them on again for the desired pairing. Open **Settings**, **Devices** in the app and choose this phone. Under **This phone** turn on **Share its calendar with bots** or **Share where it is with bots**. The phone asks first. Then turn on **Phone calendar** or **Location** for a bot in **Settings**, **Plugins**.

- **Phone calendar** reaches the calendars the phone syncs, such as iCloud, Google and Exchange. Change the time of a repeating event in the phone's calendar app.
- **Location** supplies the phone's position and nearby place on request. Hexbot does no background tracking.
- **Today’s summary** in Apple Health on iPhone lets a bot read today's steps, active energy and average heart rate in your chat with it. This includes Apple Watch readings synced to Health. Choose which readings to allow in Health. If a reading is missing or private, Hexbot leaves it out.

Keep Hexbot open in the foreground for a request. Shared information goes to your daemon and the bot's model provider and can appear in chat history. Turn off a switch under **This phone** to stop sharing from this phone, or turn off a bot's plugin to take its access away across devices. Each pairing starts with sharing off. If you shared location or calendar before pairing-specific settings were introduced, turn it on again for the daemon you choose.
