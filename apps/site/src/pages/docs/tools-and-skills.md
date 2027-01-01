---
layout: ../../layouts/Docs.astro
title: Tools, plugins, and skills
description: Configure local tools, connectors, MCP servers, and skills for your Hexbot bots.
---

Tools let a bot act in its workspace and on its own computer. Plugins are everything else a bot can use: connectors reach services Hexbot supports, MCP servers reach anything else, and skills tell a bot how to carry out particular work. Changed tools and plugins apply from your next message in the bot's chat; that one reply costs more than usual because it cannot reuse the provider's prompt cache.

## Plugins

Open **Settings**, then **Plugins**. **My plugins** lists installed MCP servers and skills alongside connected services and shared devices. Open an entry to test it, change its settings or choose which bots can use it. Search for a skill by name to find the package or connector it comes with.

### Discover

Search **Discover** for a service, an MCP server, a collection, an author or a skill. You can also add a custom server or write a skill here.

- **Skill collections.** Browse [Peter Steinberger’s Agent Scripts](https://github.com/steipete/agent-scripts), [Garry Tan’s gstack](https://github.com/garrytan/gstack), [Lauren Tan’s pstack at Cursor](https://cursor.com/marketplace/cursor/pstack) and [Theo Browne’s tstack](https://github.com/t3dotgg/tstack). Open a collection to review its source and choose skills. Searching for a specific skill preselects matching skills. Names already in use stay untouched. From gstack, Hexbot offers the five skills that work without gstack’s own setup: office hours, CEO review, weekly retro, plan and review.
- **Installation.** The daemon downloads the pinned version from GitHub, verifies its checksum and saves your selection as one package with its scripts, references and license. Only skills included in the repository are offered. Hexbot already includes `xurl`. Review third-party instructions before giving a package to a bot. Some skills depend on other skills, command-line tools, accounts or features of the original app.
- **MCP servers.** Choose GitHub, Linear or Context7 and enter a token or API key. To use another account, choose **Add account** in Discover. Give it a distinct name such as `linear-work` and enter its own credentials. For custom servers, re-enter command arguments and check the server URL. The original installation keeps its credentials and bots.
- **Bot access.** Collections and servers installed from marketplace entries start with no bots. Open them in **My plugins** to give access. Removing one account leaves the others in place. Skills use the tools and accounts available to each bot.

### Plugins as a table (experimental)

With many bots, the cards get long. Turn on **Plugins as a table** in Settings, Experimental, and Settings, Plugins opens as a table instead: every bot down the side, every plugin across the top under the account it comes from, and a box where they meet. A tick means the bot has the plugin, and a dash means only some of the row's bots do. The switch applies to that device only.

- **Add plugin.** One window with three steps: choose, connect, give to bots. Choose a Google or Microsoft account, tick the connectors you want and sign in once for all of them; set up a service with its key; or add an MCP server or a skill. What you connect becomes columns under the address you signed in with, so signing in with a second address for other connectors gives that address its own group. A connector uses one account at a time: to move one, disconnect it from its column's heading first. The last step asks which bots get it, by label, and adds your answer to the changes that wait.
- **Rows.** Bots that share a label and hold the same plugins fold into one row, such as **48 Sales bots**. A bot's label is the Label in its profile; a label only one bot has groups nothing, so bots without a shared label fold by their plugins alone, as **3 bots**. Open a row to see its bots, or choose **One row for every bot**.
- **Changes wait.** Ticking a box changes nothing yet. A bar shows how many changes wait; **Review** lists them as sentences, such as "All 48 Sales bots get Gmail", names every bot a line covers, and marks a bot's first plugin from an account. Take out any line, then **Apply**. **Undo** puts back exactly what the last apply changed. Closing Settings keeps the changes that wait; Escape asks once before it closes.
- **The field.** Type a name to find a bot, or a sentence that starts with give, take, who or what: `give Research bots Gmail`, `take GitHub from Scout`, `who has Notion`, `what does Quill have`. Hexbot says what it understood before anything is staged, and a word it can't place stops the sentence, so a misspelt name never changes other bots.
- **One bot.** A bot's name opens everything it has, account by account, with a switch for each plugin and how it differs from the other bots with its label.
- **Columns.** A plugin's heading opens the plugin, where you test, disconnect or remove it, shows only the bots with or without it, or gives it to every bot shown. An account's heading connects more from that account or hides its columns. An account whose sign-in stopped working is marked above the table with **Sign in again**: its bots keep the plugin, and nothing new is given through it until you do.
- **Keyboard.** The table is one stop for the Tab key. Arrow keys move between boxes, Space changes one, Home and End run along a row.

On a phone the table shows one account's plugins at a time.

## Local tools

Open Bot settings, Tools. Each switch controls one capability. Terminal acts on [computers](#environments): turning it on gives the bot its default computer, and turning it off takes every one. Which computers each bot works on is chosen in Settings, Devices, and Computer Use, for their screens, in Settings, Plugins.

| Tool | What it does |
| --- | --- |
| Terminal | Runs shell commands on the computers the bot may use. |
| Files | Reads, writes, and searches files. |
| Vision | Reads images you attach. |
| Voice | Speaks replies with the built-in voice, which play in the chat. |
| Message other bots | Asks another of your bots, privately, for context about you and your work. |
| Delegate | Hands a subtask to an isolated subagent. |
| Scheduling | Creates and manages reminders and recurring jobs. |

Tools execute where the daemon runs, even when you use the client app on another computer. The terminal and Computer Use are the exception: they act on the [computers](#environments) a bot works on, which can be the bots' computer or one of your own. A tool that needs something the daemon computer doesn't have is hidden from this list and from the bot until it's set up: vision needs a key or endpoint for its vision model, and voice needs edge-tts or a voice provider key. Adding or removing a provider key refreshes tool availability in connected apps. A hidden tool that was switched on is switched off the next time you save the bot's tools. Full and Headless install Python for the voice tools. Neither installs Poppler: to render PDF pages, install it on the daemon computer (`brew install poppler` or `sudo apt install poppler-utils`).

In a bot's chat, choose **+** to attach files. **Skills** and **Plugins** list what the bot can use. Pick one to add a request to the draft, then add instructions and send.

### Ask about your screen

While you work in another app, your primary bot’s face floats over the desktop. Drag it to move it. The face is on by default. You can hide it in **Settings → Appearance → Floating primary bot**.

1. Click the face. The pointer changes to a crosshair and outlines the window under it.
2. Click a highlighted window or drag over an area. A single message bar appears with a thumbnail of your selection. Use **×** on the thumbnail to remove it. Press **Esc** to cancel.
3. Type your question and press **Enter**. Hexbot sends your question with the attached screenshot and opens the mini chat. **Open full chat** expands it. Close the mini chat to return to the face.

The screenshot stays on your computer until you send. The question sends only the screenshot you selected. Files attached to an unfinished message stay with that draft. If you were writing in a different chat or room, return there to continue your draft. Expanding the mini chat keeps unsaved edits in the primary bot’s open files.

If the question fails to send or you leave during the upload, return to your primary bot’s chat. Choose **Try again** to resend the question with its screenshot, or dismiss it. If delivery is unconfirmed, check the chat before sending again. The screenshot stays out of later messages, even if you leave the chat and come back.

After a temporary disconnect, the question and screenshot reappear once Hexbot verifies the same daemon and primary bot. Hexbot keeps them in memory only. Quitting the app, changing daemons, or losing access clears them.

On a Mac, allow Screen Recording for Hexbot. On desktops without window outlines, including Wayland, drag to select an area.

In the Mac app, choose **+ → Attach recent window** to capture the most recent visible window outside Hexbot. To choose a different window, part of the screen or the entire display, use **Choose window or area…**. Hover to see a window’s outline, app and title. Hold Command to add up to eight selections, then click **Attach**. Escape cancels.

For a shortcut, open **Settings → Devices → Window screenshots on this Mac**. Allow Screen Recording and record a key combination. Press it while working in another app. Hexbot captures the active window and brings your chat forward with the screenshot beside your existing draft. If you were outside a bot's chat, Hexbot returns to the last one or opens your primary bot's chat. Remove the shortcut with the × beside it.

Select a thumbnail to check the image or use × to remove it. A window capture includes parts covered by other windows. Only the image goes to the bot when you press **Send**. Hexbot doesn't extract text from the app.

In a browser, choose **Attach screen** and pick a tab, window or screen. On a phone, use **Screenshot from Photos**. To let a bot control the screen, set up Computer Use below.

### Environments

Open **Settings**, then **Devices**. Use Map to see connections or List to compare what each device shares. Search by name, operating system or shared service. Select a computer and open **Sharing** to choose the bots that can run commands on it. Each computer you give a bot becomes one of its **environments**. While a bot runs a command or uses the screen on a personal computer, the activity line in chat names that computer. For access to a single app such as Notes, see [Mac apps and phone services](/docs/devices/). You can leave terminal access off.

On a Mac, open **Settings → Devices → Computer Use permissions**. Drag **Hexbot Computer Use** from the guide into both **Accessibility** (called **Device Control and Data Access** on newer Macs) and **Screen & System Audio Recording**. Turn it on in each list. **Allowed** means macOS has given the helper both permissions. Choose the Mac in **Devices**, turn on **Computer Use here** and choose bots under **Sharing → Computer Use**. On a paired Mac you can also [approve a bot’s request in chat](/docs/devices/#ask-from-chat).

If you previously allowed Hexbot or Hexbot Client Nightly, the new helper needs its own permission. Leave Screen Recording on for the main app if you attach window screenshots yourself.

When a bot acts on your desktop, a colored pointer with its face shows where it’s working. The pointer fades after a few seconds and lets your clicks through.

On a Mac, you can ask a bot to work on a particular display or in a specific window. For example, ask it to “Check the download in the Safari window behind Mail and leave Mail in front.” The bot can see a covered window and use buttons, text fields and scrolling where the app supports those actions through Accessibility. If a control is unavailable, the action stops. You can also ask the bot to bring a window forward, drag it by its title bar or move it to another display. The same app approvals apply.

On a Headless Mac, run `hexbot devices permissions` to check both permissions and see the path to **Hexbot Computer Use**. If either permission is missing, in **System Settings → Privacy & Security**, open each list, click **+**, press **Command-Shift-G** and paste the path. Turn on the helper in both lists and run `hexbot service restart`. The bots’ computer and other platforms use [Cua](https://cua.ai).

- **The bots' computer** (suggested): a computer of their own, apart from yours, described [below](#your-bots-computer). Commands and saved vault fills run there without a sandbox or prompts in Auto because it is easy to reset; Manual asks first.
- **This computer**, the one the daemon runs on, such as a Mac mini or a Linux server: commands in chats and rooms can use the internet and write outside the workspace under the [approval rules](/docs/approvals/) (on Windows, only in Bypass for now), and **Computer Use here** shares its screen with bots that have Computer Use (unavailable when the daemon itself runs on Windows, along with the bots' computer's desktop and Vault fills).
- **Your computers** are paired desktop apps. On the computer you want to add, open **Settings → Devices**. Turn on **Computer Use here** for the screen, **Share terminal** for commands, or both. Confirm on that computer. On a Mac, follow the permission guide for **Hexbot Computer Use**.
- Under **Sharing**, choose bots separately for **Computer Use** and **Terminal**. A bot can use a screen without running commands. If a bot with Custom access needs the Computer Use plugin, Hexbot asks before turning it on. This also activates any other shared screens already assigned to that bot. When you upgrade a paired computer, choose its screen access again. Your terminal choices stay in place. On older clients the terminal choice still controls both.
- Keep Hexbot open on the paired computer. From the menu bar or notification area, choose **Stop bots on this computer** to end access. Commands on it run as you. Auto reviews each command, Manual asks each time and Bypass runs commands without asking.

On this computer's desktop and on your computers, a bot asks the first time it uses each app: **Allow for now** for the conversation, or **Always allow**. Settings, Devices lists the always allowed apps and takes them back. Bypass asks for no app. Terminals (and apps with one of their own, such as Docker Desktop), editors, coding agents, script and launcher apps, remote desktops, a browser's developer tools and Hexbot itself never take a bot's input, in any mode, and a bot can't open files or links there, since the app that opens them can't be checked; commands go through the terminal and its approvals instead. Without the app, `hexbot computers` lists them, `give` and `take` change a bot's computers, and `vm on|off` and `host desktop on|off` change the rest; `hexbot plugins assign connector computer_use` chooses the bots with Computer Use.

### Your bots' computer

By default your bots share one Linux virtual machine with a desktop, browser and terminal. The VM runs on the computer hosting Hexbot. Install QEMU there and run `uv tool install cua`. When setup starts the VM, Cua downloads the image. The first start can take a few minutes. A headless server can host the same desktop.

Open **Settings**, **Devices** to turn the VM on or off, reset it or choose its size. Bots can change files and software throughout the VM, so use separate device permissions for files and apps on your own computers. If you opted out of a VM during installation, your bots use the daemon computer’s terminal. You can enable the VM later. Existing desktops are kept until you reset them.

Open the side panel's Computer tab to watch the screen live; on the phone, tap the computer button at the top of a bot's chat. A bot's tab shows the screen once that bot works on the bots' computer with Computer Use: **Turn on Computer Use** there gives it both, and while **Use the bots' computer** is off in Settings, Devices, the tab says so instead. Each bot that works on it has a cursor with its face, which moves to where it clicks and types, and the line under the screen says who is doing what. Bots take turns one action at a time. The computer keeps whatever you and your bots leave open, so a bot works in a new tab or window of its own and leaves the rest as it is; a page left on the screen never stops a bot or a scheduled job. Click the screen to open it large and use it alongside them: your clicks and keys go to the computer while the bots keep working. To have it to yourself, choose **Pause bots**; they stop after the action they're on and wait until you choose **Resume bots**. The tab's menu restarts the computer, turns it off, or resets it to a fresh one. It also sets the screen's quality on this device: **Auto**, the default, streams as sharp and smooth as your connection allows and drops to no less than 720p at 30 fps when it is slow; or hold 1080p or 720p at 60 or 30 fps. The phone has the same choice on the computer card. The screen plays only over a secure connection: through Hex Connect, or in Hexbot on the daemon computer. A phone or app paired at a plain `http://` address on your network says so instead of showing it. Settings, Devices sets its size (small, medium or large); a new size applies after Reset. Without the app, `hexbot computer` shows it, and `on`, `off`, `restart`, `reset`, `pause`, `resume` and `size` change it.

The **Working directory** is the bot's workspace. Choose a project folder outside `~/.hexbot`; the daemon refuses its own data directory as a workspace. [Approvals](/docs/approvals/) explains sandbox access, network requests, and credential protection.

### Open a web app running on the bots’ computer

Ask a bot with **Terminal** access to the bots’ computer to host a web app. For example, “Build a status page, run it on your VM and send me a private link.” Open the link in its reply from any signed-in client. Away from home, connect to the daemon with [Hex Connect](/docs/connect/) or [Tailscale](/docs/tailscale/). You don't need to open a port on your router.

- The desktop app opens a separate window. Its title shows a temporary address on this computer that local HTTP tools can use while the window is open. Closing the window closes that port.
- A browser or phone opens a sandboxed page. Keep the browser address private. Anyone with that temporary address can reach the app while the link is valid. Ask the bot to use relative links for files, API calls and WebSockets. Use desktop for apps that need custom request headers, cookies, browser storage or paths starting with `/`.

Previews block downloads and pop-ups. Save your work before closing the window or reaching the one-hour limit. Open the chat link again for a fresh connection. The service keeps running when you close the page. Ask the bot to stop it when you're done. If it restarts, use the new link.

## Connect outside services

Connectors are the services Hexbot supports: web search, Google's and Microsoft's services, Notion, GitHub, and X search. Google and Microsoft have a connector for each service, such as Gmail, Google Calendar, Word or OneDrive, and you connect the ones you want by signing in rather than with a key; see [Google and Microsoft](/docs/google-and-microsoft/). Anything else connects as an MCP server. The [tool catalog](/tools/) lists the capabilities.

Open **My plugins** to see each configured service, its account and the bots that have it. Choose a bot at the top of the desktop page to manage that bot's access. To connect more services, choose **Discover** and open a card. You can also set one up in Bot settings, Connectors. A connector must be ready and on for a bot before its tools appear in that bot's chat.

Your Notion key stays with the daemon. Hexbot adds the key to each request. The bot and its commands never see it. Use **...** and then **Connections** on a Notion page to share it with the integration. Reading and searching run in every approval mode. [Auto](/docs/approvals/#connectors) checks each request to make changes. Several blocks added in one request get one review. Manual asks about changes and Bypass runs them.

GitHub works the same way, with a fine-grained personal access token you make on GitHub and paste in its settings. The token stays with the daemon: a bot reads and works on your repositories, issues and pull requests through Hexbot, and its commands never have the token. Reading runs in every approval mode. Anything that changes GitHub, such as opening an issue, commenting or reviewing, runs in Bypass, is checked first in Auto, and asks you in Manual. A bot reaches only the repositories and permissions you gave the token, so give it no more than bots should have.

X search runs without an approval card once you give it to a bot. It can only read public posts. Pick a provider in its settings. **SuperGrok or X Premium+** uses the same sign-in as the xAI model provider. **xAI API** takes a key from the xAI console. Grok searches X and answers with the posts it cites. **X API** takes a bearer token from the X developer console and returns posts directly from X. X bills each post it returns. Searches older than seven days use X's full archive.

**Signed in** means a subscription sign-in is saved but not yet tested. **Connected** means an authenticated probe answered. **Key saved** means Hexbot stored the key but has not verified it with a live probe. **Ready** means the provider needs no key. Use the connector's test action if a service stops working, and check its reported error before replacing credentials.

### Web search

Web search works without an account. By default Hexbot runs SearXNG, a free search engine that asks Google, Bing and others for you, in Docker on the daemon computer: the first start downloads about 100 MB, and it listens only on that computer. It starts with your bots' first search and stops with the daemon. Hexbot uses whatever Docker is running there but never starts Docker for it. Until SearXNG runs, as on a server without Docker, searches go to Tavily's free tier, then Wikipedia. Settings, Plugins, Web search says which: **Ready · SearXNG**, or why it isn't running yet.

You can choose another provider there. Wikipedia and Marginalia need no key: Wikipedia searches Wikipedia only; Marginalia finds the small, independent web, and its shared key is often busy, so ask Marginalia for a free key of your own. Tavily works without a key at lower limits. Exa, Brave, Firecrawl, Parallel and Keenable need yours. If you already run SearXNG, enter its URL there instead; it must allow JSON results. **Connect and test** starts the SearXNG Hexbot runs, or tries yours, and says what it found before you click **Done**. On the phone, **Save credentials** does the same.

To read a page, a bot uses the provider's own reader when it has one. Otherwise Hexbot fetches the page itself, with the same rules about private addresses as every other fetch, and turns it into text. A page that draws itself with JavaScript reads thin that way; the bot can open it in its computer instead.

Removing the keys returns web search to SearXNG, and every bot keeps it. To keep SearXNG off the daemon computer, set `web.searxng.docker: off` in `~/.hexbot/config.yaml`.

Your model provider and your connectors may bill separately. A model key does not set up X search's X API, which X bills per post; a SuperGrok sign-in serves both xAI models and X search.

## Speak instead of typing

Voice turns what you say into text. It is for you alone, so no bot can use it. Install it in **Settings, Plugins**, where it is the one card under **For you**; nothing downloads until you choose a model or a service. Settings, Voice appears once it is installed, and the microphone button once you choose a model or a service there. **Uninstall** on the same card removes its keys, choices, runtimes and models.

Press the microphone button beside Send and speak. Bars show that the microphone hears you. Press **Done** and your words go into the message where the cursor is, for you to edit; Hexbot never sends them for you. **Cancel** throws the recording away and keeps your message. On a computer, Enter is Done and Esc cancels. A recording can be up to 5 minutes.

Settings, Voice says what is in use and where your recordings go. Looking through its tabs changes nothing.

- **Local** runs on the daemon computer, on a Mac or on Linux. First pick the runtime, the engine that runs the model. Hexbot offers only those your computer can use and suggests the quickest:
  - **ONNX Runtime** runs on the processor anywhere, and runs every model but the NVFP4 Whisper.
  - **whisper.cpp** uses a Mac's graphics chip, and the processor on Linux. On a Mac it needs macOS 13.3 or later.
  - **Neural Engine** uses an Apple silicon Mac's NPU through Core ML, with the least power, on macOS 13.3 or later. The first run after a download prepares the model for your Mac, which can take a few minutes.
  - **MLX** uses an Apple silicon Mac's graphics chip, on macOS 13.5 or later, and installs about 500 MB of Python packages of its own.
  - **vLLM** is for Linux with an NVIDIA card from the RTX 20 series (Turing) or later, and installs about 8 GB of Python packages of its own. On a Blackwell card it also runs a 4-bit NVFP4 Whisper.

  Then pick a model. Each runtime lists only the models it can run: **Parakeet v3** (fast, 25 European languages), **Parakeet v2** (English only, the most accurate in English), **Whisper large-v3-turbo** (about 99 languages), **Whisper large-v3** (the most accurate Whisper, slow), **Whisper small** and **Whisper base** (small and quick, less accurate), **Moonshine base** (tiny, English only) and **SenseVoice Small** (Chinese, Cantonese, Japanese, Korean and English). Each row says how much it downloads, the runtime included the first time. The first one you download is the one Voice uses. If something else already works, downloading a model doesn't switch to it: choose it once it is downloaded.

  **Keep the model in memory** decides how quick a recording is against how much memory Voice holds: **until each recording is done** (the default, which waits a moment for the model each time), **until it is unused** for 5, 15, 30 or 60 minutes, or **always**, which loads it as soon as you choose it and whenever the daemon starts. **Free memory** lets go of it now.
- **Your server** is any server with an OpenAI-compatible `/audio/transcriptions` address, as the daemon computer reaches it. For Ollama, enter `http://127.0.0.1:11434/v1` and the name of a model that accepts audio. Use HTTPS for a server beyond a network you trust. A key saved for one server is never sent to another, so enter the new server's own key if it needs one.
- **Cloud** is OpenAI, Groq, ElevenLabs or Mistral, with an API key. The key is for Voice alone, apart from a model provider's. A ChatGPT plan doesn't cover Voice. The service may charge for each recording.

Hexbot sends a server or cloud service one second of sound before using it. If that fails, nothing changes and what you had keeps working. **Test** does the same with what is in use, and really runs a local model. **Turn off** removes Voice's keys and server and keeps Voice installed and its downloaded models.

Recordings go only to what you chose. If it fails, Hexbot says so and never tries another, so with a local model your voice doesn't go to a cloud service. From a phone or another computer, it still travels to your daemon. Hexbot doesn't keep recordings; a cloud service follows its own terms.

Browsers allow the microphone only over HTTPS or on the daemon computer itself. On another computer, use the app or open Hexbot through Hex Connect. If the microphone is blocked, allow Hexbot in your system or browser settings.

## Add an MCP server

For a custom server, choose **Add MCP server** in **Settings → Plugins → Discover** or in **Bot settings → Connectors**. Enter a name and a **Command or URL**. A command launches a local server on the daemon computer; an HTTP URL connects to a remote server. Make sure the local command and its dependencies exist on that computer. SSE-only servers are not supported.

From Settings, Plugins, add a line on what the server is for and, if your bots need know-how to use it, a skill: which tools to call, in what order, and what to avoid. The custom server and its skill are installed together as one package for the selected bot or, by default, every bot. Then open the server to add the values it needs: environment values for a command, headers such as `Authorization` for a URL. Values stay on the daemon, and Hexbot shows only their last four characters. A server with an empty value shows **Needs** and the value's name. Removing a package removes its server and skills for every bot.

Some servers ask you to sign in with your browser (OAuth). Hexbot notices when you add one and shows **Needs a sign-in**. Open the server and choose **Sign in**, then allow what you want bots to do. Bots get the server once you are signed in. On another computer or a phone, the browser can end on a page that doesn't load: copy that page's address and paste it into Hexbot. If the server itself runs on the daemon computer at a `localhost` address, sign in there. From a terminal, use `hexbot plugins sign-in NAME`. The sign-in stays on the daemon, and bots never see it. Hexbot renews it when the service allows that; otherwise the server shows **Sign in again**, and its bots keep it once you do. **Sign out** deletes the sign-in, and also ends it at the service if the service supports that. A service that does not let apps register themselves needs a token instead: add it as an `Authorization` header.

Each installation has its own server name on the daemon. A server you add from a bot's settings goes to that bot; give it to other bots with their own switches or with `hexbot plugins assign connector mcp:NAME BOT ...`. A new bot starts with no servers. The bot's chat can use a server from your next message after you add or enable it. Removing a server removes it for every bot, so check whether another bot uses it first.

Use the server's own instructions for credentials and permissions. Its tools can act on the account you give it, and outside-service calls follow that service's rules. Local file protections do not limit what an authenticated service can do in its own account.

## When a bot asks for a plugin

A bot that needs a service it can't reach yet can find an MCP server for it and ask to install it, guided by the bundled `mcp` skill. It shows a card in its chat with the plugin's icon and name: you see what the server runs, every value it passes, and the skills it adds, and choose **Install** or **Not now**. Hexbot asks every time, even in Bypass, and a scheduled job can't install anything. A bot can't hand a server your stored keys. A plugin a bot installs is on for that bot only, also when you add bots later. If it needs a token, the bot leaves the value empty and you can fill it in on the card, now or later.

A bot can also ask to turn on a plugin that is off for it, which shows the same card with **Turn on**, and turn one off for itself without asking. Your primary bot can do all of this for any of your bots from its own chat, and remove packages, always asking first.

Try asking your primary bot to “Turn on grill-me for Math, English and Biology” or “Turn off grill-me for all my bots”. One card lists the bots whose access would change. Deselect any you want to leave alone, then approve once. **Not now** leaves everyone’s access unchanged. Bots you add later keep their own settings. A connector key entered here is saved only for the selected bots. An MCP server shares one key. If saving it would activate access for other bots, review the server in **Settings**, then **Plugins** first.

When a plugin needs a key, such as a Notion API key or an MCP server's token, the bot shows a **Connect** card instead of sending you to Settings. Choose **Connect** and paste the key. The card shows **Saved**: Hexbot keeps the key as Settings, Plugins would, tests the plugin, and the bot tells you whether it works. Where a connector has several providers, such as web search, the card lets you pick one. What you type goes from your app to the daemon; it never appears in the conversation, in the bot's history, or in what is sent to the model provider. **Get one** opens the page where the service hands out keys.

## Choose skills

Hexbot gives each bot only the skills it needs, so its conversations stay short:

- **Built into Hexbot**: a few skills every bot has, for Hexbot's own tools: `computer-use` for the bots' computer, `mcp` for installing MCP servers, `skill-creator` and `skill-installer` for writing and installing skills, and `pdf` for PDF files. You can turn one off for a bot, but not change or delete it.
- **Skills that come with a connector**: a bot has these while it has the connector. Excel brings `xlsx`, Word `docx`, PowerPoint `powerpoint`; each Google connector brings `google-workspace` and each Microsoft one `microsoft-365`; Gmail, Outlook and IMAP mail bring `email`; X search brings `xurl`, and web search `blocked-page-recovery`. Open a connector in Settings, Plugins to see its skills.
- **Yours** are skills you add in **Settings → Plugins → Discover**. Choose **Add skill** on desktop or **Create skill** on a phone. Write when to use it and the instructions, or load a `SKILL.md` on desktop. It starts on for the bot you are looking at, or for every bot. A skill can't take the name of one built into Hexbot.

Open Bot settings, Skills to see a bot's skills and turn them on or off. A connector's skill says which connector it comes with until the bot has it.

Some skills need something on the daemon's computer first: a program such as `xurl`, a key such as `NOTION_API_KEY`, or a particular operating system. Until it is there, the skill is hidden from bots, and Bot settings, Skills says what it needs.

A skill a bot writes for itself stays private to that bot. You can share a private skill from a bot into the library. A bot can also put skills in a package, which asks you first; the built-in `skill-creator` skill shows it how, and `skill-installer` how to install one someone else wrote after reading it. A skill can guide a workflow, but it does not supply credentials or make a disabled tool available.

The chat lists each skill's name and description, and the bot reads the full instructions only when it needs them. Turning a skill off or editing it takes effect the next time a bot reads it; a skill added later appears in the list after the chat next summarises older messages. Read a skill's instructions before relying on it for unattended work.
