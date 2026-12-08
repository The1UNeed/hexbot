# Hexbot — agent guide

Read this before changing anything. It is written for coding agents (Claude
Code, Codex, Cursor) and for people; `CLAUDE.md` imports it.

## What Hexbot is

Hexbot is a self-hosted multi-agent desktop app. Named **bots**, each with a
face, a model, skills, and its own memory, talk to you and to each other in
**rooms**. A Rust **daemon** runs Pi agent sessions and serves a WebSocket API plus a
web UI; an Electron **app** connects to it over LAN, Tailscale, or **Hex
Connect**. The native daemon is in `backend/hexbot-core/`, with pinned Pi and
its private extension in `backend/pi-runtime/`. The tiny
`backend/python-handoff/` package hands existing Python background services
over to the native daemon.

Three facts shape most decisions:

- **Rust owns the daemon; Pi runs the agent loop.** New daemon behaviour goes
  in `backend/hexbot-core/`; the private Pi extension adapts tools and events.
  The existing frontend contract stays in `apps/`.
- **Prompt caching is sacred.** A section is one persistent Pi session
  that reuses a cached prefix every turn. Do not mutate past context, swap
  toolsets, or rebuild the system prompt mid-conversation. Two exceptions.
  After a compatible section compacts, refresh its prompt only if the next
  provider request starts a new run. This picks up the bot's current name,
  soul, memory, About you, teammates, and skill catalog. If the active run
  resumes first, keep its prompt until another compaction. And because a
  bot's chat never ends, when the bot's tools, connected servers or
  computers (which ones, and what each offers) change, including when it
  becomes the primary bot, or an update changes Hexbot's own tools, the
  chat is rebuilt with
  them at its next message (`tools_stale` in `runtime.rs`); that one request
  misses the cache. Rooms, threads between bots, jobs and delegates keep what
  they started with.
- **One product, two packages, three channels.** Full package (app plus
  daemon) and client-only package (app alone) are build-time editions
  (`HEXBOT_EDITION`). The installer offers them as Full and Client, plus
  Headless: the daemon alone from its native archive, which is an install
  option and not an edition. Stable, Nightly, and Dev are release channels
  (`--channel` in `scripts/desktop/dist.mjs`). Never mix editions or install
  options with channels.

## Glossary

Use these words consistently in code, UI copy, docs, and commit messages.

- **Hexbot**: the product. Not "Hexybot". Package and CLI name `hexbot`, home directory `~/.hexbot`.
- **Daemon**: the Hexbot server process (`hexbot serve`) that runs bots, rooms, memory, tools, and serves the WebSocket API and the web UI. A daemon belongs to one person: no invites, roles, or other accounts. One person may run several daemons and switch between them; rooms with other people go through Hex Connect.
- **App**: the Electron desktop shell in `apps/desktop/` hosting the React bundle from `apps/web/`. The same bundle is served by the daemon to LAN browsers.
- **Full package**: the app with a local daemon. **Client-only**: the same app connected to a daemon elsewhere. Together, the two **editions**. The installer and its UI call them **Full** and **Client**.
- **Headless**: the install option for the daemon alone, without the app: the native runtime in `~/.hexbot/runtime`, a launchd or systemd user service (`hexbot service`), and the `hexbot` CLI in `~/.local/bin`. Used from another computer with Client or Full. Not an edition. Internal id `headless`.
- **Installer**: the one installer for Headless, Client, and Full, with two ways in: the terminal installer (`curl -fsSL https://hexbot.app/install.sh | sh`, which runs `hexbot-install`) and the windowed **Hexbot Installer** (.dmg, AppImage). Both use the engine in `backend/hexbot-installer/`, read `install/<track>.json` on the update server, download only the chosen option, and on a second run offer Update or repair, Change, and Uninstall. `~/.hexbot` is kept unless the user asks to delete it.
- **Channel**: how a build is named and published. **Stable** (tagged `v<version>`, updatable; named `Hexbot [alpha]` while the version is `0.x`), **Nightly** (`Hexbot Nightly`, daily from `main`, updatable on its own track), **Dev** (the source tree). See `docs/channels.md`.
- **Track**: the channel an installed app takes updates from, Stable or Nightly. Defaults to the channel the build came from; the user switches it in Settings, Updates.
- **Update server**: `updates.hexbot.app`, a Cloudflare R2 bucket holding every package, the electron-updater feed files, the native daemon archives, and the installers with their `install/<track>.json` manifests. Written only by `release.yml`.
- **Bot**: a named agent with its own soul, model, skills, and memory. One bot profile with independent Pi conversations managed by the daemon.
- **Chat**: your one ongoing conversation with a bot, like a contact in a messaging app. A bot has exactly one chat with you; it never ends, and summarising older messages keeps it going. There is no new chat, archive, or delete; deleting the bot deletes it. Dreams run out of sight and post nothing in it; reports an earlier version posted stay.
- **Primary bot**: the one bot that looks after the others, created by onboarding as **HexBot** (handle `hexbot`, which no other bot may take). In its own chat it can create, change, and delete bots, manage rooms, schedule jobs for any bot, and change settings; deleting anything and changing settings, approval modes, or working folders always ask, even in Bypass. It cannot be deleted. An install from before it adds HexBot or promotes a bot once. Internal column `bots.is_primary`. UI copy says "primary bot", since the user may rename HexBot.
- **Heartbeat**: every bot working through its own checklist, `HEARTBEAT.md` in its profile, every 30 minutes, day and night, without reading its chat. The user writes the checklist, and the bot keeps it from its chat. It posts in the bot's chat only when something needs the user, with a notification on their app, browser, and phone. A heartbeat runs unattended like a scheduled job and only reads; an empty checklist runs nothing. It replaced the primary bot's check-ins and wake-ups; an earlier **Check-ins** conversation stays until the user deletes it. Internal names `heartbeat`, `hexbot_heartbeat`, `hexbot_notify`.
- **Section** = **conversation** = **thread**: the daemon's name for one persistent Pi session with its own context window: a bot's chat, a room conversation, or a thread in which one bot messages another, usually for context the other has about the user. UI copy says chat, room, or conversation, not section.
- **Room**: a group chat with one or more humans and any number of bots. May have a **main bot** that responds when nobody is @-mentioned.
- **Discord**: a bot joins Discord servers as its own Discord app. Discord is turned on for a bot in Settings, Plugins, which opens the bot's settings, Discord, where it is connected with a token from the Discord Developer Portal; a bot's settings show Discord only while it is on. How a bot acts is its **mode**, set for the bot and changeable for each server: **Mentions only**, **Mentions, reads along** (the default), **Active member** or **Answers everyone**. The first time someone mentions it in a channel, or anyone writes where it is an active member or answers everyone, the channel becomes a **Discord room**: everything said there lands in the room, the room engine decides who answers, and each bot replies in Discord as itself. A bot that reads along can read its server's other channels and threads (`hexbot_discord`), never another server's. The app shows a Discord room read-only. People there are not the owner, so a Discord room stays Manual with no main bot, and its bots have only notes, the web and their server, without memory or About you; their notes wait for the dream as untrusted proposals (`SECURITY.md`). Direct messages are not read. Internal names `discord.rs`, `hexbot.discord.*`, `discord_bots`, `discord_channels`, `discord_plugin`, `discord_guilds`.
- **Turn**: one user message and everything the bots do in response. The room turn engine (`backend/hexbot-core/src/rooms.rs`) decides who speaks.
- **Soul**: a bot's persona, the `SOUL.md` in its profile. The user and the bot both edit it; the bot says so when it does.
- **Visual**: an interactive HTML page (chart, table, diagram, mockup) a bot shows in its chat with `hexbot_show_html`. It sits in a bubble above the bot's final reply, in a sandboxed frame, and can open beside the chat as a tab. Not available in rooms.
- **Tag**: something a message names that you can click: a web page, a bot, a file, a room, a bot's scheduled jobs, a Settings page, a plugin, or a skill. A tag is a Markdown link whose target says what it is (`https://…`, `@handle`, an absolute path, `hexbot:room/<name>`); the daemon's prompt teaches bots the list. A web page opens in the browser, a file beside the chat, a bot's name the conversation between it and the bot that named it, scheduled jobs in the mobile app only. One parser for both apps, `apps/web/src/lib/tags.ts`.
- **Reaction**: one emoji on a message in a bot's chat: yours on what the bot said, the bot's on your latest message. One a side per message. It never changes the conversation the model holds; yours reach the bot with your next message. Not available in rooms. Internal names `reactions.rs`, `hexbot_react`, `hexbot.reactions.*`.
- **Plugin**: anything a bot can use beyond its own tools, all in Settings, Plugins, on three tabs, where the user chooses the bots that get each one: a **connector** (a service Hexbot supports, such as web search, Gmail or Notion, set up with a key or a sign-in), an **MCP server** (one the user or a bot adds), or a **skill**. Hexbot bundles few skills: the ones for its own tools and PDF files are on for every bot, and the rest come with a connector, such as `xlsx` with Excel, so a bot has them only while it has that connector. A bundled skill can be turned off but never changed, deleted, or added again under its name; the user adds their own in Settings, Plugins, Skills. Connectors are cards: the ones connected first, with their account and bots, then the ones each account or kind of service still offers; servers and skills are rows. Opening one shows what bots can do with it, how it is connected, and a switch for each bot. Every one has an icon: a brand glyph where one fits, otherwise a plain one; skills the user or a bot writes share one. A **plugin package** installs an MCP server with the skills that explain it, or several skills, as one, in `~/.hexbot/plugins/<name>/`. A bot asks for a plugin with `hexbot_plugins`; installing or turning one on always asks the user, even in Bypass, and puts it on for that bot only. The primary bot can do the same for any bot from its own chat and remove packages. Internal names `plugins.rs`, `hexbot.plugins.*`.
- **Voice**: speaking instead of typing. The microphone button beside Send records, and the words go into the composer to edit; it never sends them. While it records, a bar with the user's voice as moving bars takes over the composer, with Cancel and Done. It is the user's and no bot's, so no bot can hold it, but it is installed from Settings, Plugins, on a shelf of its own, For you: only then does Settings, Voice appear, and the microphone only once a provider is chosen there. No package ships its engines or models; uninstalling removes its keys, choices, runtimes and models. Settings, Voice says what is in use and where recordings go. The user chooses one provider: a model on the daemon's computer (Parakeet v3 and v2, Whisper large-v3-turbo, large-v3, small and base, Moonshine, SenseVoice, or an NVFP4 Whisper), their own OpenAI-compatible server (such as Ollama), or OpenAI, Groq, ElevenLabs or Mistral with a key of Voice's own. A local model runs in the **runtime** the user picks among those the computer can use: **ONNX Runtime** (sherpa-onnx), **whisper.cpp**, the Mac's **Neural Engine** (whisper.cpp with Core ML), **MLX**, or **vLLM** on an NVIDIA card. The user also chooses how long it stays in memory: until each recording is done (the default), until it is unused for 5 to 60 minutes, or always. Audio goes only to that provider: a saved key never chooses one, and a failure never falls back to another. A server or service takes over only once it has transcribed one second of sound, and a key saved for one server is never sent to another. Keys stay in the daemon's own `.env`, never a bot's. Every app sends a 16 kHz mono WAV, up to 5 minutes. A local model and its runtime download when the user asks, without replacing a provider that works, pinned and checksum-verified (Python packages by hash), into `~/.hexbot/voice/`, and run in a child process that speaks over its standard input and output (`hexbot voice-worker`, or the runtime's Python), never a server listening on the network; vLLM's listens on 127.0.0.1 with a key of its own. It is not the Voice tool, which speaks a bot's replies. Internal names `voice.rs`, `voice_local.rs`, `voice_worker.rs`, `assets/voice.json`, `assets/voice_mlx.py`, `voice_input`, `hexbot.voice.*`.
- **Plugins as a table**: an experimental second form of Settings, Plugins, off until switched on in Settings, Experimental, on each device by itself. Every bot runs down, every plugin across under the account it comes from, and a box is a grant. Bots that share a **label** (the Label in a bot's profile, the daemon's `title`) and hold the same plugins fold into one row; a label only one bot carries groups nothing, so bots without a shared label fold by their plugins alone, as "3 bots". A change is staged, reviewed as sentences, applied with one `hexbot.plugins.set_bots` per plugin, and undone exactly. Its field also takes a sentence ("give Research bots Gmail", "who has Notion") and refuses any word it cannot place. Plugins are added on the same page: **Add plugin** walks three steps, choose, connect, give to bots. An account is signed in to there, alone or with several of its connectors in one sign-in, what it connects becomes columns under its address, and the bots chosen for it are staged like any other change; an MCP server or a skill added there starts with no bot, for the same reason. A plugin's own window, from its column's heading, holds its connection and never its bots. The grouping, staging and sentence are pure and shared by both apps (`apps/web/src/lib/plugin-access.ts`, `plugin-sentence.ts`), as is what Add plugin offers (`offersOf`); the pages are `apps/web/src/app/settings/plugins-access/` and `apps/mobile/src/screens/PluginAccess.tsx`.
- **Computers**: the places a bot works, its **environments**, in Settings, Computers, where the user gives each computer to the bots that may work there: the **bots' computer** (the shared Cua sandbox, `vm`, suggested), **this computer** (the daemon's own, `host`: commands in the OS sandbox), and **the user's computers** (`device:<id>`: a paired desktop app on another computer whose user turned on Let bots work here there; online only while it is open). A bot's terminal runs in every environment it has. Setup asks where bots work; a new bot gets the bots' computer when Cua can run it, and this computer as setup chose. An install that had bots before computers never saw that question: its first start gives every bot the bots' computer and Computer Use (they all had Computer use there) and writes down that new bots keep this computer's terminal, when the daemon's default toolsets include it. A bot names a computer in `computer` on bash and computer_use; the list freezes with its tools, so a computer coming or going never changes the prompt, and every call checks the grant again. On the bots' computer commands and saved vault fills run without the sandbox or prompts in Auto and Bypass (Manual asks); on a user's computer Auto checks every command. A phone can't be a computer. Internal names `machines.rs`, `hexbot.computers.*` (a bot's environments are each computer's `terminal` list), `apps/desktop/src/main/computer.ts`.
- **Computer Use**: a connector, in Settings, Plugins, turned on for each bot like any other, that lets the bot see and use the screens of its environments with the `computer_use` tool: the bots' computer always, this computer once its desktop is shared through Cua (Computer Use here, in Settings, Computers), and a user's computer while its app has Computer Use here on. The bots' computer is one Cua sandbox per daemon, a Linux desktop separate from the user's, where bots run code, install programs, browse and use apps first; it replaced the Code execution, Browser and Cloud browser tools. Desktop actions on this computer and the user's computers ask once per app, for the conversation or always, like Codex and Claude; terminals (and apps with one of their own), editors, coding agents, script and launcher apps, remote desktops, a browser's developer tools and Hexbot itself never take a bot's input. Settings, Computers holds the bots' computer's size and controls; a bot's Computer tab shows its screen. Internal names `computers.rs`, `computer_use` (the connector, and `computers.computer_use` listing its bots), `hexbot.computer.*`.
- **Vault**: what a user saves for their bots, in Settings, Vault: **logins**, **API keys**, **SSH keys** and **identities** (name, address, documents), in one KeePass (KDBX 4) file per user, `users/<id>/vault/vault.kdbx`, whose key is in the OS keychain or an owner-only key file; KeePassXC opens it, SSH keys included. The vault tool never returns a secret to a bot (though fields left visible on the shared desktop can still appear in later screenshots). With `hexbot_vault` it lists what it may use, has the daemon type a login or an identity's fields into a page on the bots' computer (automatically in Auto and Bypass, asking first in Manual), makes SSH keys, and gives API keys and SSH keys to a command on this computer through the bash tool's `vault` (an API key as its environment variable, an SSH key through an `ssh-agent` for that command), which asks or is reviewed every time. When none fits, it shows a **sign-in card** or a **key card** in its chat, and what the user types there is saved for every bot. Each item shows its site's own icon, which the daemon fetches from the site once and keeps in the vault, or two letters of its title. The user, or the primary bot from its own chat, chooses which bots get each item. It was called Passwords: older vaults move from `users/<id>/passwords/` on first use, and apps from before keep `hexbot.passwords.*`. Internal names `vault.rs`, `vault_icons.rs`, `runtime_vault.rs`, `hexbot.vault.*`.
- **Google and Microsoft connectors**: one connector for each service, so the user connects only the ones they want: **Gmail**, **Google Calendar**, **Google Drive**, **Google Docs**, **Google Sheets**, **Google Slides** and **Google Tasks**; **Outlook**, **Outlook Calendar**, **OneDrive**, **Word**, **Excel**, **PowerPoint** and **Microsoft To Do**. Each is connected by signing in on the daemon in Settings, Plugins (Microsoft with a device code, Google with a browser that returns to the daemon or an address pasted back), alone or several of one account in one sign-in, and asks only for the permissions it needs. A connector's grant stays in `accounts/<connector>.json`, which bots' tools can't read except in Bypass (`SECURITY.md`). Mail, calendar, tasks, files, documents, spreadsheets and presentations each have one tool that serves the Google connector and the Microsoft one (`hexbot_mail`, `hexbot_calendar`, `hexbot_tasks`, `hexbot_drive`, `hexbot_documents`, `hexbot_spreadsheets`, `hexbot_presentations`). Reading runs in every approval mode; a change runs in Bypass, is checked first in Auto, and asks in Manual, like a connector's. Own chat and scheduled jobs only. They replaced the Google Workspace and Microsoft 365 connectors, which did mail alone and are now Gmail and Outlook. Internal names `accounts.rs`, `runtime_accounts.rs`, `runtime_workspace.rs`, `calendar.rs`, `tasks.rs`, `drive.rs`, `docs.rs`, `sheets.rs`, `slides.rs`, `word.rs`, `excel.rs`, `powerpoint.rs`, `hexbot.accounts.*`.
- **Email**: Gmail, Outlook and IMAP mail, through their connectors. A bot searches and reads mail and writes a **draft card** in its chat: the user edits it, then sends it or saves it to Drafts, and the card settles once the mailbox took it. The mail tool can't send any other way, in any approval mode. Internal names `mail.rs`, `runtime_mail.rs`, `hexbot_mail`.
- **IMAP mail**: the connector for any other mailbox, such as iCloud Mail, Fastmail or Yahoo Mail, set up in Settings, Plugins with an address and an app password, plus servers for a service Hexbot doesn't know. They are connector fields in `.env`, which bots' shells can't read except in Bypass; the daemon opens every IMAP and SMTP connection. Reading uses IMAP and never marks mail read; the draft card sends with SMTP and files a copy in Sent, or saves to Drafts. TLS is required and verified, except for a bridge on the daemon's own computer. Internal names `imap.rs`, account `imap`.
- **CalDAV calendar**: the connector for any other calendar, such as iCloud Calendar, Fastmail or Nextcloud, set up in Settings, Plugins with a user name and an app password, plus a server for a service Hexbot doesn't know. It serves `hexbot_calendar` like Google Calendar and Outlook Calendar. Times stay in each calendar's own zone, read from its own VTIMEZONE; the daemon still has no time zone database. The password goes only over HTTPS, or to a server on the daemon's own computer. Internal names `caldav.rs`, account `caldav`.
- **Mac apps**: Calendar, Reminders, Contacts, Notes, Mail, Messages and Location on a Mac, which bots use through connectors on the **On your devices** shelf: **Apple Calendar**, **Reminders**, **Contacts**, **Apple Notes**, **Apple Mail**, **Messages** and **Location**. A bot needs the connector and a Mac that shares the app: the daemon's own Mac shares what the user turns on under Mac apps in Settings, Computers (from any app); a user's Mac shares what its user turns on there, only while its app is open and Let bots work here is on. Changing what a Mac shares never changes a bot's tools. Every app runs through one script, `assets/mac.js`, under `osascript`. Contacts only reads. Mail and Messages draft a card the user sends, never anything else; a message goes only to the conversation the card names. Messages reads `chat.db` read-only, which needs Full Disk Access. Own chat and scheduled jobs only. Calendar, Reminders and Mail serve `hexbot_calendar`, `hexbot_tasks` and `hexbot_mail` as account `mac`. Internal names `apple.rs`, `mac_apps`, `hexbot_contacts`, `hexbot_apple_notes`, `hexbot_messages`.
- **Phone calendar** and **Location**: what a phone shares, each off until the user turns it on in the mobile app's Settings, This phone, and the phone allows it. Phone calendar reaches the calendars the phone syncs through `hexbot_calendar`, in the phone's own zone. Location (`hexbot_location`) reads the phone's or a Mac's position and place when a bot asks, never in the background, and keeps nothing. A phone answers only while Hexbot is open on it, and is never a computer. Internal names `phone.rs`, `apps/mobile/src/core/phone.ts`, `phone_calendar`, `phone_location`.
- **Notes**: a bot's daily record in `memories/notes/YYYY-MM-DD.md`. The bot appends during conversations; dreaming folds what lasts into memory. The user can edit or delete a day. Days older than 30 days are removed when notes are read, listed, appended, or a dream runs.
- **Memory**: a bot's durable facts, preferences, and lessons, the `MEMORY.md` in its profile. The bot writes it during chat, dreaming curates it, the user can edit it.
- **About you**: one text per user, written only by the user and read by every bot they own (`users/<id>/user.md`).
- **Usage data**: anonymous counts the apps and the daemon send to PostHog only after the user turns it on, in setup or Settings, Privacy (`docs/usage-data.md`). Not "telemetry" or "analytics" in UI copy; the website and Connect have "analytics" behind a cookie notice.
- **Dreaming**: a bot's daily pass over recent notes and conversations that folds what matters into its memory.
- **Auto mode**: the default approval mode. Bots work freely inside the workspace; on the computer Hexbot runs on, shell commands run in an OS sandbox with no network (on the bots' computer commands and saved vault fills run without prompts, and on the user's computers every command is checked; see Computers). A step outside it is reviewed first by the bot's model, or by the review model the user picks in Settings, Approvals: routine steps run, risky or unreviewable ones ask the user for that step. The review is a model judgment, not containment (`SECURITY.md`, `DESIGN.md`). The daemon calls it `smart`. The other modes are Manual (read-only sandbox, every file change asks) and Bypass (no prompts and no sandbox; the daemon calls it `off`).
- **Pairing**: connecting an app to a daemon with a one-time code or link over LAN. Never depends on Connect.
- **Hex Connect**: the optional cloud service at connect.hexbot.app (Clerk auth, Cloudflare tunnels) for reaching a daemon from outside the LAN. Brokers identity and a hostname; chat traffic never passes through it.
- **`hermes` identifiers**: some code names keep a `hermes` prefix for compatibility with existing installs: `HERMES_HOME` and other `HERMES_*` variables, `@hermes/shared`, the `hermes_session_at` cookie. Do not rename them. Never write "Hermes" in UI copy, docs, or prompts; the only exceptions are the credits to Hermes Agent in `README.md`, `NOTICE`, the site, and Settings, About.

## Where code lives

| Path | What | Channel |
| --- | --- | --- |
| `backend/hexbot-core/` | Rust daemon, CLI, storage, rooms, tools, scheduling, providers, Connect | all |
| `backend/pi-runtime/` | Pinned Pi runtime and private Hexbot extension | all |
| `backend/python-handoff/` | Minimal service handoff to the native daemon | all |
| `backend/hexbot-installer/` | Installer engine (standalone crate) and the terminal installer `hexbot-install` | stable, nightly |
| `apps/web/` | React bundle (Vite, Tailwind). Used by the app and served to browsers | all |
| `apps/mobile/` | Expo app for iOS and Android, connecting to an existing daemon | all |
| `apps/desktop/` | Electron shell, updater, runtime bootstrap, three electron-builder configs: base, full, client | all |
| `apps/installer/` | Hexbot Installer, the windowed installer (Tauri) on the installer engine | stable, nightly |
| `apps/shared/` | `@hermes/shared`. `apps/web` imports its gateway client and event types | all |
| `apps/site/` | Astro site at hexbot.app: landing page, docs, pairing page, `install.sh` | stable |
| `apps/connect/` | Next.js Connect service at connect.hexbot.app | all |
| `scripts/desktop/` | Version, build, icon, update feed, and cask scripts, each with tests | stable, nightly |
| `scripts/dev/` | `run.mjs` (`pnpm dev`) and the live smoke scripts | dev |
| `.github/workflows/` | `ci.yml` (tests, also called by release), `release.yml` (stable and nightly) | see file |
| `.devcontainer/` | Dev environment | dev |
| `docs/` | Product design, native WebSocket API, testing and operations docs | |
| `skills/` | Skills bundled by the native runtime | all |

`DESIGN.md` is the product design; `docs/channels.md` explains how the three
channels map to files, GitHub, and the update server, and what was borrowed
from T3 Code; `docs/release.md` is the release procedure and one-time setup;
`docs/testing.md` lists every test suite.

## Dev environment

Install once:

```sh
rustup show active-toolchain # installs the toolchain pinned in rust-toolchain.toml
pnpm install --frozen-lockfile
```

The development runner builds Rust and installs locked Pi dependencies.
The handoff tests use their own Python environment, documented in
`docs/testing.md`. The runner always starts the native daemon.

Run Hexbot from the checkout (the Dev channel):

```sh
pnpm dev                # daemon + web bundle; open the printed sign-in link
pnpm dev --desktop      # web bundle + Electron app (the app runs the daemon)
pnpm dev --home DIR     # daemon state elsewhere; --port N fixes the daemon port
pnpm site:dev           # hexbot.app on 4321
pnpm connect:dev        # Connect on 3000
```

`scripts/dev/run.mjs` keeps daemon state in `<checkout>/.hexbot` (gitignored)
and derives the daemon and web ports from the checkout path, so worktrees run
side by side and nothing touches `~/.hexbot`. It ignores an ambient
`HEXBOT_HOME` on purpose, refuses `~/.hexbot`, and prints the ports it picked;
read them from its output rather than assuming. It stops what it started by
PID. This mirrors T3 Code's `vp run dev` and its per-worktree `.t3` state.

Starting pieces by hand is fine too, with the same rule. In a terminal the
daemon prints a one-time sign-in link for its own port; the dev server
proxies the daemon, so open the same code on the dev server's origin
(`http://localhost:5173/login?code=...`) or run `hexbot pair` for another.
`HEXBOT_WEB_DEV_URL` lets the dev server's origin through:

```sh
HEXBOT_HOME=$(mktemp -d) HEXBOT_WEB_DEV_URL=http://localhost:5173 backend/hexbot-core/target/debug/hexbot serve --port 9119
VITE_HEXBOT_ORIGIN=http://127.0.0.1:9119 pnpm --filter ./apps/web run dev --port 5173 --strictPort
```

Three ways to hurt yourself:

1. **Writing to the live install.** `~/.hexbot` is the developer's real
   daemon state. Use `pnpm dev`, or run daemons with `HEXBOT_HOME` pointing
   at a temp directory. Read and copy from `~/.hexbot` if you need real data;
   never start a server against it.
2. **Killing by pattern.** Do not `pkill -f hexbot` or `pkill -f python`;
   your own agent process may match. Kill only PIDs you started.
3. **Adding daemon work to the handoff package.** Use
   `backend/hexbot-core/` or the private extension in `backend/pi-runtime/`.
   The Python package only transfers existing services to the native daemon.

## Verifying

Run the suite that covers what you touched, not everything:

```sh
cargo test --locked --manifest-path backend/hexbot-core/Cargo.toml
cargo clippy --locked --manifest-path backend/hexbot-core/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path backend/hexbot-installer/Cargo.toml
cargo clippy --locked --manifest-path backend/hexbot-installer/Cargo.toml --all-targets -- -D warnings
node --test backend/pi-runtime/*.test.mjs
uv sync --project backend/python-handoff --extra dev --locked
backend/python-handoff/.venv/bin/pytest backend/python-handoff/tests -q
pnpm mobile:check
pnpm --filter ./apps/web run typecheck && pnpm --filter ./apps/web run test --run && pnpm --filter ./apps/web run lint
pnpm --filter ./apps/desktop run typecheck && pnpm --filter ./apps/desktop run test --run
pnpm --filter ./apps/installer run typecheck && pnpm --filter ./apps/installer run test --run && pnpm --filter ./apps/installer run lint
cargo test --locked --manifest-path apps/installer/src-tauri/Cargo.toml
cargo clippy --locked --manifest-path apps/installer/src-tauri/Cargo.toml --all-targets -- -D warnings
pnpm --filter ./apps/site run check
pnpm --filter ./apps/connect run typecheck && pnpm --filter ./apps/connect run test --run && pnpm --filter ./apps/connect run lint
node --test scripts/desktop/*.test.mjs scripts/dev/*.test.mjs && node scripts/desktop/release-smoke.mjs
```

`ci.yml` runs all of these on every pull request and push to `main`, and `release.yml`
runs it again before building packages.

Backend tests wait on events and RPC replies, never on `sleep`. A test
shows that a file lock was released with `osutil::lock_once_released`, never
with one nonblocking attempt: a child process that another test spawns holds
copies of every open descriptor until it execs, so a released lock can look
held for a moment. `osutil::lock_held` is for asserting that a lock is held.
A test that must check a release in one try runs alone in a child process,
like `setup::tests::code_setup_lock_fixture`. A guard test rejects any other
raw `LOCK_NB` outside `osutil.rs`.

## Hit every surface

A change is done when it works in every place the feature appears:

- **Editions**: full and client-only. Anything that needs the daemon runtime
  must go through `requireRuntime` in `apps/desktop/src/main/edition.ts`.
- **Install options**: Full, Client, and Headless. A daemon feature that a
  user sets up in the app must also be reachable from a paired app or the
  `hexbot` CLI when no app runs on the daemon's computer.
- **Clients**: the Electron app, the browser bundle served by the daemon,
  and the mobile app in `apps/mobile` (iOS and Android). A change a user can
  see or use in `apps/web` lands in `apps/mobile` in the same PR, or the PR
  says why it is desktop-only. The mobile app reuses the wire types in
  `apps/web/src/lib/types.ts` and talks to the daemon through
  `apps/mobile/src/core/useMobile.ts`; it shares no components, so port the
  behaviour, not the markup. Run `pnpm mobile:check`, and the mobile smoke
  test when navigation or a flow changes (`docs/testing.md`, "Mobile").
- **Connection modes**: LAN pairing, Tailscale, and Connect.
- **Reverse states**: a toggle needs both directions; archive needs
  unarchive; a revoked device needs to land back on the connect screen.
- **Words**: UI copy uses the glossary. Internal names (`profile`,
  `session`, `smart`) stay internal; UI copy uses the Hexbot word. `docs/`
  and the site docs change in the same PR when behaviour changes.

## Channels and releases

The release model is T3 Code's (`docs/channels.md`, "Borrowed from T3
Code"): one `release.yml` for both channels, a stable tag, a scheduled
nightly, and a finalize step that commits bookkeeping back to `main`.

- `main` is always buildable. CI (`ci.yml`) runs tests and builds on every
  pull request and push to `main` and publishes nothing.
- A **stable** release is a `v<version>` tag on `main` where `<version>`
  equals `apps/desktop/package.json` (`preflight` refuses anything else).
  Push the tag, or dispatch `release.yml` on `main` with channel `stable`
  and the run creates it.
  `release.yml` runs CI, builds six packages, uploads the feed to
  `updates.hexbot.app`, creates the GitHub release (prerelease while the
  version has a suffix, "latest" for a plain `X.Y.Z`), then `finalize`
  commits the website manifest and the Homebrew casks to `main`.
- A **nightly** is built by the same workflow every day `main` changed
  something that ships (`scripts/desktop/nightly-changes.mjs`), as
  `<next>-nightly.<YYYYMMDD>.<run>`, published as a prerelease and to the
  nightly feed. Nightly versions are never committed. The last 14 are kept.
- iOS nightlies build on the release run's macOS runner with
  `eas build --local` and upload with `eas submit` (`docs/release.md`).
  Expo's free plan allows 15 iOS cloud builds a month, fewer than one a
  night, so never move the nightly back to an Expo cloud build. In the Expo
  workflows (`apps/mobile/.eas/workflows/`) use only jobs that plan runs:
  upload with a `submit` job, and give a `testflight` job `asc_build_id`,
  never `build_id`, which needs a paid plan. `eas workflow:validate` does not
  catch plan limits. When an Expo workflow fails, GitHub shows only the
  failed Expo job's name; read the reason with
  `pnpm exec eas workflow:view RUN_ID --json` in `apps/mobile`.
- **Dev** is your checkout (`pnpm dev`). `node scripts/desktop/dist.mjs
  --mac` produces a `Hexbot (dev)` package with its own app id.
- The version lives in `apps/desktop/package.json`; Rust reads it at build
  time. Set it through `node scripts/desktop/set-version.mjs <version>`.
- The `[alpha]` suffix in the app name comes from `productName()` in
  `scripts/desktop/release-version.mjs` and goes away at 1.0. Never remove
  it by hand while the version is `0.x`.

Never hand-edit versions inside a workflow run, never publish from a laptop,
and never push a `v*` tag or dispatch the Release workflow unless asked; both
publish real builds. There is no dry run; a manual nightly is the way to
exercise the graph.

## Pull requests and commits

- Conventional titles in plain words: `fix(web): rooms no longer drop the
  first message`, `feat(daemon): dreaming skips archived sections`.
- One concern per PR. Screenshots for UI changes.
- Do not commit plans, scratch files, or build output (`apps/*/.next`,
  `apps/*/dist`, `apps/desktop/release` are ignored; keep them that way).
- Write release notes in `docs/releases/<version>.md` before tagging.

## Taste

- Simple over clever. The smallest change that fixes the whole bug class.
- Complexity belongs at boundaries: the private extension, the WebSocket
  RPC layer, the Electron main process. Components and daemon handlers stay
  plain.
- Users notice dropped frames and stale labels. No continuous repaint
  animations; motion is allowed in two places: the bot faces, and the bars
  that show the user's voice while Voice records.
- Copy is short, concrete, and uses glossary words. No "seamless", no
  exclamation marks.
- The mobile app is a messaging app. One list holds every bot's chat, every
  room, newest first, with the primary bot pinned. Settings
  sit behind your initials at the top left, new bots and rooms behind +,
  and every bot's profile, scheduled jobs and all rooms behind the grid
  button next to Search. There are no tabs. A new feature finds its place
  in one of these; it does not add a tab or a home-screen section.
- Native components only where the system has to place something. On iOS
  that is SwiftUI's `NavigationSplitView` (`@expo/ui`,
  `apps/mobile/src/shell/SplitView.tsx`), which puts the list beside the
  chat on iPhone Duo open and iPad, its navigation stack, which pushes
  settings areas, profiles and room settings beside the list, and the top
  bars' items, which iOS moves into iPhone Duo's side rail. Everything inside
  the columns, the list, its grid button and Search, the chat and its
  composer, every settings page, is Hexbot's own.

## Cursor Cloud specific instructions

`pnpm dev` starts on boot in tmux session `hexbot-dev`. Read
`/tmp/hexbot-dev/dev.log` for the daemon port, the web port, and a one-time
sign-in link. The code expires in 10 minutes. The log's `hexbot pair` line
mints another. Vite listens on localhost (`::1`), not `127.0.0.1`.

Node 26.5.0 is linked ahead of the image's Node 22.14, which `engines`
rejects. Ubuntu 24.04 has no `python3.11` package; uv installs CPython 3.11.

## Daemon reference

Daemon work follows `backend/hexbot-core/README.md`.
