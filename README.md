# Hexbot

**HexBot is currently in beta, so expect to occasionally run into hiccups and bugs, however we encourage you to give it a shot anyway.**

Hexbot is a desktop app and a background daemon. You create **bots**, each
with its own persona, model, skills, and memory. You talk to a bot in its
**chat** (one ongoing conversation), or put several bots and people in a
**room** and let them talk to each other. Everything runs on your machine or
a box on your LAN. Phones and laptops pair with it by code, and the optional
**Hex Connect** service reaches it from anywhere without routing your chat
through the cloud.

Hexbot is in alpha. Every build carries its channel in its name so you know
what you are running.

## Get it

| Channel | Name | Get it from | For |
| --- | --- | --- | --- |
| **Stable** | `Hexbot [alpha]` | [GitHub releases](https://github.com/The1UNeed/hexbot/releases) and, once published, [hexbot.app](https://hexbot.app/download/) | Users. Signed, tested for at least three days and notarized on Mac. Updates itself. Still alpha while the version is `0.x`. |
| **Nightly** | `Hexbot Nightly` | [hexbot.app](https://hexbot.app/download/) until the first stable release, and [nightly prereleases on GitHub](https://github.com/The1UNeed/hexbot/releases?q=nightly) | Testers who want yesterday's fixes. Installs next to the stable app, updates itself to the next nightly. |

Install with the Hexbot Installer from
[hexbot.app/download](https://hexbot.app/download/), or from a terminal,
also over SSH:

```sh
curl -fsSL https://hexbot.app/install.sh | sh
```

On Windows, download `hexbot-install-<version>-windows-x86_64.exe` from the
download page and run it in PowerShell. Windows has no Hexbot Installer yet.

Both offer three options and download only the one you choose:

- **Full** (`Hexbot`): the app plus the daemon. Install where your bots
  should live.
- **Client** (`Hexbot Client`): the app alone. Install on any other computer
  and pair it with a daemon.
- **Headless**: the daemon alone, as a background service with the `hexbot`
  command. Install on a server and use it from Client or Full elsewhere.

Run the installer again to update or repair, change options, or uninstall;
`~/.hexbot` is kept unless you ask to delete it. Full and Client are also
direct downloads for macOS (Apple Silicon and Intel), Linux (AppImage and
deb), and Windows 10 or later, 64-bit (installer .exe).
[Install](https://hexbot.app/docs/install/) has the details.

**Hexbot for iPhone** is open to everyone on
[TestFlight](https://testflight.apple.com/join/byKAKWMW). Like Client, it
runs no bots itself: pair it with a daemon (Full or Headless) over LAN,
Tailscale, or Hex Connect.

Stable and Nightly share `~/.hexbot`. Back it up before opening a nightly.
The app follows the track it was installed from; switch in Settings, Updates.
`DESIGN.md, "Channels"` has the full matrix.

## What it does

- **A primary bot.** Setup creates **HexBot**, which creates, changes, and
  deletes your other bots, builds rooms, schedules jobs, and changes settings
  from its chat. Deleting anything or changing settings always asks, even in
  Bypass.
- **Bots with memory.** Each bot has a soul, its own memory, daily notes, and
  a searchable history of its one ongoing **chat**. A daily **dreaming** pass
  folds the notes into memory. One **About you** text, written by you,
  reaches every bot you own. Recall your latest message and the bot forgets
  it.
- **Heartbeat.** Every 30 minutes each bot works through its own checklist,
  `HEARTBEAT.md`, and writes to you only when something needs you.
- **The bots' computer.** Every bot runs code, browses, and clicks and types
  on one Linux desktop of their own (a [Cua](https://cua.ai) sandbox in
  Docker) that you can watch live and take over.
- **Visuals.** In its chat a bot can show a chart, table, diagram, or mockup
  as a live, sandboxed page above its reply.
- **Faces.** Each bot's face moves with what it does and reacts to what
  happens, with optional sound cues.
- **Rooms.** Group chats with any number of bots and people. A **main bot**
  answers when nobody is @-mentioned; bots can address each other.
- **Any model.** Bring keys for OpenAI, Anthropic, Google, OpenRouter, local
  servers, and more. Pick a model and a reasoning level per bot.
- **Plugins.** Connectors, MCP servers, skills, and plugin packages, set up
  once in Settings, Plugins and given to the bots you choose. A bot can ask to
  install one; that always asks you.
- **Tools with approvals.** Bots can run commands, browse, and edit files.
  In chats and rooms, ordinary commands on the daemon computer can use
  the internet and write outside the workspace. **Auto** (the default)
  reviews risky steps, stops bad ones, and asks only when the decision is
  yours.
  **Manual** asks you directly about flagged steps. **Bypass** removes
  the sandbox and routine prompts. Hexbot blocks recognized commands to
  wipe a disk or restart the computer in all three modes. Detection can
  miss dangerous actions. Without OS isolation, Auto and Manual require
  user approval for shell commands even when requesting full access.
  With isolation, Git metadata is read-only and
  project secrets and browser stores are hidden within the platform limits in
  `DESIGN.md`. Linux scans existing repositories
  through three nested folders and skips dependency/runtime folders. Only Linux
  bubblewrap commands require an approved full-access retry when the scan
  exceeds 1,000 directories or 50,000 entries. macOS uses partial scan
  results; file changes ask for approval in Auto mode, one at a time, when the
  scan is incomplete.
  Repositories created during a command are not protected on Linux. macOS
  filename rules also cover new `.git` metadata directories.
- **Your hardware.** The daemon runs where you install it and keeps working
  when the window closes. Pair the desktop app, a browser, or the iPhone and
  Android app over LAN or Tailscale, and revoke them from settings.
  Settings, Advanced, Diagnostics shows what the daemon is doing.
- **Hex Connect.** Sign in once, reach your daemon from outside the LAN in the app or a browser.
  Connect brokers identity and a hostname; chat traffic never passes through
  it.

Docs live at [hexbot.app/docs](https://hexbot.app/docs/) and are built from
`apps/site/`.

### Connected tools

Each section starts its own process per connected stdio server in a daemon-owned
directory. Servers receive only the runtime's allowed environment and their
explicit settings. Manual asks for every connected-tool call. Auto runs tools
marked read-only freely and reviews other calls one at a time. Risky or
unreviewable calls ask, with Approve and Deny only. In Manual, Allow for now
covers that server until the bot's agent process restarts. Bypass never asks.
Removing or disabling a server revokes it in open sections. Config or credential edits block
old connections and reconnect at the next message. Server stderr, up to the
last 2 KB, may reach the bot in connection errors.

## Develop

Hexbot's daemon is Rust in `backend/hexbot-core/`; agents run on pinned Pi
1.10.0 through the private extension in `backend/pi-runtime/`. The web bundle,
Electron app, site, and Connect service live in `apps/`. `backend/python-handoff/` provides the service handoff for
existing Python installs. Hexbot began as a fork of
[Hermes Agent](https://github.com/NousResearch/hermes-agent) by Nous Research. `AGENTS.md` is the guide for anyone, human or agent, working on the
code, and `DESIGN.md` says what we build and why.

Install rustup and Node 26, then use the Rust toolchain pinned in
`rust-toolchain.toml`:

```sh
rustup show active-toolchain
pnpm install --frozen-lockfile
```

Then run Hexbot from the checkout:

```sh
pnpm dev              # daemon + web bundle; open the printed URL
pnpm dev --desktop    # web bundle + Electron app (the app runs the daemon)
pnpm site:dev         # hexbot.app on 4321
pnpm connect:dev      # Connect on 3000
```

`pnpm dev` keeps daemon state in `<checkout>/.hexbot` (gitignored) and
picks ports from the checkout path, so worktrees run side by side and nothing
touches `~/.hexbot`, your real install. `scripts/dev/run.mjs` has the flags.

Tests:

```sh
cargo test --locked --manifest-path backend/hexbot-core/Cargo.toml
pnpm --filter ./apps/web run typecheck && pnpm --filter ./apps/web run test --run && pnpm --filter ./apps/web run lint
pnpm --filter ./apps/desktop run typecheck && pnpm --filter ./apps/desktop run test --run
node --test scripts/desktop/*.test.mjs scripts/dev/*.test.mjs
pnpm --filter ./apps/site run check
pnpm --filter ./apps/connect run typecheck && pnpm --filter ./apps/connect run test --run
```

`AGENTS.md` lists every suite.

## How releases work

Every pull request and push to `main` runs checks. Only the Release workflow
publishes builds. Pushing a tag cannot start it.

- **Nightly** builds at 09:00 UTC when something that ships changed. It stays
  one patch ahead of Stable. We keep the last 14 builds.
- **Stable** starts from a successful Nightly. We test the signed packages
  privately for at least three days. Once approved, those same packages go
  to the update server, GitHub, the download page and Homebrew.
- If a release breaks something, we can pause downloads or restore earlier
  download links. Installed copies receive the repair in a newer update.

To stop a release, set the repository variable `PAUSE_STABLE` or
`PAUSE_NIGHTLY` to `true`. For runs already in progress, create a repository
label with the same name and cancel the affected runs. To remove an offer,
choose `withdraw` in Release and supply its exact version without the leading
`v`. For Stable, optionally select an earlier safe version to restore.
Remove the hold after verifying the fix.

`DESIGN.md` explains the channels; `AGENTS.md` has the procedure and the
secrets it needs.

## Where things are

| | |
| --- | --- |
| Site and docs | [hexbot.app](https://hexbot.app), `apps/site` |
| Hex Connect | [connect.hexbot.app](https://connect.hexbot.app), `apps/connect` |
| Update server | `https://updates.hexbot.app/` (Cloudflare R2, written by `release.yml`) |
| Design | `DESIGN.md` |
| Agent guide and releases | `AGENTS.md` |

## Status

The daemon, pairing, the desktop app on macOS, Linux and Windows, the phone
app, chats and memory, Connect, rooms, dreaming and packaging all work. A
daemon is one person's; rooms with other people will go through Hex Connect.
See the [download page](https://hexbot.app/download/) for available builds.

## License

Hexbot's own source code is Apache-2.0, except where a file or directory
states otherwise. See `LICENSE` and `NOTICE`.
The licenses of the third-party software each package includes are written by
`scripts/desktop/third-party-notices.mjs`: `THIRD_PARTY_NOTICES` beside
`LICENSE` in the app, the daemon runtime and the windowed installer,
`hexbot-install --license`, Settings, About, Licenses in the app, and
Settings, Licenses on mobile. 
