# Hexbot Rust daemon

The `hexbot` binary is the native daemon. Rust owns HTTP/WebSocket serving,
authentication, storage, rooms, tool dispatch, providers, scheduling, Connect,
and updates. A pinned **Pi 1.5.2** subprocess runs each agent conversation.
Pi is the agent runtime at [earendil-works/pi](https://github.com/earendil-works/pi),
not Raspberry Pi hardware. The private extension in `../pi-runtime/extension.ts`
connects Pi tools, approvals, clarification, provider auth, and events to Rust.
The existing React app and shared gateway client are unchanged.

## Run

Use the Rust toolchain in `rust-toolchain.toml` and Node 26.5.0. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm dev
# Electron instead of the browser:
pnpm dev --desktop
```

The development runner builds Rust, installs the locked Pi dependency, and uses
this checkout's `.hexbot` directory. To start only the daemon against disposable
state:

```sh
npm ci --prefix backend/pi-runtime --ignore-scripts
cargo build --locked --manifest-path backend/hexbot-core/Cargo.toml --bin hexbot
test_home=$(mktemp -d)
HEXBOT_HOME="$test_home" backend/hexbot-core/target/debug/hexbot serve --port 9119
```

`HEXBOT_PI_EXECUTABLE` selects an explicit Pi executable; `HEXBOT_WEB_DIST`
selects the built web bundle. Full desktop packages include Rust, Node, Pi,
web assets, and skills from `skills/`. Desktop bootstrap provisions an isolated Python interpreter
for code tools and pinned edge-tts for free voice, separately from the daemon.
Client-only packages contain no daemon. Native package
builds use their target OS and architecture. Intel macOS also cross-compiles
on Apple Silicon with Rosetta for the runtime probe.

`../python-handoff/` provides the service handoff for existing
Python background services. It is not called by the Rust daemon. Python code execution is a language tool and still needs a Python interpreter; browser,
voice, and desktop tools likewise use their configured command-line dependencies.
PDF attachments use Poppler's `pdftoppm`, as in the former daemon, to render
selected pages for the model. Install Poppler on standalone daemon hosts.
The native CLI implements Hexbot commands. Legacy core administration commands are not part of the native CLI.

## Standalone installation

From an extracted native runtime, run `./hexbot setup --activate` to verify and
copy the bundle into `$HEXBOT_HOME/runtime/native`, select it, install managed
Python 3.11 and voice tools, and write `~/.local/bin/hexbot`. The wrapper preserves
the selected home and follows native updates. `--no-code-tools` skips Python and
voice provisioning. `--json` emits one progress object per line, including errors.
The internal `setup --select-runtime --manifest ABSOLUTE_FILE --json` mode, on
macOS and Linux, selects the app's runtime without installing code tools, a CLI
wrapper or a service. The app passes a manifest describing its signed bytes, and
selection follows the chronology rules under the activation lock. It checks
executable access and refuses damaged or conflicting recorded identity.
`setup --activate` from a verified bundle can rewrite that metadata and keeps
the highest valid `builtAt` it can still read. The record's historical floor may
exceed the selected bundle's own manifest chronology after explicit activation
of an older bundle. The installer uses this repair path for Headless; Full has
no installer runtime-repair route.

The shared tool pins and voice requirements live in `assets/`; the app uses the
same files and receipts. An existing installation can run `hexbot setup` to repair
its code tools and CLI wrapper without replacing the daemon bundle.

`hexbot service install` installs and starts a per-user launchd or systemd service.
Use `uninstall`, `start`, `stop`, or `restart` to manage it, `status --json` to inspect
it, and `logs [-f]` to read its logs. Linux installation also tries to enable
lingering so the daemon can stay up after logout. `HEXBOT_SERVICE_ROOT` replaces
`HOME` for service file locations; `HEXBOT_SERVICE_NO_LOAD=1` skips service-manager
commands. Tests use both with temporary directories.

`hexbot status [--json]` reports the daemon, LAN addresses, Tailscale IPv4, Hex
Connect hostname, service, and sandbox. It works before the first daemon start.
Pairing remains available through `hexbot pair`. `hexbot lan on|off` turns LAN
access on or off with or without a running daemon; the Headless installer turns it
on for a first install or a change into Headless. Repair keeps the LAN setting.
LAN and Tailscale pairing addresses are shown only when LAN is enabled.
On macOS the service uses the `gui` launchd domain and falls back to `user`, so
it also installs over SSH when nobody is signed in at the screen.

## Storage and compatibility

- `hexbot.db` keeps schema v14, IDs, ownership, rooms, sections, and settings.
  Migrations use captured legacy schema fixtures for starting versions 1–12
  and check that rows survive upgrades and repeated runs. Version 12 adds
  `devices.jkt` for optional device proof-key binding. Version 13 folds former
  accounts into the owner while preserving bot and room approval restrictions.
  Version 14 adds `memory_proposals`, the memory changes scheduled jobs ask
  for until the bot's next dream reviews them (`docs/dreaming.md`).
  Version 15 adds `bots.is_primary` with a unique index that allows one
  primary bot per owner. The primary bot's tools live in
  `src/runtime_primary.rs` and call the App's own methods.
  Version 16 adds `sections.purpose` and `devices.push_token`/`push_platform`.
  The heartbeat (`src/heartbeat.rs`) keeps `heartbeats` and
  `heartbeat_messages`; the scheduler tick runs each bot's, and pushes go out
  through Hex Connect (`services::push`). Every migration drops the
  check-in tables it replaced.
  Discord (`src/discord.rs`) adds `discord_bots`, `discord_channels`,
  `discord_messages`, `discord_closed`, `discord_plugin` (the bots it is on
  for in Plugins, with each one's mode) and `discord_guilds` (each app's
  servers and their own modes), created by the same table list without a
  version bump; tokens are in `accounts/discord/<bot>.json`.
- Memory stays in `profiles/<bot>/memories/MEMORY.md`, soul in `SOUL.md`, and
  About you in `users/<id>/user.md`. Deleting a section leaves bot memory alone.
  Only sections, rooms, and dreams write it; a scheduled job's memory tool
  records proposals instead, and its soul tool only reads. Jobs and their
  delegates cannot use `message_bot`. Bypass jobs, including scripts, run in
  Auto; Manual stays Manual. The memory tool's `add`, `append`, and `replace`
  end each entry with the month it was learned (`[YYYY-MM]`); `set` and the
  app write text as given (`docs/dreaming.md`).
  Daily notes are one file a day in `memories/notes/YYYY-MM-DD.md`, 4,000
  characters a day, written by the tool's `note` action and read with
  `read {notes}`, never injected, read by the dream before transcripts, and
  removed when older than 30 days on reads, listings, appends, and dreams.
  Appending returns a compact confirmation; only an explicit read returns
  the day's text. The editor checks the text it loaded before saving or
  deleting a day. Scheduled jobs propose notes under the 4,000-character
  day cap after trimming and cannot be blank; proposed memory changes use
  the bot's memory cap. Every proposal must fit the dream's 10,000-byte
  serialized limit before it is saved. Note saves refuse future dates and
  days older than 30 days.
- `hexbot-runtime.db` stores native transcript projections, usage, and frozen
  session options. Pi keeps its conversation JSONL under the native session
  directory. Existing Python `state.db` history is imported once, including
  hidden and tool messages. New native turns are not mirrored into legacy
  Python history. There is no Python rollback package.
  Section deletion commits its catalog decision before purging history.
  Requested legacy purges persist exact native targets, bot, owner and the
  decision root in `native_delete_options`/`native_delete_pending`, then save
  identifiable legacy IDs before removing native relationships. Startup retries
  incomplete cleanup even when native rows and files are gone. Conflicting
  ownership or a reference from retained legacy history leaves the request
  pending; restarting alone cannot resolve the conflict. Completed targets
  remain tombstoned. A failed catalog decision rolls back its own
  request without changing raw history or frozen options. `purge_memory: false`
  retains native history, raw logs and frozen options as well as legacy history.
  Reading retained history still requires the original bot configuration.
  Catalog deletion and process retirement use the catalog's bot and owner even
  before a legacy chat has a native root. Each foreign ancestor stops traversal,
  including a different bot with the same owner. Unknown ownership authorizes
  only the retirement root, also on restart. Explicit low-level store deletion
  remains a separate destructive operation.
  Only committed bot cleanup defers a section's legacy purge to profile
  removal. A provisional bot journal cannot suppress an independent section
  purge. Dream chat forks reserve their cleanup identity only after the log is
  proven to need copying, before the first target write. No-copy lookups create
  neither a reservation nor an empty tombstone.
  Old tombstones without ownership metadata retain their native-only recovery
  behavior.
  The one-shot upgrade backup already copies the entire runtime database,
  including these requests; cleanup retries do not rerun its deletion plan.
  Session recovery reconciles Pi's durable log with native history and usage;
  replaying an already recorded message does not duplicate it or its cost.
  `native_history_versions` counts, by trigger, every change to a session's
  displayed history: a message row, or the journal link that orders it or
  hides it on another branch. `native_history_rewrites` counts changes that
  are not appends, including edits, deletions, reordered rows and journal links
  that hide or reveal messages. `hexbot.sections.open`, `session.history` and
  `hexbot.sections.history` (which reads without starting the bot) return a
  conversation-bound `history_cursor` and `history_delta`, so clients
  can request appended rows until a rewrite requires a full snapshot. Purging
  history removes both counters after the delete triggers finish. Chat fork
  reservations refuse targets containing either counter. History search
  (`session_search`) keeps an
  in-memory FTS5 index per bot, owner, and role filter, shared by every
  section of the bot. Refresh skips the asking section until another section
  searches. For a full-text query, a savepoint temporarily deletes the asking
  section's rowid range before MATCH and BM25 ranking, then rolls back and
  releases it even on an invalid expression. Its text cannot affect ranking.
  A compacted asking chat stays searchable before Pi's first kept entry.
  Search finds that boundary by matching the log to the native journal,
  without recovering a running chat. Pi's empty system/tool catalog records
  and the hidden todo and fallback notices are journaled only on recovery, so
  they mark no position. Any other projected log message without its exact
  journal row fails the search with 5200 instead of guessing the boundary.
  Index refresh and removal of deleted sections use the same rowid ranges.
  The cache retains at most eight indexes within a 256 MiB estimated budget:
  all retained message JSON, including tool-call arguments, plus 512 bytes a
  message for object overhead, section metadata, and SQLite's allocated
  `page_count * page_size`, including pages left after history deletion.
  This estimate is not a process memory limit; in-flight searches, temporary
  results, and other SQLite allocations are outside it. An oversized index is
  answered but not retained, without evicting other indexes. Concurrent searches
  can build separately; the last returned entry replaces the same cache key.
  Every query checks section metadata and history versions; unchanged eligible
  sections require no transcript reads. A legacy `state.db` that cannot be
  read is left out; the next search after it becomes readable again, or stops
  being readable, rebuilds the index even if its time and size are unchanged.
  A deleted section disappears at the next query, and `delete` drops its
  version row with the rest of its history.
- Settled Pi processes retire after 15 idle minutes. Session IDs remain valid;
  a later RPC resumes the durable session. Staged files, pending questions,
  and uploads or messages still on their way in prevent retirement; that
  includes the restart that moves a chat to new tools or a new model. Replay
  retention is bounded by session count and bytes.
  Stop also blocks retirement and input admission through its cleanup and queue
  recovery. Pi 1.5.2 retains queued user input on abort. After Stop, the old
  operation and its preflights finish before `clear_queue` clears Pi's actual
  queues. Its text metadata can omit identical queued messages; acknowledged
  queued preflights and actual user projections determine what remains. Unknown
  metadata or an omitted input without a queued preflight still fails closed.
  The daemon resubmits the retained original envelopes in ledger order into
  the same session, retaining prompt intents, images, file references and Chain.
  Transport preflight dispositions share the ordered event stream so identical
  owner and hidden input cannot exchange display intents. Original submission,
  steering and replay acknowledgements wait for that ordered preflight dispatch.
  A prompt that starts after the old Stop has ended owns a fresh operation;
  recovery waits for its settlement instead of treating it as queued input.
  Acceptance during an active Stop, or a replay overtaken by another Stop,
  transfers cancellation ownership before the acknowledgement can finish.
  Stop recovery keeps past context and frozen prompt/tool options. Client dialog
  answers claim the event gate through the response enqueue; Stop rejects later
  claims with 4204.
  Bot deletion treats Stop cleanup, recovery and reserved input as active work,
  even when the old Pi run has settled. Input admission on an existing process
  holds the shared bot/room boundary through enqueue. Deletion refuses pending
  work and prevents later input from starting after its final busy check.
- `profiles/<bot>/pi/` is the bot's Pi agent directory. The daemon rewrites
  `auth.json`, `models.json`, and the `compaction` and `cacheWarming` keys of
  `settings.json` atomically before every Pi start and whenever credentials
  change; other `settings.json` keys are kept. `cacheWarming` stays
  `streaming`: Pi refreshes a cache only during a run, never between runs,
  so a bot sends no request the user did not start. Compaction uses Pi 1.5.2's defaults, written
  out so a Pi upgrade cannot move them: reserve 16,384 tokens, keep the most
  recent 20,000. Each model Hexbot lists in `models.json` gets a
  `modelOverrides` entry capping the reserve and recent context kept at a
  quarter of its context window, so compaction fires at 75% of the window or
  later for every model instead of at half of a 32k window. The context meter
  clients draw (`hexbot.sections.open` and `session.usage`, `docs/api.md`)
  takes its `compact_at` from this key as the section's Pi process loaded it
  at start, including zero or negative thresholds if its reserve does not fit
  the window. Pi triggers above that threshold. A model with no known window
  (an empty models.dev cache, a custom or local server, an OpenRouter model missing from the
  catalog) is assumed to have 32,768 tokens and compacts near 24,500; set
  `model_overrides.<provider>.<model>.context_window` (or
  `model_overrides.<provider>._default.context_window`) in `config.yaml` to
  tell the daemon the real window. For Ollama, `model.context_length` is also
  sent as `num_ctx`; it takes precedence over window overrides for every model
  on the custom endpoint, including fallbacks. Models Pi ships natively keep
  Pi's own metadata; their `modelOverrides` entries scale by the windows in
  the pinned catalog
  (`src/pi_catalog.json`, regenerated with `generate-pi-catalog.mjs`), so a
  small built-in model such as `openai/gpt-4` compacts at 6,144 tokens rather
  than on every turn. A running Pi keeps the settings it loaded at start, so
  the daemon leaves an unchanged file alone.
- The private extension also compacts a large, cold chat before the owner's
  message runs (`input` in `extension.ts`). Size is Pi's own context estimate
  (`COLD_CHAT_TOKENS`). The cache has expired when the chosen model's last
  request in the conversation file that used it, or any model's if that one
  has not been used there, is older than the model's
  `promptCache.short`, or than 24 hours when Pi has no lifetime for the model.
  `chatMessage` in the session settings says the input on its way in is a
  message the owner sent with `prompt.submit`, not a steer, in a bot's chat.
  This happens before Pi's run exists, so Pi's abort
  alone would not stop the message: after a Stop the extension aborts the run
  as it starts, and Recall waits for that input to give up its gate.
- A conversation keeps its system prompt, skill catalog and tool definitions
  across turns and daemon restarts. Skill bodies and grants resolve live. Runtime settings outside the prompt may
  resolve live. The one exception follows compaction, automatic or `/compact`:
  the extension asks the daemon for a rebuilt prompt over the bridge
  (`hexbot_session_prompt`), sending the SHA-256 hash of its live prompt.
  The daemon uses the section-open rules, skills by name and frozen connected
  server namespaces. It offers the rebuilt prompt whenever the live hash
  differs, even if an earlier reply was interrupted, and also when the saved
  prompt differs from the live one. Offering writes nothing.
  The extension stages the offer until `before_agent_start`. If a provider
  request comes first, it discards the offer: Pi 1.5.2 keeps its forced
  prompt through a run, including automatic compaction and continuation.
  The next ordinary turn must not rewrite a prefix that continuation cached.
  Manual compaction and compaction before a new prompt can refresh before the
  new run's first request. There the extension first adopts the offer
  (`hexbot_session_prompt` with `adopt`, the offer's hash). The daemon
  answers it as the request arrives, before an interrupt can cancel it: it
  saves the prompt and skill catalog if that hash matches its latest offer,
  touching no other options, and refuses otherwise. Its reply is never
  cancelled. The extension switches unless the reply is a refusal, so an
  interrupted or lost reply counts as adopted, matching the saved row. After
  a refusal it keeps the old prompt and the next compaction offers again.
  Otherwise refresh waits for another compaction. Idle retirement and daemon
  restart therefore reopen a section on the prompt Pi last used, never on a
  discarded offer.
  Tool declarations never change. A prompt refresh therefore rewrites the
  system prefix only alongside the compacted history, preserving the tools
  prefix where the provider caches it separately.
  Only sections started with this feature carry the required `prompt_layout`
  tag. The layout hashes fixed lines, guidance and frozen
  tool names; the team block follows those frozen tools. A missing or outdated
  tag disables refresh, including after an update changes the fixed guidance.
  Only the bot's name, soul, memory, About you, teammates and skill catalog
  can change. Guidance and tool changes still reach new sections only.
  Native live session IDs remain distinct from stored section IDs.
  Forking a retained Dream source takes an exclusive conversation file lease
  through catalog publication. Runtime open/recovery, its process, input
  landings, parked uploads after a failed restart and background work hold
  shared leases, so lookup keeps that source
  until they finish and the process closes or retires. Projection writes and
  recovery also take shared leases. No catalog writer waits for a source.
  An opener checks the committed adoption under its lease before changing
  options or starting Pi; old source IDs return 4002 with the canonical ID.
  Lock files stay outside session directories so cleanup cannot replace their
  inodes. A process crash releases leases; the existing pending-fork decision
  still owns recovery and cleanup.
- HTTP cookies, pairing, device revocation, JSON-RPC names, error objects,
  owner-scoped events, replay sequence numbers, and replay epochs preserve the
  existing client contract. LAN setting changes restart the listener and close
  clients with a reconnect signal. A home lock prevents competing daemons.
- YAML edits preserve unmanaged values and comments. Credentials are inherited
  per bot and are not exposed in client responses or model event streams.

## Modules

Transcript identity is optional projection metadata. `runtime_identity.rs`
observes ordered preflight, actual operations and assistant fragments; it owns
no admission, Stop, replay or upload policy. A sole `started` input can bind
the initial real user slot. Queued, steered and raw-only recovered users omit
`input_id` without a proven binding. Manual `/compact` reserves its key before
Pi compacts and keeps it on the user row the daemon stores afterwards.
`turn_id` identifies each actual Pi operation; each assistant fragment's
`message_id` equals its projected `row_id`. Seeds survive SQLite retries.
Reconciliation preserves committed metadata through the full-raw journal
match without changing Pi messages, frozen prompts/options or billing. See [the API contract](../../docs/api.md#optional-transcript-identity).

Explicit attachment lists consume only selected staged uploads. Unselected
uploads, including another paired client's files, remain available for later
submission. An empty list retains all staging; omitting the list consumes all
staging for legacy clients. Rejection restores selected files alongside retained
and concurrent uploads. Existing staging quotas, restart transfer and explicit
clear, close and deletion cleanup apply to retained uploads.

| Module | Responsibility |
| --- | --- |
| `server`, `daemon`, `cli`, `auth`, `events` | Transport, process lifecycle, CLI, users, pairing, replay |
| `server_link` | What one connection writes on a slow link: its outbox, large frames in compressed pieces, background answers, and the answers kept so a request sent again runs once ([API](../../docs/api.md#connection)) |
| `db`, `catalog`, `memory`, `runtime_store` | Existing data, bots, sections, skills, memory, transcripts |
| `runtime`, `pi`, `runtime_delegation` | Pi sessions, streaming, attachments, approvals, clarification, delegation |
| `rooms` | Concurrent responders, mentions, main-bot collection, limits, interruption |
| `settings`, `dreaming` | Settings, budgets, incidents, dreaming, restoration, cron |
| `providers`, `provider_acp`, `connectors` | Models, credentials, OAuth, ACP, connector setup/probes, MCP |
| `plugins` | One list of connectors, skills and capabilities, and which bots have each |
| `native_tools`, `native_external_tools`, `native_product_tools` | Code, browser, computer, media, web, HA, X, skills and history tools |
| `services` | Connect registration, grants, tunnel lifecycle, native updates |
| `osutil` | Home, hostname, file errors, process probes and owned-child signals; interrupted lock waits |

`osutil` keeps the existing macOS and Linux behavior behind small helpers.
Nonblocking file locks use `std::fs::File::try_lock`, which interoperates with
existing `flock` holders on both platforms. Activation waits still retry interrupted
calls, and inherited activation descriptors still require the same device/inode
and lock checks. The daemon remains unsupported on Windows.

Windows compile and installation work must preserve the fail-closed boundary
in `credentials.rs` and `windows_sandbox.rs`. Auto and Manual local execution
refuses before approval, scanning or process creation; Pi also refuses its file
tools. Scheduled scripts require isolation in every mode. Bypass uses upstream
Pi Bash and has no containment. The focused Windows workflow exercises the
real Pi extension under a standard user. Its combined job runs the compiled
`windows_security` integration test in an explicitly disposable source copy;
the production platform guard stays intact. Neither check establishes sandbox support. See [Windows security](../../docs/windows-security.md).

## Skills

One resolver in `skills.rs` supplies prompts, tools, RPCs, scheduled jobs and
skill-backed connectors. Skills resolve by directory name. A bundled skill
(`skills/`, selected by `HEXBOT_BUNDLED_SKILLS`) always wins its name: nothing
replaces it, and a library save, a share, a bot's `skill_manage` and a package
install all refuse the name (`skills::built_in`). Among other names a bot's
private copy takes precedence over `<home>/skills`, then over a package's. The
one-time migration `migration:bundled-names-v1` renamed copies that had a
bundled name to `<name>-own`, keeping their switches. New bots do not copy
bundled skills. Bot authoring writes only private skills; editing an inherited
library skill creates a private override. People can move a private skill into
the library using the share RPC.

A skill's `ready` and `missing` come from its frontmatter `platforms` and
`prerequisites` (`commands`, `env_vars`), checked at every resolve; `enabled`
requires `ready`, so every path that reads it hides a skill waiting for setup.
A bundled skill named in a connector's `skills` (`connectors.json`) also needs
the bot to have one of those connectors, on and set up
(`connectors::with_skills`); until then `missing` holds a `connector`
requirement naming them. Plugin lists show such a skill on its connector's row,
not among the skills, as a package's skills show on the package.

New library skills are on for every bot. The bot's `config.yaml` `skills.disabled`
is the per-bot deny-list, and the root config's `skills.disabled` disables a
library name globally, including private overrides. `bots.skills_json` remains
for storage compatibility but is not read for grants or the bot's skills list.
Library writes and global disables pass one library-write helper. Owners can
edit private skills and grants for their bots, and must own the source bot to
share a skill and every bot listed in a library save's `bots_disabled`. All
ownership checks finish before that save writes anything. RPC contracts are
in `docs/api.md`.

`enabled_for_bot` reports the bot's own grant; `enabled` also applies the global
deny-list. Legacy bot selection updates leave globally disabled skills at
their current per-bot grant. Every daemon config mutation uses the synchronous
config writer in `common.rs`, locking read-modify-write across skills,
connectors, bot configuration, settings mirroring, provider cleanup and Connect.
Acquire the skills lock before the config lock when both are needed; neither
lock may cross an await. Skill discovery and body reads hold a shared lock;
saves, sharing, deletion and `skill_manage` commits hold the exclusive side.
Skill destinations cannot contain or be contained in another skill, including
destinations staged together in a batch.

Under the startup migration lock, a one-time pass removes private skill
directories whose fingerprint matches the current bundled copy or any shipped
version of the same name recorded in `skills/.history.json`. The manifest maps
skill names to sorted, unique arrays of lowercase SHA-256 hashes. Fingerprints
cover sorted relative paths, the executable bit and file bytes. Dotfiles and
dot directories, empty directories and other permission bits are ignored,
matching the old seeding rules. Modified bodies, scripts, extra non-dot files
and non-dot symlinks keep a copy private. Empty category directories and those
containing only an unchanged bundled `DESCRIPTION.md` are also removed.
Installs from before the native daemon also seeded every bundled skill into
the library, `<home>/skills`, where an unchanged copy hides each newer bundled
version. A second one-time pass applies the same rule there, with its own
completion marker so installs that already ran the first pass get it too.

Run `node scripts/desktop/skill-history.mjs` after changing bundled skills.
It reads every commit from `git log -- skills` plus the current tree and needs
full Git history. For each file, the hash input is its relative POSIX path,
NUL, executable flag `0` or `1`, NUL, decimal byte length, NUL, then file bytes.
Files sort by UTF-8 path bytes. Node and Rust tests share a fingerprint vector;
CI checks every current bundled skill against the manifest. Discovery and old
seeding skip the dotfile. Runtime packaging copies the entire skills tree,
including the manifest.

Deny-lists and native sessions are untouched. A completion marker in `settings` makes later starts skip the pass; interruption is safe to retry.
A missing bundled directory defers migration until it is available.

New prompts contain only skill names and descriptions, with an instruction to
load bodies through `skill_view`. Read-only `skill_view` and `skills_list` are
available without the authoring toolset and enforce current grants on every
call. `skill_manage` still requires the skills toolset. Skill body edits are
live. Existing sections retain their exact prompt and options, including old
inline skill bodies. Compatible sections refresh their catalog at the
compaction boundary described above. The former shared-session About you
repair is no longer needed after ownership is folded.

Pi starts with `--no-skills` and receives no `--skill` paths. Pi 1.5.2 accepts
explicit skill paths even with `--no-skills`; its `/skill:name` commands load
bodies directly, bypassing daemon grants. Its generated skill prompt is also
replaced by the private extension's `before_agent_start` handler. Scheduled
jobs resolve their explicitly requested skills through the same live grants.
The Notion connector toggles grants without making private copies.

## Verification

All tests use temporary homes. Provider integration tests use local HTTP/SSE,
WebSocket, and subprocess fixtures; they do not spend provider credits.

```sh
cargo fmt --manifest-path backend/hexbot-core/Cargo.toml --check
cargo test --locked --manifest-path backend/hexbot-core/Cargo.toml
cargo clippy --locked --manifest-path backend/hexbot-core/Cargo.toml --all-targets -- -D warnings
node --test backend/pi-runtime/*.test.mjs
```

The Pi file-tool tests build the test-only `pi_file_fixture` Cargo example and
exercise the production directory-handle code through its private protocol.
They require the pinned Rust toolchain as well as the locked Pi dependencies.

Run real Pi against the local model fixture, including native memory tools and
provider fallback:

```sh
HEXBOT_TEST_PI="$PWD/backend/pi-runtime/node_modules/.bin/pi" \
  cargo test --locked --manifest-path backend/hexbot-core/Cargo.toml --test runtime -- --ignored
HEXBOT_TEST_PI="$PWD/backend/pi-runtime/node_modules/.bin/pi" \
  cargo test --locked --manifest-path backend/hexbot-core/Cargo.toml --test pi_live -- --ignored
HEXBOT_TEST_PI="$PWD/backend/pi-runtime/node_modules/.bin/pi" \
  cargo test --locked --manifest-path backend/hexbot-core/Cargo.toml --test runtime_recovery -- --ignored
```

Run the unchanged browser app against the daemon and actual Pi:

```sh
pnpm --filter ./apps/web run build
pnpm --filter ./apps/desktop exec playwright install chromium
node scripts/dev/native-ui-smoke.mjs
node scripts/dev/native-ui-smoke.mjs --desktop --edition=full
node scripts/dev/native-ui-smoke.mjs --desktop --edition=client
```

The browser test covers direct chat, multi-agent room collection and human
waiting, per-bot memory, soul/About you, archive reversal, and restored history.
Rust tests cover revoked users/devices, cross-user ownership and shared bots,
malformed requests, large attachments, overload, interruption, restart, legacy
history, transport failure, provider auth, MCP, scheduled work, and updates.
Full/client editions retain their existing desktop checks.

These checks do not certify every external provider, OS permission prompt,
network deployment, or workload. Real paid-provider accounts, Cloudflare and
Tailscale deployments, Linux/Intel package execution, and sustained resource
limits need their corresponding environment checks. No release is published
by running the tests. App install count is not a daemon capacity measurement.

## Tool boundaries

Approval modes follow Codex: the OS sandbox is the boundary, not a judging
model and not a list of command patterns. Pi has no approval modes of its own;
Bypass (`off`) is plain Pi with no prompts, no sandbox, and no credential
checks. In Auto (`smart`, the default) the
private extension runs each shell command in a sandbox with no network that
writes only inside the workspace: the bot's working directory, its artifact
and attachment folders, and temp folders, with shell profiles and login items
read-only even there. Existing Git metadata, including linked `gitdir` and
`commondir` targets, bare `*.git` folders, and `core.hooksPath` folders set by
the repository or the user's own Git config, is read-only within the scan
limits below. `.env` and `.envrc` files, keychains, and browser profiles
(`readDeny` in the policy) are unreadable and unwritable. No
level sends Apple Events. A command that needs more sets `full_access` with a
`reason` on the bash tool. Manual asks the user; Auto reviews the command and
asks about risky or unreviewable steps. An allowed command runs with the
sandbox's base layer only. File-tool writes to shell profiles and login items
use user approval, subject to an explicit Allow for now; full-access shell
commands use model review. In Manual the shell sandbox is read-only and every
file change asks. Manual scheduled scripts cannot write artifacts. Manual asks
before browser page scripts; Auto reviews them. Both modes ask before
scheduling an absolute script path.

Auto's reviewer reads the whole step, including the checked file destination,
working directory and overwrite status, plus visible owner messages from the
section and owner-authored room messages, read newest first and never clipped.
A step over 20,000 characters asks. Messages fill the rest of an 80,000-character
request; the read stops at the first one that does not fit, or at a stored row
over the allocation limit (before JSON parsing, including large tool or bot
metadata). The request then sets `earlier_user_messages_omitted`, the prompt
says so, and only a low-risk `allow` runs: a medium-risk one asks. Unreadable
evidence asks. A section runs at most two reviews at once and emits a
`checking` status while one runs. The final check waits up to 250 ms for the
room database and retries once, after waiting up to two seconds for the reply
slot, so brief contention does not turn an allowed step into a card.
Before allowing a step, the daemon reads that evidence again and queues the
reply while holding the same gate used to stage owner prompts and steers.
A brief room database write reservation orders owner room messages with that
check and reply. Changed or pending owner messages invalidate automatic approval.
Neither lock is held while waiting for the transport write to finish.
Mode and working-directory changes during review block execution, and file
execution rechecks the resolved destination and reviewed overwrite status.

The review has one 60-second operation budget, including credential refresh,
Pi startup and provider requests. A timeout falls back to a user card. On that
timeout path, a started Pi process is terminated and reaped before its temporary
directory is removed, using the transport's existing one-second graceful
shutdown and one-second forced-reap limits.

The reviewer starts Pi in a fresh empty directory with no tools, skills,
prompt templates or automatically loaded extensions. `--no-context-files`
excludes project instructions, and `--append-system-prompt ''` excludes
`APPEND_SYSTEM.md`. Only `one-shot-provider.ts` is loaded explicitly, with a
restricted bridge for provider authentication, request adaptation and tool-free
ACP completion. Reported reviewer usage is recorded without chat text and
counts toward section totals, room turn budgets and daily token budgets.
Reviewed Auto cards offer Approve and Deny only, and never use remembered
Allow for now grants.

The workspace scan is breadth-first, through three nested folders, skipping
policy dependency/runtime folders and shared temporary roots. Manual searches
read-only workspaces too. Secret symlinks and Git pointers resolve to their real
targets. Exceeding 1,000 directories or 50,000 entries refuses the command with an approval reason;
the bot must request an approved full-access retry. Linux protects repositories
that exist when the command starts. Repositories created during a command are
not protected on Linux, nor are paths outside the scan limits. macOS filename
rules cover new repositories and secrets too, and deny secret/browser writes
and renames. Scanned Git targets and secret ancestors, and browser-store
ancestors, cannot be renamed on macOS. Tracked hooks such as `.husky` remain
writable and visible in `git status`; links named `hooks`, `config`,
`config.worktree` or `commondir` inside Git metadata lock their targets and
the links in the workspace on the way there. A `.git` entry belongs to the
folder around it, so a relative hooks path such as husky's `.husky/_` is
resolved there; only a bare repository is its own worktree. Config includes are
read once per scan and capped at 64 included files for one repository, 256 in
all and 10,000 settings; the reason names the limit. The user's Git config
follows `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM` and `GIT_CONFIG_NOSYSTEM`. On
Linux a missing hooks folder or include that would pin a repository's own
folder, the workspace or an output folder read-only, or Git metadata reached
through a symbolic link inside the workspace, refuses the command with an
approval reason that names one command to fix it (`mkdir -p` and `touch`).
Python code and scheduled scripts get the same explanation without the
approval advice. When the scan is incomplete, file
changes ask once each and the answer is never remembered for the section. See [SECURITY.md](../../SECURITY.md#tool-isolation).

Python code execution runs in the sandbox the section's commands get: the
workspace sandbox in Auto, without asking; in Manual, after asking
(`runtime.rs`, `native_approval`), read-only except its own artifact folder;
unsandboxed in Bypass. A small literal guard (`check_code`) refuses a
handful of catastrophic one-liners in every mode. The extension offers
`once`, `session`, and `deny` on its cards, and a `session` choice quiets that
kind of request for the rest of the section; daemon-raised requests offer
`once` and `deny`. Nothing is saved across sections.
Memory and soul edits, including removals, scan the complete result before bot writes. Existing flagged text may remain; newly assembled matches are rejected.

`../pi-runtime/credential-policy.json` is the one source for the credential
paths, the host write tiers (`write.deny` is never written by a tool outside
Bypass, `write.ask` prompts the file tools in Manual and Auto, `write.fileDeny`
is refused to the file tools), the child environment allowlist, and the sandbox
walk. `credentials.rs` and the private extension both read it, and a parity test
in `credentials.rs` checks that both sides build the same sandbox profile and
bubblewrap arguments. macOS shell and Python children use
`sandbox-exec` and fail closed if the profile cannot be applied. Linux uses
bubblewrap after a successful startup probe, with credential paths masked and a private process
namespace. Shell, Python, and scheduled scripts cannot write the Hexbot home except
the output folders the daemon chose (artifacts and attachments); a working
directory saved inside the home before the daemon refused one is ignored, logged
once, and replaced by the default workspace. SSH private keys are protected; SSH
config, known hosts, public keys, and the SSH agent remain available. If bubblewrap
is missing or cannot start, a startup warning records the lack of OS isolation,
`hexbot.info` reports `sandbox: null` so Settings can show a notice,
Manual and Auto require user approval for shell commands and code runs,
including full-access commands. Model review cannot replace that approval;
an explicit Allow for now can cover later shell requests. Scheduled scripts
refuse to run.
Provider keys reach the agent through its auth file. The selected Bedrock or Vertex provider also receives its cloud environment settings; shell and scheduled script children do not.
The Python environment does not include `HEXBOT_HOME`.

Managed browser traffic uses the safety proxy, including loopback. The
[agent-browser implementation](https://github.com/vercel-labs/agent-browser/blob/main/cli/src/native/cdp/chrome.rs)
forwards the proxy bypass setting to Chromium;
[Chromium documents `<-loopback>`](https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/proxy.md#overriding-the-implicit-bypass-rules)
as disabling implicit bypass. Unmanaged browsers allow inspection only, and
browser code execution is refused without interception. URL tools always deny
the daemon listener and metadata addresses, even with private URLs enabled.
The Copilot ACP child starts from the same environment allowlist as every
other child process plus its GitHub login variables, and its own tools are
never granted: permission requests are cancelled and no file bridge is
offered, so Hexbot actions come back as `<tool_call>` text and run through
the section's guarded tools.

ACP reviewers additionally use a separate temporary home. `HOME`,
`USERPROFILE`, `COPILOT_HOME`, and the XDG config, cache, state and data
directories point there. They retain explicit `GH_TOKEN`, `GITHUB_TOKEN` and
`COPILOT_GITHUB_TOKEN` authentication, but do not import stored Copilot CLI
login, settings, instructions, skills, plugins or MCP configuration. The CLI
must accept `--no-custom-instructions`, `--available-tools=`,
`--disable-builtin-mcps` and `--no-auto-update`. Configured ACP arguments may
contain only `--acp` and `--stdio` for review. Additional arguments, missing
explicit authentication, or a command that rejects the isolation flags make
review unavailable, so Auto shows a one-step user card. Copilot ACP currently
reports zero token usage and cost, so its reviews add no measured usage to
budgets or totals. Ordinary ACP sessions keep their existing login behavior.

New sections freeze connected server names and reach their tools through Pi's
`builtin:mcp` and `builtin:codemode`. Configs with expanded credentials travel
through the private bridge in memory on the first prompt, never through the
session config, transcript, prompt, or Pi environment. The extension escapes
Pi's config templates before registration. Existing sections retain their
frozen Rust bridge tools, including legacy SSE servers. New SSE entries are
rejected; new sections skip existing SSE entries with a warning.

Manual asks for every connected-tool call. Auto runs tools with
`readOnlyHint: true` freely and reviews other calls individually. Resource tools
are read-only. In Manual, Allow for now covers that server until the Pi
process ends. Reviewed Auto calls never offer it. Bypass never asks.
Codemode itself needs no approval, but every nested tool call passes the same gates.
Its QuickJS worker has no Node, filesystem, or network globals. Its `models`
helpers can call provider APIs using session credentials and incur costs.

Stdio servers are trusted owner-configured code, outside the shell sandbox.
Pi starts one process per section per server in `<home>/runtime/mcp/<bot>`, a
daemon-owned directory with mode 0700, with its allowlisted environment and only
the server's explicit `env`, rather than all connector credentials. Reference
needed keys explicitly in `env`. HTTP headers can reference credentials in
`config.yaml`. OAuth sign-in UI is not yet available. `mcp-auth.json` is a
protected credential file. The last 2 KB of server stderr can reach the model in
connection errors. Connectors Test uses the same cwd and environment policy.

The daemon hashes expanded server configs in `hexbot_session_settings`, so
config and credential edits revoke old registrations in open sections. Every
`mcp__` gate compares that revision before honoring Bypass or a prior approval.
Removed or disabled entries are blocked. Changed entries reconnect at the next
prompt using Pi's same-name `registerMcpServer`; its `mcp_servers_change` handler
hides old deferred tools and closes the old client before reconnecting. The
model's frozen prompt and declarations do not change. Reconnection is asynchronous;
a call during it can fail as unavailable and can be retried after connection. A failed initial bridge
request retries at the next prompt. One invalid entry cannot disable the rest.
Approvals for sections with no chat or room entry fail immediately. Visible
sections retain the existing approval-card behavior.

Pi 1.5.2 exposes no execute wrapper for a tool owned by its MCP extension.
`getAllTools()` returns metadata, and `tool_execution_start` fires *before*
`tool_call`, including for nested calls. We re-check mode and server revision
after an approval answer in the last blocking hook. Unlike Hexbot's wrapped
file and shell tools, MCP calls cannot do a second check inside `execute` through
Pi's public extension API. A mode change after the gate returns is therefore
not covered by an execution-time check. See `dist/core/nested-tool-calls.js`,
`dist/core/agent-session.js`, `dist/core/extensions/runner.js`, and
`pi-agent-core/dist/agent-loop.js` in the pinned Pi distribution.

Pi 1.0.1's `--tools` filters future deferred registrations too. MCP sections
therefore use `--no-builtin-tools` and `--exclude-tools` for every built-in the
extension does not wrap, including `powershell`. The extension selects the frozen tool names
and codemode once at `session_start`. Deferred tools never enter the model's
tool declarations. Every Pi process runs with `--no-approve`, so a workspace
`.pi/` directory (settings, `mcp.json`, extensions, skills, prompts, system
prompt files) is never loaded, whatever Pi's trust store or
`defaultProjectTrust` says. Without the flag Pi 1.5.2 resolves trust through
the extension's `project_trust` event, then `<agent-dir>/trust.json`, then
`defaultProjectTrust`; in RPC mode the `ask` default answers no, but a trust
entry for the workspace or any parent would let a project `.pi/settings.json`
override the compaction values below. Sections without connected servers load
neither builtin. The daemon's frozen prompt lists server namespaces only;
Pi's changing server section is hidden by the forced-prompt projection.

Hidden turns include prompt submission in their 30-minute deadline.
Recovery quarantines damaged data; transient I/O or SQLite failures leave the
files in place for a later attempt. Startup records transient failures in
`native_unrecovered` so canonical chat lookup can skip those sections without
repeating recovery under the catalog write lock. A later successful startup
recovery clears the record. Filesystem access errors count as failures, never
as missing logs. A quarantined section moves its
`conversation.jsonl` aside as `conversation.quarantine-<id>.jsonl` and refuses
to open until a `conversation.jsonl` is put back; the next daemon start then
recovers that file and lifts the quarantine if it is sound.

Prefer `HEXBOT_MANAGED_DIR`, `HEXBOT_MAX_TURNS`,
`HEXBOT_COPILOT_ACP_COMMAND`, `HEXBOT_COPILOT_ACP_ARGS`,
`HEXBOT_CUA_DRIVER_CMD`, and `HEXBOT_XAI_BASE_URL`. The corresponding old
`HERMES_*` names remain fallbacks. Managed config defaults to `/etc/hexbot`,
with `/etc/hermes` as the fallback when the new directory is absent.

Windows build/install preparation is documented in
[`docs/windows-build-contract.md`](../../docs/windows-build-contract.md).
It uses an immutable `hexbot.exe` runtime selected by `native-current.json`.
Windows remains unsupported until the separate fail-closed execution work and
native validation pass. The public release matrix is unchanged.
