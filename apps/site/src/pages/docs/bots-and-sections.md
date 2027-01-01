---
layout: ../../layouts/Docs.astro
title: Bots and chats
description: Configure a Hexbot bot and keep one ongoing chat with it.
---

A bot has a name, face, model, soul, skills, and memory. You have one chat with each bot, like a contact in a messaging app. It keeps going: there is no new conversation to start and nothing to archive.

You can start reading a reply as the bot writes it. Pictures and visuals load separately. A notification tells you when the bot finishes if you have notifications turned on and you're away from the chat.

When you send a message, the text and any attachments move from the composer into the chat. Answering an approval leaves a short line you can open to see the details. Sign-in and Vault cards fold down to show the result. Opening a file takes you to its tab beside the chat or to its preview on your phone. Turn on Reduce Motion on your device to skip these transitions and open or close the side panel and chat list instantly.

On a phone, tap **+** beside the message box to attach a file. The attachment menu and the model picker both stay open when you rotate or fold the phone. Scroll to see any choices that don't fit.

![The Android attachment menu in landscape, with options to take a photo, record a video, attach files, share a folder or choose a device.](/screens/phone-attachments.png)

## Give a bot a role

Use Bot settings to configure how it works:

| Setting    | What it controls                                                     |
| ---------- | -------------------------------------------------------------------- |
| Profile    | Display name, face, and teammate description.                        |
| Soul       | How the bot behaves and speaks. You and the bot can edit it.         |
| Model      | The provider and model this bot uses.                                |
| Tools      | Workspace tools, senses, working with other bots, and the working directory. Which computers it works on is in Settings, Devices. |
| Connectors | Outside services and MCP servers this bot can use.                   |
| Skills     | Instructions for particular kinds of work.                           |
| Approvals  | A bot-specific override of the daemon's approval mode.               |
| Memory     | Durable notes, dreaming controls, and the dream log.                 |

The teammate description tells other bots what this one would know about you and your work. For example, "Looks after the monthly budget, bills, and subscriptions" is more useful than "Helpful assistant." If you leave it blank, Hexbot derives a description from the soul.

## Faces and colours

In **New bot**, click or tap the face to choose its shape and colour. The shuffle icon beside it gives you another random face.

A bot's settings have a **Face** page, which **Change face** on Profile also opens. It shows the bot as it will look, on a stage in its colour over a sample of its message bubble, then every shape and colour: nineteen shapes in twenty-one colours. Each pick is saved at once. **Shuffle** gives a face none of your other bots has, and **Use a photo** takes a picture in its place; picking a shape or a colour again, or **Back to a face**, brings the face back. A picked face is kept with the bot on the daemon, so the web app, the desktop app, and the mobile app all draw it. The bot's message bubbles take a light wash of its face colour in chats and rooms, so you can tell bots apart at a glance. A bot with a photo keeps grey bubbles. The mobile app has the same page behind **Change face** on a bot's profile. On an older daemon a picked face is saved only as a picture: the web and desktop apps still draw it live, and the mobile app shows the picture.

Faces have two capsule eyes, as on the Hexbot icon. In the web and desktop apps, a face sways, glances, and blinks while idle. While the bot thinks, the face folds into three bobbing dots; while it writes, into a pencil; while it searches, it peers around; while it reads, its eyes go down the page a line at a time; while it waits on your answer, it listens; while it works, it bobs and narrows its eyes in concentration. Now and then a busy or happy face turns all the way round. Faces in the roster and in chat and room headers, including every face in a room, match their status dot: working, listening (a tilt from side to side) when it needs you, or happy (a hop) when an unseen reply is done. Two bots asking each other turn toward each other. The Hexbot mark dozes while the app has lost its connection. Reduced motion keeps each expression without animation. Mobile draws the same settled expressions.

Faces also react to what happens. A bot looks shy when you thank it, sheepish when you correct it, determined when you ask it to try again, surprised when something is urgent, amused when you laugh, excited at good news, cheerful when you greet it, and curious about other requests. It looks confused when a step fails and frustrated after several, sad when a reply fails or it has to apologise, relieved when it gets there after a failed step, proud after a long job, and it celebrates passing tests, merges, and deploys. Left alone in an open chat it gets bored, then drowsy, and wakes when something happens. Hexbot reads these from the conversation; it never asks the model, so they cost nothing. The mobile app shows them in a bot's chat.

## The primary bot

HexBot is your primary bot. Setup creates it, and it looks after the rest: in its chat it can list, create, change, and delete your bots, create rooms and change who is in them, schedule jobs for any bot, and change settings, skills, and connectors. It always asks before it deletes a bot, room, or job, removes a room's last bot (which deletes the room), changes a bot's or room's approval mode or a bot's or job's working folder, changes a setting, or turns a skill or connector on or off, even in Bypass. It never sees API keys or connector credentials, and it can't change network or service settings.

There is one primary bot, and it can't be deleted. It starts pinned at the top of the sidebar; you can unpin it like any other bot. You can rename it and change its soul, model, and tools like any other bot. If you used Hexbot before the primary bot existed, the bot list asks you to add HexBot or to make one of your bots primary; on the phone app, choose Make primary in a bot's profile. A bot made primary gets the extra tools in its chat from your next message. Its tools don't work in rooms or scheduled jobs.

## Heartbeat

Every bot has a heartbeat. Every 30 minutes, day and night, it works through its own checklist, `HEARTBEAT.md`, on its own. It looks each item up in its memory and notes, its files, what its connectors show (your email, calendar, or Notion), and the web. It doesn't read your chat. Most heartbeats end quietly. When something needs you, it writes one short message in its chat with what you need to act on it.

Write the checklist under Heartbeat in the bot's settings, or in its profile on the phone app, one check per line:

```md
- Has Sam replied to my email about the lease?
- Is flight BA 286 on Friday delayed?
- Has the Sony WH-1000XM6 dropped below $300?
- Did anything on my calendar change today?
```

You can also ask the bot in its chat to keep an eye on something; it adds the line itself, and takes it off once it's settled. A new bot's checklist holds only an example, and while there is nothing on it, the heartbeat doesn't run and costs nothing.

The message shows in the bot's chat and as a notification in the app, in a browser tab you allowed (browsers notify only over HTTPS, such as through Hex Connect), and on your phone. Reply in the chat and the bot knows what it told you. Each bot sends at most one message per heartbeat and eight a day. Its Notify me switch silences the notifications; the messages still arrive in the chat.

The same page shows when the next heartbeat runs, runs one now, and lists recent heartbeats with what each looked at. Turn heartbeats off for every bot there or in Settings. A heartbeat runs unattended, like a scheduled job, with your keys. It only looks: it can read files, search and read the web, and read its connectors, including Notion, but it can't run commands, use the browser or the computer, change anything through a connector, or ask you anything, and it suggests memory changes for its next dream instead of writing them.

The heartbeat replaced your primary bot's check-ins. If it sent you any, its Check-ins conversation stays until you delete it under Heartbeat in its settings or in its profile on the phone app.

## Notifications

If you’re chatting with one bot and another replies, you get an alert. Only the chat or room you’re looking at stays quiet. A window behind another app or a chat covered by Settings still gets alerts.

In **Settings → Notifications**, send a test, see which phones receive alerts, or turn off **Notify me** for a bot across all devices. A browser needs permission and a secure connection such as Hex Connect or localhost.

On iPhone, each bot's alerts show its name, face and message, and stack separately, even when Hexbot is closed. Your daemon encrypts them for your phone, so Hex Connect can't read them. To hide messages on the lock screen, open the iPhone's **Settings → Apps → Hexbot → Notifications → Show Previews**. On Android, an alert shows the bot and message while Hexbot is open, and only that a bot has a message while it's closed.

### Choose your sounds

Open **Settings → Notifications** on each device. Pick an event, choose a sound to hear it, then select **Save**. Each event has 20 sounds. **Silent** keeps the alert on screen without playing a sound.

| Event | Default sound | When you hear it |
| --- | --- | --- |
| New message | Velvet | A bot replies, writes to you in a room, or sends a heartbeat message. |
| Task complete | Daybreak | A bot replies after a successful tool call in a chat or room, or sends a scheduled result. |
| Waiting for you | Look up | A bot asks a question or needs your approval. |
| Bot stopped | Dusk | An error stops a bot or a scheduled job. |

### Allow notifications on a Mac

On a Mac, macOS decides whether the app's notifications show, and the app cannot see its answer. macOS asks when you first open Hexbot; if you did not choose Allow, it hides every notification without saying so. That is why the banner sends a test and asks whether it appeared. If it did not, choose Open System Settings, allow Hexbot under Notifications, and try again. Settings, Notifications has the same test and button.

## Keep the chat going

Right-click a bot or a room in the sidebar to pin it, mark it as read, rename it, or open its settings. Pinned bots and rooms sit above the list as large faces, in the order you pinned them; a search lists them as rows again. Renaming a bot changes the name you see; its handle stays the same. On the phone app, long-press a chat for the same menu. You can also [duplicate a bot](#duplicate-a-bot) from it.

Select a bot in the sidebar to open its chat and carry on where you left off. Closing the app or restarting the daemon does not end it. Behind the chat is one persistent Pi conversation.

Chats and rooms open on the newest messages. As you scroll up, earlier messages load automatically above the ones you're reading.

Changes reach the chat at different times:

| Change                                         | When the chat has it                                                                                                              |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Model, reasoning level, or fast mode           | From your next message.                                                                                                           |
| Tools, connectors, or MCP servers              | From your next message. That one reply rereads the conversation without the provider's prompt cache, so it costs more than usual. |
| Soul, memory, About you, skills, and teammates | After the chat next summarises older messages, as described below.                                                                |

When a chat grows past what the model can hold, Hexbot summarises the older messages so the chat can go on.

While the bot is **Summarising older messages…**, you can keep sending messages. They wait in order without restarting the summary. You can still use **Recall** in a chat or **Stop** in a room.

When you return to a long chat of about 100,000 tokens or more after the provider's prompt cache expires, Hexbot tries to summarise older messages before answering. This can save the cost of rereading the full chat. Nothing runs until you write. If it takes more than 20 seconds and the chat still fits, Hexbot cancels the summary and uses the original history for the reply. The provider may charge for both requests. A summary needed to make room can take longer.

With Anthropic's API the cache lasts five minutes. For a model whose cache lifetime Hexbot doesn't know, it waits a day. Rooms, scheduled jobs, and threads between bots are summarised only when they fill up.

A summary keeps the thread of the work but not every detail. What lasts goes into the bot's memory and notes, and the bot can search the chat's history from before its latest summary when it needs an exact detail.

## What a bot is doing

The line under a bot’s messages shows what it’s doing. It says "Summarising older messages…" while it prepares a summary, "Thinking…" when the bot starts a reply and "Typing…" while it writes its reply. Between steps, or if you reopen the chat before the next step arrives, it says "Working…". The line disappears when the bot finishes.

When a step starts, the line names it, for example "Searching the web for CER dates" or "Reading notes.md". The bot’s face follows the step. Hexbot builds the words from the step itself, so they cost no tokens. It names a page by its site and a file by its own name and never shows a command. The side panel’s Computer tab lists every step.

## Tags

What a message names can be clicked. A web page shows its site's icon and opens in your browser. A bot shows its face and its name in its colour, and opens the private conversation between it and the bot that named it. A file opens beside the chat. A room, a Settings page, a plugin, and a skill open where they live. A bot's scheduled jobs open in the phone app, which has the page for them. When a bot messages another bot, a centred line under its turn marks it with that bot's tag: "Messaged Biology", or "Biology helped" once a reply came back.

Tags work in chats and rooms, in the web, desktop, and mobile apps. The mobile app shows a globe in place of a site's icon, and a bot's name in its colour without its face. A site's icon is asked of that site and no one else, and never of an address on your own network.

## Replies and quotes

To say which message you mean, right-click it, or hold it on a phone, and choose Reply. The message waits above the box where you type and goes with your next message, so the bot knows what you are referring to. The same menu copies the message.

To refer to part of a message, select the words and press **+ Add to message**. On a phone, hold the message, choose Select text, select the words, and tap Add. You can add several quotes, from different messages, before you send. The × on a quote takes it away.

Replies work in rooms too. A reply to a bot goes to that bot, unless you mention another one.

## Reactions

In a bot's chat you can react to anything the bot said: point at the message and choose the face beside it, right-click it, or hold it on a phone, then pick an emoji. Picking the same emoji again takes it back. The bot learns of your reactions with your next message, so a thumbs-up is a quick way to say a result was right. A bot can react to your latest message too.

Each of you has one reaction a message. Reactions are in a bot's chat only, not in rooms.

## Formulas

Bots write math in LaTeX. The desktop app and the browser typeset it, in chats and rooms. The phone app shows it as plain text that reads like the formula, such as `3/(2√x)` or `x⁻¹`. A lone `$` stays a dollar sign, so prices are never mistaken for math.

## Dream reports

A [dream](/docs/dreaming/) posts nothing in the chat; its summary is in the bot's settings, Memory. Reports an earlier version posted stay in the chat. The bot does not see them as something it said, and later dreams skip them.

## Recall and delete

A bot's chat has no Stop button. To take back a message you sent, **Recall** it: hover over your latest message (or long-press it on the phone), and the bot stops, forgets it, and hands the text back to edit. A message you send during a summary waits its turn. At other times, sending a message while the bot works cuts its answer off and goes next. In a room, **Stop** interrupts the bots that are answering. Queued background results run before your next message. A background result arriving while an answer stops waits until it has stopped, then continues the chat. The new answer can ask questions and request approvals. A question or approval the bot was waiting on goes away in every app.

You can type as soon as you switch to a bot, while its chat still opens. In the web and desktop apps, a message sent then goes once the chat has opened.

In the web and desktop apps, the message box clears as soon as you send, and your message shows greyed with a spinner until the daemon takes it. If the daemon refuses a message, it shows **Not sent**. If the app loses the reply or waits 15 seconds for it, it shows **Delivery unconfirmed**. Hover for the reason. Choose **Retry** or the **!** to try again. The daemon recognizes a message it already received. If the bot got your message but could not answer, for example because its provider failed or is rate-limited, your message stays as sent and a **stopped** card above the message box says why. Its **Retry** takes that message back and sends it again, so the chat keeps one copy. Until the daemon takes a message, its text stays saved as the chat's draft, so reloading never loses it. Rooms show **Not sent** when a send fails. The phone app shows the stopped card above its message box too.

On a slow or unreliable connection the apps keep working. If the connection drops, the chat stays on screen and the app reconnects by itself; after a moment a small notice at the top says **Reconnecting**. Nothing is covered or locked: chats that are already loaded stay readable, and a message you send meanwhile goes out once when the connection is back, with the bot's reply picking up where it was. Only if the daemon stays out of reach for half a minute does the notice say **Connection lost**, with **Reconnect now** and **Connect to another daemon**; the page still stays in use. The phone app does the same and says **Reconnecting** above the chat list.

When an answer fails, the bot shows Stopped. In the web and desktop apps, Retry is available when the daemon can identify the input that failed. Older daemons offer no Retry for failed sends or answers. A failed send keeps its draft for you to check and send manually. Retry, or any new message you send in that chat, shows it as Working as soon as the answer starts, in every app. Work the bot starts on its own, such as a background result, leaves Stopped while it runs; any answer that finishes cleanly clears it. A room's failure stays until a room turn finishes. A bot shows Working only while it answers in its chat or a room, or uses the bots' computer; heartbeats, scheduled jobs, dreams and subagents otherwise run without it.

A failed send or upload keeps the bot's current answer running, including with an older daemon. If the app cannot confirm whether your message was sent, Retry sends it again under the same key, and the daemon refuses a copy that already arrived.

Close a Stopped card with its **×** once you have read it. If the bot shows Stopped for this chat, that clears too. On the phone, the card has the same button. Once the chat moves past a failure, it stays in the history as one short line.

When a bot needs an answer or approval, a purple **Waiting** indicator appears in the chat list. It clears as soon as you answer the last request or the bot stops waiting, even if the bot is still writing.

While a question or Vault card is open, the bot can keep working on other parts of your request. For example, it can put together an itinerary while you enter a password for a booking site. If it runs out of things to do, it waits and picks up where it left off when you answer. Enter passwords and keys only on the Vault card. The bot never sees them. Any action that needs your approval still waits for it.

Notices such as "Waiting on you", a stopped turn, tools that did not connect or the offer to turn on notifications appear above the message box. When there are several, the most urgent is in front and the others peek out behind it. Choose **N more** to see them all.

## Files beside the chat

A bot can share several files together in one reply. Each file opens separately.

In the web and desktop apps, choose the panel button at the top right of a bot's chat to open its files beside it. With none open yet, it shows **Recent**: the files you attached, the ones the bot shared or edited, and the ones you opened beside this chat before on this device, newest first. Choose one to open it in that tab. Choose **+** beside the tabs to see Recent again; a file already open says **Open**. Choose the bot's name above the chat to see its details instead; your open files stay open, and the panel button brings them back. A Markdown file with a table or picture reads formatted, as the chat shows it; choose **Markdown** to edit it. On the phone, the files button at the top of a bot's chat shows the same list, and a file opens on its own card.

## Search everything

The search box above your bots, or at the bottom of the phone app's list, finds bots and rooms by name, then messages, files and visuals in every chat and room, newest first. Every word you type must appear; capitals and accents don't matter. Choose a result to open its chat or room on that message, however far back it is. Conversations between bots, scheduled jobs, dreams and archived rooms aren't searched.

## Search a chat

In the web and desktop apps, choose the search button at the top of a bot's side panel to search your whole chat with it: what you and the bot said, files you or the bot shared, the visuals it drew, and its soul and memory. Choose a message or file to scroll the chat to it; a visual opens beside the chat, and soul or memory opens in its editor. In a room, the search button next to Room settings searches the room's messages and files. On the phone, the search button is at the top of the chat. Search looks at what the app has loaded: all of a bot's chat, and a room's recent messages (scroll up in the room to search further back on the phone).

## Recall a message

While the bot is working on your latest message, or after its answer stopped, you can take that message back. In the web and desktop apps, hover over it and choose **Recall**. On the phone, long-press it. A running answer stops first. The message and what the bot said after it leave the chat in every app, and the bot forgets them. The text goes back in the message box to edit; attached files do not, so attach them again. Anything the bot already did, such as changing a file, stays done.

Only your latest message can be recalled, and only in a bot's chat, not in a room, a conversation between bots, or an earlier Check-ins. Recalling keeps the conversation before that message as it was, so the bot's next answer still uses the provider's prompt cache.

## Duplicate a bot

Right-click a bot in the sidebar and choose **Duplicate…**, or use **Duplicate this bot** in its settings. On the phone app, long-press its chat, or open its profile.

The copy has the same soul, face, model, skills and tools under a name you choose. It starts with an empty chat: messages, memory, notes, scheduled jobs, Discord and WeChat stay with the original, and so does access to your devices and to Vault items shared only with it. Like any new bot, the copy can use Vault items shared with every bot. If the original runs in Bypass, the copy follows the daemon's approval mode instead.

**Copy plugin access** is off each time. Turn it on to let the copy use the accounts the original can, such as your mail and calendar. A key saved for the original alone isn't copied. You can also give it access later in **Settings, Plugins**.

The copy can use the computers a new bot can, except any the original can't. Give it others in **Settings, Devices**.

The primary bot can't be duplicated.

## Delete a bot

Open the bot's settings and choose **Advanced**, then **Delete**. On a phone, choose **Delete bot** in its profile. Type the bot's name exactly as shown, including capital letters and spaces, then choose **Delete permanently**.

A chat can't be deleted on its own, even from an older app; deleting the bot removes its profile, chat, memory, and scheduled jobs. Stop its active work first, then wait for Stop cleanup and any queued results to finish; deletion is refused until they do. Back up the daemon's data directory before removing a bot you may need again. Private conversations between bots can still be deleted. While a bot is being deleted it can't start new work; if deletion fails, it can work again.

An older app or API client can still delete a private conversation between bots and ask to keep its history. That conversation stays closed after a restart, and deleting the bot removes its retained history too. Deletion waits for task list and skill writes already in progress, even when their waiting calls were cancelled. Changing the bot's model leaves retained conversation settings alone. If deletion fails, any conversations deleted earlier stay closed with their saved retention choices. Restarting the daemon or deleting the bot skips history cleanup that already succeeded.

If the bot's deletion cannot be saved, its profile and history stay, including conversations you had already deleted with their history kept. Once the deletion is saved, an interrupted cleanup keeps the name reserved until a restart finishes it.

When updating after an interrupted deletion from an older build, a restart restores the conversations still belonging to a surviving section, owned room mapping or uncommitted bot deletion. Conversations with a recorded committed deletion stay closed. History already erased by the older build cannot be restored.

## Updating from earlier versions

Earlier versions let you keep many conversations per bot. The first time the updated daemon starts, before any app can connect, it keeps one of each bot's conversations as its chat: the one with the latest real conversation, not a log of dream reports. It deletes the others with their history, after copying the daemon's databases and conversation files to `backups/one-chat-per-bot-<date>-<time>/` in its data directory (`~/.hexbot` by default), so the disk needs about that much free space. The bot's memory and notes stay. It happens once; if the copy or anything else fails, it deletes nothing more. A bot whose conversations can't be read, or whose choice the update can't be sure of, keeps all of them, and the app opens the one most likely to be its chat.

An updated app connected to a daemon that hasn't been updated yet asks which conversation to keep as the chat when a bot has several, once per bot while the app runs. Your choice is saved on the daemon and kept when it updates. Cancelling opens nothing.

The wire types in `apps/web/src/lib/types.ts` describe the update and what clients can rely on.

For sections kept from an earlier version, archiving hides the section's own failed-turn status; restoring it brings that status back. Archiving leaves failures from its subagents visible. Deleting a private conversation between bots clears its own turn failures and removes its delegated conversations. Connector problems and failures in other surviving rooms, sections, or background runs remain.

## Work with other bots

In a [room](/docs/rooms/), everyone sees the shared conversation. With **Message other bots** enabled, a bot can instead ask another of your bots, in a private conversation, for context about you or your work that it can't find itself. It passes on work only when you ask it to. The bot it asks can't hand the request back. Open the row under its reply to read that exchange.

**Delegate** creates an isolated subagent for a subtask and returns the result to the originating conversation. It is how a bot splits up its own work; other bots are not its subagents. Messages between bots and delegated subtasks both use model tokens and count toward the daemon's usage limits.

Saved chat links also resolve the daemon's current chat before you can send.
When a bot waits on you in a private conversation between bots, every app lists
it at the top of your chats as "is waiting for you". **Review** opens that
conversation with its question or approval. So does the notification.

If an old Dream log was already imported into Pi with reports in its context,
Hexbot starts a separate owner conversation using its original human dialogue.
It keeps the original conversation file and frozen prompt unchanged. The new
chat shows the old reports, but its model context omits them and rebuilds old
summaries from the original dialogue. Memory and notes stay. Dreaming reads that
copied dialogue once and excludes the original report-containing summaries.
