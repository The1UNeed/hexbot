# Hexbot: agent guide

How to work in this repo. Read it before changing anything. `DESIGN.md` says
what we build and why; read it before any UI or product change. These two
files are the only guides. Older detailed procedures (release setup, Connect
internals, the API reference) are in git history before the docs were folded
here; the code is the source for details.

## What Hexbot is

A self-hosted multi-agent app. Named bots, each with a face, a model, skills
and its own memory, talk to you and each other in chats and rooms. A Rust
daemon runs Pi agent sessions and serves a WebSocket API and the web UI. The
Electron app, browsers and the phone app are clients of it.

- Rust owns the daemon; Pi runs the agent loop.
- Prompt caching is sacred (`DESIGN.md`, Bots).
- One product, two editions (Full, Client), three install options (Full,
  Client, Headless), three channels (Stable, Nightly, Dev). Never mix them.

## Never

- Start a server against `~/.hexbot`, the developer's real daemon state. Use
  `pnpm dev`, or set `HEXBOT_HOME` to a temp directory.
- Kill by pattern (`pkill -f hexbot`, `pkill -f python`). Kill only PIDs you
  started.
- Put daemon work in `backend/python-handoff/`; it only hands existing
  services over to the native daemon.
- Start the Release workflow manually without explicit permission, or push
  `v*` tags to trigger releases (`v*` tag pushes do not publish).
- Bypass the release process by publishing a draft release, retagging,
  reusing a version or downgrading data.
- Hand-edit a version. Use `node scripts/desktop/set-version.mjs <version>`.
- Remove `[alpha]` from the app name while the version is `0.x`.
- Rename `hermes` identifiers (`HERMES_HOME`, `@hermes/shared`,
  `hermes_session_at`) or write "Hermes" in UI copy, docs or prompts. Credits
  in `README.md`, `NOTICE`, the site and Settings, About are the exception.
- Use the system's navigation bars, toolbar items, menus or form controls in
  the phone app (`DESIGN.md`, One component set).
- Commit plans, scratch files or build output.

## Where code lives

| Path | What |
| --- | --- |
| `backend/hexbot-core/` | Rust daemon and `hexbot` CLI: storage, rooms, tools, scheduling, providers, Connect |
| `backend/pi-runtime/` | Pinned Pi and Hexbot's private extension |
| `backend/python-handoff/` | Service handoff to the native daemon, nothing else |
| `backend/hexbot-installer/` | Installer engine and the terminal installer `hexbot-install` |
| `apps/web/` | React bundle (Vite, Tailwind, Base UI) for Electron and browsers |
| `apps/mobile/` | Expo app for iOS and Android |
| `apps/desktop/` | Electron shell, updater, runtime bootstrap, electron-builder configs |
| `apps/installer/` | Hexbot Installer, the windowed installer (Tauri) |
| `apps/shared/` | `@hermes/shared`: gateway client and event types |
| `apps/site/` | hexbot.app (Astro): landing page, docs, pairing page, `install.sh` |
| `apps/connect/` | Hex Connect (Next.js) at connect.hexbot.app; its `AGENTS.md` is written by `next dev` |
| `scripts/desktop/` | Version, build, icon, update feed and cask scripts, each with tests |
| `scripts/dev/` | `pnpm dev` and live smoke scripts |
| `skills/` | Skills bundled with the runtime |
| `docs/releases/` | Release notes, read by `release.yml` and the site's changelog |

## Run

```sh
rustup show active-toolchain   # installs the pinned toolchain
pnpm install --frozen-lockfile
pnpm dev                       # daemon + web bundle; open the printed sign-in link
pnpm dev --desktop             # Electron app (it runs the daemon)
pnpm dev --home DIR --port N   # state elsewhere, fixed daemon port
pnpm site:dev                  # hexbot.app on 4321
pnpm connect:dev               # Connect on 3000
pnpm mobile:ios                # phone app on a simulator or iPhone (Xcode)
pnpm mobile:android            # phone app on an emulator or device
pnpm --filter @hexbot/mobile run web   # phone app in a browser
```

`pnpm dev` keeps state in `<checkout>/.hexbot`, derives ports from the
checkout path so worktrees run side by side, refuses `~/.hexbot`, and prints
the ports it picked. By hand:

```sh
HEXBOT_HOME=$(mktemp -d) HEXBOT_WEB_DEV_URL=http://localhost:5173 backend/hexbot-core/target/debug/hexbot serve --port 9119
VITE_HEXBOT_ORIGIN=http://127.0.0.1:9119 pnpm --filter ./apps/web run dev --port 5173 --strictPort
```

Cursor Cloud: `pnpm dev` starts on boot in tmux session `hexbot-dev`; read
`/tmp/hexbot-dev/dev.log` for ports and a sign-in link (valid 10 minutes).

## Verify

Run the suites that cover what you touched. CI (`ci.yml`) runs all of them.

```sh
cargo test --locked --manifest-path backend/hexbot-core/Cargo.toml
cargo clippy --locked --manifest-path backend/hexbot-core/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path backend/hexbot-installer/Cargo.toml
cargo clippy --locked --manifest-path backend/hexbot-installer/Cargo.toml --all-targets -- -D warnings
node --test backend/pi-runtime/*.test.mjs
uv sync --project backend/python-handoff --extra dev --locked && backend/python-handoff/.venv/bin/pytest backend/python-handoff/tests -q
pnpm mobile:check
pnpm --filter ./apps/shared run check
pnpm --filter ./apps/web run typecheck && pnpm --filter ./apps/web run test --run && pnpm --filter ./apps/web run lint
pnpm --filter ./apps/desktop run typecheck && pnpm --filter ./apps/desktop run test --run
pnpm --filter ./apps/installer run typecheck && pnpm --filter ./apps/installer run test --run && pnpm --filter ./apps/installer run lint
cargo test --locked --manifest-path apps/installer/src-tauri/Cargo.toml
cargo clippy --locked --manifest-path apps/installer/src-tauri/Cargo.toml --all-targets -- -D warnings
pnpm --filter ./apps/site run check
pnpm --filter ./apps/connect run typecheck && pnpm --filter ./apps/connect run test --run && pnpm --filter ./apps/connect run lint
node --test scripts/desktop/*.test.mjs scripts/dev/*.test.mjs && node scripts/desktop/release-smoke.mjs
```

- Integration tests live in `tests/it/`, one binary, since each binary links
  the whole crate: `cargo test --test it rooms::`. `tests/it/main.rs` says
  which stay files of their own.
- Backend tests wait on events and replies, never on `sleep`.
- A test shows a file lock was released with `osutil::lock_once_released`,
  never one nonblocking attempt; `osutil::lock_held` asserts a lock is held.
  A guard test rejects raw `LOCK_NB` outside `osutil.rs`.
- Mobile smoke test, when navigation or a flow changes: build the daemon,
  `npm ci --prefix backend/pi-runtime --ignore-scripts`, then
  `pnpm --filter @hexbot/mobile run export` and
  `pnpm --filter @hexbot/mobile run smoke -- --static`.
- `pnpm mobile:check` also fails when `apps/mobile/third-party-notices.json`
  is stale; `node scripts/desktop/third-party-notices.mjs mobile` rewrites it.

## Hit every surface

A change is done when it works everywhere the feature appears:

- **Clients:** the Electron app, the browser bundle, and the phone app. A
  change a user can see in `apps/web` lands in `apps/mobile` in the same PR,
  with screenshots from both.
- **Editions:** anything that needs the daemon runtime goes through
  `requireRuntime` in `apps/desktop/src/main/edition.ts`.
- **Install options:** a daemon feature set up in the app is also reachable
  from a paired app or the `hexbot` CLI when no app runs on the daemon's
  computer.
- **Connections:** LAN pairing, Tailscale and Hex Connect.
- **Reverse states:** a toggle works both ways; a revoked client lands back on
  the connect screen.
- **Words:** UI copy uses the glossary. Internal names (`profile`, `session`,
  `smart`, `machines`) stay internal. Update `DESIGN.md` and the site docs in
  the same PR when behaviour changes.

## Releases

- `main` is always buildable. `ci.yml` tests every PR and push and publishes
  nothing. Do not add a beta channel; only Stable, Nightly and Dev exist.
- **Triggers and pauses:** `v*` tag pushes never publish. Never start
  `release.yml` manually without explicit permission. Pause publishing by
  setting the `PAUSE_NIGHTLY` or `PAUSE_STABLE` repository variable to `true`.
- **Nightly:** scheduled daily from `main` when something that ships changed
  (`scripts/desktop/nightly-changes.mjs`). Nightly versions are one patch
  higher than published Stable, e.g. `0.1.5` ->
  `0.1.6-nightly.<date>.<run>`.
- **Stable:**
  1. Test the intended code on `main` in a successful Nightly first. If
     `apps/desktop/build/Hexbot.icon` changed, run
     `uv run --no-project --with pillow python scripts/desktop/make-icons.py`
     before that Nightly.
  2. Make a version-and-notes-only release prep commit on `main` on top of
     that Nightly using `node scripts/desktop/set-version.mjs <version>` and
     `docs/releases/<version>.md`. Stable requires a plain `X.Y.Z` version
     and keeps `[alpha]` in the app name while `0.x`.
  3. With explicit permission, dispatch `release.yml` from `main` with
     channel `candidate`. It builds the six signed Stable packages and
     installers and tests them privately.
  4. Wait at least 72 hours after the candidate is ready, review the
     evidence, and approve the `stable` GitHub environment only if checks and
     the trial pass.
  5. Approval publishes those exact packages without rebuilding (to
     `updates.hexbot.app` and the GitHub release), then finalizes the site
     manifest and Homebrew casks on `main`.
- **Safety and regressions:** never bypass this flow by publishing a draft,
  retagging, reusing a version or downgrading data. Keep risky features
  opt-in with a tested off switch, and enforce permissions in the daemon. If
  a release regresses, hold distribution (`PAUSE_STABLE=true`), review a
  proposed revert, publish a higher patch version from newer source and
  migrate affected data safely.
- **iOS nightlies** build on the release run's macOS runner with
  `eas build --local` and upload with `eas submit`. Expo's free plan allows 15
  iOS cloud builds a month: never move the nightly to an Expo cloud build. In
  `apps/mobile/.eas/workflows/`, upload with a `submit` job and give a
  `testflight` job `asc_build_id`, never `build_id`. Read a failed Expo run
  with `pnpm exec eas workflow:view RUN_ID --json` in `apps/mobile`.
- **Android nightlies** are an APK built on the release run's Linux runner with
  `eas build --local --profile apk`. The job is off until the repository
  variable `ANDROID_CERT_SHA256` holds the signing certificate's SHA-256
  fingerprint, and fails when the APK's certificate differs. Expo keeps the
  keystore (`pnpm exec eas credentials --platform android` in `apps/mobile`);
  never delete or regenerate it, since installed copies could not update. When
  Hexbot joins Google Play, give Play App Signing this same key. Notifications
  need `apps/mobile/google-services.json` (committed; it holds no secret) and
  the Firebase service account key uploaded to Expo, never committed.
- **Secrets** (GitHub Actions): `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
  `R2_SECRET_ACCESS_KEY`; `HEXBOT_UPDATE_SIGNING_KEY` (Ed25519, made and
  rotated with `node scripts/desktop/update-signing.mjs`); `CSC_LINK`,
  `CSC_KEY_PASSWORD`, `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`;
  `EXPO_TOKEN`; `HEXBOT_GOOGLE_*` and `HEXBOT_MICROSOFT_CLIENT_ID`;
  `SITE_DEPLOY_HOOK_URL`.
- `dist.mjs --mac` builds a local `Hexbot (dev)` package with its own app id.

## Pull requests

- Conventional titles in plain words: `fix(web): rooms no longer drop the
  first message`.
- One concern per PR. Screenshots for UI changes, from desktop and phone.
- Simple over clever: the smallest change that fixes the whole bug class.
- Commit only when asked.

## Glossary

Use these words in code comments, UI copy, docs and commits.

- **Hexbot:** the product. CLI `hexbot`, home `~/.hexbot`.
- **Daemon:** the server process (`hexbot serve`). It belongs to one person.
- **App:** the Electron shell in `apps/desktop/` hosting `apps/web/`.
- **Full / Client:** the two editions: app with a local daemon, or app alone.
- **Headless:** the install option for the daemon alone, as a user service.
- **Installer:** one installer for Full, Client and Headless, in a terminal
  (`hexbot-install`) or a window (Hexbot Installer).
- **Channel:** Stable, Nightly or Dev. **Track:** the channel an install takes
  updates from.
- **Update server:** `updates.hexbot.app`, written only by `release.yml`.
- **Bot:** a named agent with a soul, model, skills and memory (internal:
  profile).
- **Chat:** your one never-ending conversation with a bot.
- **Primary bot:** HexBot, the bot that looks after the others
  (`bots.is_primary`). UI says "primary bot".
- **Section / conversation / thread:** one persistent Pi session (internal).
  UI says chat, room or conversation.
- **Room:** a group chat of people and bots, with an optional main bot.
- **Turn:** one user message and everything bots do in response.
- **Soul:** a bot's persona, `SOUL.md`.
- **Memory:** a bot's durable facts, `MEMORY.md`.
- **Notes:** a bot's daily record, `memories/notes/YYYY-MM-DD.md`, kept 30 days.
- **About you:** one text per user, written only by the user.
- **Dreaming:** a bot's daily pass that folds notes and chats into memory.
- **Heartbeat:** a bot's 30-minute pass over its `HEARTBEAT.md` checklist.
- **Plugin:** a connector, MCP server or skill a bot can use. **Plugin
  package:** an MCP server with its skills, installed as one.
- **Connector:** a service Hexbot supports (Gmail, Notion, web search…).
- **Environment:** a place a bot works: the bots' computer (`vm`), this
  computer (`host`), or a client turned into one (`device:<id>`). Internal
  `machines.rs`, `hexbot.computers.*`.
- **Client:** an app connected to a daemon: desktop, phone or browser.
  Internal: device. Also the name of the app-only edition.
- **Computer Use:** seeing and using an environment's screen
  (`computer_use`).
- **Vault:** logins, API keys, SSH keys and identities saved for bots, one
  KeePass file per user. Internal also `passwords` for old clients.
- **OpenAI-compatible server:** a model server the user runs or rents
  (Ollama, LM Studio, vLLM, llama.cpp), added in Settings, Providers or
  setup. A `custom_providers` entry; its key stays in the daemon's `.env`.
  UI says server, not endpoint. Internal `provider_servers.rs`, `hexbot.providers.server_*`,
  `apps/web/src/lib/servers.ts`.
- **Voice:** speaking instead of typing; transcribed by the one provider the
  user chose, never a fallback. Installed from Plugins.
- **Visual:** an HTML page a bot shows in its chat (`hexbot_show_html`).
- **Web app:** a web service a bot runs on the bots' computer and links in chat.
- **Tag:** a clickable Markdown link in a message (page, app, bot, file, room,
  jobs, setting, plugin, skill). Parser: `apps/web/src/lib/tags.ts`.
- **Reaction:** one emoji per side on a chat message; never changes context.
- **Quote:** words of a message you refer to in your next one, from Reply or
  Add to message. Waits above the composer (`apps/web/src/lib/quotes.ts`).
- **Discord room:** a Discord channel a bot answers in as its own app.
- **WeChat:** a bot's own chat reached from the WeChat of the person who
  scanned its QR code (`wechat.rs`). Never a room.
- **Pairing:** connecting a client with a one-time code over LAN.
- **Hex Connect:** the optional cloud service for reaching a daemon from
  outside the LAN. Never carries chat traffic.
- **Approval modes:** Auto (internal `smart`), Manual, Bypass (internal `off`).
- **Usage data:** opt-in anonymous counts. Never "telemetry" in UI copy.
- **Grok Bot:** the hosted product we reference for layout and interactions.
