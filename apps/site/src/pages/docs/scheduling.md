---
layout: ../../layouts/Docs.astro
title: Scheduled work
description: Have a Hexbot bot work at a time you choose, when mail arrives, before a meeting, or when another service calls.
---

The daemon can run work while the app window is closed. It must be running and the computer must be awake when a job is due. Quitting an app-owned daemon stops its jobs; use an independent daemon if the desktop app should be able to quit. Ask the bot in its chat to create the job. (**Scheduling** in Bot settings, Tools must be on, as it is for a new bot.) To make one yourself, open the bot's settings, or its profile on a phone, and choose **Scheduled jobs**.

## Create a job in chat

Describe the task, timing, and result you need. For example:

> Every weekday at 9am, read the notes in my workspace and write a short list of unfinished tasks.

The scheduler accepts intervals such as `every 2h`, a one-time delay such as `in 30m`, daily or weekday times, five-field cron expressions, and explicit timestamps. Wall-clock schedules use the daemon's local timezone. If your client is elsewhere, confirm the next run time with the bot.

Jobs belong to the bot that creates them. By default, an agent job starts a fresh conversation using that bot's configuration. It can also select a model or skills for the job. Provider usage is billed as usual.

## Where results go

When a bot schedules a job, it tells you what it scheduled and when it first runs. Each time the job finishes, its result, or why it failed, is posted in that bot's chat and notifies your app, browser, and phone. The bot's Notify me switch silences the notifications; the message still lands in the chat. A monitor job that found nothing new posts nothing.

If you don't want to hear from a job, say so when you ask for it, or later: "run this quietly", "stop notifying me about the inbox check". The bot turns notifications off for that job, and its results are only saved. For a job you make yourself, that is the **Tell me what came of it** switch.

Every result is also saved under `profiles/<bot>/cron/output/` in the daemon's data directory. A message in the chat holds up to 4,000 characters; ask the bot for the whole result or the latest error of a named job. Jobs cannot send email. To act once something changes, [start the job on that](#start-a-job-when-something-happens).

## Start a job when something happens

A job doesn't have to wait for a time. Under **Starts**, choose what sets it off, or ask the bot in its chat:

| Starts | What sets it off |
| --- | --- |
| New mail | Mail arriving in the bot's Gmail, Outlook or IMAP account |
| A calendar event | An event about to start in the bot's calendar |
| A new GitHub issue or pull request | One opened in a repository the bot's GitHub account can read |
| A call from another service | A request to the job's own address |
| Something else | A change in anything a web page or one of the bot's plugins shows |

Every bot can do this from the start; there is no automation service to set up. A call starts the job at once, or within about a minute and a half if its last run has only just ended. For the rest, Hexbot itself looks every minute without using a model, and the bot wakes only once something happened.

### Mail, calendars and GitHub

For mail, calendars and GitHub, connect the plugin in **Settings, Plugins** and give it to the bot first. You can narrow what counts with words, and every word must appear. `from:` and `subject:` look only there in mail, `title:` in an event, and `from:` and `title:` in an issue.

Only what is new since you saved the job counts, and several things at once start one run. If a lot arrived at once, or the computer was asleep, the bot is told to look for the rest itself. If the bot can't read the account any more, the job's page says why.

What set the job off is given to the bot as information, not as instructions, and a job started this way can't create or change jobs or skills. Someone who writes to you can still try to mislead it, so give a bot with a job like this only the plugins it needs.

### Something else

Say it to the bot: "When a page is added to the Launch database in Notion, sum it up for me", or "Tell me when these shoes are back in stock" with a link. Under **Starts**, **Something else** puts the same request in the bot's chat for you to send.

The bot picks what to watch: a web page, or something one of its plugins can read. Hexbot then compares it every minute and wakes the bot with what changed. If a change isn't what you asked about, the bot stays quiet. A page that keeps changing wakes it every five minutes at most, since each time uses its model, and down to once an hour while those changes aren't what you asked about.

Hexbot only watches with tools that read. It refuses a page that is empty without a browser or different on every visit, such as one that shows the time, and the bot then looks for something narrower. In Manual approval mode, you are asked once before a job watches a plugin's tool. Hexbot calls that tool every minute, so don't watch one that charges for each call.

### Let another service call a job

Choose **A call from another service** and save the job. Its page shows an address to copy:

```sh
curl -X POST http://192.168.1.20:9119/api/hooks/YOUR-JOB-ADDRESS \
  -H 'Content-Type: application/json' -d '{"order": 1042}'
```

The bot reads what was sent, up to 64 KB. The answer only says the call was accepted; the result goes where any job's does. Up to 50 calls wait while the job is busy. Pausing the job refuses new calls and keeps the ones that wait.

Anyone who has the address can start the job, so keep it private. **New address** replaces it, and the old one stops working at once. The bot never sees it.

The address works on the daemon's computer, on your network once the daemon accepts [other devices](/docs/pairing-and-lan/), and over [Tailscale](/docs/tailscale/). With [Hex Connect](/docs/connect/) on, the page also shows an address that starts with `https`, which services on the internet, such as a shop or a code host, can call.

### When a run fails

Hexbot tries once more, five minutes later, with the same information, and restarting the daemon doesn't lose it. The job's page shows the first failure; only a second one is posted in the chat.

## Manage jobs

Ask your primary bot to “Show me all my bots’ scheduled jobs” to see the whole schedule at once.

Open a bot's settings and choose **Scheduled jobs** to create, edit, pause, resume, run or delete its jobs. The mobile app also lists every bot's jobs together. Or ask the bot to:

- List its jobs, including paused jobs, and their next run times.
- Update a job's prompt or schedule.
- Pause a job, then resume it when needed.
- Run a job now to check the output.
- Remove a job you no longer need.

Use the job ID when two jobs have similar names. Deleting a bot also removes its scheduled jobs. Pausing a job preserves its definition.

## Scripts and unattended access

A job can run a script in the bot's scripts folder or workspace. Scripts run on the daemon computer, so the bot needs this computer's terminal in Settings, Devices; without it the job can't be scheduled, and one scheduled earlier fails when it runs. Scheduling an absolute script path asks for approval. Scripts run read-only in Manual and inside the workspace sandbox in Auto or Bypass, without model provider credentials. On Linux, scheduled scripts need working bubblewrap.

An autonomous agent job and its delegates cannot wait for you to answer a question or approve a tool. Give the job enough detail and access to finish on its own. Actions that need approval are refused immediately; inspect the error before broadening access.

## Jobs and memory

A job can read the bot's memory and notes but not write them. When a job asks to add, replace, or remove a memory entry, or to note something, Hexbot saves the request as a proposal, and the bot's next dream decides whether to keep it. This keeps text a job fetched from the web out of memory until the bot has looked at it with the rest of the day. See [Dreaming](/docs/dreaming/#proposals-from-scheduled-jobs). A job cannot change the bot's soul either; the bot tells you when it wants a soul change, and you make it in its chat.

For memory reviews, use [Dreaming](/docs/dreaming/). Dreaming has its own controls and saves summaries in the bot's dream log.

Jobs and their delegates run in Auto when the bot uses Bypass; Manual stays Manual. They cannot message other bots, because a recipient's chat could change memory without a dream reviewing it. Their results reach you only in the bot's own chat.
