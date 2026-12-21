---
layout: ../../layouts/Docs.astro
title: Quick start
description: Connect a provider, create your first Hexbot bot, and start working.
---

You need a running daemon and a model provider before a bot can reply. Full runs the daemon on your computer. Client and a browser connect to a daemon elsewhere, such as a [Headless](/docs/install/#headless) one. Follow [Install](/docs/install/) first if you have not set up either one.

## 1. Choose where bots run

Open Hexbot and choose **Run on this machine**. Let setup finish installing the managed runtime. Closing the desktop window can leave the app and daemon running. To run the daemon without the app, install [Headless](/docs/install/#headless).

On another computer, choose **Connect to a daemon** and use its address and pairing code. You can also choose **Sign in with Hex Connect** if the daemon is registered. The daemon computer must stay awake and running for either connection to work.

If Hexbot no longer has a saved connection, it opens connection setup before returning to your chat. In Full, choose **On this computer** to reconnect to the local daemon, or **On another device** to pair elsewhere. Client and browsers open the connect screen. Your bots and chats stay on the daemon.

## 2. Tell bots about yourself

Setup first asks for your name, what you do, and how bots should speak to you. Your name is what rooms show on your messages; all three become **About you**, one text that every bot you own reads. Edit it later in Settings, Memory. Only you can write this text.

Keep it practical. Your preferred language, units, and working hours are useful. Passwords and provider keys belong in their credential settings.

## 3. Connect a model provider

Next, sign in to a subscription provider or paste an API key. Choose a default model for new bots. Where supported, you can set the reasoning level and turn on Fast mode for faster replies at a higher cost. You can also choose a fallback for provider outages or rate limits. Change these choices later in Settings, Providers.

Model credentials and tool credentials are separate. A model key does not configure web search or other connectors. Setup suggests accounts next (Microsoft or Google, GitHub, X, and web search, then the other connectors), then asks where your bots can work: the bots' computer, this computer, or both, and whether they get Computer Use. Skip any account and add it later in Settings, Plugins; change where bots work in Settings, Devices, and Computer Use in Settings, Plugins. See [Providers and billing](/docs/providers/).

## 4. Meet HexBot

Setup ends by creating HexBot, your primary bot, on the default model. Hexbot opens your chat with it, where it introduces itself and asks what you mainly want help with. HexBot looks after your other bots: ask it to create one for a job, put bots together in a room, schedule work, or change a setting. It asks before deleting anything or changing settings. You can also create bots yourself from the roster.

Give it a small first task, such as "Make me a bot that reviews my writing." In Bot settings, you can rename HexBot and change its Soul, Model, Tools, Connectors, and Skills. See [The primary bot](/docs/bots-and-sections/#the-primary-bot).

## 5. Give it a workspace

For file work, set **Working directory** in Bot settings, Tools to the project folder on the daemon computer. Enable the tools the task needs. Auto is the default [approval mode](/docs/approvals/). Commands run on the [computers](/docs/tools-and-skills/#environments) a bot may use. On the bots' computer they run freely. On the daemon computer, ordinary commands can use the internet and change files outside the workspace. Auto reviews flagged actions there and every command on your other computers. Risky or uncertain steps wait for your approval.

If you connect remotely, the bot's files still belong to the daemon computer, and its commands run on the computers it may use, never on yours unless you turn that on there. Attach a file from your device when the bot needs to read it: drop it on the chat, paste it or pick it with +. It uploads straight away and shows how far it is; Send waits until every file is up, and clicking one previews it. Images can be up to 25 MiB; PDFs, videos, audio and other files can be up to 45 MiB each. A video or audio file you send plays in the chat, and so do the voice replies, clips and files your bots make or share. Pictures load automatically. The chat uses each picture's dimensions to hold its place while it loads. When the daemon computer has FFmpeg with `fd:` input support, Hexbot shows a cached first frame for each video. Select a video or audio clip to start loading it from the daemon. If the file changes while you listen or watch, select **Reload** to open the current version.

In the desktop app or a browser, drop a folder on a bot's chat to attach copies of the files inside. Hexbot includes subfolders and skips files and subfolders whose names start with a dot. You can preview or remove each attachment before sending. To let a bot work on the originals, use [Share a folder](/docs/devices/#files-and-folders).

## Next tasks

- Keep talking in the bot's [chat](/docs/bots-and-sections/); it summarises older messages as it grows and keeps what matters in memory.
- Write a [heartbeat](/docs/bots-and-sections/#heartbeat) checklist, or ask a bot to keep an eye on something, and hear from it only when something needs you.
- Ask for a chart or a table, and the bot shows a [visual](/docs/visuals/) above its reply.
- Create a [room](/docs/rooms/) and mention two bots to get both perspectives.
- Turn on Message other bots and give each bot a description so the others know which one to ask for context about you and your work.
- Enable [Scheduling](/docs/scheduling/) when you want a job to run while you are away.
- Choose which bots get web search, Notion, or an MCP server in Settings, [Plugins](/docs/tools-and-skills/#plugins).
- Choose where your bots work in Settings, Devices: [a computer of their own](/docs/tools-and-skills/#environments) you can watch, this computer, or your other computers.
- [Pair another client](/docs/pairing-and-lan/) or use [Hex Connect](/docs/connect/) to reach the same daemon.
