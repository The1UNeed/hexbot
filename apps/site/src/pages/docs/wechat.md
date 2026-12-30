---
layout: ../../layouts/Docs.astro
title: WeChat
description: Scan a QR code to talk to one of your bots in WeChat, in the same chat as in Hexbot.
---

You can talk to a bot in WeChat. Hexbot uses WeChat's own bot feature, so there is nothing to register: choose a bot, scan a QR code with WeChat, and the bot shows up there as a chat.

It is the same conversation as the bot's [chat](/docs/bots-and-sections/) in Hexbot. What you write in WeChat shows in Hexbot, and the bot has the memory, tools and connectors it has here.

## Connect a bot

1. Open **Settings**, **Plugins**, choose **WeChat** under Social, and turn it on for the bot. Its **WeChat** settings open.
2. Choose **Show QR code**.
3. In WeChat on your phone, tap **+**, then **Scan**, and point it at the code. Confirm on the phone. If WeChat shows some digits, type them in Hexbot.
4. Write to the bot in WeChat. A bot can't start a conversation there, so the first message is yours.

If WeChat is on the phone you use Hexbot on, choose **Copy link**, open the link on another screen, and scan the code there.

**Scan the code with your own WeChat.** Whoever scans it talks to the bot as you, with everything the bot can do for you. Only that person can write to it, and only one to one: the bot reads no groups and no other chats of yours.

A WeChat account's bot belongs to one of your bots at a time. If WeChat says yours is already connected, disconnect the other bot first.

WeChat has to offer its bot feature to your account. If scanning does nothing, update WeChat.

## What works in WeChat

- **Text, photos, files and videos** you send reach the bot. A **voice message** reaches it as the words WeChat heard.
- **Replies** come back to WeChat as text. A file or [visual](/docs/visuals/) the bot makes stays in Hexbot, and the reply says so.
- When the bot asks you a **question**, answer it in WeChat. If it has choices, send the number or your own words.
- **[Approvals](/docs/approvals/)** are only given in Hexbot. WeChat tells you when one is waiting.
- What you write to the bot in Hexbot is answered in Hexbot, not in WeChat. Scheduled jobs and the heartbeat don't write to WeChat either.

A reply that can't be sent, because WeChat is unreachable or you last wrote too long ago, waits up to a day and goes out after your next message.

## Where messages go

Messages travel through Tencent's servers, as everything in WeChat does. The daemon fetches them itself, so a daemon at home or a Headless install works without opening a port. The sign-in WeChat gives the bot is saved on the daemon, where bots' tools can't read it, except in [Bypass](/docs/approvals/).

## Disconnect

In the bot's settings, **WeChat**, choose **Disconnect**, or turn WeChat off for the bot in **Plugins**. The sign-in is deleted and the bot stops answering in WeChat. What you said stays in your chat. Deleting the bot also disconnects it.

If WeChat signs the bot out, its WeChat settings say so. Show a new code and scan it again.
