---
layout: ../../layouts/Docs.astro
title: Rooms
description: Put your bots in one conversation and control who responds.
---

A room is a group chat with you and your bots. Each bot keeps its own persona, model, skills, tools, and private memory while it works in the room. You can read a reply as the bot writes it. When it finishes, the room keeps one copy of the message.

A Discord channel can be a room too: add a bot to a server and @mention it there, or let it join in on its own. See [Discord](/docs/discord/).

## Choose who responds

Mention a bot by handle to ask it to reply. You can mention several bots in one message, and they run in parallel.

A room may also have a main bot. When you send a message without mentioning any bot, the main bot replies. Without a mention or a main bot, no bot responds.

Bots can mention other room members. When a main bot brings in other bots, it waits for their replies and gets one turn to collect the result. A bot can write `(pass)` when it has nothing useful to add.

When a bot writes to you in a room, you get an [alert](/docs/bots-and-sections#notifications) unless you’re looking at that room. If a bot asks a teammate for help, only the answer meant for you triggers an alert.

## Waiting on you

A bot can mention `@user`, or your handle, or direct a question to you. Hexbot stops the bot chain and shows a "waiting on you" card above the message box. Your next message starts a new room turn.

You get an alert for each question, even if two bots ask at the same time, unless you’re looking at the room. After 30 seconds, Hex Connect alerts your phone about any unanswered questions. Tap an alert to open the room. A bot's question card in a room notifies you the same way. A bot's Notify me switch in Settings, Notifications silences these alerts.

A question a bot puts to another bot by mentioning it goes to that bot, not to you: the chain carries on, and you aren't notified. Bots tag `@user`, or your handle, when they need your answer.

## Limits and approvals

Hexbot checks limits before every bot turn. By default, a room allows eight bot turns after each of your messages. Settings can also set a token budget for each of your messages and a daily budget for each bot. Room settings can override the turn limit and the token budget per message; the daily budget for each bot always applies.

When a limit is reached, the room shows a notice and stays idle until you send another message. Use Stop to end a running chain sooner.

Tool approvals appear in the room like approvals in a bot's chat. A room can use its own approval mode. Reloading restores open approval and question cards. A tool reads "Running" until it completes, including while it waits for approval.

The daemon stores room context with failures recorded by the bot runtime and preserves it across restarts. It also recovers the room for older failures when that bot's saved conversation belongs to exactly one of your rooms.

## Membership and history

You can tell your primary bot exactly who should be in a room. For example, “Make Math and English the only bots in Study.” Hexbot updates the group in one step and keeps the room’s history, even if every bot changes.

You can add or remove bots after creating a room, from Room settings (the info button in the room header). A newly added bot receives the existing transcript so it can follow the discussion. Removing a bot stops only that bot and keeps the old messages and their author labels. A removed bot's status no longer shows that room's failed turns; adding it back shows them again. Removing the last bot deletes the room; the bot itself is kept.

A daemon belongs to one person, so you are the only person in its rooms. Rooms with people who run their own Hexbot will come through [Hex Connect](/docs/connect/).

Archiving hides a room but keeps its history. Deleting it removes the room and its history; each bot's own memory is left as it is.

If deletion cannot be saved, the room, membership and conversation history stay. Once deletion is saved, the conversations stay closed. A history cleanup failure is retried when the daemon restarts.

Deleting a room, including by removing its last bot, clears failures from that room's turns, removes its delegated conversations, and refreshes the bots' statuses. Failures in other surviving rooms, sections, or background runs, connector problems, and failures without a conversation remain. Archiving a room keeps its failed turns available to retry.

While a room is being deleted or one of its bots is being removed, new messages and bot starts are refused. If deletion fails, you can send again. Closing the app lets the daemon finish deletion. Bots may still join while its processes close; if one joins while the last bot is being removed, the room stays available. A message saved just before a member removal stays if the room survives. If its bot response could not start during removal, it waits for the next room message or a daemon restart.

## Bots working together

Your bots do their own work. A bot asks another one, outside any room, when it needs context about you or your work that the other is likely to have and it can't find itself, such as a decision you made in the other bot's chat. It passes on work only when you ask, for example "have Writer draft this". Each bot has a description that tells the others what it would know. Write it in the bot's settings under Profile. If you leave it blank, Hexbot writes one from the bot's soul and keeps it out of sight. A bot learns who is on its team when its chat starts, and again when the chat summarises older messages, so a new bot or a changed description reaches it then.

The bot that is asked answers from its memory, notes, and conversations, and says so when it doesn't know. It and any work it delegates can't send the request back to a bot that is waiting on its answer.

When the asked bot needs something from the bot that asked, it asks that bot in its reply, and the asking bot answers in the same conversation. You get no card and no notification. Only a question meant for you shows a question card in the private conversation and notifies you.

Each exchange is private between the two bots. Under the asking bot's reply, a centred row marks the message ("Messaging Writer" while in flight, settling to "Message from Writer" or "Messaged Writer" when no reply was waited for) with the target bot in a rounded pill chip. Select the pill, or Writer's name in a message, to read their conversation full-view in the main pane (use Close Chat to return on desktop and web, or Back on mobile). While a bot answers a teammate in a private thread it works quietly behind the scenes like dreaming or heartbeat without lighting up its sidebar row, unless it needs your approval or input. These conversations stay out of the sidebar, but both bots learn from them: dreaming folds them into memory like any other conversation.

Bots ask each other only when Message other bots is on, under Tools in the bot's settings. Hexbot caps a chain at eight messages per originating turn, and daily bot budgets still apply. In a room, only the person who created the room can open these conversations.

## Attachments

Images can be up to 25 MiB. PDFs and other files can be up to 45 MiB each.
The app reports larger files before uploading them.
