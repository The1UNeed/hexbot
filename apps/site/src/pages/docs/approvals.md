---
layout: ../../layouts/Docs.astro
title: Approvals
description: Choose when Hexbot asks before a bot acts.
---

Choose when bots ask you before acting in **Settings**, **Approvals**. A bot can override the default, and a room can override the bot. You choose which services the bot can use in **Plugins**. Changing the approval mode never connects a service.

The **workspace** is the bot's working directory (`~/Hexbot` by default) plus its artifact and attachment folders and the temp folders.

## Local commands and files

In chats and rooms, **all three modes** let bots use the internet and change ordinary files outside the workspace on the daemon computer. For example, a bot can download a public page or save a report in Documents without asking. Your working directory tells the bot where to start. It does not restrict where the bot can write.

On macOS and Linux in Auto and Manual, commands can write in the workspace and output folders. For other destinations, name the path directly in the command, such as `~/Documents/report.txt`. Hexbot checks the destination’s Git settings before allowing writes. On macOS, naming a file in an existing folder also lets the command write other ordinary files beside it, so editors can save temporary copies and databases can keep journals. This permission excludes shared temporary folders and protected locations such as your home folder itself and `~/.ssh`. Linux opens the containing folder. Hexbot scans folders it opens for nested repositories. Skipped folders stay read-only. For a large tree, Hexbot retries with only the named folders writable and their existing subfolders read-only. This retry skips Git settings inside those subfolders. Hooks and configuration files that a nested repository points to elsewhere may remain writable. If even that check exceeds the limits, the extra folders stay read-only.

A script that chooses a folder at runtime may get a permission error. Installing software into system or user folders can require full access. On Linux, folders that hold protected startup files, including your home folder itself, also stay read-only even if those files do not exist. Bots can use the file tools to save ordinary files there without asking.

Hexbot checks the command before it runs. Examples of flagged actions include deleting a folder recursively, granting everyone write access, uploading a file, and piping a download into a shell. Hexbot blocks recognized attempts to erase a system or home folder, overwrite a disk, stop every process or restart the computer, even in Bypass. A remembered approval cannot override a block.

**These checks can miss dangerous actions.** They examine command text and cannot predict what a program or script will do. Give the bot a separate computer for work you want isolated. The [credential protections and platform limits](#credential-and-browser-access) below still apply. On Linux without working bubblewrap, Auto and Manual require your approval for local commands. On Windows they refuse local commands and file tools.

On the daemon computer, file tools ask each time before changing an instruction file such as `AGENTS.md` or `SOUL.md`, even in Bypass. Auto and Manual also ask when a safety scan is incomplete. Before file tools change startup files, Manual asks and Auto reviews the change. A bot can request extra access for a command that needs protected resources such as Git metadata, a Docker or database socket or, on macOS, a process started by an earlier command. This relaxes file and credential protections for that command.

## Auto

Auto is the default. Ordinary commands and code run at once in the sandbox. A model reviews flagged commands, commands that name a path outside the workspace, changes to existing files outside it, requests for extra access, browser page scripts and connector changes. It then does one of three things:

- **Allow.** The step runs.
- **Block.** The bot is told why and finds a safer way. You are not interrupted.
- **Ask.** You get a card, because the work needs a step whose consequence you have not agreed to.


- Bots use [enabled connectors](#connectors) directly. Searching X and finding a Notion page need no approval.
- Asking for a result covers the ordinary steps to it. "Deploy this app on my server with Docker" covers signing in, checking the server, and starting and configuring that app on your private network. It does not cover deleting data, touching other services or opening the app to the internet.
- Signing in with a [Vault](/docs/vault/) key to the service it belongs to is normal use. A reviewed step that would send keys or private files anywhere else is stopped, or you get a card.
- After a step is blocked or you deny one, every command and Python run on the daemon computer is reviewed until the turn ends. Once a turn has three blocked steps, any more show you a card instead.
- The reviewer sees what you approved and denied, and how you answered the bot's questions. In later turns your approvals still help the same work carry on, but never cover losing data. They are forgotten when you deny a step, press Stop, take back a message, or the bot's agent process restarts. Approving a step can help similar steps run without another card. Each new request still gets its own review. It also reads small workspace scripts a command names and the bot's last few commands that finished without an error.
- You also get a card when the review fails twice or takes too long, when the full step exceeds 40,000 characters, or when your messages cannot be read. A message you write during a review is read before the step can run. Changing the mode or working directory during review stops the step. While it runs, the chat shows "Checking this step".
- The reviewer reads your own messages, in the bot's chat and in rooms, not other people's. In a long chat it reads your most recent messages up to its limit and is told that earlier ones are missing; then a high-risk step runs only if a message it can read asks for exactly that. Put lasting limits in **Ask first** rules, which it always reads.
- **The reviewer can make mistakes.** A web page or file the bot read can plant instructions that persuade the reviewer to allow a harmful step. Choose Manual to decide on flagged actions yourself.
- Changes to shell profiles and login items are reviewed, and run without a card when you asked for them. Browser scripts requested from code always ask.
- Code can still change files in the workspace, or read an ordinary private file and send it out, without a review.
- The reviewer loads no project instructions, skills or tools. Its usage counts toward chat, room and daily totals.
- By default each bot's own model does the review. To use one model for every bot, such as a faster one, choose it under Review model in Settings, Approvals. If that model cannot answer, Auto shows a card for the step. Removing its provider puts reviews back on each bot's own model.
- The Python tool and scheduled scripts run in a workspace sandbox without network access. Scheduling a script by an absolute path asks.
- Reads are free everywhere except credential files, which stay private.

Copilot ACP reviews use an empty working directory and a separate temporary
home, including the Copilot and XDG settings folders. They keep explicitly
configured GitHub login tokens, but do not import your saved Copilot CLI login
or configuration. If the CLI needs that stored login, or an older or custom
ACP command rejects the required isolation flags, Auto shows a one-step card
instead. Configured ACP arguments beyond `--acp` and `--stdio` also fall back
to a card. Copilot ACP currently reports zero token usage and cost, so its
reviews add no measured usage to budgets or totals. Ordinary ACP chat keeps
its existing login behavior.

## Manual

Manual sends flagged commands and requests for extra access straight to you. It allows the same ordinary file changes and internet access as Auto. For example, saving a text file runs immediately, while running an inline Python command asks first.

The separate Python tool asks before each run and stays in a read-only sandbox with an output folder. Its terminal helper keeps the same workspace and network limits. File changes through its helpers still ask in Manual and outside the workspace in Auto. Browser page scripts and absolute-path scheduled scripts also ask.

## Other computers

The sandbox above is this computer's. On the bots' own computer and on your other computers ([Environments](/docs/tools-and-skills/#environments)), the mode works this way:

| | Auto | Manual | Bypass |
| --- | --- | --- | --- |
| Commands on the bots' computer | Run without a sandbox or prompts | Asks (Allow for now covers the conversation) | Run |
| Vault fills on the bots' computer | Fill shared logins and identities without prompting | Each asks | Fill |
| Commands on your computers | Each is checked first | Each asks | Run |
| A new app on this computer's desktop or yours | Asks the first time in each conversation: Allow for now, or Always allow | Asks the same way | Runs |

Terminals (and apps with one of their own, such as Docker Desktop), editors, coding agents, script and launcher apps, remote desktops, a browser's developer tools and Hexbot itself never take a bot's input, in any mode (see [Environments](/docs/tools-and-skills/#environments)). Scheduled jobs and heartbeats cannot ask, so a step that would ask is refused.

## Bypass

Bypass skips routine approvals and removes the shell sandbox and credential checks. The local command blocks and instruction-file prompts above still apply. Bots can read and change anything the daemon's user account can, including Hexbot's own credential files and provider keys. Scheduled jobs and their delegates run in Auto instead, including scheduled scripts. HexBot, your primary bot, still asks before it deletes a bot, room, or job, changes an approval mode or a working folder, or changes a setting, skill, or connector. Reserve it for a machine you can rebuild.

## Connectors

Once a connector is set up and enabled for a bot, the bot can use it for your task. X search and Notion reads, including searches and database queries, run without approval in all three modes. X search only reads public posts. Posting to X is a separate action. In Auto, even if a bot uses the change tool for a Notion search or query, Hexbot sends it through the read-only tool.

In **Auto**, the reviewer checks each change against your request and can let it run without a card. A bot can add several blocks to a Notion page in one request. The reviewer checks all of them together. If the bot adds more text later, that request gets a new review, even on the same page.

A shared Notion key can give access to every bot with the Notion skill turned on. Check access in **Settings**, **Plugins**.

**Manual** asks before each change. Choose **Allow for now** to let the bot make further changes through that connector while the conversation's agent process runs. Jobs and delegates that cannot ask for approval cannot make these changes. A job that [watches a plugin's tool](/docs/scheduling/#something-else) asks once, when it is saved. Only you can send a draft from the mail or messaging tools.

## Connected tools

Bots call MCP tools from short scripts. Auto runs tools marked read-only and
recognizes common read operations by name when a server omits that information.
On Notion's official MCP server, this includes searching and fetching pages.
An explicit warning that a tool can change or destroy data takes precedence.
Auto reviews other MCP calls. Manual asks for each tool call, and **Allow for now**
covers that server while the bot's agent process runs. Bypass never asks.
Reading a resource needs no approval.
Shell and file calls inside a script still follow their usual approval rules.
Removing or turning off a server stops its tools at once, even in an open chat.

Connected servers are trusted code you configure. They run outside
the shell sandbox, in a daemon-owned directory. Each chat, room conversation, and job starts its own
process per connected server. A server receives its explicit
environment settings and the runtime's allowed environment variables, rather
than every connector key. Add references for any keys it needs. New servers
must use stdio or streamable HTTP; existing SSE servers work only in saved
conversations that already used them. Connection problems appear under the
conversation header. The last 2 KB of server stderr may reach the bot in a
connection error.

Removing or disabling a connected server stops further calls in open chats,
even in Bypass. Changing its configuration or credentials blocks the old
connection and reconnects at the next message. Adding, removing, or turning
on a server changes the bot's chat from your next message; rooms keep the tools
they started with. A background job with no visible chat or room cannot wait
for approval; the bot must ask you to run that action in its chat.

Codemode scripts cannot use Node, files, or the network directly. Their model
helpers can call provider APIs with the bot's credentials and incur costs.

## Answering a card

Each card shows the command or action and why it asks. **Allow once** runs it once. **Deny** stops it, and the bot sees that you declined. When available, **Always allow** saves a rule for the reviewer to apply to similar steps. You can edit your rules in **Settings**, **Approvals**. **Ask first** takes precedence over **Allow automatically**.

Stop cancels pending approvals, questions and Auto reviews, including the cards
HexBot shows in Bypass. Requests that arrive while the turn is stopping are
cancelled too. An answer accepted before Stop can
finish; a card Stop has already cancelled cannot approve a step. Background
results, including ones already queued before Stop, wait until Stop and the
current turn or compaction finish, then run before newer messages. Steering
waits too. Bots can ask again on the next turn.

When a Manual or unreviewed card offers Allow for now, it stops asking for that kind of request until the bot's agent process restarts: after it has been idle a while, when you change its model or tools, or when the daemon restarts. For a flagged shell command, Allow for now covers only that exact command in the same folder at the same access level. Other grants can cover a request for extra file access or one connected server. In Auto, unreviewed shell requests without a sandbox can offer Allow for now. It never covers reviewed Auto steps. Nothing is saved, so after a restart it asks again. Incomplete file scans and requests the daemon raises itself, such as code runs, browser scripts and scheduling, offer Approve and Deny only.

Delegates and background jobs cannot wait for approval. Actions that need it are refused. Their local commands in Auto and Manual stay in the workspace sandbox without internet access. Manual makes that workspace read-only.

Answer a card or a bot's question in any app connected to the daemon: the desktop app, a browser, or your phone. The card settles in every app, and the bot shows Working again. When the bot stops waiting, for example after Stop, the card settles everywhere too. This works in rooms as well. An app that was offline catches up when it reconnects or opens the chat.

Read the command and the reason before approving. A familiar tool can still do damage with broad arguments.

## Credential and browser access

In Manual and Auto, shell commands, Python code, and scheduled scripts cannot read Hexbot credential files, including device tokens in `desktop-data/`. They cannot write the Hexbot home except the artifact and attachment folders. Hexbot refuses a workspace or bot working directory inside its home, symlinks included. The default workspace at `~/Hexbot` stays writable. On macOS the sandbox is `sandbox-exec`; if the operating system cannot apply the profile, the command fails. Linux uses bubblewrap after a successful startup probe.

If bubblewrap is missing or cannot start, Hexbot has no OS sandbox: a shell command, Python code, or a script on this computer can read any file you can, including credentials. Hexbot logs a warning at startup and Settings, Approvals shows a notice. Manual and Auto then require your approval for shell commands and code runs on this computer, including full-access commands; model review cannot replace that approval. Allow for now can quiet the shell prompt until the bot's agent process restarts. Scheduled scripts refuse to run until you install bubblewrap. Hexbot checks for bubblewrap when the daemon and each conversation start, so restart the daemon after installing it. On Ubuntu 24.04 and later, the package alone is not enough: bubblewrap also needs the AppArmor profile from [Install](/docs/install/#ubuntu-2404-and-later).

Windows daemons remain unsupported and do not implement an operating-system sandbox. In Manual and Auto, local shell commands, Python code, and Pi's file tools refuse before approval or execution (including full-access requests and remembered grants); scheduled scripts, ACP entry points, and checked stdio MCP dispatch (local Computer Use on this computer and the bots' computer, and Vault fills) refuse on Windows daemons in every mode. Bypass removes containment and credential protection and uses an installed Bash such as Git Bash. See [SECURITY.md](https://github.com/The1UNeed/hexbot/blob/main/SECURITY.md) for the current Windows status.

Credential stores stay private in Manual and Auto: `~/.netrc`, `~/.pgpass`, `~/.npmrc`, `~/.pypirc`, `~/.git-credentials`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.azure`, `~/.config/gh` and `~/.config/gcloud`. The file tools neither read nor write them, and the sandbox hides them from ordinary commands. A command you approve for full access can read them, since tools like `aws` or `gh` need their keys, but it still cannot write them. macOS protects these names even before they exist and keeps `~/.config` in place so a nested store cannot be renamed out of reach. Linux protects stores that exist when a command or code run starts; a full-access command can create a missing store and a running program may still see a store created after launch.

Project secrets and browser data are private the same way. Files named `.env`, `.envrc` or `.env.<anything>` (but not `.env.example`, `.env.sample`, `.env.template` or `.env.dist`), your keychains, and browser profiles, which hold cookies and saved passwords, are unreadable and unwritable to the file tools and to sandboxed commands. Browser protection includes Chrome Beta/unstable and Snap and Flatpak profiles. macOS also refuses secret and browser-store renames, including their scanned ancestors. When a bot needs a `.env` to run something, it asks for full access. On Linux the sandbox hides `.env` files that exist in the workspace, up to three folders deep, when a command starts.

Git metadata (`.git`, linked `gitdir` and `commondir` targets, bare `*.git` repositories with `HEAD` and `objects`, and `core.hooksPath` directories set by the repository or your own Git config) is read-only inside the sandbox within the scan limits below. File tools also refuse writes there. A bot changes protected metadata with a full-access command, which Auto reviews and Manual asks about first. Tracked hook scripts remain writable unless selected by a configured `core.hooksPath` or a `hooks` link in the Git metadata, and edits appear in `git status`. Review them before running them. When `hooks`, `config`, `config.worktree` or `commondir` in the Git metadata is a symbolic link to something in the workspace, that target is read-only too.

Linux protects repositories that exist when a command starts. Repositories created during a command are not protected on Linux. macOS filename rules also cover new `.git` metadata directories. Bare `*.git` repositories must exist when the scan starts on either platform. The scan visits workspace and output roots breadth-first through three nested folders, skips dependency/runtime folders and shared temporary roots, and has a 1,000-directory budget. It also reads at most 50,000 entries in the folders it visits. Only Linux bubblewrap commands refuse to run when a budget is exhausted and require an approved full-access retry. For `execute_code`, choose a smaller workspace or run the Python code through the terminal tool with `full_access` and a reason; a scheduled script needs a smaller workspace. Linux repositories and secrets beyond these scan limits are not covered. Sandbox scans cover read-only workspaces too and resolve secret symlinks. macOS and file tools use partial results when the budget is reached. File changes ask for approval in Auto and Manual when the scan is incomplete, every time: that approval covers one change and is never remembered. File tools also check the repositories above the requested and resolved file paths, including outside the workspace. The Git checks on parent folders have no depth limit, and macOS `.git` and secret filename rules still apply. File tools ask for approval if Git configuration or a directory cannot be scanned. Repository configs and their includes are parsed with the system Git at `/usr/bin/git`; without it, a repository with a config counts as unreadable. Your own Git config and its includes are read too, from the files Git reads: `$GIT_CONFIG_GLOBAL`, or `~/.gitconfig` and `$XDG_CONFIG_HOME/git/config`, and `$GIT_CONFIG_SYSTEM` or `/etc/gitconfig` and Homebrew's `/opt/homebrew/etc/gitconfig` and `/usr/local/etc/gitconfig` unless `GIT_CONFIG_NOSYSTEM` is set. A Git build that keeps its system config elsewhere, such as Xcode's, is not read. A hooks path your config sets, such as `.githooks`, is protected in every scanned repository. Each config file is read once per scan, and a scan that meets more than 64 included files beyond the repository and user configs for one repository, more than 256 in all, or more than 10,000 settings, counts as unreadable and says which limit it reached. Included files and configured hook paths inside the workspace or an output folder are protected, with their ancestors up to that folder. Interactive commands also protect discovered Git targets outside those roots, including links along the way. A hook path that contains the workspace, such as `/` or the home folder, is ignored. On Linux a missing optional `include.path` in your own Git settings outside those roots stays unprotected until it exists at the start of a command. A missing target named by the repository still requires extra access if it cannot be protected. FIFOs and other special files in Git metadata stay locked and are never read. On Linux a configured hooks folder or included file that does not exist yet is locked through its nearest existing parent inside a repository, such as `.husky` for a missing `.husky/_`. When that parent would be a repository's own folder, the workspace or an output folder, and is not already protected as Git metadata, the command asks for approval instead of making all of it read-only. A dangling link names the folder or file it points to. The reason names every missing target and one command that creates them (`mkdir -p` for folders, `touch` for included files), and after that commands run in the sandbox again. A `.git` entry, hooks folder or included file reached through a writable symbolic link asks the same way on Linux, until the link is replaced by what it points to, and `hooks-link/../hooks` counts as reaching through `hooks-link`. A link inside the Git metadata is protected with it and does not ask; a link in the workspace that it passes through, such as `.githooks` for `.git/hooks -> ../.githooks -> store/hooks`, asks. macOS locks the link itself. Python code and scheduled scripts cannot ask, so they stop with the same explanation.

On macOS, sandboxed commands cannot send Apple Events, so they cannot drive Finder or another app.

In Manual, approved code in the Python tool runs read-only. It can write only its own output folder in the Hexbot home.

Shell profiles, `~/.gitconfig`, launch agents, autostart entries and systemd user units are read-only inside the sandbox; before file tools write one, Auto reviews it and Manual asks you, unless you chose Allow for now. File tools refuse writes under `/etc` and `/private/etc` in Manual and Auto. Commands that change these settings need full access. Manual asks; Auto reviews them against your request, and can run an exact change you requested without a card. `sudo` system administration stays possible with full access.

Ordinary commands in Auto and Manual do not inherit your SSH agent. A command approved to use a Vault SSH key can use its temporary agent without reading the private key. SSH configuration, known hosts, authorized keys and public keys remain readable. In chats and rooms, commands need full access to change files in `~/.ssh`.

On macOS and Linux, interactive commands get a temporary folder in `$TMPDIR` and temporary npm, pip and uv caches. On macOS, Hexbot leaves that folder in place if the shell still has background jobs when it exits or its last background process is still running. A service that detaches completely should use its own folder in the workspace. Other tools can still read their usual caches.

On macOS, ordinary commands cannot use Unix sockets except for DNS and the approved SSH agent. They also cannot stop programs started by an earlier command. On Linux, interactive commands get a private `/run` with access to the DNS configuration and any approved SSH agent. The rest of the private mount is read-only. Drives mounted under `/run/media` remain available with the usual file protections. Hexbot also masks existing socket files it can identify when the command starts. Abstract sockets, sockets created later and services listening on network ports can remain reachable. A service that runs commands for you can give a bot access beyond these protections.

Scheduled scripts must live in the bot scripts folder or workspace and run without provider credentials. A job that watches a URL follows the same network rules as the web tools.

Navigation and page actions require a local browser managed by Hexbot. Browsers connected through a debugging address or a cloud provider support inspection only until network interception is available. Browser code execution is unavailable without interception. Allowing private URLs still blocks cloud metadata and the daemon's own listener.

Bot-specific browser settings override matching fields in the daemon settings. Other nested browser fields keep their daemon defaults. A bot's explicit private-URL setting takes precedence over the daemon's setting.

Manual scheduled scripts cannot write workspace files or artifacts. Only approved `execute_code` runs receive an explicit exception for their own output folder.
