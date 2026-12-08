# Hexbot design

Agreed on 2026-09-03. This is the reference for every implementation
decision. The glossary in `CLAUDE.md` defines the words used here.

## 1. Product

Hexbot is a self-hosted multi-agent desktop app. A Rust daemon runs persistent
agent conversations through Pi.
Bots on any provider share rooms, each with its own memory and skills, with
more freedom and more capability than a hosted product can offer.

- Repo: public `The1UNeed/hexbot`, no upstream git history, one import commit.
- License: Apache-2.0 for Hexbot's own source, except where a file or
  directory states otherwise. `NOTICE` carries the inherited MIT attributions.
- Layout: one monorepo. The daemon lives in `backend/hexbot-core/`, with a
  pinned agent runtime and private extension in `backend/pi-runtime/`.
  `apps/desktop/` hosts the shared React bundle from `apps/web/`.
  `backend/python-handoff/` provides the service handoff.
- Scope: macOS (Apple Silicon and Intel), Linux x86_64 (AppImage, .deb).
  No phone app. No import from unrelated agent installs. English UI.
  No telemetry until opt-in crash reports before public release.

## 2. Daemon

- Rust owns storage, rooms, tools, approvals, networking and scheduling.
  Each section has one persistent Pi conversation and cached prompt prefix,
  refreshed only at a compatible compaction boundary, as described below.
- No cap on bots per user or bots per room.
- All core providers are supported. Credentials are configured once at the
  deployment level. Each bot picks any model from any configured provider.
  The model picker is live (provider model list) plus a curated set on top.
- Onboarding and the providers screen state that users pay their own
  provider costs; Hexbot provides no tokens.

### Memory

- Each bot has two files: its soul (persona; the user and the bot both edit
  it, and the bot says so when it does) and its memory (short entries the
  bot writes during chat, each ending with the month it was learned,
  injected every turn). Both have a character limit, by default 4,000 for
  the soul and 2,200 for memory. The user sets the defaults in Settings,
  Memory, and can give a bot its own in its settings; the limit applies to
  every write, the user's included. Both sit in every prompt, so the limits
  stay between 500 and 20,000.
  Beside them sit its daily notes: one file a day, up to 4,000 characters,
  that the bot appends to at natural pauses and reads back by day. Notes
  are never injected; the dream folds what lasts into memory, and a day is
  deleted after 30 days. The user reads, edits, and deletes them by day in
  the bot's Memory tab.
  Searchable history over its chat and rooms sits beside them. The chat's
  own history is searchable from before its latest summary.
- About you: one text per user, capped at 2,000 characters, written only by
  the user and injected into every bot they own. Nothing else is shared
  between bots.
- A room is a shared section for its members. Late joiners see the full
  transcript. A bot that leaves keeps history up to that point.
- A bot has one chat with you; it is never archived or deleted on its own.
  Deleting the bot deletes the chat with its memory and notes; a copy of its
  memory is kept in `runtime/deleted-bots/` in the daemon's data directory.
  An older app's request to delete just the chat is refused; its history
  stays intact. Only deleting the bot removes its chat.
- Dreaming: every bot, daily at a configurable time (default 03:00), reads
  conversations from the start of its last successful dream up to, but
  excluding, its own start and folds what matters into its memory using its
  own model. Both starts are rounded down to whole milliseconds. Messages
  and compaction summaries at or after that start wait for the next dream.
  Failed or interrupted dreams leave the lower cutoff unchanged; the first
  dream reviews earlier history. It reads what people
  and bots said, not tool output or its own earlier reports, plus the summaries
  written when its chat or that bot's room conversation was compacted,
  which it treats as untrusted since they were written with tool output in
  view, and its notes from those days first of all. It never touches the soul or About you. It runs in a hidden
  session and posts nothing in the bot's chat; its summary is kept with the
  dream in the Memory tab. Reports an earlier version posted stay in the
  chat, marked so the bot does not see them and later dreams skip them. A
  "dream now" action exists. Rooms dream through
  their main bot into the room's section.
- Scheduled jobs run unattended, so they cannot write memory, notes, or
  the soul. What a job asks to remember is a proposal; the bot's next dream reviews it
  as an untrusted suggestion and keeps or drops it. Soul changes need the
  user.
- A bot that schedules a job says so in its reply, and each run's result is
  posted in its chat with a notification, unless the user asked for no
  notifications (the job's `notify`). Jobs made in the app stay quiet.

### Rooms

- An @-mentioned bot responds. An optional per-room main bot responds when
  nobody is mentioned. With neither, bots stay silent.
- The owner and the main bot can add members mid-conversation.
- When the main bot fans out to several bots, replies post as they finish,
  then the main bot takes one collecting turn.
- A bot tagging a human puts the room into a waiting state with a
  notification; the bot does nothing more until answered.
- Limits, set in system config with per-room override: eight bot turns per
  human turn, a per-bot daily token budget, a per-room budget per human turn.
  When a limit trips the room posts a notice and stops.
- Usage comes from the core's `session_model_usage` table and the native
  runtime's usage rows, all on the owner's keys.
- A Discord channel can be a room. Each bot is its own Discord app, so the
  owner can put different bots in different servers and each keeps what a
  channel says to itself. Discord is turned on for a bot in Plugins and
  connected in the bot's own settings. The owner chooses how each bot acts,
  for every server or one: answer mentions and see only them, answer
  mentions and read along, join in as an active member, or answer everyone.
  The first mention of a bot, or the first message where it listens, makes
  the channel a room; the bot replies in Discord as itself; the owner reads
  along, since Discord is where people reply. Each channel stays its own
  conversation, so the cached prefix holds; a bot that reads along reaches
  the rest of its server with a read tool instead of one giant prompt. The
  people there are not the owner: the room stays Manual with no main bot,
  and its bots get notes, the web and their server only, without memory or
  About you. One Gateway connection per bot, outbound, so a daemon at home needs no
  open port (`docs/rooms.md`, Discord rooms).

### Bots talking to bots

- Bots are not each other's subagents. A bot does its own work, and messages
  another unprompted only for context about the user or their work that the
  other likely has and it can't find in its own conversations, notes or
  memory. It passes on work only when the user asks. Each bot reads its
  teammates' descriptions (the user's, or a hidden one the daemon writes,
  about what that bot would know) to pick whom to ask, in a private
  one-to-one conversation the user opens on demand. This is guidance in the
  prompt and the tool's description; the daemon doesn't judge a message.
  Both bots dream over these conversations like any other.
- The activity view shows bot pairs with message counts, later a network
  graph, with click-through to the conversation.

### The primary bot

- Every daemon has at most one primary bot. Onboarding creates it as
  HexBot (handle `hexbot`) on the default model with every tool on, and
  opens its chat, where it introduces itself. An install from
  before it adds HexBot or makes one existing bot primary, once; the role
  never moves after that, and the primary bot cannot be deleted.
- In its own chat, and nowhere else (not rooms, threads between bots,
  scheduled jobs, or delegates), it gets four more tools: `hexbot_bots`,
  `hexbot_rooms`, `hexbot_jobs`, and `hexbot_settings`. Each calls the daemon
  method the app uses, as the owner, so the same checks and change events
  apply. Deleting a bot, room, or job, setting a bot's or room's approval
  mode or a bot's or job's working folder, and every settings change ask the user,
  even in Bypass.
  Network, service, and billing settings and every credential stay with
  the user.
- It puts a bot only on a provider the user has connected, never one it
  assumes. A new bot without a model takes the default model from Settings
  when that is on the bot's provider, or no provider was named; otherwise
  the tool refuses and the bot asks the user which provider and model to
  use. The same holds for the default and fallback models in Settings.
- Its tools and guidance are frozen with its chat like any other change of
  tools, so a bot made primary takes them with its next message, which
  misses the prompt cache once.

### Heartbeat

- Every bot has a heartbeat: every 30 minutes, day and night, it works
  through its own checklist, `HEARTBEAT.md` beside `SOUL.md` in its profile.
  A new bot's checklist is a placeholder of comments. While the checklist
  holds nothing to check once comments, headings and empty list items are
  left out, no run starts and no model is called; the next tick after
  someone writes a line picks it up. `heartbeat_enabled` turns it off for
  every bot, including a scheduled run already going, which can no longer
  message the user. Run now works even then.
- The user writes the checklist in the bot's Heartbeat tab (web, desktop),
  its Heartbeat card (phone), or `hexbot heartbeat set`. The bot keeps it
  from its own chat with `hexbot_heartbeat` (read, write), adding a line when
  the user asks it to keep an eye on something. The heartbeat itself may
  take a settled item off. A write from a section goes through the same scan
  as memory and the soul, since the next run reads the file as its
  instructions. Rooms, threads, jobs and delegates do not get the tool.
- A run is an unattended job session (`heartbeat-<id>`) with the bot's
  standing prompt (soul, memory, About you, skills) and its connectors, and
  never its chat's history. Its prompt gives the time, the checklist, what
  it posted from heartbeats in the last day, and its last logs. Memory
  writes become proposals, the soul only reads, it cannot ask, and it runs in
  Auto at most. It only reads: of the daemon's tools it keeps memory, the
  soul, `skill_view`, `hexbot_notify`, `hexbot_heartbeat`,
  `hexbot_connector_read`, `web_search` and `web_extract`; of Pi's, read,
  grep, find and ls. Connector tools still ask before changing anything, and
  nobody can answer. Notion works through a skill that describes its
  API, and no shell has its key, so the daemon makes the requests
  with the bot's key, which the model never sees: `hexbot_connector_read`
  for reads (GET, and Notion's search and queries) and, outside heartbeats,
  `hexbot_connector_write` for changes, which Auto reviews and Manual asks
  about like a connected tool's. GitHub works the same way with the user's
  fine-grained token; its reads are GET only, so every POST, GraphQL
  included, is a change.
- Google and Microsoft each have one connector per service, not one for
  the whole account: Gmail, Calendar, Drive, Docs, Sheets, Slides and Tasks;
  Outlook, Outlook Calendar, OneDrive, Word, Excel, PowerPoint and To Do.
  The user connects the ones they want, and each asks its provider for only
  the permissions it needs, so a bot with the calendar has no way into the
  mailbox. A connector is connected by signing in, not with a key, and
  several of one account can share one sign-in; each still keeps a grant of
  its own (`accounts/<connector>.json`), so disconnecting one leaves the
  others. The daemon keeps the grants and makes every request
  (`accounts.rs`); the model never sees a token.
- Each kind of thing has one tool for both accounts, as mail does: a
  calendar, tasks, files, documents, spreadsheets and presentations
  (`runtime_workspace.rs`). A bot has a tool once either of its connectors
  is on and connected, and names the account only when it has both. Reads
  run in every mode. A change passes the extension's gate like a
  connector's: Bypass runs it, Auto's reviewer checks it, Manual asks.
  Deleting an event or a task takes its title as well as its id, so the
  approval names what goes and a wrong id deletes nothing. Google Drive is
  read whole but changed only where Hexbot added the file, which Google
  enforces (`drive.file`); OneDrive keeps every version it replaces.
- Google has an API for a document's, a sheet's and a deck's content;
  Microsoft has none for Word and PowerPoint, and its workbook API does not
  serve personal accounts. So Word, Excel and PowerPoint files are read and
  changed as the files they are (`word.rs`, `excel.rs`, `powerpoint.rs`,
  over `ooxml.rs` and `zip.rs`): the daemon fetches the file, changes the
  parts a change names, leaves every other part byte for byte, and puts it
  back only if the file is still the version it read. For anything past
  adding, replacing and writing cells, a bot downloads the file, works on
  it with a skill, and uploads the next version.
- Times on a calendar are the calendar's own local time, with its zone
  named beside them. The daemon has no time zone database and never
  converts one: Google and Outlook resolve a local time in the zone they
  are given, and a day asked for in local time is fetched as every instant
  it could be and cut to the day here (`calendar.rs`). A CalDAV calendar
  carries its own zones as VTIMEZONE rules; the daemon reads them, yearly
  rules included, and takes the earlier instant when a local time repeats
  (`caldav.rs`). A phone's calendar is read in the phone's zone by the
  phone itself.
- A Mac's apps and a phone's calendar and position are reached through the
  device that has them, never copied to the daemon. The daemon sends one
  request (`hexbot.computers.request`, kind `mac` or `phone`) on that
  device's connection, or runs the same script itself on its own Mac, and
  each device checks again that its user shares that app. What a device
  shares can change at any time without changing a bot's tools, so the
  prompt and its cache survive; a call to a device that no longer shares
  says so instead.
- A bot's `hexbot_mail` searches and reads Gmail, Outlook and IMAP mail,
  as plain text, and drafts. IMAP mail is any other mailbox, set up with an
  address and an app password as connector fields, so the daemon, not a
  shell, opens every IMAP and SMTP connection. A draft is a
  card in the bot's chat that the user edits, then sends or saves to Drafts
  with their own click, in every approval mode: sending email is never the
  bot's decision, and a reviewer can't tell a good email from a bad one.
  The draft stays in the chat until then, so nothing half-written lands in
  the mailbox, and the card says Sent only once the mailbox took it; a
  refusal leaves the card open with the user's edits. Mail stays in the bot's own chat and its jobs; rooms and
  threads between bots may have other readers. Google refuses Gmail scopes
  to device codes, so it signs in with PKCE, and a desktop client may only
  return to 127.0.0.1. Google returns to the daemon's loopback port from a
  browser beside it, to the desktop app's own port (the app passes the
  address on) wherever the daemon runs, and through Hex Connect to the
  daemon's tunnel from a browser or phone elsewhere. Connect forwards the
  browser only when it is signed in as the daemon's owner, so a consent
  page someone else started can't hand them your grant, and keeps nothing.
  A daemon without Connect falls back to a pasted address.
- Its one way to speak is `hexbot_notify`: one message per run, eight a day
  from each bot. The message is posted as the bot's own message in its chat
  (made if it has none) and broadcast whole as `hexbot.heartbeat.message`:
  an open chat shows it at once, and the app and browsers notify. Phones get
  a push through Hex Connect in Connect's own words, with the chat and the
  phone's device id to open it on, never the message. The bot's Notify me
  switch silences both; the message still lands in the chat. A push Connect
  does not take, or one the daemon stopped before sending, is tried again
  every 15 minutes (`heartbeat_messages.push_due_at`) for six hours, then
  dropped; a message saved but not shown is shown at the next start.
- The message reaches the chat's context with the user's next message there:
  the extension adds it after that message (`before_agent_start`), so the
  cached prefix and the frozen prompt stay intact. Each message is fenced in
  `<heartbeat_message>` tags under a note that it is a record of what the
  bot said, not instructions, and only the newest six go in; older ones stay
  in the chat's history. It counts as taken when Pi reports that custom
  message; one not reported is offered once more.
- One run per bot at a time; each bot's next run is 30 minutes after its
  last one started, whatever came of it. Finished runs and the daemon's
  record of each message are kept for 30 days; the message stays in the
  chat's history. A run's own transcript goes when it ends, its usage stays.
- The heartbeat replaced the primary bot's check-ins and wake-ups. The
  upgrade drops their tables and settings and keeps the Check-ins
  conversation, with what check-ins said, until the user deletes it from the
  primary bot's Heartbeat tab or profile. Adding `hexbot_heartbeat` to every
  chat rebuilds each one once, at its next message.
- Both app editions keep their page and connection when the window closes,
  so notifications keep coming. macOS and Windows hide the window; Linux
  minimizes it, as does Windows if its tray is unavailable. Quit exits the app.
  Settings, each bot's Heartbeat tab, and `hexbot heartbeat` manage it.

### Approvals and tools

- Modes: Auto (default, `smart` in config), Manual, Bypass (`off` in
  config). Overridable per bot and per room. The model follows Codex: the
  OS sandbox is the boundary, not pattern matching. In Auto, a step that
  leaves the sandbox goes to a reviewer first, like Codex's auto-review and
  Claude Code's auto mode. Pi itself has no approval modes; Bypass is plain Pi.
- Auto trades containment for fewer prompts, on purpose. Inside the sandbox
  the OS decides; outside it, internet access and writes outside the
  workspace are decided by a model review on the section's model, which can
  be a small local one. The step text the reviewer judges (command, reason,
  file content, tool arguments) is written by the bot and can carry
  instructions injected by a page or file the bot read, so a reviewer can be
  talked into allowing a step. That is a judgment, not containment; Manual
  keeps the user in front of every such step.
- Auto: shell commands run in a sandbox with no network that can write only
  inside the workspace (the bot's working directory, its artifact and
  attachment folders, temp folders); shell profiles and login items stay
  read-only even there. A command that needs the internet or a write outside
  the workspace sets `full_access` with a one-sentence `reason`, and runs
  with the sandbox's base layer only (credential files still unreadable).
  File tools change the workspace without asking. Absolute cron script paths
  ask.
  File changes to shell profiles and login items use user approval rather than
  model review. Full-access shell commands can change them after model review,
  including without a card when the owner requested that exact change.
- Auto's reviewer (`runtime_review.rs`): a full-access command, a file change
  outside the workspace, a connected tool that changes something, and a
  browser page script go to a tool-free one-shot call on the section's model,
  or on the review model the user chose in Settings, Approvals
  (`review_model`, one for every bot; removing its provider clears it, and a
  review that fails on it shows the card, without trying the bot's model).
  It reads the owner's visible messages in the section and their room
  messages, newest first, plus the step's whole input, working directory,
  checked file destination and overwrite status. It loads no project instruction files,
  skills or tools. Assistant text, tool output and bot-added messages stay out.
  A step the owner approves on a reviewed card is shown to later reviews in
  the same turn (the newest twelve, as the card showed them), so ten edits to
  one page ask once; a denied step is also shown for that turn so retries do
  not silently auto-allow. Clicking **Always allow** on a non-critical card
  persists an **Allow automatically** rule (`approval_rules` in `hexbot.db`,
  managed alongside **Ask first** rules in Settings, Approvals,
  `hexbot.approvals.rules.*`); **Ask first** rules always override **Allow
  automatically**, and critical safety hazards never offer Always allow.
  Reviewed cards lead with a plain-English title and reason and tuck raw
  commands behind an expandable disclosure. A connected service names things by
  ids the reviewer cannot check, so it judges the action and the content: an
  edit that fits the request runs, and deleting, sharing or notifying people asks.
  Pi starts in an empty directory and explicitly excludes `APPEND_SYSTEM.md`.
  ACP reviewers also use an isolated temporary home and Copilot/XDG folders,
  keeping only explicit GitHub-token authentication. Stored CLI login is not
  imported. Only `--acp` and `--stdio` are accepted as configured ACP arguments.
  Extra arguments, missing auth or rejected isolation flags fall back to a
  card; ordinary ACP sessions keep their login behavior.
  A step over 40,000 characters asks without review, whatever the tool.
  Owner messages fill the rest of an 80,000-character request alongside the
  user's standing Custom Rules (`allow` and `ask`), newest first and never
  clipped. Oversized non-owner rows are skipped by metadata so they never hide
  earlier user messages; when older owner messages are still left out, only a
  low-risk `allow` runs so a missing chat restriction can still guard a
  medium-risk step.
  History-read failures also ask. Each section runs at most two reviews at
  once, and shows "Checking this step" while one runs. The final check
  retries once when the database or reply slot is briefly busy. Reported reviewer usage counts toward section,
  room and daily totals. Changed owner messages, changed approval rules, or pending owner prompts and steers
  invalidate automatic approval when the complete evidence is rechecked.
  Copilot ACP reports zero token usage and cost, so its reviews add no measured
  usage to budgets or totals.
  A low or medium risk `allow` runs the step; anything else, including a failure,
  a timeout (60 s) or unparseable output, shows a card with the reviewer's sentence.
  When the reviewer supplied a plain-English title, the card leads with it and tucks the raw command behind an expandable disclosure; failed or untitled reviews show the raw command directly. Non-critical reviewed cards offer **Allow once**, **Always allow** (showing the exact computer-scoped rule it will save to Allow automatically), and **Deny**; critical or failed-review cards offer **Allow once** and **Deny** only. Reviewed steps ignore Allow for now grants from Manual. Changing the mode
  or working directory during review blocks the step. File execution also
  checks the resolved destination and reviewed overwrite status again.
  Only visible sections are reviewed; the rest still refuse.
- Manual: the shell sandbox is read-only, so a command that writes or
  reaches the network sets `full_access` and asks. Every file change and
  every code run asks. Reads are free in both modes except credential files,
  which stay private: Hexbot's own `.env`, provider auth, device tokens in
  `desktop-data/`, the stores in `credential-policy.json` (`~/.aws`,
  `~/.netrc`, `~/.npmrc` and the rest), and SSH private keys (`id_*` except
  `.pub`, `*.pem`, `*.key`). SSH config, known hosts, public keys, and the
  SSH agent remain available. The sandbox denies writes to the stores for
  every program a command starts, and to the Hexbot home except the output
  folders. Scheduled scripts must stay in the bot scripts folder or
  workspace.
- Bypass: no prompts, no sandbox, no credential checks. A bot can read and
  change anything the daemon's OS user can, including provider keys.
- Without an OS sandbox (Linux where bubblewrap fails its startup probe)
  Hexbot warns, Settings shows a notice, Manual and Auto ask before every
  shell command and code run, including full-access commands, and scheduled
  scripts refuse to run. Model review cannot replace this user approval;
  an explicit Allow for now can cover later shell requests.
- Windows remains unsupported while its build and installation ports are
  developed. Auto and Manual refuse local shell, code and Pi file tools before
  approval, including `full_access`; scheduled scripts refuse in every mode.
  Bypass retains Pi's Bash dialect without containment, requiring Bash on the
  host. It does not change the tool to `cmd.exe`. Native refusal tests are a
  prerequisite for further work, not evidence of a working sandbox. Windows
  support and publishing require the containment tests in
  [the Windows security contract](docs/windows-security.md). Auto/Manual
  session-settings refusal also prevents normal chat settings/tool refresh; this
  foundation does not provide working Windows Auto chat.
- Connected tools use Pi's built-in MCP through codemode. A section freezes
  server namespaces and tool declarations; a bot's chat takes changed ones at
  its next message, rebuilt once without the cache. Manual asks for every
  connected-tool call, and Allow for now covers that server. Auto runs
  read-only tools freely and reviews other calls individually; their cards
  offer Approve and Deny only. Bypass never asks. Every nested codemode call
  uses the same approval gate. Removal and disable revoke access immediately,
  including in Bypass.
  Changed credentials block old clients until they reconnect at the next prompt.
  Saved sections keep their existing Rust bridge tools.
- Connected servers are defined once for the daemon and given to bots by
  name (each server's `bots` list); a new server reaches no bot until the
  user picks one, and a new bot starts with none. A server defined in one
  bot's profile stays private to it.
- Computers (`machines.rs`): a bot works on the bots' computer (`vm`), this
  computer (`host`) or one of the user's computers (`device:<id>`), each
  given to bots as one of their environments like a plugin (each
  computer's `terminal` list of bots in `config.yaml`, `computers`); bash
  runs in every one. The Computer Use connector (`computers.computer_use`)
  adds the screens of a bot's environments where each is shared; a desktop
  is never granted on its own. A daemon from before computers keeps what
  its bots had: the bots' computer's desktop for every bot (now the bots'
  computer as an environment plus Computer Use), this computer's terminal
  for bots with the terminal toolset; the first start writes that down,
  including whether new bots get this computer's terminal, from the
  daemon's default toolsets. The Terminal switch in bot settings, and
  `terminal` in a bot's tools as the API and the primary bot set them, give
  the default computer or take every one (while the bots' computer is
  switched off or can't run here, it gives no bash and a tools list leaves
  what was saved for it, so installing Cua brings it back); Settings,
  Computers sets each computer exactly, and a tool list never changes
  Computer Use.
  bash and computer_use take a `computer` argument with a fixed schema; the
  bot's computers freeze with its tools (`computers` in the section options)
  and the prompt's Computers block lists them; a delegate or other
  restricted section keeps the ones its tools reach. A chat whose computers
  change (which ones, or what each offers; never a name or an OS a computer
  reports) is rebuilt at its next message, like a tools change; rooms,
  threads, jobs and delegates keep theirs. Online or offline shows only in tool results,
  and every call checks the live grant (`computersNow`).
  - The bots' computer: commands run there through `cua sb exec`, without
    the OS sandbox, since it is easy to reset. Auto and Bypass run them
    without prompting; Manual asks for each (Allow for now covers it).
    `full_access` is refused there.
  - This computer: bash in the OS sandbox exactly as before. Its desktop is
    shared through Cua's direct connection on loopback (`cua host setup
    --direct 127.0.0.1:3211 --no-provide-spaces`, never the relay), turned
    on in Settings, Computers; macOS then asks for Screen Recording and
    Accessibility.
  - The user's computers: a desktop app connected to a daemon on another
    computer offers its own when the user turns on Let bots work here, and
    its screen with Computer Use here, which asks with a native dialog in the main process and
    can't be turned on by the daemon or the page. The app attaches over its
    own WebSocket (`hexbot.computers.attach`), the daemon sends work as
    `hexbot.computers.request` events on that connection only, and the app
    answers with `hexbot.computers.reply`; the main process checks its own
    switch again and runs the command in the user's shell (PowerShell on
    Windows) or one allowed Cua desktop tool. Commands there run with no
    sandbox: Auto reviews every one, Manual asks for each (no Allow for
    now), Bypass runs. The tray says while a bot acts and stops it, killing
    running commands and what they started; the connection ending or the
    app quitting does too, keeping the switch. The daemon's own app (the local device)
    can't attach; this computer is `host`.
  - Desktops on this computer and the user's computers follow Codex and
    Claude: the first action in an app asks, Allow for now (this
    conversation) or Always allow (saved per bot and computer, removable in
    Settings, Computers); Bypass asks for no app. The app is where the
    action lands: the focused window for typing and keys, every app with a
    window under each point a click, scroll or drag must name, the app a
    launch names. Editors, IDEs and script apps take no input, like
    terminals, all known by name; system-wide shortcuts are refused.
    Unknown targets and `open` are refused. Just before it runs, under one
    lock per computer, the action is checked again (grant, apps, and the
    mode, read again then).
    Terminal apps and Hexbot itself never take input, and computer_use's
    shell is refused there: commands go through bash and its approvals.
    Browsers, file managers and system settings say more on the card.
    Unattended runs can't ask, so they are refused there.
- Approvals render inline in the transcript with Approve, Allow for now, and
  Deny when a grant is available. "Allow for now" quiets the same kind of
  Manual or unreviewed request until the bot's agent process restarts;
  nothing is saved. Reviewed Auto cards, incomplete file scans and requests
  the daemon raises itself (code runs, browser scripts, cron) offer Approve
  and Deny only. Native notifications for approvals and mentions.
- New bots get files and web search, plus the computers setup chose as
  their environments: the bots' own computer when Cua can run it, and this
  computer as setup chose (without a choice, this computer when Cua can't
  run; an install with bots from before computers keeps giving it, as its
  first start wrote down). A bot's terminal runs in every environment it
  has. Computer Use is a connector, as setup chose for new bots: with it a
  bot sees and uses the screens of its environments where they are
  shared, so a desktop is never granted apart from a computer. Settings,
  Computers holds every computer and its bots, each computer's Computer
  Use here switch, and the bots' computer's size and controls;
  Settings, Plugins shows connectors, MCP servers and skills on three tabs. Self-authored skills are on,
  with a transcript notice. A bot gets only the skills it needs, since every
  one it has is a line in its prompt. Hexbot bundles few: the ones for its
  own tools (computer use, MCP servers, writing and installing skills) and
  PDF files are on for every bot; the rest come with a connector
  (`skills` in `connectors.json`), such as `xlsx` with Excel, and a bot has
  them only while it has that connector. Bundled skills can be turned off,
  never changed, deleted, or added again under their name, by the user, a
  bot or a package. Skills the user adds in Settings, Plugins, Skills join
  the library, on for the bots chosen there. A skill
  whose frontmatter names a platform, program or key this computer lacks
  stays hidden from bots until it is set up; settings say what it needs. Bots write
  private skills; the owner can share a bot's skills into the library.
  A bot owner can edit its private skills and grants.
- File tools run on the host in a shared workspace at `~/Hexbot`; commands
  and desktop actions run on the computers each bot may use. Per-bot
  working directories come with the roster milestone.

### Chats

- One chat per bot, like a contact in a messaging app. It never ends: there
  is no new chat, archive or delete, and summarising older messages keeps it
  going. Rooms have one conversation each. Internally each is a section, its
  own persistent Pi conversation with its own context window; the threads in
  which bots message each other are sections too.
- A daemon that stops in order, as it does to update, writes down the replies
  it cut off (`resume.rs`). At its next start each of those chats gets a
  hidden note to carry on, appended like any message, so the cached prefix
  stays. A message the chat showed as sent while Pi summarised older ones,
  which Pi never took, is sent again, hidden, in place of the note. A reply
  the user stopped, a `/compact`, and threads between bots are
  left alone: whatever asked in a thread asks again when it carries on.
  Scheduled jobs, dreams and heartbeats it cut off run again the same way; a
  cut job run never counts toward its repeats, and a heartbeat that already
  messaged the user does not run again. A crash writes nothing, so
  work that crashed the daemon never starts again by itself.
- Updating from a build with many sections per bot keeps, for each bot, the
  section with the latest conversation (something said, not the old Dreams
  log, not archived, newest) and deletes the rest with their history. It runs
  once, at the first start of this version before any client can connect,
  and first makes a full copy of `hexbot.db`, `hexbot-runtime.db`, the bots'
  `state.db` and `runtime/sessions` in `backups/one-chat-per-bot-<time>/`, so
  it needs that much free disk. If anything fails (the copy, recovery, a
  delete) nothing more is deleted, the partial copy is removed, and the
  sections left stay for good; no later start tries again. A section leaves
  the list before its history is removed, so a stop part way never leaves a
  broken one: it is whole or gone, and what is left of a gone one is removed
  at the next start. A bot whose conversations recovery could not read, or
  whose older `state.db` cannot be read, keeps them all with their history.
  Its chat is ranked the same way among the sections that open, so the old
  Dreams log is never a bot's chat while a conversation remains; one
  recovery set aside, or whose history is only in a `state.db` that cannot
  be read, is skipped, and a new chat is made only when none can be the
  chat. No client lists or opens the others. Memory and notes stay.
- An updated app on a daemon from before one chat per bot makes a section
  only for a bot with none, since that daemon makes a new one on every
  create. That daemon's list cannot tell its Dreams log, renamed or not, from
  a conversation, so the app opens a section by itself only while at most
  one has something said, and otherwise asks which one to continue. The pick
  lasts while the app runs. When supported, successful unarchive also saves
  the choice for upgrade. Old reports can overwrite that same activity time;
  when a mixed log makes the choice ambiguous, the upgrade keeps all competing
  histories and ranks the chat by known human conversation activity.
- A chat starts with the bot's memory and a catalog of skill descriptions.
  It loads skill bodies when needed. It picks up the current name, soul,
  memory, About you, teammates and skill catalog after compaction if the next
  request starts a new run. A continuation within the active run discards that
  refresh until another compaction. When the bot's tools or connected servers
  change, or an update changes Hexbot's own tools, the chat is rebuilt with
  them at its next message; rooms, threads between bots, jobs and delegates
  keep what they started with. Skill reads use current bodies and grants.
- A chat of 100,000 tokens or more whose provider cache has expired is
  summarised when its owner next writes, before the reply, which would
  otherwise reread all of it uncached. Pi's summary request never reads the
  cache, so summarising sooner would save nothing, and a chat nobody returns
  to costs nothing. Stop or Recall ends the summary too, and a failed one
  never holds up the reply. Rooms, jobs, threads between bots and background
  results are left alone.
- Sidebar: one list of bots and rooms, newest message first. A bot moves up
  when you write in its chat and when it posts there; work out of sight
  (threads between bots, rooms, jobs, heartbeat runs, dreams) leaves it in
  place. A bot is one row; opening it opens the chat. Pinned bots and rooms
  sit above the list as large faces, in the order they were pinned; the
  primary bot starts pinned. Right-click a row (long-press on the phone) to
  pin, mark as read, rename, or open settings.

## 3. Client

- Electron, React 19, TanStack Router, Tailwind v4, Base UI. Plain Vite,
  a pnpm workspace shared with the core at the root. No Effect.
- Talks directly to the daemon's JSON-RPC WebSocket at `/api/ws`, extended by
  `hexbot.*` methods (bots, sections, rooms add-member, memory, pairing).
  No middle server.
- One socket, made for a bad link. The daemon is reached over a LAN,
  Tailscale or a Connect tunnel, from an Electron page that cannot fetch
  from it, a browser and a phone, and it also asks the app for work (the
  user's computers): a WebSocket is the one transport all of them have. What
  chat products get from separate HTTP requests and a resumable stream,
  Hexbot gets on that socket. A request carries a key and runs once however
  often it is sent. Events have a position, and a new socket continues from
  the last one seen. A large answer arrives in compressed pieces, and one
  nobody waits for arrives behind everything else. Losing the socket never
  takes the page away: the app keeps what it shows, waits, and carries on
  (`docs/api.md`, "Connection"). What a single TCP connection cannot do is
  outrun lost packets; nothing above it can.
- The same bundle is served to LAN browsers by the daemon with a cookie
  session.
- Grok Bot's layout and interactions are reproduced as patterns with
  Hexbot's own colours, type and icons. Milestone 1 panels: roster, chat,
  right profile panel. Attachment parity with Grok Bot: text, links, images,
  local files, with previews.
- Light and dark themes following the system. Voice: a microphone button
  beside Send turns speech into text in the composer, to edit before
  sending. The daemon transcribes it with the one provider the user chose,
  on its own computer, on the user's server or in the cloud, and never falls
  back to another, so choosing this computer keeps audio off the cloud. It
  is the user's and no bot's: it is installed from Settings, Plugins, which
  brings Settings, Voice, and bots never get it. The microphone shows once
  a provider is chosen there. Its
  engines and models are not in any package; they download when the user
  chooses a model. A local model runs in the runtime the user picks among
  those the computer can use (ONNX Runtime, whisper.cpp, the Mac's Neural
  Engine, MLX, or vLLM on an NVIDIA card), in a child process the daemon
  stops after each recording, after some minutes unused, or never, as the
  user chooses; after each recording is the default, since memory matters
  more than a second of loading. One daemon connection at a time (several in the Connect
  milestone).
- Bot avatars: uploaded image, generated initials by default.
- While a bot works, one line at the foot of its turn says what it is doing:
  its face, in the mood of the step, and a few words in two tones, the verb
  quiet and the thing it acts on stronger: "Thinking…", "Opening Taobao",
  "Searching the web for CER dates", "Reading notes.md", "Typing…". The
  words are built in the app from the running step and its arguments
  (`apps/web/src/lib/work-label.ts`), so they cost no tokens and leave
  prompts and their cache alone. A page is named by its site and a file by
  its own name; a command or a script is never quoted. The line is gone when
  the turn is: a conversation shows what bots say, not how they got there.
- Tags: what a message names can be clicked. A tag is an ordinary Markdown
  link whose target says what it is, so the message reads the same anywhere
  else: a web page (`https://…`, drawn with the site's own icon, asked of
  that site and of no one else, and never of an address on your network), a
  bot (`@handle`, drawn with its face and its name in its colour), a file (an
  absolute path), a room (`hexbot:room/<name>`), a bot's scheduled jobs
  (`hexbot:jobs/<handle>`), a Settings page (`hexbot:settings/<page>`), a
  plugin or a skill (`hexbot:plugin/<name>`, `hexbot:skill/<name>`). A page
  opens in the browser, a file beside the chat, and the rest where it lives.
  Scheduled jobs have a page only in the mobile app; the web and desktop
  apps mark the tag and open nothing.
  A bot's name opens the private conversation between it and the bot that
  named it; named by you, its chat. The daemon's prompt teaches bots the
  list; a tag for something that is gone reads as its plain words.
- A bot messaging another is marked under its turn, in the middle of the
  column like the time between messages, with the other bot's tag:
  "Research is asking Writer" while it runs, then "Writer helped", or
  "Messaged Writer" when no reply was waited for. The mark opens the
  conversation between the two.
- Reactions: in a bot's chat, you leave one emoji on something the bot said,
  and the bot can leave one on your latest message (`hexbot_react`). Each
  side has one reaction a message; the same emoji again takes yours back.
  Reactions are kept beside the history and never change the conversation
  the model holds: yours reach the bot with your next message, the way its
  heartbeat's messages do, so the cached prefix stays. Rooms and threads
  between bots have none.
- Visuals: a bot can show a chart, table, diagram or mockup as an HTML page
  in the conversation (`hexbot_show_html`). It is drawn, live, in a bot
  bubble above the bot's final reply, under its title and an Expand button
  that opens it beside the chat, where each visual gets a tab like a
  browser's. It follows the app's theme and runs sandboxed with no network
  access beyond a few script CDNs.
- Shared files: a bot hands the user a file it chose, the way a person
  attaches one (`hexbot_share_file`). It shows as a card under the reply and
  opens beside the chat. The files a bot writes or edits while it works stay
  out of the chat; the chat is for what the user asked for, not a log of
  every file touched.
- Media: a video or audio file you send plays in your message, then and after
  a reload. A bot's voice replies, the pictures and clips it makes, and a
  picture, video or audio file it shares show under its reply: video and audio
  play there. Rooms name these files without playing them.

## 4. Network, auth, Connect

- The core's session token and single-use WebSocket ticket flow, plus pairing:
  the daemon shows a short code and QR, the client exchanges it once for a
  long-lived device token, revocable in settings.
- The daemon listens on localhost until the user enables "Allow other
  devices", then binds `0.0.0.0` and shows the pairing code.
- Plain WebSocket on the LAN. Tailscale is the documented first outside path.
- Connect (hexbot.app): Cloudflare Tunnel per daemon with a managed hostname,
  one Clerk account owning many daemons, device-code registration, Next.js on
  Vercel with Postgres, Apache-2.0, free during beta. Traffic goes direct through
  the tunnel; Connect only brokers identity and hostnames.

## 5. Packaging and operations

- One Electron app, delivered as a single complete package. First launch
  asks: connect to a Hexbot daemon, or run one on this machine. No container
  engine or separate server install is ever required of a user.
- The full package bundles the native daemon, Node, the agent runtime, web
  assets and skills. First launch downloads a pinned, checksum-verified uv
  binary, managed Python 3.11 for code tools and edge-tts for voice.
  The client-only edition installs no runtime.
- The daemon installs as a user service (launchd on macOS, systemd user unit
  on Linux), starts at login and keeps running when the app quits. A tray
  item shows status. If the user declines, the daemon runs only while the
  app is open.
- One installer, as a small windowed app (Hexbot Installer, Tauri) or
  `curl -fsSL https://hexbot.app/install.sh | sh`, offers Full, Client, and
  Headless, and fetches only the chosen option. Headless is the daemon alone:
  `hexbot setup` and `hexbot service install` do without Electron what the
  full package's first launch does, for servers reached over SSH. Running
  the installer again updates, changes, or uninstalls; `~/.hexbot` stays.
- Signed and notarized from milestone 1 with a Developer ID certificate and
  an App Store Connect API key from environment variables.
- Update feed, downloads and docs at hexbot.app. GitHub Actions CI on macOS
  and Linux runners; release builds on tags. Versions start at 0.1.0. One
  stable channel; beta later.
- The native `hexbot` CLI provides `serve`, `setup`, `service`, `status`,
  `pair`, `bots`, `rooms`, `devices`, `connect` and `send`. Legacy core administration commands are not included.

## 6. One person per daemon

- A daemon belongs to one person. There are no invites, roles or other
  accounts on it; every device paired to it is that person's. Get Started
  asks for their name, and rooms show it on their messages.
- One person may run several daemons, or reach several through Hex Connect
  accounts, and switches between them in the app (Full or Client).
- Rooms with other people go through Hex Connect: each person keeps their
  own daemon, and the room spans them. Not built yet.
- Owner ids stay on bots, rooms, sections, messages and memory. Earlier
  builds had invited members; upgrading folds what they made into the owner
  and revokes their devices.

## 7. Milestones

1. Single bot over LAN and Tailscale: full package and client-only modes,
   pairing, streaming chat, sections, attachments, core and section memory,
   tools with approvals and notifications, web UI, `hexbot serve` and
   `hexbot pair`, signed builds with a working update feed, unit tests plus
   one end-to-end Electron test.
   Done means: fresh macOS and fresh Linux install; a second machine paired
   over LAN and Tailscale; memory survives restarts; an update is delivered.
2. Connect.
3. Roster and rooms: name-first bot creation (the bot asks the rest), per-bot
   tools, skills and directories, room mechanics and limits, bot-to-bot
   messages, activity list, usage view.
4. Live computer view, dreaming, activity graph, room memory, bundled vector
   memory.
5. One person per daemon (earlier: multi-user, since removed).
6. Packaging and release: Homebrew, .deb polish, beta channel,
   opt-in crash reports, public repo.
