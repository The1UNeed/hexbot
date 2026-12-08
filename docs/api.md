# Hexbot daemon API

The client speaks JSON-RPC 2.0 over the daemon WebSocket at `/api/ws`
(newline-delimited text frames; server events arrive as notifications with
method `"event"` and `params: {type, session_id, seq, payload}`). Core
methods are used as-is for chat. Hexbot adds `hexbot.*` methods for its own
data model. The native transport and event projection live in
`backend/hexbot-core/src/server.rs` and `events.rs`.

## Connection

One WebSocket carries every call and every event, to the app, the browser and
the phone alike, through a LAN, Tailscale or a Connect tunnel. It is built to
keep working on a slow or lossy link, and a client that says nothing of what
follows gets the plain protocol above, frame for frame, as before.

A client says what it understands in the socket's address, next to its
ticket:

- `v=2`: large frames may arrive as pieces.
- `gz=1`: pieces may be gzip. Clients ask for it only when the daemon is on
  another computer.
- `resume=<replay_epoch>.<seq>`: this socket replaces one that dropped; `seq`
  is the last event the client saw.

`gateway.ready` is always the first frame. Its payload:

| field | meaning |
|---|---|
| `replay_epoch` | This daemon process. Event positions mean nothing across a restart. |
| `seq` | Where this connection's events start. A client that resumes before any event arrived continues from here. |
| `heartbeat` | `gateway.ping` is answered. |
| `resume` | The daemon takes `key`, `background` and `resume=` (below). Absent on older daemons. |
| `flow` | The daemon reads `gateway.ack` (below). Absent on older daemons. |
| `resumed` | Only with `resume=`: `{complete, events}`. `complete: true` means the same process and every event since `seq` is still held; those `events` follow at once, in order, before anything newer. `false` means the client reads everything again, as after a first connect. |

**Events never wait for a slow client.** The daemon queues what a connection
has to write and goes on reading its requests. While frames wait, consecutive
`message.delta` (or `reasoning.delta`) events for the same message join into
one, with the texts appended and the newest `seq`. A lone delta waits 50 ms
for the next tokens to join it. A connection that falls behind the event
broadcast is caught up from the event log (512 entries per session, where a
reply's deltas share one entry, so a resume never fails on a long reply);
only when that no longer reaches is it closed with 1013, and the client
resumes or reconnects.

**Read reports.** Frames rarely wait in the daemon by themselves: the
kernel's buffers, a proxy or a Connect tunnel take everything at once and
hold it for the slow part of the path, so a reply would still go one token
per frame. After a `gateway.ready` with `flow`, a client sends the
notification `gateway.ack {n: <data messages read on this socket>}`, counting
every text and binary message from `gateway.ready` on, at once after 8 KiB
and otherwise 25 ms after the last message. From those reports the daemon
learns the round trip and the rate the client reads at, and keeps about half
a second of data in flight beyond the round trip (64 KiB until it knows);
the rest waits, where streamed text merges. Pings and their answers never
wait. A client that sends no reports is never held back, and while the
daemon is not reading (below) it does not wait for them.

**Too many requests wait.** A connection runs 64 requests at once. More wait
their turn in the daemon, in the order they came, so the client never loses
its connection for asking too much at once. `gateway.ping` never waits, so
the heartbeat keeps working while requests queue. While answers wait unread
(over 64 MiB), no waiting request starts. Only more than 1024 requests
running and waiting at once, pings included, closes the connection with 1013.

**Large frames arrive in pieces.** For a `v=2` client, a frame of 32 KiB or
more, an answer or an event, goes as binary messages of at most 16 KiB:

```
byte 0     1 (a piece)
byte 1     flags: 1 last, 2 gzip, 4 background
bytes 2-5  stream number, big-endian
bytes 6-   the next part of the frame
```

A client collects the parts of a stream and, at the piece marked last, treats
the whole (gunzipped when flagged) as one text frame, in that place among the
others. Every piece is a sign of life, so a 2 MB history on a slow link no
longer looks like a dead socket; and gzip takes a history to about a fifth.

**Background answers.** A request may carry `"background": true` beside its
`id`: a read nobody is waiting on, such as a chat read ahead of time. Its
answer, when large, goes a piece at a time only while nothing else waits, so
it never holds back an event or another answer. The daemon sends at most 256
KiB of such pieces beyond what the client has reported with the notification
`gateway.received {background: <bytes so far on this socket>}`, sent every 64
KiB and at the end of each background answer; that bounds what can sit in
buffers along the way. A client that reports nothing still gets the next
window after 15 seconds.

**A request runs once, however often it is sent.** A request may carry a
`"key"` beside its `id`, unique to that call (the apps use a random client id
and the request id). A client whose socket dropped sends its unanswered
requests again under the same keys: one that already ran answers what it
answered then, one still running for the old connection is waited for, and
only one the daemon never saw runs. Answers of up to 256 KiB are kept for 3
minutes per device; a larger one is a read and runs again. A request
cancelled with its connection runs again from the start. Requests whose
answer belongs to one connection (`hexbot.files.read`, `hexbot.computers.*`,
`hexbot.apps.*`, `hexbot.devices.list`) always run.

**Replacing a socket.** A client that loses its socket mints another ticket
and opens `/api/ws?ticket=…&v=2&resume=<epoch>.<seq>`. With `resumed.complete`
it carries on: the missed events arrive, it sends its waiting requests again,
and the connection never closed as far as the rest of the app is concerned.
What the daemon ties to one socket starts again on the new one: the app's own
computer (`hexbot.computers.attach`, whose running requests failed with the
old socket), its update report, and links from `hexbot.files.read
{stream_media}`. Close codes 1012 (the daemon is moving or restarting), 4401
and 4403 (the device is revoked) are never resumed.

**Liveness.** Clients ping with `gateway.ping` every 4 seconds and take a
socket as dead once a ping has gone 10 seconds with nothing at all arriving
after it (15 and 45 seconds against a daemon without `resume`, whose large
answers arrive whole). It is the unanswered ping that counts, not the clock:
a hidden browser tab runs its timers once a minute, and that says nothing
about the socket. The
daemon sends a WebSocket ping every 20 seconds and drops a connection it has
not heard from in 75. Sockets are opened with `TCP_NODELAY`, so a small frame
never waits for the one before it to be acknowledged.

Requests may be sent as soon as the socket opens, before `gateway.ready`
arrives; the apps send their first reads then.

`scripts/dev/net-bench.mjs` measures all of this through a proxy that adds
delay, a bandwidth cap, stalls and drops (`docs/testing.md`).

## Mapping

| Hexbot | Core |
|---|---|
| bot | profile (`~/.hexbot/profiles/<name>`), plus a row in `hexbot.db` |
| section | stored session of that profile (`stored_session_id`), plus a row in `hexbot.db` |
| open section | live session (`session.resume {session_id: stored, profile}`) |
| persona | profile `soul` (SOUL.md) |
| bot model | profile `model` + `provider` |
| avatar | profile asset `avatar`; a face picked in an app also in `assets/face.json` |
| bot memory | profile `memories/MEMORY.md` (the core `USER.md` target is off) |
| history search | in-memory FTS5 index over the bot's sections, refreshed as history changes (`native_history_versions` in `hexbot-runtime.db`); the asking section is excluded from results and BM25 statistics, except that a chat Pi has compacted keeps its messages from before the latest compaction; cache budget counts retained JSON and allocated SQLite pages |
| About you | `~/.hexbot/users/<owner_id>/user.md`, injected every turn by the hexbot plugin |

## Core methods the client calls directly

- Chat: `prompt.submit {session_id, text, attachments?, input_id?, interrupt?}`,
  `session.interrupt`, `session.steer {session_id, text, input_id?}`.
  A `prompt.submit` while the bot works answers 4002, unless it sets
  `interrupt: true`: then the running reply stops first, as
  `session.interrupt` would, and the message starts the next run once Stop
  finishes. A `/compact` in progress finishes first, and a `/compact` sent
  this way is still refused while the bot works. The web and mobile apps
  send every message from the composer this way.
  When Pi summarises older messages before it runs the owner's message, the
  daemon answers `submitted` as the summary starts, since a summary can
  outlast a client's request timeout, and sends `message.start` so clients
  show the bot working. The run sends its own `message.start` when it begins.
  The message is in the history from then on, under its `input_id` and with
  its attachments, and Pi's message takes over that row. If Pi refuses the
  message or exits first, the turn ends with one `message.complete` whose
  `status` is `error`. The row stays, after a restart too, but the bot has not
  read it unless Pi had saved it. While such a row is the latest message,
  `session.recall` removes it and leaves Pi where it is. This is for bots'
  chats only; elsewhere the answer waits for Pi.
  For files without words the apps send "Please review the attached
  files."; the daemon uses the same words when `attachments` names a file
  and `text` is empty or left out, and that prompt never names the chat.
  Empty text with no files answers 4200.
  `session.steer` steers a healthy busy run. During Stop or manual compaction
  it waits before staging input; when idle it starts a fresh run. Close or
  process exit rejects a waiting steer with a session error.
- Recall: `session.recall {session_id, input_id? | row_id?}` → `{recalled:
  true, text}` takes back the owner's latest message in a bot's chat, named by
  the `input_id` it was sent with or its history `row_id`. A running turn
  stops first, as `session.interrupt` would. The private Pi extension moves
  the conversation back to just before the message and records the move in
  the conversation file, so the next request reuses the cached prefix and a
  restart keeps it. The message and every row after it leave the history;
  `hexbot.sections.changed {id, bot, reload: true, recalled: {row_id,
  input_id}}` tells clients to drop that message and what followed it, kept
  rows included, and read the chat again; a turn failure on this chat is
  resolved. Anything else answers 4202 and changes nothing: an older message,
  a hidden one, a room, a thread between bots or an earlier Check-ins. A Recall naming an older
  message than the one a running turn works on leaves that turn running; one
  still queued behind it answers 4002 until its own turn starts. A prompt or
  steer starting `/hexbot-recall` is refused with 4202.
  `hexbot.info.recall: true` advertises the method.
- History: `session.history {session_id, history_cursor?, history_limit?}` →
  `{messages, history_cursor: string, history_delta: boolean,
  history_before?}`, using the same cursor and page rules as
  `hexbot.sections.open`; `session.events.since {session_id,
  last_seen, until?}` on reconnect, for clients that do not resume (see
  Connection). A client sends `until` as the new socket's `gateway.ready`
  `seq`: the replay then stops where that socket's live events start, so a
  delta merged into a live frame is never shown twice.
- Attachments: `image.attach_bytes {session_id, content_base64, filename}`,
  `file.attach {session_id, data_url, name}`, `pdf.attach {session_id, content_base64}`.
  `attachments.clear {session_id}` clears all unsubmitted attachments and removes
  their staged files. It refuses while the bot is working and keeps the session.
  `attachments.remove {session_id, id}` → `{removed: true}` takes back one
  staged upload and removes its files, for a file the user took out of the
  composer; it works while the bot is working, and an upload a message
  already took, or one never staged, answers 4204. Clients stage each file
  the moment it is attached and send only once every one is staged.
  `attachments.part {session_id, upload, offset, data}` → `{received}` sends
  a file in parts, so a client can show how much of it the daemon has:
  `upload` is the client's name for it (1 to 64 letters, digits, `-` or `_`),
  `offset` the bytes sent so far (0 starts it afresh), `data` base64 of at
  most 8 MiB. A part out of order answers 4202, a continuation of an
  unknown upload 4204, and an upload past 45 MiB 4202. Parts wait on disk in
  the chat's folder, so a new process for the chat keeps them; a new upload
  drops ones idle for an hour and keeps at most four. Then
  `image.attach_bytes`, `file.attach` or `pdf.attach` with `upload` in place
  of `content_base64` or `data_url` stages it with the same checks and drops
  the parts; a refused attach keeps them, so a PDF the daemon cannot draw
  (5028) can go as a file. `attachments.clear` drops parts too. A daemon
  without the method answers -32601, and has no `attachments.remove` either:
  clients keep files until Send there and send them whole.
  Each attach call answers with an `id`. `prompt.submit` with
  `attachments: [id, ...]` consumes only those staged uploads. Unselected
  uploads remain staged for a later submission, including uploads from another
  paired client. An explicit empty list sends no uploads and retains all staging.
  An id that is no longer staged answers 4204 and changes nothing. Without
  `attachments`, every staged upload goes with the prompt as before. Rejected
  prompts restore selected uploads alongside unselected and newly staged ones.
  Retained uploads still count toward staging limits and survive a tools or
  model restart. They do not keep a process: one retiring idle parks them, and
  the section's next open takes them back. One staged over a day ago and
  never sent is removed instead, at retirement or by the daemon's
  maintenance pass, without the chat opening. A background result, a hidden
  deadline input or a new chat's kickoff never takes staged uploads; a
  client's own `prompt.submit` without `attachments` still takes them all. `attachments.clear`, session close and
  section deletion remove unused staged files; submitting an exact list does not.
  Images allow 25 MiB decoded; PDFs and generic files allow 45 MiB.
  Larger attachments return 4202 with the size limit. Browser clients check
  before reading or uploading. WebSocket frames and in-flight request bytes
  are capped at 64 MiB per connection.
- Files beside the chat: `hexbot.files.read {session_id, path}` →
  `{path, name, size, modified, version, mime, text? | data_url?}` and
  `hexbot.files.write {session_id, path, text | data_url, version?}` →
  `{path, size, modified, version}`. Both reach only existing regular files, after
  symlinks are resolved, inside the folders the session's bot may write: the
  chat's working folder, the bot's `artifacts` folder, and the chat's
  `attachments` folder (4302 elsewhere, 4204 when missing); a relative path
  is taken from the working folder, and a leading `~`, `$HOME` or `${HOME}`
  is the user's home, as the bot's file tools read it. A read answers `text`
  for UTF-8 without NUL bytes up to 2 MiB, otherwise a `data_url`, up to
  45 MiB (4202 over); PDFs, images, video, audio and Office files are always
  a `data_url` for clients using this form.
  Clients can pass `stream_media: true` to receive a `media_path` for audio,
  video and raster images. Resolve this opaque link against the daemon origin.
  GET streams the file over HTTP and supports single byte ranges for seeking.
  HEAD returns its size and MIME type. The link expires when the issuing
  WebSocket closes. Each request checks device access and the chat's file
  permissions. Treat the link as a credential. Older daemons return
  `data_url` even when the client requests streaming.
  An edit or replacement expires the old file revision. Read the file again
  for a fresh link. The daemon identifies streamed revisions using filesystem metadata.
  For other reads, `version` is the SHA-256 of the contents. A write replaces a text file up
  to 2 MiB in one step through a directory handle that refuses symlinks and
  keeps its permissions, one write at a time; it refuses binary files (4202).
  A write with a base64 `data_url` replaces a PNG, JPEG or WebP picture or a
  Word, Excel or PowerPoint file the panel edited, up to 45 MiB, the same
  way; it must name `version` (4200 without), refuses any other format and
  bytes that are not the format the file's name says (4202), and answers
  4209 for a file grown past 45 MiB. Either write, when `version` (from the last read or write) no longer matches the
  file, answers 4209 and changes nothing. In Auto and Manual a bot's `edit`
  takes the same turn and is refused the same way when the file changed
  after the bot read it, so it cannot undo a save made in between; the bot
  reads the file again. In Bypass the bot's tools write directly.
- Approvals: `approval.respond {session_id, request_id, choice}`
  with `choice` in `once | session | deny`. `session` ("Allow for now")
  quiets the same kind of Manual or unreviewed request until the section's
  Pi session restarts; nothing persists. Reviewed Auto cards, incomplete file
  scans and requests raised by the daemon offer `once | deny` only. Clients
  must use the card's `choices`; `session` is rejected when not offered. Delegates and
  background sections cannot wait for approval; actions that need it are
  refused. Opening a section re-emits its pending approval. An approval with a
  `form` (`{kind: "sign_in", title, site, url, username, update}`) is the
  sign-in card `hexbot_vault` shows: answer `once` with `username` and
  `password` (4202 without a password), or `deny` to cancel. A `form` with
  `kind: "vault_secret"` (`{type: "api_key" | "ssh_key", title, site, url,
  variable, host, update}`) is its key card: answer `once` with `secret` (4202
  without one) and, for an SSH key, `passphrase`. What was typed goes to the
  waiting tool only and is saved in the vault; no event, log or history row
  carries it. A `form` with `kind: "plugin"` is the plugin card
  `hexbot_plugins` shows: `{action: "install" | "enable" | "setup", id, name,
  description, icon, bot, other, detail, run, fields, providers, provider}`
  (`other` when it is for another bot than the one asking; `run`, with
  install, the server's command line or address and every value it is
  given, one per line), where each
  field is `{key, label, help, url, secret, provider, place, set, hint}` and
  never carries a value. Answer `once` with `values` (`{key: value}`) and,
  for a connector with several providers, `provider`; only the card's fields
  for that provider are read. With `setup`, a field with nothing saved must
  be filled (4202, and the card keeps waiting). The values are saved as
  `hexbot.connectors.setup` or `hexbot.plugins.configure` saves them, and,
  like a sign-in, reach no event, log or history row. A `form` with
  `kind: "email_draft"` is the draft card `hexbot_mail` shows: `{service:
  "google" | "microsoft" | "imap"` (the account), `service_name` (Gmail,
  Outlook, or IMAP mail's service, such as iCloud Mail), `from, grant, to, cc, bcc, subject,
  body, reply_to}`, the address lists as arrays. A `reply_to` that names no
  message returns its error to the bot (4215, or 4202 for a malformed id)
  and shows no card. `grant` names the sign-in
  the card was written under, or for IMAP mail a hash of its address, user
  name and servers; a sign-in or new settings since then won't send it.
  IMAP mail's card also has `thread: {message_id, references}`, the
  headers of the message a reply answers, read when the card showed, so a
  reply still goes in its thread once that message was archived. It is shown in every approval
  mode, Bypass included. Answer `once` with `mail_action: "send" | "save"`
  and `draft: {to, cc, bcc, subject, body, reply_to}` as the user left it,
  or `deny` to discard it. The reply comes once the mailbox took the
  email, so the card settles only then. An address that isn't one address,
  a line break in an address or the subject, or `send` with nobody to send
  to returns 4202; a mailbox that refuses it, an account signed in as
  someone other than `from`, or the connector turned off for the bot
  returns its error; 5244 means the service took it but never answered, so
  it may have gone out or been saved, and the message says where to look.
  In every such case the card keeps waiting, and any other answer while one
  is going out, Discard included, returns 4204. `approval.resolved`
  for this card also carries `mail_action` and `draft`, the email as it
  went. An SMTP send that gets no answer within 120 seconds ends as 5244 too.
  A card a tool shows carries `tool_id`, the Pi tool call that showed it,
  when the call came from Pi. Answered cards are kept nowhere else: clients
  draw them again from the history row of that call, its arguments and
  result. A closed card's tool returns "The user closed the draft without
  sending it.", "The user closed the sign-in card." or "The user said no.",
  and a failure after the user agreed on a sign-in or plugin card starts
  "The user agreed on the card, but it didn't work:"; clients rely on these
  words. Plugin results name the plugin (`name`). A card-showing call made
  from code (clarify, a draft, a sign-in, installing, turning on or setting
  up a plugin) is refused; the bot makes it itself. Questions arrive as `clarify.request` and
  `pending_clarify` on section open; use `clarify.respond` to answer.
  Every card that stops waiting is settled once, to every client of the
  owner, by its `request_id`. An answer sends `approval.resolved
  {request_id, choice}` or `clarify.resolved {request_id, answers}` (answers
  by question id; a single question uses the request id), after the last
  question of a batch. Stop, turn end, section close and a process exit send
  `approval.expire {request_id}` or `clarify.expire {request_id}`. All four
  carry `bot` and `section_id`, and `hexbot.bots.changed {name}` follows.
  Clients settle exactly that card, so it no longer takes an answer in any
  app. A request a client saw settled never comes back from an older read
  or replay.
  In Auto, full-access shell commands, outside-workspace file changes,
  changing connected-tool calls and browser page scripts are reviewed against
  the owner's most recent messages before a card is needed. Review failures,
  unreadable evidence and steps over 20,000 characters produce a one-step
  card. Owner messages are read newest first, whole, until the 80,000-character
  request is full; an oversized stored row ends the read before parsing. When
  older messages are left out, only a low-risk `allow` runs. At most two
  reviews run per section at once. When a review starts or waits its turn
  and none was running, the section emits
  `status.update {kind: "checking", text: "Checking this step"}`; when the
  last running or waiting review ends, on any path, it emits
  `{kind: "checking", text: ""}`. Other status lines do not end the label.
  One 60-second review budget includes credential preparation, process startup
  and provider requests. On a timeout, a started process has bounded shutdown/reaping
  cleanup before the fallback card; temporary state is kept until cleanup finishes.
  The final evidence check and approval enqueue are ordered with owner prompt,
  steer and room-message writes. Changed or pending owner messages invalidate
  automatic approval. ACP review isolates the CLI home/configuration and
  retains explicit GitHub-token authentication; unavailable stored login,
  configured arguments beyond `--acp`/`--stdio`, or incompatible isolation
  flags also produce a one-step card.
  Stop cancels pending approvals, questions and Auto reviews, including the
  primary bot's approvals that ask even in Bypass. Approvals and
  questions arriving while the turn is stopping are cancelled before Pi's abort
  finishes, without publishing new cards. A client answer that Stop has already
  claimed returns 4204. An answer committed to Pi before Stop can finish;
  duplicate answers cannot commit again. Once the user agreed on a draft,
  sign-in or plugin card, Stop waits for its tool to finish (the email to
  go, the keys or login to be saved) and hand Pi the outcome, so the chat
  keeps it; a refused send reopens the card and Stop goes on. Every step
  has its own limit, under a 10-minute ceiling. Partial clarification answers remain
  waiting, and a failed final enqueue leaves the last question retryable.
  Queued input arriving during Stop waits until Stop finishes and the stopped
  run or command completes, then starts or joins a fresh run. Input already
  accepted into Pi's queue is recovered at that boundary too, before later
  input is admitted; in rooms, Room Stop drops queued background replies from
  the stopped generation instead of replaying them into a newer generation.
  Pi's steering-before-follow-up order is preserved, with each input's original
  display intent, images, file references and Chain.
  Queued input is held in memory. A model or tool change hands waiting input
  to the replacement process; it is lost only when the daemon restarts or Pi
  crashes.
  Input reaches Pi one at a time: later input waits until Pi acknowledges
  the earlier prompt.
  Replay uses acknowledged intents and actual user projections, so identical
  text remains distinct even when Pi omits it from returned queue metadata.
  A delayed original submission that starts after Stop finishes runs once as
  fresh work. Its acknowledgement records the new operation before recovery
  or later input can proceed. An active Stop keeps cancellation ownership until
  its cleanup finishes.
  Recovery keeps the same Pi session, stored history, prompt and tools.
  Idle Stop needs no run-settlement event. A new owner prompt or `/compact`
  arriving while idle recovery finishes waits for the admission handoff; it
  does not return 4002 just because the recovery worker has not run yet. An
  active Stop, unfinished run, or input reserved ahead of it or while it waits
  still returns 4002.
  That run accepts tools, approvals and questions again.
  If abort fails or times out, Pi exits and waiting deliveries report an error.
  Without OS isolation, shell commands require user approval even with
  `full_access`; review cannot replace
  it. An explicit Allow for now (`session`) can cover unreviewed requests when offered.
- Per-section model override: `config.set {key: "model", value, session_id}`.
- Model picker source: `model.options`.
- Keys: `model.save_key`, `model.disconnect`.
- Health: `gateway.ping`, `gateway.capabilities`.

Events the client renders: `message.start`, `message.delta`, `message.interim`,
`message.complete` (turn end; at the end of a run it also carries `bot`,
`section_id` and `chat`, true when the run was in a bot's own chat, which every
client notifies about), `reasoning.delta`, `thinking.delta`, `tool.start`, `tool.complete`,
`approval.request`, `approval.resolved`, `approval.expire`, `clarify.request`,
`clarify.resolved`, `clarify.expire`, `status.update`, `session.info`, `session.usage {usage,
context}` (the section's totals and its context meter, see Sections), `error`.
Reported reviewer usage contributes to section totals, room turn budgets and
the bot's daily token budget without adding reviewer text to the conversation.
Copilot ACP reports zero token usage and cost, so its reviews add no measured
usage to these totals or budgets.

### Optional transcript identity

`hexbot.info.transcript_identity: true` advertises authoritative metadata when
present. A missing or false capability keeps the legacy request shapes.
Coverage is partial. Historical, recovered, queued and ambiguous rows may omit
identity fields even when the capability is true.

`prompt.submit` and `session.steer` accept a fresh, lowercase hyphenated,
nonzero UUID `input_id`. It reserves the existing native prompt-intent key
before uploads move or Pi receives the command. Invalid or already reserved
IDs return 4202 without taking another intent or changing staged uploads.
Successful staged submissions echo a supplied `input_id`; callers that omit
it retain the original response shape. This is correlation only, with no
idempotency, retry or automatic resend promise. A refusal from Pi returns
5201. When the bot's process fails before Pi answers, the reply is 5200:
Pi may already have taken the message. Neither follows a `submitted` sent as
a summary starts (Core methods, Chat): that turn ends as failed instead.

Manual `/compact` is a daemon command, not a Pi user or operation. It sends
no uploads; staged files stay staged. A supplied `input_id` is reserved
before Pi compacts and freed if Pi does not compact. After a compaction the
reply echoes it, and the `/compact` user row the daemon stores carries it.
That row and its summary notice have no `turn_id` or `message_id`.

A user projection exposes `input_id` only for a proven binding to that actual
Pi user. The current producer binds the sole identified `started` operation's
initial user slot through ordered transport preflight, including transformed
and image input. A queued or steer ACK, equal text, display matching or a late
RPC reply cannot establish ownership. Same-text queued and steered inputs
remain unbound, including a follow-up dequeued before a late steer ACK. The
exception is a message answered as a summary starts (Core methods, Chat): its
row has its `input_id` before Pi takes it and keeps it after. If the daemon
missed Pi taking it, recovery finds it in Pi's log by its text and time.

`turn_id` names each actual Pi agent operation, independently of room turns,
visible users and input IDs. One operation may consume several users or no new
user and produce several assistant fragments. Each actual assistant
`message_start` allocates `message_id`. Its durable assistant `row_id` is that
same value, retained through SQLite retries and full-raw reconciliation.
The existing `message.start` timing remains at `agent_start` and carries only
`turn_id`. One without it comes first when older messages are summarised
before an owner's message (Core methods, Chat). Later deltas, reasoning, interims, tool events and completion carry
the optional IDs when known. There are no extra legacy starts per fragment.
Tool-event `message_id` names the assistant that actually owns `toolCallId`.
Unknown, nested or ambiguous owners omit it. An explicit `parentToolCallId`
prevents direct-call attribution even when the nested ID equals an earlier
top-level tool ID. Tool-result history keeps its
own distinct `row_id` and `tool_call_id`. An approval or question card carries
the `turn_id` and the `message_id` of the assistant fragment whose tool asked,
so clients keep it under that fragment once history is read again. A card
asked outside a run carries neither.

Terminal metadata is captured at `agent_end`, rather than read from a newer
operation at settlement. Unmatched settlement cannot finish a known active
operation. Error, EOF and compact paths do not invent an assistant fragment.
Independent operations can settle out of order. When their untagged settlements
cannot be paired, terminal IDs are omitted while durable rows retain their IDs.
A live fragment ID alone does not prove a durable row. Clients adopt
authoritative history and keep unresolved local files unconfirmed rather
than attach them to another user. Committed projection metadata survives
reconcile/restart. A raw-only recovered occurrence cannot recover a client
UUID from text, position or an old pending intent and omits `input_id`.
All identity metadata stays outside the original Pi messages, model context,
frozen prompts, tools, options and usage records.

## `hexbot.*` methods

All results are objects. Errors use JSON-RPC error objects with core-style
codes. Code `4302` means `not the owner`.

A daemon belongs to one person. Bots, sections, rooms, devices, dreams,
activity, and memory are scoped to the authenticated user, and get and
mutation methods check ownership.

### Daemon

- `hexbot.info {}` → `{version, hermes_version, daemon_name, install_id,
  auth_required, lan_enabled, addresses: [string], platform, sandbox, home,
  update_capability, one_chat, transcript_identity?, approval_rules?}`. See optional transcript
  identity above. `approval_rules` is true once the daemon supports
  `hexbot.approvals.rules.*` persistent Auto-mode rules. `one_chat` is true once
  `hexbot.sections.create` returns the bot's one chat; older daemons leave it
  out. `update_capability` is `desktop` when the Hexbot app
  on that machine runs the daemon, `service` when launchd or systemd does,
  and `null` for a checkout or a hand-started daemon. `sandbox` is the OS
  sandbox shell and code tools run in: `sandbox-exec` on macOS, `bubblewrap`
  on Linux after a successful probe, and `null` when there is none; Settings,
  Approvals shows a notice then. The compatibility field
  `hermes_version` carries the pinned agent core version. `home` is the daemon
  state path. `auth_required`
  is always true and kept for older clients: every client presents a device
  credential, whatever the bind address. `install_id` preserves the existing
  `<HEXBOT_HOME>/install_id` file and migrates an early native `install-id` file
  only if the original file has no ID.
- `hexbot.settings.get {}` → `{approval_mode, lan_enabled,
  service_installed, workspace_dir, billing_notice_ack, dream_time, dream_enabled,
  review_model, usage_data}`. `approval_mode` defaults to `smart` (Auto).
  `review_model` (`provider/model`, default `null`) is the model that reviews
  Auto mode's steps for every bot; `null` uses each bot's own. `usage_data`
  (default `false`) lets the daemon send anonymous usage data
  (`docs/usage-data.md`); turning it off deletes `<HEXBOT_HOME>/usage.json`.
  Bots cannot change it.
- `hexbot.settings.set {patch}` → same shape; only whitelisted keys.
  `soul_char_limit` (default 4000) and `memory_char_limit` (default 2200)
  are the character limits for every bot without its own, each a whole
  number from 500 to 20000 (4202 otherwise). Room settings are `room_bot_turns_per_human_turn` (default 8),
  `room_budget_tokens_per_human_turn` (default null), and
  `bot_daily_token_budget` (default null).
- `hexbot.approvals.rules.list {}` → `{rules: [{id, kind, text, source, tool, computer, created_at}]}`.
  Owner-scoped Auto-mode rules (`kind` is `allow` for Allow automatically or
  `ask` for Ask first; `source` is `manual` or `card`). Ask first always overrides
  Allow automatically; card-saved rules carry their target `computer`.
- `hexbot.approvals.rules.add {kind, text, tool?, computer?}` → `{rule}`.
  Deduplicates case-insensitively per owner and kind; caps at 40 rules per kind
  and 500 characters per rule (4202 otherwise). Emits `hexbot.approvals.changed`.
- `hexbot.approvals.rules.remove {id}` → `{removed: boolean}`. Owner-scoped.
  Emits `hexbot.approvals.changed`.
- `hexbot.approvals.rules.clear {kind?}` → `{removed: number}`. Removes all
  rules for the owner (or only the given `kind`). Emits `hexbot.approvals.changed`.
  Non-critical Auto-mode `approval.request` cards may carry reviewer-authored
  `title`, the computer-scoped `rule` that `choice: "always"` will save, and
  `choices: ["once", "always", "deny"]`; clicking `always` validates and saves
  the rule before settling and returns 4202 if the rule cannot be stored.

### Bots

Bot shape: `{name, display_name, title, description, primary, pinned_at, persona, tools: [string], available_tools: [string], skills: [string],
provider, provider_connected | null, model, reasoning_effort | null, fast, avatar: {mime, data} | null, face: {shape, color} | null, kept_face: {shape, color} | null,
created_at, updated_at, last_activity_at,
owner_id, dream_enabled, notify, approval_mode, workdir | null,
soul_char_limit | null, memory_char_limit | null, soul_cap, memory_cap,
status, status_detail | null, sections_total, sections_recent: [Section]}`

`soul_char_limit` and `memory_char_limit` are the bot's own limits, stored
under `memory:` in its `config.yaml`; null follows the setting of the same
name. `soul_cap` and `memory_cap` are the limits in effect: a managed
config's value, else the bot's own, else the setting. A new bot starts
with neither of its own.

`available_tools` lists the `tools` keys whose program or service exists:
vision needs a key or endpoint for its vision provider, and voice edge-tts
or its provider's key. The others are always available. `terminal` follows
the bot's computers (`hexbot.computers.*`): a bot has bash while it works on
some computer. Computer Use is the `computer_use` connector
(`hexbot.connectors.set_for_bot`), not a tool switch: with it the bot has
`computer_use` on the screens of its computers that are shared.
`code_execution`, `browser` and `computer_use` sent in `tools` by older
clients are accepted and ignored; `code_execution` and `browser` ran on the
daemon's computer and are never offered. A tool
that isn't available is never offered to a model; a frozen section that
still lists one gets an error when calling it.
Provider key changes and finished sign-ins broadcast `hexbot.bots.changed` to
every user so paired clients refresh tool availability and
`provider_connected`. Speech calls check the requested provider
when it overrides the default.
`provider` is stored as given; `provider_connected` judges it by what the
name resolves to, so `claude`, `codex` and `openai` count as their
providers, and a custom endpoint by its name or `custom:<name>`. A provider
whose sign-in the daemon cannot see, Copilot ACP through its CLI, Bedrock
through the AWS SDK, Vertex through Google application credentials, counts
until the user turns it off, and the Qwen CLI's sign-in, which the daemon
imports to run a bot, counts too. A bot's own key, sign-in, or endpoint in its
profile counts for that bot, as does a key inline in the daemon's model
config that the bot inherits. The primary bot's tools store the connected
provider's id from `hexbot.providers.list`, whatever name the bot used.
`provider_connected` is whether the bot's `provider` has a key or sign-in
right now, and null for a bot with no provider of its own. While it is
false, the apps show a card above the chat's composer that asks for a new
provider and model, before the user types; `hexbot.bots.update` with both
clears it.

`status` is `idle`, `working`, `needs_you`, or `stopped` (priority in that
reverse order), folded by the daemon from live session state, room turns,
room `waiting.human` events, and open incidents. Only a bot's chat and its
room sessions make it `working`; threads between bots (`peer_bot` non-null),
heartbeats, scheduled jobs, dreams, CLI runs and subagents do only while
waiting on the user (`needs_you`) or when they act on the bots' computer
(`status_detail.text` "Using the computer"). For heartbeats, scheduled jobs,
dreams, CLI runs and subagents, `working` starts on the first `computer_use`
call on the bots' computer (emitting `hexbot.bots.changed {name}`) and stays
until the run ends (no section or room). For a thread between bots, `working`
lasts only while a `computer_use` call on the bots' computer is active and
clears when it finishes, emitting `hexbot.bots.changed {name}` on both
transitions, with `status_detail.section_id` and `status_detail.peer_bot` set.
`status_detail` is
`{text, section_id, room_id, session_id, since, action, in_chat, peer_bot}` where `action` is
null, `{kind: "fix_connector", connector}`, or `{kind: "retry"}`. While a bot
uses the bots' computer or waits in a thread, `peer_bot` names the bot that
asked it, so an app can open that thread without listing threads. A stopped
bot's `in_chat` is true when the failure has no room and no conversation of
its own, such as a dream's, a scheduled job's or a CLI run's; clients show it
in the bot's chat. A room's
failed turns count only while the bot is still in that room; adding it back
restores them. When a message you send, such as Retry, starts a turn in a
private section, it resolves that section's own failed turn: same bot and
owner, no room. Room, connector and other sections' failures stay, and
background, room and other hidden runs resolve nothing when they start.
`hexbot.bots.changed {name}` follows the start of each turn, once per turn,
and any start that resolved a failure, so clients show Working instead of
Stopped. Pi decides where an owner's input starts a turn, including an idle
steer and a message queued behind a settling run.
Failing again records a new incident.
When a turn fails on a provider usage limit, rate limit, or exhausted credit
balance, the daemon tags the incident with its canonical provider and watches
for recovery while any such incident remains open. Open quota incidents for
that provider resolve automatically across every bot sharing those credentials
when a provider-wide usage/balance check succeeds or shared credentials are
updated, and across bots sharing those credentials and model when a minimal
probe or a turn on that provider and model completes without error; switching
a bot to another provider resolves its open quota incidents from the previous
provider.
Automatic resolution emits `hexbot.bots.changed {resolved_incidents,
resolved_sections}` so clients clear Stopped cards and dots without manual
dismissal.
`approval_mode` is `inherit` (the deployment setting), `manual`, `smart`
(Auto), or `off` (Bypass); `workdir` overrides the deployment workspace for
that bot's terminal.
`reasoning_effort` is the bot's Pi thinking level: `off`, `minimal`, `low`,
`medium`, `high`, `xhigh`, or `max`, stored as `model.reasoning_effort` in
the profile's `config.yaml`. Null means Pi's default, `medium`; Pi rounds a
level the model lacks up to the next one it has, else down. Changing
`provider`, `model` or `reasoning_effort` moves every section of the bot still
on the previous value; each one restarts its Pi process on the same
conversation and live ID the next time it is reached while idle. A turn
already running, a message queued behind it, and files already attached
finish on the model they started with. Switching models costs the cached
prefix once. A section on something else, like a scheduled job with
its own model or `reasoning_effort`, keeps it.
`fast` turns on fast mode, stored as `model.fast: true` in the profile's
`config.yaml` (false removes it). It applies only where the section's model
offers it (`Model.fast`), and never in a scheduled job, a heartbeat, or their
delegates. Each section reads it as a run starts, so it moves no section: the
extension adds `speed: "fast"` to an Anthropic request and `service_tier:
"priority"` to a ChatGPT one, and never to a fallback model. Anthropic replies
that ran fast are billed at twice the standard price; Pi prices ChatGPT's tier
from the reply. Requests at a new speed do not share the cached prefix, so the
first reply after a change costs it once.
`face` is the shape and colour of the bot's face (ids from
`apps/web/src/lib/face-geometry.ts`, such as `{shape: "pill", color:
"orange"}`), stored in the profile's `assets/face.json`. The daemon keeps any
short lowercase ids, so shapes and colours can be added without a new daemon;
an app from before a shape or colour draws Round or Chalk in its place until
it is updated. Every bot without a
photo has one. `hexbot.bots.create` without `face` or `avatar` picks one at
random, one none of the owner's other bots has, shown or kept behind a
photo, while any is left; the bot's name never changes it. The apps pick a
random face the same way, counting `face` and `kept_face`, and send it,
HexBot's included. Bots from before stored faces keep the face their display
name gave them, saved once at start. The web and mobile apps save a face
picked there as the `avatar` PNG too, for clients that only show pictures; clients that
know `face` draw it live and wash the bot's bubbles with its colour.
`face` is null while the bot shows an uploaded photo: a photo, or any change
of the avatar without a face, puts the face aside in `assets/face.kept.json`,
read as `kept_face`, and `avatar: null` or clearing the asset brings it back,
so a face never describes a picture it did not come with. `hexbot.bots.update`
refuses a non-null `face` without an `avatar` in the same call (4202), so a
face never lands on a photo. Older daemons leave both out and refuse `face`
in writes (4201 `unknown bot field: face`); the web and mobile apps then send
the write again without it. A picked face is then kept as the picture
alone; a bot made on mobile draws its face from its name there.
`workdir` and the `workspace_dir` setting are refused (4202) when they resolve
inside the Hexbot home, symlinks included.

`primary` is true for the primary bot, the one bot that looks after the
others (`DESIGN.md`, "The primary bot"). There is at most one per owner.

- `hexbot.bots.list {all?}` → `{bots: [Bot]}`, the primary bot first, then by
  `last_activity_at` desc. `last_activity_at` is the last message in the
  bot's chat with you: yours when you send it (`prompt.submit` or
  `session.steer`, which broadcast `hexbot.bots.changed`), the bot's when its
  turn ends or a heartbeat message lands. Threads between bots, rooms, jobs,
  heartbeat runs, dreams, and renaming or touching a section leave it.
- `hexbot.bots.get {name}` → `{bot: Bot}`
- `hexbot.bots.create {name, display_name?, title?, description?, persona?,
  provider, model, avatar?, face?}` → `{bot: Bot, section: Section}` (creates the
  profile with `mirror_credentials: true`, applies persona and model, stores
  the avatar, mirrors the deployment settings into the new profile's
  `config.yaml`, creates the first section titled "General").
  Any field `hexbot.bots.update` accepts may also be given here and is stored
  the same way.
  `display_name` defaults to the bot name in title case — never to `title`,
  which is free-form caller text stored verbatim.
- `hexbot.bots.create_primary {display_name?, provider?, model?,
  reasoning_effort?, avatar?, face?}` → `{bot: Bot, section: Section}`. Creates
  HexBot: handle `hexbot`, display name "HexBot" unless given, title
  "Primary bot", a soul for looking after the user's bots, and every
  available tool. Refused with 4214 when there is already a primary bot and
  with 4208 when a bot called `hexbot` exists (make it primary instead).
  `hexbot.bots.create` refuses the handle `hexbot` (4202).
- `hexbot.bots.set_primary {name}` → `{bot: Bot}`. Makes an existing bot
  primary; refused with 4214 once there is one. Its chat takes the primary
  bot's tools with its next message, which misses the prompt cache once.
- `hexbot.bots.introduce {name, section}` → `{submitted: true, section}`.
  Resumes the section on the calling transport, then submits the bot's
  hidden first prompt (`backend/hexbot-core/src/catalog.rs`): a one-line greeting and up to
  three clarify questions about what the bot is for, whose answers it writes
  into its soul and memory. Clients call it right after `hexbot.bots.create`,
  once they have navigated to the section. Refused (4243) once the section
  has messages.
- `hexbot.bots.update {name, display_name?, title?, description?, persona?,
  provider?, model?, reasoning_effort?, fast?, avatar?, face?, dream_enabled?,
  tools?, skills?, notify?, approval_mode?, workdir?, soul_char_limit?,
  memory_char_limit?}` →
  `{bot: Bot}`. A limit is a whole number from 500 to 20000, or null to
  follow Settings (4202 otherwise). A `persona` longer than the soul limit
  this update leaves is refused with 4221 before anything is written. `tools` accepts `terminal`, `files`,
  `vision`, `voice`, `message_bots`, `delegate`, and `scheduling`; older
  clients may still send `code_execution`, `browser` and `computer_use`,
  which are ignored; toolsets owned by connectors (web, x_search, mcp-*) are left
  as they are. Both capability lists use replace semantics. A tool missing
  from `available_tools` is dropped from `tools` on write. `terminal` gives or
  takes environments: turning it on gives the default computer (the bots'
  computer when it can run, otherwise this computer), and leaving it out takes
  every computer the bot works on. While the bots' computer is switched off,
  or can't run here (no Cua), its environment doesn't count: it gives no bash
  and isn't in the bot's computers, and a list without `terminal` leaves what
  was saved there, so installing Cua brings it back;
  `hexbot.computers.grant` sets each computer exactly. Computer Use is the
  `computer_use` connector (`hexbot.connectors.set_for_bot`), which
  a tool list never changes. Combined model and tool edits use the new provider
  when checking availability.
- `hexbot.bots.pin {name, pinned?}` → `{bot: Bot}`. Pins the bot's chat in
  the list, or unpins it with `pinned: false`. `pinned_at` keeps the time it
  was first pinned, so pinning again keeps its place. The primary bot starts
  pinned, when it is created or made primary and once when an existing
  database upgrades; after that it stays as the user leaves it. Emits
  `hexbot.bots.changed`.
- `hexbot.bots.clear_status {name}` → `{bot: Bot}`. Closes every open incident
  for the bot.
- `hexbot.bots.delete {name}` → `{deleted: true}` (deletes the profile
  directory, all rows, the bot's scheduled jobs, and the memory proposals those jobs left;
  refuses with 4211 while any conversation has active work, Stop cleanup or
  recovery, or input reserved to run next, with `data.sections: [{id, status}]`,
  and with 4214 for the primary bot before any of its sections stop).
  Reserved input and Stop recovery report `working` in this refusal even after
  the previous run has settled. Deletion can proceed once that work finishes.

### Sections

A bot has one chat with its owner: the one section of that bot with no
`peer_bot` and no `purpose`. The other sections are threads (`peer_bot`
set) and, for a primary bot from before the heartbeat, its Check-ins
(`purpose` `checkins`). Rooms keep their
conversations in `room_sessions`, not here. On its first start after the
upgrade the daemon keeps one chat per bot (`catalog::one_chat_per_bot`, once,
recorded as the `one_chat_per_bot` setting): for a bot with several, the one
with non-report dialogue, then not archived, then newest, and deletes the
others with their history. It runs in `App::new`
before `Runtime::new`, so no client is connected, and it is tried once. Before
deleting anything it makes a fresh full copy of `hexbot.db`,
`hexbot-runtime.db`, the affected bots' `state.db` and all of
`runtime/sessions` in `<home>/backups/one-chat-per-bot-<time>/`, so it needs
about that much free disk space. The setting is written before the first
delete. If copying, `reconcile_all`, catalog deletion or history cleanup
fails, the error is logged, an unfinished copy (`one-chat-per-bot-<time>.partial`)
is removed, nothing more is deleted, the setting is written anyway, and the
daemon starts; the sections left are kept for good and no later start deletes
any. Each delete uses the private cleanup helper: once its catalog
row is gone it stays deleted, even if history cleanup fails. Native cleanup
retries at startup; it never resumes the migration's remaining deletes.
A bot with a conversation that recovery set aside or could not read, or whose `state.db` cannot be read, keeps all its sections. Sections
made later, by an older build, are never deleted. `hexbot.sections.create`,
and a dream posting its report, rank a bot's healthy sections the same way,
so a report-only Dreams log never outranks a conversation. A mixed log with
non-report dialogue competes as a conversation; the daemon filters reports
using stored dream summaries and message markers, never title or prefix
heuristics. For known mixed logs, reports never advance dialogue recency.
If a report followed the dialogue, or a message timestamp is absent or invalid,
the upgrade preserves every section of that bot and chooses the chat using
known non-report dialogue times. Older reports and the old `unarchive` RPC
both write `updated_at`, without recording why. A report can overwrite a saved
choice, and the separate report and catalog timestamps cannot prove whether a
choice came after the report either. The daemon cannot recover that intent:
it preserves the competing histories instead of deleting either. When the
latest report predates the dialogue, a later catalog update still counts,
preserving an explicit choice without another message. Unreadable history stays untouched. A section that recovery
set aside or could not recover, or whose history is only in an unreadable
`state.db`, is never the chat, since it would not open; when nothing else is left, `create`
makes a new General chat and the other stays for repair. Sections `create`
makes are recorded in `native_fresh` and open without reading `state.db`.
Transient native recovery failures are recorded in `native_unrecovered`, so
lookup skips them without rereading the Pi logs or attempting recovery under
the catalog write lock. A successful recovery on a later start clears the record.
Before anything else, the upgrade finds each bot's old Dreams logs and
records them as the `dream_logs` setting, with the bots it could read as
`dream_log_bots`: only in those logs are messages matching a dream summary
treated as dream reports, when the log is first opened, in history search
and in a dream's digest. A bot whose `state.db` could not be read then
has its logs found at the next `create`, first open or history search that
can read the store (`catalog::dream_logs`); until then the recorded logs stand.
Classification also inspects current sections at chat lookup and before a dream,
so logs recreated by an older build after migration are marked too. This never
repeats migration deletes or changes Pi context. A failed classification stops
the dream before it can learn from uncertain reports. Filesystem metadata errors
are read failures, not missing legacy databases; backup cannot omit such a database.

Already-imported legacy Dream logs can contain reports in Pi JSONL as well as
in the display projection. When one would become the owner chat, chat lookup
starts an independent section with the original dialogue and marked display
reports. Its context replays the selected branch's original messages, expanding
compaction and branch summaries, and excludes the reports. Original JSONL,
journal, frozen options and prompt remain unchanged. `dream_chat_adoptions`
records the source, replacement and source history version. Lookup prefers the
healthy replacement. Dream input omits the copied source snapshot and its old
summaries; later writes from old clients remain eligible. Copied usage is zero;
original usage remains on the original conversation.

Bot deletion blocks new bot starts and waits for opens already in progress,
including hidden jobs, CLI runs and room turns. New starts fail with 4211 while
deletion waits or runs. One-shot description and review processes also finish
shutting down before cleanup, even if their caller was cancelled. Active turns
still refuse deletion with 4211, including work that became active while opens
were draining. It retires sessions before changing the catalog, then atomically
removes its sections, bot and room mappings before purging history or profile
files. A `pending_bot_delete:<name>` settings journal records exact native,
legacy-only, room, retained and delegated targets and the catalog commit decision.
Its native retirement claim is recorded before retirement, without changing any
previous retention choice. Only a committed bot decision promotes those targets
to purge. A failed bot decision releases its own provisional claim and preserves
earlier committed section deletions, frozen options and completed cleanup. Startup
rolls back uncommitted retirement or finishes committed cleanup. A committed
cleanup failure returns `{deleted:true, history_pending:true}` and keeps its
journal for startup retry. No failed catalog commit removes history, memory or
notes. Creation refuses with 4208 while that name has a pending deletion, even
if its profile is already gone. App create/delete requests are ordered across
retirement and cleanup; startup cleanup re-reads the decision under the same
catalog write reservation used to reserve a new profile. The shared product-tool
boundary is acquired before either database writer, including during bot and
room cleanup. If an older journal
conflicts with a catalog bot, or its remaining profile has no name-reservation
provenance, cleanup reports an error and keeps the files, jobs and journal for
manual recovery. This does not reconstruct data already purged by an older build.


Section shape: `{id, bot, title, title_by: "bot" | null, created_at,
updated_at, archived_at | null, done_at | null, preview, message_count,
live_session_id | null, peer_bot | null, purpose | null, unread_count}`

`unread_count` is how many of the bot's messages you have not seen there:
each finished reply and each heartbeat message adds one, and
`hexbot.sections.mark_read` sets it back to 0. Apps show it beside the chat
in their lists, and the total over chats and rooms, less the one you are
looking at, is the number on the app's icon: the phone's, the Dock's, the
Linux launcher's where the desktop shows Unity's launcher count, an overlay
on the Windows taskbar button, and the browser
tab's title (`(3) Hexbot`) or an installed page's icon.
Daemons from before it leave it out; apps then count an unread chat as one.

`peer_bot` is set on a thread: the private conversation in which `peer_bot`
messages `bot` through `message_bot`. `purpose` is set on a section
with its own job, so far only `checkins`, the primary bot's Check-ins from
before the heartbeat, which no longer adds to it; it is never the bot's chat. Daemons from before one chat per bot leave it out;
there, `hexbot.checkins.status` names the Check-ins section.

`title_by` is `"bot"` when the daemon named the section from the first
prompt; a user rename clears it. Clients do not show chat titles. `preview`
is the latest visible message from either side, as a chat list shows it, also
returned by `open`.

- `hexbot.sections.list {bot?, include_archived?, include_threads?}` →
  `{sections: [Section]}`. Threads are left out unless `include_threads` is
  true; so are the `sections_total` and `sections_recent` of a bot.
  A section still called `New section` takes its title from the first prompt
  as soon as `prompt.submit` accepts it, before the bot replies. The
  `General` section created with a bot, and any name the user or bot set, are
  kept.
- `hexbot.sections.create {bot}` → `{section: Section}`: the bot's chat,
  made titled `General` on first use. An archived chat comes back. A `title`
  from an older client is ignored. Clients call it for the bot's chat rather
  than pick from their own list, which cannot tell a section recovery set
  aside. A retained old Dreams conversation stays the chat while it is open,
  including accepted messages, uploads and background work. Once it closes or
  retires, a later lookup can move it to a chat without the old reports in
  model context. Opening its old ID then returns `4002` with the replacement
  ID; the client must resolve the bot's chat again before sending input, and
  `hexbot.sections.list` no longer lists it. The new chat replays the log's
  original messages, not its old summaries, which were written with the
  reports in context. Its first reply therefore reads the whole history
  without the prompt cache, once; a history past the model's window is
  summarised the way any chat that outgrew it is.
  A daemon without `one_chat` in `hexbot.info` makes a new section on
  every call, so clients there list the bot's sections and call `create`
  only when it has none. Its upgrade keeps the latest conversation, giving
  way only for a report-only log, which its list cannot tell apart, so a client
  opens a section by itself only while at most one has something said (the
  newest open one when none has); otherwise the user picks among those, once
  per bot while the app runs. Every resolved choice is persisted with
  `hexbot.sections.unarchive`, supported by older daemons: it updates
  `updated_at` even for an open section. The pick is remembered only after
  that RPC succeeds. A real conversation then survives upgrade without
  another message. Cancelled or obsolete lookups do not save a choice.
- `hexbot.sections.thread {bot, peer}` → `{section: Section | null}`: the
  caller's thread on `bot` whose sender is `peer`. It never creates one.
- `hexbot.sections.open {id, history_cursor?, history_limit?}` → `{section: Section,
  messages: [Message], history_cursor: string, history_delta: boolean,
  history_before?, context: Context, pending_clarify?, busy, pending_requests, asks?}` (resumes the
  stored session on the bot's profile; idempotent if live). If the bot is waiting on an approval,
  the daemon sends its `approval.request` event again so a reloaded client
  gets the card back; clients dedupe on `request_id`. `busy` says whether a
  turn runs at this read, `pending_requests` lists the `request_id` of
  every approval and question still waiting, and when `busy` is true `asks`
  lists the `message_bot` calls seen during the active turn (`{tool_id, args,
  context, status, occurrence_id?, parent_tool_call_id?, parent_occurrence_id?,
  message_id?, turn_id?, section_id?, result?}`) so cold or reconnecting clients
  restore active and settled asks even when history trails the live turn. A client that missed events,
  such as while it was offline, drops the unanswered cards it showed before
  the read that are not listed, and ends a turn it showed when `busy` is
  false. Answered cards and anything received during the read stay. The web
  app reads a chat again each time it opens it and after a reconnect, with
  the cursor of the history it holds, so an unchanged chat costs no rows. The
  three fields come from one moment.
  A missing catalog section returns code `4204`. Ordinary web bot-chat routes
  resolve the daemon's canonical chat before opening history, displaying it,
  or enabling input, including saved routes and already-loaded live IDs.
  Explicit peer threads keep their own route. Metadata or open failures keep
  the selected route and offer Retry, including when canonical resolution
  returns the same ID. A failed read over messages already on screen keeps
  them, with a small card under them that offers Retry. Late replies from an
  obsolete route or daemon do not redirect the current view.

- `hexbot.sections.history {id, history_cursor?, history_limit?}` →
  `{messages: [Message], history_cursor: string, history_delta: boolean,
  history_before?}`, or with `history_before` instead of a cursor
  `{messages, history_before}` (see Pages below): the section's stored
  history, read without starting its bot, so it carries no `busy`, cards or
  live session. Apps read every bot's chat ahead with it and keep it current,
  so switching to a bot shows its chat at once; `hexbot.sections.open` still
  makes the chat live before input. Owner-only; a missing section returns
  `4204`. Daemons that have it say `section_history: true` in `hexbot.info`.

All three history methods always return an opaque `history_cursor`. Keep it with
exactly the displayed snapshot for that conversation on that daemon, then send
it with the next read. If `history_delta` is true, append `messages` in order;
an unchanged conversation returns an empty array. If false, replace the entire
snapshot with `messages`. A read without a cursor returns the full history.
The rows and returned cursor come from one database snapshot. The cursor
survives a daemon restart. Edits, deletions, backfills, reordering and journal
changes that hide or reveal messages invalidate it, so the next read returns
full history. Malformed, unsupported, out-of-range or different-conversation
cursors also return full history rather than an error. The cursor format is
private; clients must not construct or interpret it. After a canonical chat
replacement, resolve and open the new ID as above; an old conversation's cursor
cannot make that replacement return a delta, even when message IDs were copied.

Pages. A long chat's full history can be megabytes, most of it tool output
nobody scrolls back to, so apps ask for its newest rows. With
`history_limit` (20 to 2000 rows), a read that would return the full history
returns only the newest rows, at least that many and back to the start of
an exchange (a user message), so no tool result is parted from the call that
made it. `history_before` then names the rows before them, or is null when
they reach the start. A read with a valid cursor still appends, unless more
than the limit came since; then it replaces the snapshot with the newest
rows the same way. Rows from the start of an exchange take the rows after
them like a full history: keep them with their cursor and their
`history_before`. `hexbot.sections.history {id, history_before,
history_limit?}` returns `{messages, history_before}`, the rows before that
point, oldest first, to put in front of the rows held, and the token for the
rows before those, or null. A chat that changed since the token was given
(the same changes that invalidate a cursor) returns `4247`; read its newest
rows again. The token is as private as the cursor. Daemons that page say
`history_pages: true` in `hexbot.info`; others ignore both fields and return
the full history. Apps ask for 100 rows and show Load earlier messages for
the rest.
Older daemons omit both cursor fields and always return full history.
A row's `content` keeps its text parts, but its image parts carry no `data`:
apps show a row's words, and screenshots from the bots' computer alone can
make one chat's history tens of megabytes. The stored row keeps the image.

`Context = {tokens, window, compact_at, compacting, recounting, seq}` is how
full the section's context is: Pi's own estimate of the tokens the next
request will carry, the model's context window, and the point where Pi
summarises older messages (the window minus the reserve the daemon wrote for
that model in the bot's Pi `settings.json`, as that section's Pi process
loaded it at start; see `backend/hexbot-core/README.md`). Pi triggers when
context tokens exceed `compact_at`. The threshold can be zero or negative if
that process loaded a reserve at least as large as the model's window.
`tokens` is null when Pi has no context estimate, or right after a summary
until the next reply measures the context. An explicit null in Pi's context
result sets `recounting` to true, so a client keeps the meter in a neutral
state, including after process retirement or daemon restart. Missing context
usage leaves `recounting` false. `window` and `compact_at` are null when Pi
has no model. `compacting` is true from a compaction's start until Pi
reports it done. `seq` grows with every report of the daemon; the daemon
measures each report in its own task and drops one a later report has
overtaken, and a client drops a report whose `seq` is below the one it holds.
The same object rides on every `session.usage` event, which the daemon sends
after each turn, when a compaction starts and ends, and after a `config.set`
model switch. In a room each bot keeps its own section, so the room has no
context of its own; the meter belongs to bot sections.
- `hexbot.sections.rename {id, title}` → `{section: Section}`
- `hexbot.sections.archive {id}` / `hexbot.sections.unarchive {id}` → `{section}`
  Current clients offer neither action for a chat; both remain available to
  older clients.
- `hexbot.sections.delete {id, purge_memory?: true}` → `{deleted: true, history_pending?: true}`
  Deletes only a peer thread (`peer_bot` set) or a section with its own
  `purpose`, such as an earlier Check-ins. Any other owned section is a bot chat, including
  archived sections and legacy sections kept for repair. Deleting it returns
  error `4202`,
  `A bot chat cannot be deleted; delete the bot to remove it`.
  Ownership and missing-section errors take precedence. Rejection leaves
  the live session, pending work, staged uploads and stored history untouched,
  emits no change or deletion event, and ignores the purge option. Opening
  or creating the bot's chat still resolves its existing conversation.
  Deleting the bot removes its chat through bot deletion's existing cleanup;
  the one-time migration can still retire superseded chats privately.
  An allowed peer-thread deletion closes the live session and its delegated
  tasks, removes the catalog row and permanently blocks the deleted IDs from
  reopening or accepting late messages or delegated results.
  By default, or with `purge_memory: true`, it deletes native transcripts,
  session settings, Pi files in `runtime/sessions/<id>` and matching legacy
  `state.db` sessions and messages, including descendants. With
  `purge_memory: false`, those records and files remain across daemon restarts.
  Retained history is no longer available through the section or session APIs;
  there is no restore RPC. The historical parameter name refers to section
  history. Neither choice changes the bot's `MEMORY.md` or daily notes.
  The durable tombstone and retention choice precede the catalog transaction;
  history removal follows its commit. A stop before that commit keeps the
  section whole. A failed parent deletion preserves any descendant deleted
  earlier, including its ownership, retention choice and completion marker.
  Overlapping deletion attempts cannot undo one another's committed markers.
  After the catalog commit, startup preserves retained history or retries an
  interrupted purge. A durable completion marker prevents later startups from
  repeating successful native, file and legacy cleanup; the tombstone remains.
  Bulk bot deletion also skips descendants completed earlier in the same pass.
  An explicit storage cleanup retry can remove replacement artifacts for an
  already completed ID.
  Product tools and Python tool callbacks also reject deleted source IDs,
  including retained conversations. An admitted product-tool write finishes
  before deletion commits, even if its waiting tool call was cancelled. Bot
  model changes leave retained section settings alone.
  Cleanup failures after the catalog commit are logged and deletion still
  succeeds with `history_pending: true`. A catalog failure returns an error
  and releases only that attempt's provisional markers. Migration and bot
  deletion stop when cleanup is pending, leaving later sections untouched.
  Tombstones from earlier builds record no retention choice. Startup reopens
  those still belonging to a surviving section, owned room mapping or exact
  uncommitted bot deletion journal, along with their owned delegated tasks.
  Recorded committed deletions, retained history and completed cleanup stay
  closed. Other old tombstones are destructively cleaned up, including
  identifiable legacy history.
  Legacy cleanup requires known bot ownership; older tombstones that have lost
  it can leave unread legacy rows. Usage accounting and upgrade backups are
  kept. `hexbot.bots.delete` purges the bot's owned history, including retained
  sections whose catalog rows have already gone.
- `hexbot.sections.touch {id}` is internal; activity is stamped by the plugin
  on `message.complete`. It leaves `done_at` alone: the daemon sets it when the
  turn ends, before `message.complete`, so a touch cannot undo a read made on
  another device.
- `hexbot.sections.mark_read {id}` → `{section: Section}` clears `done_at`
  and sets `unread_count` to 0: the user has seen the finished work.
  Broadcasts `hexbot.sections.changed`, so the count clears on every device.
  Clients call it only while the chat is on screen and the app or tab is in
  front: a reply in a bot's chat that is still unread 4 seconds after it
  finished wakes the owner's phones (see `hexbot.devices.set_push`). A
  failed or stopped turn, a thread between bots, an archived chat and a bot
  whose Notify me is off wake nothing.

### Memory

- `hexbot.memory.user.get {}` → `{text, cap: 2000, updated_at}`. The caller's
  About you text, injected as the plugin prompt section
  `hexbot.about-you` into new sessions. Existing sections retain their saved
  prompt, including About you, after ownership is folded.
- `hexbot.memory.user.set {text}` → same as get. Broadcasts
  `hexbot.memory.user.changed`.
- `hexbot.memory.bot.get {bot}` → `{memory_md, cap, updated_at}`. `cap` is
  the bot's memory limit (`memory_cap` on the bot), 2200 by default.
- `hexbot.memory.bot.set {bot, memory_md}` → same as get.
- `hexbot.memory.notes.list {bot}` → `{days: [{date, text}], today, cap:
  4000, retention_days: 30}`. The bot's daily notes, newest day first, each
  `date` a local day of the daemon as `YYYY-MM-DD`; `today` is the daemon's
  current day, so a client in another timezone labels Today and Yesterday
  as the daemon files them. Owner only.
- `hexbot.memory.notes.set {bot, date, text, expected?}` → `{date, text,
  cap}` writes one day as given; an empty `text` removes the day. Future
  dates and days older than 30 days return 4202 before any write. With
  `expected`, the text the editor loaded, a changed
  day returns 4209. The app merges appended lines or keeps the draft on
  other conflicts.
- `hexbot.memory.notes.delete {bot, date, expected?}` → `{date, deleted: true}`.
  With `expected`, deletion returns 4209 if the day has changed; the file stays.
  The app refreshes the list while keeping the selected day and any draft;
  a kept draft still saves with the text it was loaded from as `expected`.
  Notes are written by the bot through its `memory` tool (`note`, and `read`
  with `notes`); see `docs/dreaming.md`.

### Dreaming

- `hexbot.dreaming.status {bot}` → `{enabled, last_run_at, next_run_at,
  last_status, last_error}`.
- `hexbot.dreaming.run_now {bot}` → `{job}`. The profile's `hexbot-dream` job
  runs on the next cron tick.
- `hexbot.dreaming.list {bot, limit?}` → `{dreams: [{id, bot, room_id,
  started_at, finished_at, status, summary, memory_before, memory_after}]}`.
  `limit` defaults to 20 and is capped at 200. `memory_before` and
  `memory_after` are the bot's `MEMORY.md` when the dream started and
  finished.
- `hexbot.dreaming.restore {id}` → `{bot, memory_md, dream_id}` writes
  `memory_before` back as the bot's memory. Owner only, and only while the
  bot exists. The restore is logged as a dream of its own (`dream_id`) whose
  `memory_before` is the memory it replaced, so it can be undone in turn.
  Broadcasts `hexbot.dreaming.changed`.

### Heartbeat

Every bot's 30-minute run through its checklist, `HEARTBEAT.md` in its
profile (`DESIGN.md`, "Heartbeat"). The setting `heartbeat_enabled` turns it
on or off for every bot through `hexbot.settings.set`.

- `hexbot.heartbeat.status {bot}` → `{enabled, every_minutes, bot, text, cap,
  empty, running, next_run_at, recent: [{id, bot, kind, started_at,
  finished_at, status, summary, messaged}], earlier_checkins}`. `text` is the
  checklist (the placeholder until someone writes in it), `empty` is true
  while it holds nothing to check once comments, headings and empty list
  items are left out, and then `next_run_at` is null. `kind` is `scheduled`
  or `manual`; `summary` is the run's own log. `earlier_checkins` is the id
  of the bot's Check-ins conversation from before the heartbeat, or null.
- `hexbot.heartbeat.set {bot, text}` → the status. Replaces the checklist,
  at most 4000 characters (4202 over).
- `hexbot.heartbeat.run_now {bot}` → `{id, kind, status}`, even while the
  heartbeat is off. Error 4246 while the checklist is empty, 4243 while one
  runs.
- A run the daemon cuts off by stopping in order, as it does to update, ends
  `failed` and runs again, as the same `kind`, at the next start, unless it
  already messaged the user.
- Changes broadcast `hexbot.heartbeat.changed {bot?}`: a run started or
  ended, a checklist changed, or (without `bot`) the setting. A message from
  a heartbeat broadcasts `hexbot.sections.changed {id, bot}` and then
  `hexbot.heartbeat.message {bot, section_id, id, row_id, timestamp, text}`
  with the whole text; `section_id` is the bot's chat and `row_id` the
  message's id in its history, where the row carries `heartbeat: true`.
  Daemons from before the heartbeat sent `hexbot.checkins.message` in the
  same shape.

### Computer

The daemon has one computer that its bots share: a Cua sandbox, a Linux
desktop made from the `linux` image the first time a bot or the user turns
it on. A bot works on it once it is one of the bot's environments, and sees
and uses its screen with the Computer Use connector. The daemon drives it with the `cua` CLI on its own computer
(`computer_use.command` in config, `HEXBOT_CUA_CMD`, or `cua` on the path)
and runs `cua mcp` for the bots' actions. It passes `CUA_TELEMETRY=0` unless
`computer_use.telemetry` is true. The sandbox is named
`hexbot-computer-<hash>`, unique per daemon home. Deleting a bot leaves the
computer and removes only its cursor.

The computer stays on once it runs, until the user turns it off; `on` in
`computer.json` says so, beside the container engine it last ran in. Every
minute, and when the daemon starts, a watchdog looks at it. One that should be
on and is stopped, or that Cua reports `missing` because Docker does not
answer, as after the daemon's computer restarts, is repaired as Turn on does:
the daemon starts the engine (Colima, OrbStack, Docker Desktop, or Docker as a
user service; `computer_use.engine_start` in config names a command for any
other), waits for Docker, and resumes the computer with its files. When that
fails, the primary bot posts the reason once in its chat, with the push a
heartbeat message gets, and the watchdog tries again ten minutes later. The
watchdog never makes a new computer: one Cua reports failed is reported the
same way and left for Turn on or a bot to make again, and a container gone
while Docker answers waits for Reset.

The desktop has one pointer and one focused window, so bots take turns one
action at a time; a bot that waits more than two minutes gets error 4209.
The user's screen takes clicks and keys at the same time, and the user can
pause the bots to have it alone.
The daemon records where each bot last acted so clients can draw its
cursor there.

- `hexbot.computer.status {}` → `{available, state, control, actor,
  activity, cursors: [{bot, x, y, action, at}], error, size, sizes: [{name,
  cpu, memory_gb}], image}`. `available` is false when the daemon's computer
  has no Cua. `state` is `absent`, `starting`, `repairing`, `running`,
  `stopping`, `stopped`, `restarting`, `resetting` or `error`. When Cua
  reports the computer `missing`, `state` is `error` at once with the reason,
  and a bot's action repairs it as Turn on does or fails with that reason;
  the computer is kept, not made again. `control` is `bot`, or `user` while
  the user has paused the bots; their actions are refused with error 4302
  until it is `bot` again. A pause outlasts a restart or reset. `actor` and `activity` are the bot acting and its action,
  such as `click`. A cursor's `x` and `y` are fractions of the screen and
  `at` is when it last acted, in seconds.
- `hexbot.computer.start|stop|restart|reset {}` → the status. The step runs
  on and reports by event; a first start downloads the image, and a start
  repairs a computer lost with its engine, as the watchdog does. Reset deletes
  the computer and makes a new one at the chosen size. Error 4209 while
  another step runs.
- `hexbot.computer.control {holder: "user" | "bot"}` → the status. `user`
  pauses the bots once the action one has under way ends; `bot` resumes
  them. Neither opens nor closes a screen.
- `hexbot.computer.view {control?, quality?}` → `{path, control,
  expires_at}`. `path` is relative to the daemon,
  `/hexbot/computer/<token>/viewer/#ticket=…`: Cua's viewer, served by the
  daemon for an hour, so it works over LAN, Tailscale and Connect. Without
  `control` it only watches. With `control` the page takes clicks and keys
  while the bots keep working; it does not pause them. The token in the path is the credential; the daemon drops
  cookies and the viewer's own ticket authorises its calls. The daemon also
  serves `…/<token>/viewer` as the page, because Hex Connect's edge drops
  the trailing slash.
  The page loads `…/viewer/hexbot-screen.js` from the daemon, which posts
  `{type: "hexbot.computer.screen", status}` to the page around it
  (`window.parent`, or `ReactNativeWebView` in the phone app) each time the
  viewer's state changes: `connecting`, `streaming` once the picture is up,
  `reconnecting` or `failed`. A client switching links, as a new quality
  does, keeps the old screen in sight until the new one streams.
  Hexbot draws each bot's cursor itself, so the daemon refuses the viewer's
  presence calls (`cua.env.v1.PresenceService/*`) and the viewer draws none
  of its own.
  The viewer decodes H.264 with WebCodecs, which browsers offer only on a
  secure page: over HTTPS (Connect) or on the daemon's own computer. A page
  at a plain `http://` address on the network gets no video; clients say so
  instead of showing the frame.
  `quality` is `auto` (the default), `1080p60`, `1080p30`, `720p60` or
  `720p30`, and sets how the screen streams, never larger than the
  computer's own screen. The daemon applies it on the viewer's media socket
  with Cua's `set_stream_preferences` when the session opens, and refuses
  the viewer's own `StreamService/SetPreferences`, which would shrink the
  stream to its window. A fixed quality holds (1080p at 8000 or 5000 kbps, 720p at 4000 or 2500 kbps).
  `auto` starts at 720p, 30 fps, 2500 kbps and reads the stream's
  statistics every 2 s. A frame dropped or replaced, video queued at the
  computer, or acknowledgements over a second, or 250 ms slower than the
  best round trip, move it one step down, at most every 4 s. Three healthy
  readings in a row while the screen moves, with acknowledgements under
  200 ms, move it one step up after 8 s; a climb soon undone doubles that
  wait, up to 64 s. Its steps are 1080p at 60 and 30 fps, then 720p at
  30 fps with 2500, 1500, 1000 and 600 kbps: it never goes below 720p at
  30 fps. Clients keep the
  choice per device. At any quality the daemon reads the statistics every
  2 s and counts the viewer's `frame_ack`s: Cua's stream can stop for good
  on a connection that falls behind (a frame dropped, no keyframe after),
  so when the computer counts 5 or more new frames and the viewer
  acknowledges none, the daemon sends `request_keyframe`, at most every 6 s,
  and auto steps down.
- `hexbot.computer.configure {size: "small" | "medium" | "large"}` → the
  status. Small is 2 CPUs and 4 GB, medium 4 and 8, large 8 and 16. A new
  size applies when the computer is next made, so after Reset.
- Changes broadcast `hexbot.computer.changed {state, control, actor,
  activity, cursors, error}`.

### Computers

Every place a bot can act (`machines.rs`): the bots' computer `vm`, this
computer `host`, and the user's computers `device:<device id>`. Each is given
to bots as one of their environments (`terminal`); its screen (`desktop`)
comes with the Computer Use connector where it is shared.

- `hexbot.computers.list {}` → `{computers: [{id, kind: "vm" | "host" |
  "device", name, os, online, on, available, terminal, desktop, apps}]}`.
  `terminal` and `desktop` are `{available, bots}`: `terminal.bots` are the
  bots it is an environment of, `desktop.bots` those of them with the
  Computer Use connector where its screen is shared; this computer's terminal
  adds `sandboxed` (false on Windows), its desktop adds `on`, `ready` and a
  `note` when it can't be shared, and the bots' computer's desktop also sets
  `available: false` with a `note` when the daemon runs on Windows (where local
  checked stdio MCP dispatch is unavailable). `apps` is `{bot: [app, ...]}`:
  what each bot may always use there. A user's computer is listed while it is
  online or has grants.
- `hexbot.computers.grant {computer, capability: "terminal", bot, on}` makes
  the computer one of the bot's environments, or takes it. `"desktop"` is
  refused: a desktop comes with the Computer Use connector. A user's
  computer must be one of the owner's paired devices.
- `hexbot.computers.set {computer: "vm", on}` uses the bots' computer or
  stops using it (turning it off stops it). `{computer: "host", mac_apps}`
  sets the Mac apps the daemon's own Mac shares with bots (`calendar`,
  `reminders`, `contacts`, `notes`, `mail`, `messages`, `location`); off a
  Mac it is refused with `4302`. `{computer: "host", desktop}`
  shares this computer's desktop, setting Cua up first (`cua host setup
  --direct 127.0.0.1:3211 --no-provide-spaces`), or stops sharing it; enabling
  it on a Windows daemon is refused with `4302`. Returns the list.
- `hexbot.computers.defaults {host_terminal?, computer_use?}`: whether bots
  made from now on get this computer, and Computer Use, as setup chose. A new bot always gets the
  bots' computer when Cua can run it. When `host_terminal` is unset, it gets
  this computer's terminal only if the bots' computer can't run; an explicit
  `false` gives it no terminal here, even then. A daemon that already had
  bots when computers arrived records `host_terminal` from its default
  toolsets, so new bots keep this computer's terminal as before. When
  `computer_use` is unset, a new bot gets Computer Use where a screen is in
  reach: the bots' computer can run, or it gets this computer and its
  desktop is shared.
- `hexbot.computers.remove_app {computer, bot, app}` takes an app off a bot's
  Always allow list.
- `hexbot.computers.forget {computer}` forgets a user's computer: its grants
  and allowed apps. When it is online the daemon first sends it a `release`
  request and waits up to 5 s; the result is `{ok, released}`, plus a `note`
  telling the user to stop bots there when it didn't confirm. Revoking the
  device forgets it the same way.
- Changes broadcast `hexbot.computers.changed {}`; read the list again.

A desktop app connected to a daemon on another computer offers its own
computer on its own connection:

- `hexbot.computers.attach {terminal, desktop, name, os, mac_apps?}` says
  what the user allowed in that app. Neither withdraws the offer; closing
  the connection takes the computer offline. The daemon's own app (the local
  device) is refused: its computer is `host`. `mac_apps` lists the Mac apps
  a Mac shares; they count only with `terminal` and an `os` that is macOS.
- The mobile app offers what a phone shares the same way:
  `{phone_calendar, phone_location, os}`. A phone is never listed as a
  computer and no bot works on it.
- `hexbot.computers.list` gives each Mac `mac_apps: {available, here, on}`
  (`null` elsewhere): `here` is true for the daemon's own Mac, set with
  `hexbot.computers.set`; a user's Mac sets its own.
- The daemon then sends `hexbot.computers.request {request_id, kind:
  "terminal", command, timeout}` or `{request_id, kind: "desktop", tool,
  args, final}` as an event on that connection only. `tool` is one of Cua's
  computer tools (screenshot, click, double click, move, drag, scroll, type,
  key, hotkey, launch, window list, screen size). Opening a file or link is
  refused on the user's computers, since the app that handles it can't be
  checked: a bot launches the app and uses it instead. `final: true` marks
  the action itself, after the daemon's last check: run it only on the Cua
  session already up, never starting one, and fail otherwise.
- `{request_id, kind: "mac", app, action, args}` runs one action of a Mac
  app the Mac shares, with the daemon's own script
  (`backend/hexbot-core/assets/mac.js`) under `osascript`, the request on
  stdin; the result is what the script returned. `{request_id, kind:
  "phone", app: "calendar" | "location", action, args}` is the same for a
  phone. Each app checks again that it shares the app before it runs
  anything.
- `{request_id, kind: "cancel", cancels}` stops request `cancels`: refuse it
  if it hasn't started, end it (and Cua, for a desktop action) if it has,
  and answer `cancels` with an error once it can no longer act. A cancel
  needs no reply.
- `{request_id, kind: "release"}` (Forget): stop everything bots started
  there, then reply `{request_id, result: {released: true}}` once nothing
  can still land. The same request with `reason: "replaced"` comes on a new
  connection that replaced one with requests still waiting: stop and
  confirm the same way, but keep offering the computer on the new
  connection. The old requests fail once it confirms; until then they wait
  for the old connection to close or time out.
- The app answers with `hexbot.computers.reply {request_id, result}` or
  `{request_id, error}`. A terminal result is `{output, exit_code,
  timed_out}`; a desktop result is Cua's MCP tool result. Only the device
  that was asked can answer.

### Scheduled jobs

Paired apps manage the scheduler through the same owner checks and job storage
as the bot's scheduling tool. Every method requires `bot`. Job mutations
broadcast `hexbot.jobs.changed`.

- `hexbot.jobs.list {bot, include_disabled?}` returns `{jobs}`.
- `hexbot.jobs.create {bot, name?, prompt?, schedule, script?, workdir?, model?,
  provider?, reasoning_effort?, skills?, repeat?, notify?}` returns `{job}`. Jobs need
  instructions or a script. Wall-clock schedules use the daemon's timezone.
- `hexbot.jobs.update {bot, job_id, ...changes}` returns `{job}`.
- `hexbot.jobs.pause {bot, job_id}` / `hexbot.jobs.resume {bot, job_id}` return `{job}`.
- `hexbot.jobs.remove {bot, job_id}` removes the job.
- `hexbot.jobs.run {bot, job_id}` starts the job without waiting for its schedule.

A run the daemon cuts off by stopping in order, as it does to update, leaves
`last_status`, `last_error` and `repeat.completed` as they were, sets `state`
back to `scheduled` (or `paused`), and runs again at the next start with any
`prompt` given to `hexbot.jobs.run`. A job paused during that run does not run
again. A run that was going when the daemon crashed ends with `last_status:
"error"` and waits for its next time.

The daemon enforces unattended approval rules and script workspace restrictions.
The mobile app displays the last status, error and up to 12,000 characters of output
stored on the daemon.

A job with `notify: true` posts each finished run in the bot's chat, like a
heartbeat message: `**<name>** finished.` and up to 4,000 characters of its
output, or `**<name>** did not finish: <error>`. It sends
`hexbot.heartbeat.message` and the same phone push, so the bot's Notify me
switch silences it on devices. A monitor run with nothing new posts nothing.
Jobs a bot creates with `cronjob_manage` or `hexbot_jobs` default to
`notify: true`, and the bot tells the user what it scheduled; it sets `false`
when the user asks for no notifications. Jobs the user creates from an app
default to off.

Scheduled jobs and their delegates cannot call `message_bot`. Jobs use Auto
when the bot's approval mode is Bypass; Manual remains Manual. Scheduled
scripts require OS isolation in every mode. Actions that need approval are
refused immediately in jobs and their delegates. Memory writes become proposals
for the next dream, and soul writes are refused. See [Dreaming](dreaming.md).

### Rooms

Room shape: `{id, name, owner_id, main_bot, approval_mode, limits,
created_at, updated_at, last_activity_at, archived_at, pinned_at, members,
discord, unread_count, unread_seq}`. `unread_count` is how many messages from bots and
other people came after the caller's last read (`hexbot.rooms.mark_read`).
`unread_seq` is the newest event that count covers, read with it: an app adds
only messages with a later `seq`.
`discord` is null, or for a room that is a Discord channel
`{guild_id, channel_id, guild_name, channel_name, url}` (see Discord below;
`modes` and `latest_seq` are there too, for the room engine, not clients). Member rows
include `display_name` for bots and for the owner, and keep `left_at` after
departure so old transcripts retain their identities.
`limits` is `{bot_turns_per_human_turn?, budget_tokens_per_human_turn?}`,
each a whole number or null (use the system setting); other keys are
rejected with 4202. Rooms saved by earlier builds may still hold
`room_bot_turns_per_human_turn` or `room_budget_tokens_per_human_turn` in
`limits`; those keys are ignored, so such a room uses the system settings
until its limits are saved again. Only the owner uses a room (4302 otherwise),
and its bots run as the owner.

- `hexbot.rooms.list {include_archived?}` → `{rooms: [Room]}`
- `hexbot.rooms.get {id}` → `{room: Room}`
- `hexbot.rooms.create {name, members: [bot], main_bot?, limits?, approval_mode?}`
  → `{room: Room}`
- `hexbot.rooms.update {id, name?, main_bot?, limits?, approval_mode?}` → `{room}`
- `hexbot.rooms.add_member {id, bot}` / `hexbot.rooms.remove_member {id, bot,
  keep_room?}` → `{room}`. Removing the last bot deletes the room; with
  `keep_room: true` that removal is refused with 4216 instead, checked in the
  same statement that removes the bot.
- `hexbot.rooms.send {id, text, attachments?}` → `{event}`. This queues the
  room engine after writing the user event.
- `hexbot.rooms.log {id, after_seq?, before_seq?, limit?}` → `{events}` in
  ascending room sequence order. `limit` is capped at 1000. With `before_seq`,
  the events are the newest `limit` before that sequence, so a client can open
  a long room at its latest messages and page back.
- `hexbot.rooms.stop {id}` → `{stopped: true}`
- `hexbot.rooms.archive {id}` → `{room}`
- `hexbot.rooms.unarchive {id}` → `{room}`
- `hexbot.rooms.delete {id}` → `{deleted: true, history_pending?: true}`
  New posts, worker starts and mapped session opens fail with 4211 while the
  room is being deleted. Opens already in progress finish before the daemon
  captures and closes its sessions. A cancelled request still completes the
  deletion or rollback. A failed decision releases admission; removing the
  last bot also releases it if a concurrent join keeps the room.
  Member removals are ordered per room and pause new work until the removal
  finishes; other bots may still join while its processes close.
  The room, its mappings and its owned turn failures change in one catalog
  transaction before transcript or Pi-file cleanup. A failed decision keeps
  history, frozen settings, incidents and membership. Successful deletion
  permanently closes the mapped IDs and their owned delegated descendants.
  Partial cleanup reports `history_pending` and retries from durable native
  ownership on restart, including after mappings or parent links are gone.
  Removing the last bot uses this same decision; pending cleanup is reported
  as `room.history_pending`. Neither operation changes bot memory or notes.
- `hexbot.rooms.mark_read {id, seq}` → `{room}`
- `hexbot.rooms.pin {id, pinned?}` → `{room}`. Pins the room in the list, or
  unpins it with `pinned: false`, like `hexbot.bots.pin`. Pins live in
  `room_pins`, so older daemons still create rooms in the same database.

Room turns use hidden sessions on each bot profile. The daemon waits
for the corresponding assistant row through `session.history` after
`prompt.submit`; it does not depend on the WebSocket that initiated the room.
The live session's events (`message.delta`, `tool.*`, `approval.*`,
`clarify.*` and the rest) reach the owner, who answers approvals and
questions; `session.events.since` replays a room session. Opening a room with
`hexbot.rooms.get` re-sends pending cards for each running turn. In
`hexbot.rooms.get` and `hexbot.rooms.list`, each running turn carries `id` (its
`room_turns` row id) and, when it has a live session, `turn_id` (the active Pi
turn id), `pending_requests` (the cards it still waits on), and `asks` (the
`message_bot` calls seen in the active turn, same shape as `hexbot.sections.open`);
a client that missed events drops the other cards it showed before that read.
When a room turn posts a `message.bot` event after calling `message_bot`, the
event payload includes `asks`: `[{to, section_id?, waited, failed}]` in
first-call order, where `waited` and `failed` are SQLite `0`/`1` flags (legacy
`bot_messages` rows from before the `waited` column default to `waited: 1`,
`failed: 0`). Tool labels in
rooms and sections stay in the present tense until the tool completes.

### Discord

A bot joins Discord servers as its own Discord app (`discord.rs`). The user
makes an app in the Discord Developer Portal, turns on Message Content
Intent, and pastes its bot token. The daemon keeps one Gateway connection per
connected bot, an outbound WebSocket, so Headless daemons behind NAT work.
The token is in `accounts/discord/<bot>.json`, owner-only, which bots' tools
can't read except in Bypass.

Discord is turned on for a bot in Plugins first: it is the connector
`discord` in `hexbot.plugins.list` (group `social_home`, `scope: "bot"`,
always `ready`), with `discord: {<bot>: {status, error, username}}` for each
bot it is on for, `status` being `not_connected` before a token.
`hexbot.plugins.set_bots` and a bot's `hexbot_plugins` turn it on and off
(`discord_plugin`); turning it off for a connected bot answers 4254, so the
app disconnects it first. Bot rows carry `discord: true` while it is on, and
the apps show a bot's Discord settings only then. Deleting the bot forgets it.

- `hexbot.discord.get {bot}` → `{discord: Discord | null, enabled}`
- `hexbot.discord.list` → `{bots: [Discord]}`, the owner's bots with an app
- `hexbot.discord.connect {bot, token}` → `{discord}`. 4251 while Discord is
  off for the bot. Checks the token with
  Discord before saving it: 4250 when Discord refuses it, 4253 when the app
  lacks Message Content Intent, 4252 when another bot already has this app.
  A leading `Bot ` is dropped. Connecting again replaces the token.
- `hexbot.discord.set_mode {bot, mode, guild_id?}` → `{discord}`. `mode`
  is required: a mode, or null with `guild_id`. How the
  bot acts: `mentions` (answers mentions and replies, and sees only those
  messages and the start of what each one replies to), `reads` (answers them, reads its channels and the rest of the
  server; the default, and what every bot did before modes), `active`
  (reads every channel it can see and speaks when it has something to add)
  or `everyone` (answers every message from a person). Without `guild_id`
  it sets the bot's default; with one, that server's own mode, and `mode:
  null` follows the default again. 4202 for another mode, 4251 while Discord
  is off for the bot or for a server it isn't in.
- `hexbot.discord.disconnect {bot}` → `{discord: null}`. Closes the
  connection, deletes the token, and takes the bot out of its Discord rooms
  (`member.left`). The rooms stay; once connected again, a mention brings it
  back. Deleting the bot does the same.

Discord shape: `{bot, application_id, user_id, username, status, error,
connected_at, invite_url, rooms, mode, servers}`. `status` is `connecting`, `online` or
`error`, with `error` saying why in words (a refused token, a missing intent,
a token that needs pasting again after the file was lost). `invite_url` adds
the app to a server with View Channels, Send Messages, Send Messages in
Threads and Read Message History. `rooms` is `[{id, guild_name,
channel_name}]`, the Discord rooms the bot is in. `mode` is its default and
`servers` is `[{id, name, mode}]`, the servers its app is in as its Gateway
reports them (READY, GUILD_CREATE, GUILD_DELETE), `mode` null following the
default; a server it leaves keeps its mode in case it comes back.
`hexbot.discord.changed {bot}` is sent when any of these change.

The first time someone mentions a bot in a server channel or thread, or
replies to its message, or anyone writes where a bot is `active` or
`everyone`, that channel becomes a room named `#<channel> · <server>`,
starting with the 20 messages before (when the app can read history, and
not when every bot it brings sees only mentions). After that every ordinary
message in the channel lands in the room once, however many connected bots
saw it, as a `message.user` event with `actor_kind: "discord"`, `actor_id`
the Discord user's id, and payload `{text, author: {id, name, bot},
mentions, reply_to, discord: {message_id}}`, `reply_to` being `{name, text}`
for the message it replies to (the first 200 characters on one line) or
null. A message that addresses none of the owner's bots is not kept when
every bot in the room sees only mentions. The
messages before the first mention also carry `history: true` and never start
a turn. A mention of another connected bot sent in the minute before, which
may still be on its way through that bot's connection, is not history: it and
what followed are taken as they would have been, so that bot answers it.
What was said before the channel's last room was deleted stays history, and a
late copy of it is dropped. In
`text`, a mention of a connected bot is its `@handle` and anyone
else's is their name. `mentions` holds the handles a reply addressed. A bot
joins the room when it is mentioned there, including by another of the
owner's bots, which is how one bot hands a question to another, and a bot
that was removed comes back the same way. Every connected bot a message
mentions joins before the message is saved, whichever bot's connection saw
it first. A bot that listens joins the first time its own connection sees a
person write there, as of that message. One that left before its app was
last connected or added to the server, as when it was disconnected or taken
out of the server, joins again that way; one the owner removed since stays
out until it is mentioned. A bot taken out of a server is brought back by
nothing said there until it is added again. A bot whose app is taken out of a server leaves
that server's rooms (`member.left`), and so does a bot whose post Discord
refuses (403) until it is mentioned again; a reply Discord refuses only for
lack of Read Message History (code 160002) goes out as a plain message
instead. A
listening bot joins only where it can post. A message no bot keeps leaves no
claim, so another connection's copy can still save it. A message addresses a bot only if it was said once the bot was in
the room: a bot is in it from that moment, or, when another bot's reply
brings it in, from that reply (found by the reply's nonce). So a bot that
joins or comes back never answers older mentions. A mentioned bot that can't
see the channel still joins; its reply fails with a `warning`. A message from another app's Discord
bot (`author.bot`) lands in the room but starts no turn, opens no room and
brings no bot in; so does anything said while the room is archived
(`history: true`). Only the first copy of a person's message brings bots in,
a reply counts as addressing a bot only when a person replies, and a bot's
reply never brings back a bot removed after it was written, so a late copy
never undoes a removal. Direct messages are not read.

The room engine decides who answers, as in any room. A Discord room never
waits on the human; a bot that another bot mentions answers even when the
message is a question. A bot that is `active` or `everyone` there is also
picked for the room's newest person message that addresses none of the
room's bots (`latest_seq`) when it hasn't read it in an earlier turn, so what is said during a turn is answered
together by the next; its turn prompt says when to speak, and `(pass)`
posts nothing. Another Discord bot's message, or one of the owner's, never
picks a listening bot. A bot that sees only mentions gets only the messages
that address it and its own replies in its turn prompt. Each reply is posted by the bot's own app as a reply
to the message that started the turn, mentions of connected bots become
Discord mentions, nothing else can ping (`allowed_mentions` parses nothing
and `replied_user` is false), and long replies are cut into parts of 2000
characters. What was posted is tracked in `discord_channels.posted_seq` and,
part by part, in `discord_messages`; each part carries a nonce
(`<seq>.<part>.<room>`) Discord enforces, and the bot's own post arriving on
its Gateway records the part too, so a part Discord took after its answer was
lost isn't sent again. When Discord can't be reached or answers 5xx, or the
database is busy, the reply waits and is tried again every 30 seconds, so
neither an outage nor a restart loses or repeats one. A reply whose bot was
disconnected before it went out is dropped with a `warning`. While a bot's turn starts, Discord shows it typing.

People in a Discord channel are not the owner. A Discord room's approval
mode is Manual and `hexbot.rooms.update` refuses another (4251). Its
sessions are opened with `restricted` set to `memory`, `web_search`,
`web_extract` and `hexbot_discord`, no MCP servers and no file or shell
tools. `hexbot_discord {action: channels | read, channel?, limit?, before?}`
lists the text and announcement channels and active public threads (a
forum's posts among them) of the room's own server that the bot can see and
that are at least as public as the channel it is asked in (nothing denies
View Channel or Read Message History on them, and each @everyone, role or
person overwrite that lets people into the asking channel lets them see and
scroll back there too, or @everyone or base permissions do, and every role
that sees channels by default brings Read Message History; the asking
channel itself needs only the history part; when its permissions can't be read the tool
answers 5250, try again), as Discord works out permissions from roles and
overwrites; at most 200, with `more`
saying how many were left out), or reads up to 50 messages of one of them,
by id or `#name`, oldest first, with who wrote each; never another server or
a channel it can't see. It answers 4302 where the bot sees only mentions. The memory tool
takes only `note` there, and a note is saved as a memory proposal
(`job_id` `discord`, at most 20 pending, listed after the jobs') that the
bot's dream reviews as untrusted. Their prompt
is the bot's soul and the Discord rules, without memory, About you, files,
teammates or skills. The bot's dream leaves Discord rooms out.
`hexbot.rooms.send` and `hexbot.rooms.add_member` answer 4251 for a Discord
room: replies happen in Discord, and a bot joins by being mentioned there,
or by listening there.
`hexbot.rooms.update` also refuses a main bot (4251). Removing a bot,
limits, archive and delete work as in any room; deleting the room forgets
the channel, so a later mention opens a new one.

### Bot activity

- `hexbot.activity.pairs {}` → `{pairs: [{from_bot, to_bot, count, last_at}]}`
- `hexbot.activity.list {from?, to?, limit?}` → `{messages: [BotMessage]}`

The `message_bot {to, text, wait}` tool delivers into the target bot's
thread with the sender: a section with `peer_bot` set to the sender. With
`wait: true` the result is `{reply, section_id}`; with `wait: false` it is
`{status: "sent", message_id, section_id}`, and a background watcher submits
the eventual reply to the sender section as hidden input prefixed
`[reply from <bot>]`. `to` naming the sender itself, or a bot waiting on the sender's reply
further up the chain, answers 4202; a bot the
section owner does not own answers 4205 with the names of their other bots.
Queued input and background replies keep the active turn's requester chain and
shared hop count. Delegated work, including nested children, inherits both.
An idle section starts a fresh chain for a new originating turn. A background
result that finds the section idle keeps its originating hop count but no
requesters, since nobody waits on that turn, so the bot can pass the answer on.

The `hexbot_soul {action: read | write, text?}` tool lets a bot read or
replace its own `SOUL.md`, up to the bot's soul limit (`soul_cap`, 4000
by default). It sits in its own
plugin toolset, `hexbot-soul`, which is never written to
`known_plugin_toolsets`, so the core keeps it on for every bot. A write calls
`profiles.configure {soul}` and broadcasts `hexbot.bots.changed`; it reaches
new sections immediately. Sections started with prompt refresh support also
pick it up after compaction if the next provider request starts a new run; a
continuation within the active run defers refresh until another compaction.
The refreshed prompt is saved only once the extension adopts it, so idle
retirement and daemon restart never reopen a section on a discarded refresh.
Older sections and those whose fixed guidance or tool layout no longer matches
after an update keep their prompt, except a chat, which is rebuilt with its
bot's current tools at its next message. The chat shows no mark for soul,
memory, or note writes.

The `hexbot_show_html {title, html}` tool shows a visual: one self-contained
HTML page (a chart, table, diagram or mockup) drawn in the conversation. It
is a base tool, on for every bot in sections opened after it shipped. It is
left out where nobody would see the page: rooms, threads between bots,
subagents, scheduled jobs and `hexbot send`; a call there is refused. The page stays in the call's arguments, which the section
already keeps, so nothing else is stored and deleting the section deletes it.
The daemon only checks the title (1 to 200 characters) and the page (up to
512 KB) and answers `{shown: true, note}`. Clients find the visual in the
call's arguments: live from `tool.start`, restored from the assistant row's
`tool_calls`. The web UI draws it in a bot bubble between the bot's earlier
messages and its final reply, live, under a title row whose Expand button
adds a tab to the side panel; tabs stay mounted, close one by one, and close together when the user leaves the
section. Each copy runs in an iframe sandboxed with `allow-scripts` only, so the page has an
opaque origin. The frame loads `/visual-frame.html` from the web bundle,
whose own CSP allows inline scripts and a few public CDNs but no fetches, and
writes the page into it after a bootstrap that applies the theme as CSS
variables (`--background`, `--foreground`, `--chart-1` to `--chart-6`, ...),
reports the page's height, and passes http(s) link clicks to the app. Host
and frame talk in MCP Apps messages (`ui/notifications/host-context-changed`,
`ui/notifications/size-changed`, `ui/open-link`). With the page, the app
hands the frame a `MessageChannel` port that the bootstrap takes before the
page's own scripts run, and it sends a link on that port only from a trusted
click on it. The app answers only the frame page's first ready, so a visual
cannot ask for another port. The app opens such a link at once while the click's activation
of its window lasts (`navigator.userActivation`). A `ui/open-link` the page
posts any other way appears as an Open button under the visual, and the
browser opens it from there.
Daemon pages (and `pnpm dev`) send
`Content-Security-Policy: frame-src 'self'`, so a visual cannot navigate its
frame to another site; the Electron app's own policy does the same, it serves
the frame page without that policy, and it blocks any frame navigation other
than to it.

The `hexbot_share_file {path}` tool hands the user one file the bot chose: a
document, an export, a finished result. Like a visual it is a base tool, left
out of rooms, threads between bots, subagents and scheduled jobs, and the file
stays in the call's arguments. The daemon checks that `path` names an existing
file `hexbot.files.read` can open (the chat's working folder, the bot's
`artifacts` folder or the chat's `attachments`; 4302 elsewhere, 4204 when
missing, 4202 over the 45 MiB a read returns) and answers `{shared: true, name, size, note}`. Clients show each
file a message shared once, as a card under the bot's reply that opens it
beside the chat; files the bot only wrote or edited do not show. A picture, video or audio
file shows or plays there instead of its card.

Reactions. One emoji left on a message in a bot's chat: the owner's on what
the bot said, the bot's on the owner's latest message. Each side has at most
one on a message, and a new one replaces it. Daemons that have them say
`reactions: true` in `hexbot.info`. They are kept in `message_reactions`,
beside the history, by the message's `row_id`, and go with the chat when it
is deleted. Rooms, threads between bots (`peer_bot`), an earlier Check-ins
(`purpose`) and scheduled jobs have none: `4204` for such a section.

- `hexbot.reactions.list {section_id}` → `{reactions: [Reaction]}`, oldest
  first. `Reaction = {message_id, emoji, by: "user"|"bot", bot?, at}`; `bot`
  names the bot when `by` is `bot`, and `at` is Unix seconds. Owner-only.
- `hexbot.reactions.set {section_id, message_id, emoji}` → `{section_id,
  message_id, reactions: [Reaction]}`, the message's reactions now. A null or
  empty `emoji` takes the owner's reaction back. `emoji` is one emoji: up to
  12 characters with no letters, digits, spaces or controls (`4202`
  otherwise). `message_id` names an assistant row the chat still shows:
  `4204` when it does not, `4202` for the owner's own message. Owner-only.
- Event `hexbot.reactions.changed {section_id, message_id, reactions,
  input_id?}` follows every change, the bot's included. `input_id` is the
  input the owner's message was sent as, when the row carries one, so a
  client still showing its own copy of that message finds it.

The `hexbot_react {emoji?}` tool leaves the bot's emoji on the owner's latest
visible message in its chat and answers `{reacted, note}`; without `emoji` it
takes the reaction back. Like a visual it is a base tool, left out of rooms,
threads between bots, subagents and scheduled jobs. The owner's reactions
never change the conversation Pi holds. The daemon hands them to the chat
with the owner's next message, as a hidden note after it, by the way
heartbeat messages enter (`hexbot_heartbeat_context`, whose ids for
reactions are `reaction:<row_id>:<emoji>`): at most the eight newest, offered at
most twice, marked taken when Pi reports the note. A reaction on a message
the chat no longer shows, such as a recalled one, is dropped.

Tags. The prompt's `# Tags` section teaches bots to name things as Markdown
links the apps make clickable: a web page (`https://…`), a bot (`@handle`), a
file (an absolute path), and `hexbot:room/<name>`, `hexbot:jobs/<handle>`,
`hexbot:settings/<page>`, `hexbot:plugin/<name>` and `hexbot:skill/<name>`.
The daemon neither parses nor checks them; the apps read them with
`apps/web/src/lib/tags.ts`, and a target that names nothing reads as plain
words. The section is part of the prompt layout, so a chat takes it with its
next message, as it takes a tool change.

Media in a chat. A message's files are named in its stored text: a user row
ends with `\n\nAttached files:\n` and one kept path per line, which clients
show as attachments rather than words. A bot's media tools name each file they
made as `MEDIA:<path>` in the result: `text_to_speech` (`file_path`, in the
bot's `artifacts/audio`). Chats from before image and video generation were
removed may still hold `image_generate` (each of `images[].path`) and
`video_generate` (`file_path`, or only the `video` link) results, which
clients show the same way. Clients read each file
through `hexbot.files.read` and show it with the files the message shared,
under the bot's reply: a picture, a video or an audio file inline, anything
else as a file card. The web UI and the Electron app play from an object URL
(the app's CSP allows `blob:` media, not `data:`); the mobile app keeps one
copy per path in its cache.

### Voice

Voice turns what the user says into text. It is the user's and no bot's, so
no bot can hold it, but it is installed from Settings, Plugins: until
`add`, `installed` is false, the apps show no microphone and no Settings,
Voice, and `transcribe` and `setup` answer 4209. Nothing downloads when it
is installed; a model's runtime and files download when it is chosen. A
daemon that had Voice set up before this counts as installed and keeps its
models.

Its provider is only the one chosen (`voice_input.provider`), never one a
saved key implies: a local model on the daemon's computer (`parakeet`,
`parakeet_v2`, `whisper`, `whisper_large`, `whisper_small`, `whisper_base`,
`moonshine`, `sense_voice`, `whisper_nvfp4`) in its runtime
(`voice_input.runtime`), or `server`, `openai`, `groq`, `elevenlabs` or
`mistral`. Every change emits `hexbot.voice.changed`, as does a download
that ends or a model that comes into memory or leaves it, but a download
that moves on does not: read `status` each second while one runs.

A local model runs in one of these runtimes, each only where it can:

| Runtime | Where | What runs it |
| --- | --- | --- |
| `onnx` | Mac, Linux x64 and arm64 | sherpa-onnx, on the processor. Every model but the NVFP4 Whisper has a build. |
| `whisper_cpp` | Mac, Linux x64 and arm64 | whisper.cpp; the Mac's graphics chip through Metal |
| `neural_engine` | Apple silicon | whisper.cpp with its Core ML encoder on the Neural Engine. The first run prepares the model. |
| `mlx` | Apple silicon | MLX in a Python 3.11 environment of its own (about 500 MB) |
| `vllm` | Linux x64 with an NVIDIA card | vLLM in a Python environment of its own (about 8 GB), on 127.0.0.1 with a key of its own. NVFP4 builds need a Blackwell card. |

Engines and models are pinned in `assets/voice.json` by size and SHA-256,
from GitHub and Hugging Face only; Python packages install with
`--require-hashes --no-deps --no-build --no-cache` from the pinned
requirements beside it. A file another runtime already has is reused only
with the pinned SHA-256. A local model runs in a child process
(`hexbot voice-worker`, or the runtime's Python), which the daemon starts
when it is needed and stops as `unload` says; vLLM runs in a process group
of its own, which goes with it, and the daemon reaches it without a proxy.
On a Mac the signed daemon may load libraries another team signed, for
the engines it downloads.

- `hexbot.voice.status` → `{installed, provider, runtime, ready, local,
  supported, recommended, max_seconds, unload, idle_minutes, idle_choices,
  loaded, runtimes: [{id, label, description, available, reason,
  installed}], models: [{id, label, description, size, installed, builds:
  [{runtime, size, download, installed, reason}]}], download: {model,
  runtime, stage, percent, error} | null, server: Provider, services:
  [Provider]}`. `Provider` is `{id, label, model, keys_url, configured,
  fields: [{key, label, secret, optional, set, hint, value}]}`; a secret has
  no `value`, only its last four characters in `hint`. `supported` says the
  daemon's computer can run local models. A runtime that can't run there has
  `available: false` and a `reason`; `recommended` is the one to offer
  first. A model's `size` and `installed` are its `onnx` build's, as older
  apps read them; `builds` lists one for each runtime, with `download`, the
  bytes still to fetch, the runtime's engine included but not its Python
  packages.
  `download.stage` is `download`, `packages` (a Python runtime installing)
  or `preparing` (a first run, such as Core ML compiling for this Mac);
  only `download` has a meaningful `percent`. `loaded` is the
  `runtime/model` in memory now, or null.
- `hexbot.voice.add` → as `status`. Installs Voice. Downloads nothing.
- `hexbot.voice.uninstall` → as `status`. Stops any model in memory and
  removes Voice's keys, choices, runtimes and models, leaving
  `installed: false`.
- `hexbot.voice.setup {provider, values?: {KEY: value}, runtime?}` → as
  `status`. Puts a provider in use; `runtime` is where a local model runs,
  `onnx` when left out. A server or service first transcribes one second of
  sound with these values and the saved ones; if that fails nothing is saved
  (5244, or 4202 or 4209 for values that are wrong or missing). Empty values
  keep what is saved, except that a server address with another origin
  drops the saved key. A missing model starts downloading and is chosen,
  unless another provider works: then 4209, and it is downloaded with
  `install` first. 4202 for a runtime with no build of that model; 4209 for
  one that can't run there, or when Voice is not installed.
- `hexbot.voice.configure {unload, idle_minutes?}` → as `status`. How long
  a local model stays in memory: `after_use` (the default) stops it after
  each recording, `idle` after `idle_minutes` (5, 15, 30 or 60) without a
  recording, and `never` keeps it loaded while the daemon runs, loading it
  as soon as it is chosen and when the daemon starts.
- `hexbot.voice.unload` → as `status`. Frees the model in memory now; the
  next recording loads it again.
- `hexbot.voice.test` → `{ok: true}`, or the error. Transcribes one second of
  sound with the provider in use, so a local model really runs.
- `hexbot.voice.clear` → as `status`. Removes Voice's keys, server and
  choice, and keeps downloaded models and the install, also one counted
  from a provider set up before Voice was a plugin.
- `hexbot.voice.transcribe {audio}` → `{text}`. `audio` is a base64 WAV, 16
  kHz, mono, 16-bit, up to `max_seconds`. 4202 for another format, a longer
  one, or no sound, which reaches no provider; 4209 when Voice is not
  installed or not ready; 5244 when the provider fails. Local audio is cut
  at pauses into pieces of up to 28 seconds and sent to the model one after
  another, so give the call minutes, not the usual timeout.
- `hexbot.voice.install {model, runtime?}` and `hexbot.voice.remove {model,
  runtime?}` → as `status`, with `runtime` `onnx` when left out. Install
  starts a download without choosing the model, or tries a failed one
  again; 4209 while another model downloads or when Voice is not installed.
  A model that MLX or the Neural Engine can't prepare is not installed.
  Remove cancels a download or deletes a model's build, after any recording
  it is transcribing; a runtime's engine or Python environment goes with
  its last model. Files that two runtimes share, such as whisper.cpp's and
  the Neural Engine's weights, are kept once.

### Connectors and skills

A connector is an outside service a bot can reach: web search, Google's and
Microsoft's services, Notion, GitHub, X search, or an MCP server. Credentials
are stored once for the daemon; each bot has its own on/off switch.
Native tool configuration for a bot overrides matching fields in the daemon configuration.
Nested objects merge recursively, preserving unspecified fields; lists and
other values replace the daemon value. Native tool configuration rejects profile paths
that contain symlinks. Browser private-URL settings use the same merge.

A tool that belongs to a connector (`web_search`, `web_extract`,
`x_search`) is left out of every session's tool schema until that connector
is `ready`. Image generation, video generation, Premium voice, Airtable and
Home Assistant were removed; their toolsets (`image_gen`, `video_gen`,
`homeassistant`) are dropped from saved bot settings like
`code_execution` and `browser`, and the Voice tool keeps the built-in voice
and custom command voices.
The core alone would offer some of them without a key (an xAI model key);
`connectors.gate_tools` adds the "set up" condition to each tool's core
availability check when the plugin registers. Onboarding offers the
connectors before the first bot is created
(`hexbot.connectors.setup` without a `bot`).

A provider whose catalog entry lists no `keys` is set up as soon as it is
chosen. Web search is `ready` out of the box: its `default_provider` is
SearXNG, which the daemon runs itself (`searxng.rs`) in whatever Docker
answers on its computer, as the container `hexbot-searxng-<hash of the home>`
from a pinned image, published on a localhost port Docker picks. The settings
go in with `docker cp`, so no folder has to be shared with the engine's VM.
It starts with the first web search, or with `hexbot.connectors.setup` or
`test`, and stops with the daemon; the daemon never starts a container engine
for it. Each start removes the containers this computer made for homes that no
longer exist (labels `app.hexbot.home` and `app.hexbot.host`). Until it
answers, `web_search` uses Tavily's keyless tier, then Wikipedia. `web.searxng.docker` in
config.yaml names the Docker CLI, or `off` keeps SearXNG off this computer.
The other providers that need no key are Tavily (a key raises its limits),
Wikipedia, and Marginalia (the shared `public` key, or the user's own). When
the provider in use cannot read pages and no reading service has a key,
`web_extract` uses the built-in reader: the daemon fetches each page under the same private-address
rules and turns its HTML into Markdown, preferring `<main>` or `<article>`.

Connector shape: `{id, name, description, group, icon, scope, ready, state, state_text,
providers: [{id, label, description, sign_in, configured}] | null, provider | null,
fields: [{key, provider, label, help, url, secret, advanced, optional?, set,
hint}], enabled_for_bot | null, enabled_bots: [string],
last_error | null, mcp?: {name, transport, tool_count, test_failed, running}}`. `state` is
`not_set_up`, `ready`, or `error`; `icon` is a brand icon's key (`BRAND_ICONS`) or `glyph:*`.
`fields` carries every provider's fields, each tagged with its `provider`
(`null` = common to all), so a client can show the right ones before a choice
is saved. `optional` fields, such as a free provider's own key, may stay
empty. `state_text` says "Connected" only after a probe answered (Notion,
GitHub, xAI and the X API make one small authenticated GET, X's to its free usage
summary; a web search that needs no key runs one search; a sign-in asks
xAI's `/models` with a fresh token); connectors with only an offline check say "Key saved", a
provider that needs no key says "Ready", and one signed in but not yet
tested says "Signed in".

A provider with `sign_in` uses a model provider's browser sign-in instead of
a key: X search's `supergrok` names `xai-oauth`, so the client runs
`hexbot.providers.login_start` with that id, then `hexbot.connectors.setup`
with the provider. Its `configured` is true once that sign-in is saved for
the daemon or, in a bot's list, for that bot. A sign-in xAI refuses, revoked
or without API access, tests as failed and stays in `error`
(`HEXBOT_XAI_BASE_URL` points xAI elsewhere for tests). X search's providers are
`supergrok`, `xai` (`XAI_API_KEY`, shared with the xAI model provider,
kept when X search is cleared, and unused while that provider is turned off) and `x_api` (`X_BEARER_TOKEN`; X's recent
search, or its full archive when a date is older than seven days;
`HEXBOT_X_API_BASE_URL` points it elsewhere for tests). With none chosen, a
saved key comes before a sign-in. The plugin card's `providers` carry
`sign_in` and `configured` too.
For the SearXNG the daemon runs, it adds why it is not running yet, such as
"Ready · SearXNG (Docker isn't running)". A failed probe keeps
the row in `error` with the probe's message until the next successful setup
or a clear.

- `hexbot.connectors.list {bot?}` → `{connectors: [Connector]}`.
- `hexbot.connectors.setup {id, values: {ENV_KEY: value}, provider?, bot?,
  enable_for_bot?, bot_only?}` → `{connector, test: {ok, message}}`.
  Writes the values into the root `.env`, every profile `.env` and the
  process environment (`bot_only` writes only that bot's profile), records the
  backend choice where the core reads it, runs the check or probe, and, when
  it passes, turns the connector on for `bot` unless `enable_for_bot` is
  false. A failed probe leaves the connector off for the bot. The backend
  choice is the daemon's: with `bot_only`, a provider other than the one the
  bot already uses is refused (4202), so other bots never move.
- `hexbot.connectors.test {id, bot?}` → `{ok, message, tool_count?}`. A successful
  connected-server probe counts all tool pages and saves `tool_count`. The connector
  list reports the last probe count, or null when untested. For Computer Use
  it says which screens bots can reach from here (the bots' computer, set up
  and on, or this computer's shared screen) and what is missing, and saves
  nothing, so the connector is never marked broken.
- `hexbot.connectors.clear {id, bot?, bot_only?}` → `{connector}`. Clearing
  web search returns it to its free default, and it stays on for every bot.
- `hexbot.connectors.set_for_bot {id, bot, enabled}` → `{connector}`. A
  connector that is not `ready` for the bot can be turned off but not on:
  4209, "Set up NAME before giving it to a bot."
- Google and Microsoft have one connector per service: `gmail`,
  `google_calendar`, `google_drive`, `google_docs`, `google_sheets`,
  `google_slides`, `google_tasks`; `outlook`, `outlook_calendar`, `onedrive`,
  `word`, `excel`, `powerpoint`, `microsoft_todo`. Each is connected by
  signing in, not with a key. Their rows carry `family: "google" |
  "microsoft"`, `abilities` (what a bot can do, a few words each) and
  `account: {service, provider, email, signed_in}`, where `service` is the
  connector's own id, which a sign-in and a disconnect name, and `provider`
  the account. `ready` means signed in with a grant that still works,
  `state_text` is the account's address, "Not connected" before a sign-in,
  and a revoked grant reads `error`, "Sign in again". Their fields hold only
  the user's own OAuth client (`GOOGLE_OAUTH_CLIENT_ID`,
  `GOOGLE_OAUTH_CLIENT_SECRET`, `MICROSOFT_OAUTH_CLIENT_ID`), which every
  connector of the account uses in place of Hexbot's (with it, a return
  through Hex Connect needs the user's own web client too,
  `GOOGLE_OAUTH_WEB_CLIENT_ID` and `GOOGLE_OAUTH_WEB_CLIENT_SECRET` in
  `.env`, whose redirect URI is Connect's); `test` makes a light
  request on the connector's own API. The `google` and `microsoft`
  connectors of earlier versions, which did mail alone, are `gmail` and
  `outlook`: a bot that had one has the other, and its grant moves at start.
- `hexbot.accounts.sign_in_start {service, also?, return_port?,
  return_via?}` → `AccountSignIn {login_id, service, services, provider,
  mode, status, url, code?, redirect_uri?, message}`. `service` is a
  connector; `also` lists others of the same account to connect with the
  same sign-in (4202 for one of another account). The sign-in asks for each
  connector's permissions, once. Microsoft's `mode` is `device`: open `url`
  and enter `code`. Google's is `browser`: open `url`; Google returns to
  `redirect_uri`. By default that is the daemon's own
  `http://127.0.0.1:<port>/oauth/google`, which finishes the sign-in when the
  browser runs on the daemon's computer. The desktop app names its own
  loopback port as `return_port`: Google returns to the app, which passes
  the address on with `sign_in_finish`. A browser or phone elsewhere sends
  `return_via: "connect"`: when the daemon is on Hex Connect and has a
  Google web client, Google returns to
  `https://connect.hexbot.app/oauth/google`, which sends the browser on to
  the daemon's tunnel (the state starts with the Connect daemon id) once it
  is signed in to Connect as the daemon's owner, and
  the sign-in finishes there; otherwise it stays on loopback. `return_port`
  wins over `return_via`; 4202 for a port out of range or another
  `return_via`. When another connector of the
  account is signed in, Google is offered that address first. 4210 when the
  build has no client of its own and none is saved. Starting another for
  the same connector replaces a pending one.
- `hexbot.accounts.sign_in_poll {login_id}` and `sign_in_cancel {login_id}`
  → `AccountSignIn`; `status` is `pending | done | error | cancelled`, and
  `done` carries `email`, `connected` (the connectors it connected) and
  `skipped` (those whose permissions the user left unticked at Google, which
  stay not connected). A sign-in that connected none is an `error`. Only the
  user who started it can read it.
- `hexbot.accounts.sign_in_finish {login_id, url}` → `AccountSignIn`: the
  address a browser on another computer ended on, for Google. Its `state`
  must match the sign-in. 4202 for an address with no code.
- `hexbot.accounts.disconnect {service}` → `{disconnected}`: that
  connector's grant is deleted; the account's other connectors stay
  connected. Google's grant is revoked there only with the account's last
  connector, since Google ends every grant an account gave at once. Bots
  keep the connector on and wait for a new sign-in. Finishing and
  disconnecting send `hexbot.connectors.changed`.
- A grant lives in `accounts/<connector>.json`, owner-only and in the
  credential policy, so no bot shell or file tool reads it in Manual or
  Auto; Bypass has no sandbox (`SECURITY.md`). Tokens refresh
  when under a minute is left; a refused refresh marks the connector expired.
  `accounts.google.endpoint` and `accounts.microsoft.endpoint` in the root
  `config.yaml` point every request for that account at one server, for
  tests; HTTP only on loopback. A token is sent only to the provider's own
  hosts or that endpoint.
- `hexbot_mail {action: search | read | draft, account?, query?, max?, id?,
  to?, cc?, bcc?, subject?, body?, reply_to?}` is a bot's tool once it has
  Gmail, Outlook or IMAP mail, in its own chat and its scheduled jobs; rooms, threads
  between bots and heartbeats never get it. `search` and `read` need no
  approval and return plain text. `draft` shows the draft card and returns
  `{sent | saved_to_drafts: true, to, cc, subject, body}` as the user left
  it; there is no other way to send. A job can't draft (4302). `account`
  (`google`, `microsoft` or `imap`) is needed only when the bot has more
  than one. IMAP mail (`imap.rs`) searches with `from:`, `to:`, `cc:`,
  `subject:`, `is:unread|read|starred`, `after:`, `before:`, `in:<folder>`
  and plain words (non-ASCII words as LITERAL+ literals where the server
  offers them), reads with `BODY.PEEK`, sends with
  SMTP, then files a copy in Sent (`filed_in_sent: false` when it couldn't),
  and saves to Drafts with IMAP `APPEND`. Its message ids are
  `<uidvalidity>.<uid>.<folder in base64url>`.
- The other Google and Microsoft tools are offered in the same places, each
  once either of its connectors is on and connected for the bot. `account`
  (`google` or `microsoft`) is needed only when the bot has both. The
  daemon sends the action as the call's summary. Every action below after
  the semicolon is a change: it runs in Bypass, is reviewed in Auto, asks in
  Manual, and is refused where nobody can answer.
  - `hexbot_calendar` (Google Calendar, Outlook Calendar): `list {from?,
    to?, query?, calendar?, max?}`, `calendars`; `create {title, start,
    end?, time_zone?, location?, description?, attendees?, calendar?}`,
    `update {id, calendar?, …}`, `delete {id, title, calendar?}`. Times are
    the calendar's local time (`2026-11-12T09:00`) or a date for a whole
    day, whose last day is included; answers name `time_zone`. An `update`
    with a new `start` and no `end` keeps the event's length. `delete` needs
    the event's title. A `list` over every shown calendar reads at most 12,
    and `calendars_not_read` names any it left out or could not read.
  - `hexbot_tasks` (Google Tasks, Microsoft To Do): `lists`, `list {list?,
    done?, max?}`; `add {title, notes?, due?, list?}`, `update {id, list?,
    title?, notes?, due?, done?}`, `delete {id, title, list?}`. `due` is a
    date; To Do's is read and written in the mailbox's time zone. A `list`
    over every list reads at most 20, and `lists_not_read` names the rest.
  - `hexbot_drive` (Google Drive, OneDrive): `search {query?, type?,
    folder?, max?}`, `read {id, offset?}`, `download {id}` (saved among the
    chat's attachments, a Google file as its Office kind); `upload {path,
    name?, folder?, replace?}`. A new file never writes over another;
    `replace` makes the next version of one, in Drive only of a file Hexbot
    added. Credential files are refused.
  - `hexbot_documents` (Google Docs, Word): `search`, `read {id, offset?}`;
    `create {title, content}`, `append {id, content}`, `replace {id, find,
    replace_with}`. `content` is Markdown.
  - `hexbot_spreadsheets` (Google Sheets, Excel): `search`, `read {id,
    sheet?, range?, formulas?}`; `create {title, rows? | sheets?}`, `write
    {id, sheet?, range, rows}`, `append {id, sheet?, rows}`. A cell is a
    number, text, a boolean, text starting with `=` for a formula, empty
    text to clear it, or null to leave it. Text stays text; in Google
    Sheets a date like `2026-11-12` becomes a date. One read holds at most
    20,000 cells and 60,000 characters, and `next_range` names the rest. A
    row longer than that is refused, with the part of it to read first. In
    Google Sheets `append` adds under the table that starts at A1.
  - `hexbot_presentations` (Google Slides, PowerPoint): `search`, `read
    {id}`; `create {title, slides}`, `add {id, slides}`, `replace {id, find,
    replace_with}`. A slide is `{title, body}`, the body one line per line.
  A Word, Excel or PowerPoint change is refused with 4209 when the file
  changed since it was read or is locked for editing elsewhere.
- `hexbot.connectors.add_mcp {name, command?, args?, env?, url?, transport?,
  bots?, bot?}` → `{connector}`; `hexbot.connectors.remove_mcp {name}` →
  `{removed: true}`. MCP servers are defined once, in the root `config.yaml`,
  and appear as `mcp:<name>` connectors. Each entry's `bots` list names the
  bots it is given to. A new server goes to no bot; saving an existing one
  keeps its bots. `bots` replaces the caller's bots on the list (other owners'
  bots stay); `bot` adds that bot. Every listed bot must be the caller's. New
  entries accept stdio or streamable HTTP. SSE returns 4202, "SSE is not
  supported. Use the server's streamable HTTP URL." Environment values
  starting with `!` are rejected.
- `hexbot.connectors.set_for_bot {id, bot, enabled}` on an `mcp:` connector
  adds the bot to the server's `bots` or takes it off. Deleting a bot takes it
  off every server.
- An entry without `bots` predates assignment and reaches every bot except
  one whose profile lists the server as `disabled`. Each start writes the list
  from that state and removes the per-bot copies older versions kept in
  profile `config.yaml` files. A server defined only in a bot's profile
  stays private to that bot.
- `hexbot.skills.list {bot?}` → `{skills: [Skill]}`. The `skills.list` alias
  accepts the same arguments. Omitting `bot` lists the library. With `bot`,
  its private overrides are included.
- `hexbot.skills.get {name, bot?}` → `{name, source, category, content,
  files: [string]}`. `files` contains sorted paths relative to the skill
  directory, including `SKILL.md`. Disabled skills remain readable by people.
- `hexbot.skills.save {name, content, category?, bot?, bots_disabled?}` →
  `{skill: Skill}`. With `bot`, creates or edits a private skill. Otherwise
  writes to the library; editing a bundled skill creates a library override.
  Supporting files survive edits and overrides. `category` is a relative
  directory path; an empty string puts the skill at the root. Omit it to keep
  the current category. `bots_disabled: [string]` is accepted only for library
  saves and disables the skill for those bots; other grants stay unchanged.
  The caller must own every listed bot. Validation rejects the whole request
  before writing any skill or grant if one bot is not owned by the caller.
- `hexbot.skills.delete {name, bot?}` → `{deleted: true}`. With `bot`, removes
  only a private skill, revealing any inherited copy. Without `bot`, removes
  the library copy, reverting to bundled if present. Bundled-only deletion
  returns 4202, "Bundled skills can be turned off, not deleted."
- `hexbot.skills.share {bot, name, replace?}` → `{skill: Skill}`. Moves a private
  skill, including supporting files, to the library. An existing library or
  bundled name returns 4208 unless `replace: true`. Grants are preserved.
- `hexbot.skills.set_global {name, enabled}` → `{skill: Skill}`. Updates the
  root `config.yaml` skill deny-list. Global disable wins over every bot grant,
  including private overrides of that library skill.
- `hexbot.skills.set_for_bot {name, bot, enabled}` → `{skill: Skill}`. Updates
  that bot's deny-list. Enabling does not override a global disable.

`Skill` is `{name, description, category: string | null,
source: "bundled" | "library" | "bot", path: string, enabled_for_bot: boolean,
disabled_globally: boolean, ready: boolean, missing: [Requirement],
enabled: boolean}`. `path` points to `SKILL.md`.
`enabled_for_bot` is the bot's own grant, independent of global disables.
`ready` says the daemon's computer has everything the skill's frontmatter
declares: `platforms`, `prerequisites.commands` (found on the daemon's
`PATH`, `~/.local/bin`, `~/.cargo/bin`, `/opt/homebrew/bin` or
`/usr/local/bin`) and `prerequisites.env_vars` (in the bot's or daemon's
`.env`, or the daemon's environment). `missing` lists what is not there, as
`{kind: "platform", name: [string]}`, `{kind: "command", name}` or
`{kind: "env", name}`. `enabled` is the effective value:
`enabled_for_bot && !disabled_globally && ready`. A skill that is not ready is
left out of the bot's skill list and `skill_view` refuses it.
Without a bot, `enabled_for_bot` is true and `enabled` reflects the global deny-list. Names are directory
names matching `[a-z0-9_-]{1,64}`. Saves require YAML frontmatter with a
nonempty description and a Markdown body, capped at 2 MiB. Paths cannot escape
skill directories or traverse symlinks. Categories cannot be hidden or nested
inside another skill. A skill cannot contain another skill, including in a
`skill_manage` batch. Skill reads hold a shared lock through discovery and body
reads; saves and tool commits hold the exclusive side through replacement.

Library reads and writes, sharing and global changes require a signed-in
user, checked through one library-write permission helper. Private reads,
writes and per-bot grants require the bot's owner. Sharing also requires
ownership of the source bot. `bots_disabled` requires ownership of every
listed bot.
New library skills are enabled for all bots unless denied. Resolution is by
name: private skill, then user library, then bundled skill. `hexbot.bots.update
{skills}` still sets per-bot selection; returned bot skills are derived from
current config rather than `bots.skills_json`. When a skill is globally
disabled or not ready, legacy selection updates preserve its existing per-bot
grant, whether it appears in the selection or not. Config read-modify-write operations
share one process-wide synchronous lock, including connector toggles and
settings mirroring.

### Plugins

Plugins are connectors (MCP servers among them), skills and packages. Each is
set up once for the daemon and given to bots. Computers are not plugins:
`hexbot.computers.*` gives them to bots, and `hexbot.computer.*` looks after
the bots' computer.

A package installs an MCP server with the skills that explain it, or several
skills, as one plugin. It lives in `<home>/plugins/<name>/` as `plugin.json`
(`{name, description, server: bool, installed_by: bot | null, installed_at,
bots: [string] | null}`) and `skills/<skill>/SKILL.md`. Its server is a
daemon-level `mcp_servers.<name>` entry with `plugin: <name>` and a `bots`
list like any other. Its skills are discovered after bundled skills with
`source: "plugin"`, `plugin: <name>` and the package name as their category.
Neither its server nor its skills can be removed, saved over or shared over
on their own (4202 or 4208); remove the package. `bots: null` means every
bot, including bots created later; a list keeps bots created later off.

- `hexbot.plugins.list {bot?}` → `{connectors: [Plugin], skills: [Plugin],
  capabilities: [], packages: [Plugin]}`. `capabilities` is always empty and
  stays for older clients. A package's server and skills
  appear only in its package row. MCP server rows add `server: {transport,
  command?, args?, url?, env: [Value], headers: [Value]}`, where `Value` is
  `{key, set, hint}` and values never leave the daemon; a server with an empty
  value is `not_set_up` with `state_text` "Needs KEY". Package rows add
  `skills: [{name, description}]`, `installed_by`, `connector` and `server`
  for a package with a server, and count as given to a bot while any part is. Every row has `kind` (`connector`, `skill`,
  `package`), `id`, `name`, `description`, `ready` and `bots`, the caller's
  bots it is given to. A plugin is given to a bot only once it is set up for
  that bot: one left on by default before setup (new bots start with Web
  search and every skill on) lists no bots,
  and reaches them when it is set up. A switched-off server keeps its bots. Connector rows are the `Connector` shape; one is
  `ready` when its required keys are saved, or its MCP server is enabled
  with no empty value, independently of an earlier connection error. A
  package with a server is `ready` when its server is. Skill rows are the `Skill` shape
  without `path`, and their `bots` are the bots whose grant is on and that
  have what the skill needs. A package's skills also wait for the values its
  server was added without. Connector, skill and skills-only package rows add
  `ready_bots`, the bots it is set up for, as through a key in a bot's own `.env`: those bots
  can be given it while `ready` is false. Every row adds `waiting_bots`, the
  bots it is on for but not yet set up for, which it reaches once set up;
  clients add them to the `bots` they send to `set_bots`, so changing one bot
  keeps them, and leave them out when turning it off for every bot. With `bot`, rows add
  `enabled_for_bot`.
- `hexbot.plugins.set_bots {kind, id, bots}` → `{plugin: Plugin}`. Gives the
  plugin to exactly the caller's bots in `bots` and takes it from the
  caller's others; other owners' bots are untouched. A plugin that is not
  ready can be taken from bots but not given: 4209, "Set up NAME before
  giving it to a bot." An unknown kind is 4202 and an unknown id 4213.
  It emits the
  kind's own event (`hexbot.connectors.changed {connector}` or
  `hexbot.skills.changed {name}`) and `hexbot.bots.changed`. For a package
  it switches the server and every skill, and choosing every bot sets
  `bots: null`.
- `hexbot.plugins.install {name, description?, mcp?: {command, args?, env?} |
  {url, headers?}, skills?: [{name, content}], bots?: [string]}` → `{plugin}`.
  Needs a server, a skill, or both; up to 20 skills. A package, server or
  skill (any bot's private ones included) that already uses a name is 4208.
  Without `bots` it goes to every bot of the caller's.
- `hexbot.plugins.configure {kind, id, command?, args?, url?, env?,
  headers?}` → `{plugin}` for `connector`/`mcp:<name>` and a package with a
  server. In `env` and `headers` a string sets a value, `null` removes it, and
  names left out keep theirs. The server keeps its bots; open connections
  close.
- `hexbot.plugins.remove {kind: "package", id}` → `{removed: true}` removes
  a package, its server and its skills. Other kinds are removed where they
  were added (4202).

Install, configure, remove and giving a package emit
`hexbot.connectors.changed`, `hexbot.skills.changed` and `hexbot.bots.changed`.

Bots get `hexbot_plugins` with the `hexbot` toolset: `list` (each plugin as
`kind:id`, whether it is on for the bot, without keys, values, or a server's
address unless the server has a description), `install` (same fields as
above), `enable`, `setup`, `disable`, and, for the primary bot in its own chat,
`remove` and a `bot` argument for any bot. In a room or a job the primary bot
gets only what any bot gets. `install`, `enable`, and every primary-bot change
for another bot ask the user each time, even in Bypass; a scheduled job or a
check-in cannot ask, so it gets 4302. The card lists the server's command or
URL and every environment value and header, and a bot's server may not
contain `${KEY}` references (4202), so it never receives stored keys the card
doesn't show. `install` and `enable` ask with the plugin card, which also
takes the keys the plugin still needs (optional there). `setup` shows the
card for a plugin's keys alone: a connector's fields, or an MCP server's
empty environment values and headers (all of them when none is empty); it
saves them, tests the plugin, and returns `{plugin, ready, note}`. A plugin
with nothing to fill in gets 4202; a job, or a section that cannot ask,
gets 4302. A bot's own install is on for that bot only, and stays off for
bots created later. A plugin whose keys are left empty on the card reaches
no bot until they are filled in; `enable` then gets 4209. `disable` for
itself does not ask. The chat takes the new server at its next message (`tools_stale`).

Successful skill mutations emit `hexbot.skills.changed` and `hexbot.bots.changed`.
Library changes reach all users with `{name}`; private changes reach the caller
and bot owner with `{name, bot}`. Legacy bot selection and connector toggles
also emit a skills refresh, with `name: null` when several grants changed.
Bot authoring emits a refresh with `{bot}`.
New sections list skill descriptions and load bodies through `skill_view`.
`skill_view` and `skills_list` check live grants without requiring the authoring
toolset. `skill_manage` still requires that toolset and writes only private
skills; deleting an inherited skill disables it for that bot. Existing sections
keep their stored prompts and tool definitions. The former shared-session
About you repair is removed because every section now belongs to the owner.

New sections freeze connected server names and reach tools through Pi's codemode.
Saved sections keep their frozen Rust bridge tools, including SSE. A chat is
the exception: when its bot's tools, connected servers or Hexbot's tool layout
differ from what it froze, its next input rebuilds its tools and prompt and
restarts its process on the same conversation, keeping its model, thinking
level and directory. That request misses the prompt cache once. New sections
skip existing SSE entries and emit an owner-scoped `warning` with `{section_id,
room_id, message}`, once per bot/server for each daemon run. Room notices name
the bot. Pi warning/error notifications use the same event. Clients
show a dismissible notice under the conversation header.

Manual asks for every connected-tool call, including tools marked read-only.
Auto runs tools with `readOnlyHint: true` freely and reviews other calls one at
a time, asking about risky or unreviewable calls with `once | deny` only.
Resource tools are read-only. In Manual, Allow for now covers one server
for the running Pi session. Bypass never asks. Each nested
codemode call uses the approval gate, including shell and file tools.

Stdio servers run as Pi children in a daemon-owned directory,
`<home>/runtime/mcp/<bot>` with mode 0700, outside the shell sandbox. Configured
working directories are ignored. Each section starts its own process per server.
They inherit Pi's allowlisted environment plus their explicit `env`, not every
connector credential. Put required `${KEY}` references in the server's `env`.
Expanded values reach Pi through the private in-memory bridge, not the saved
session configuration or Pi environment. Workspace `.pi/mcp.json` is ignored.
Connectors Test uses the same environment policy and daemon-owned directory,
using `<home>/runtime/mcp/probe` when no bot is given. Failed probes set
`test_failed: true`, `state: "error"` and `state_text: "Test failed"`. Adding,
replacing or removing an entry clears its saved probe and tool count.

Every direct or nested connected-tool call checks current configuration before
approval, including in Bypass. Removal and disable revoke access immediately.
Config or credential edits block stale clients; the next prompt re-registers the
changed server and closes its old connection. The frozen prompt and declarations
stay unchanged. Reconnection clears any permission for that server. Calls that
need approval in a section with no visible chat or room entry fail immediately
and tell the bot to use a visible section. Server stderr, up to the last 2 KB,
may reach the model in tool errors.

Live `tool.start` and `tool.complete` include `parent_tool_call_id` (and
`parent_occurrence_id` when the parent call has a unique active occurrence) for
nested calls, and `occurrence_id` (also persisted on assistant `tool_calls` entries
and `tool` result rows) to distinguish repeated calls that reuse a provider
`tool_id`; `occurrence_id` is omitted when parallel same-ID calls in one
assistant fragment cannot be uniquely attributed by completion order. Failed
`message_bot` completions and persisted `tool` rows include `section_id` when a
peer thread was already created before delivery failed. Stored parent tool rows
include Pi's `nested_calls` record, with `section_id` enriched onto nested
`message_bot` entries. Clients show
nested steps below the code step both live and after reload. Pi retains nested
arguments and status, not full nested result bodies; its record is bounded.

### Vault

Each user has one KeePass (KDBX 4) vault, `<home>/users/<id>/vault/vault.kdbx`,
holding logins, API keys, SSH keys and identities. Its key, 256 random bits
written as hex, is the vault's KeePass password. It lives in the macOS Keychain
(service `hexbot-vault`) or the Linux Secret Service, or, where neither works,
in `<home>/users/<id>/vault/vault.key` (`0600`). `HEXBOT_PASSWORD_KEY_STORE=file`
always uses the key file; `pnpm dev` and the mobile smoke test set it so
temporary daemons leave nothing in the login keychain. Bots' shells and file
tools can't read that folder, temporary files included. A vault whose key
can't be read stays locked (5300); Hexbot never replaces it.

A vault from before the rename, in `users/<id>/passwords/` with its key in the
`hexbot-passwords` keychain item, moves on first use: the key file, then the
vault, each renamed (never copied, so a save to the old path afterwards is a
new file there, kept as a conflict), and the keychain key is
copied to `hexbot-vault` and checked before the old item is removed. A move
that stops part way is finished next time; an older daemon no longer finds the
vault after it. The old folder first moves aside whole, in one rename, so a
KeePass app saving to the old path afterwards fails visibly rather than
writing a file the move would delete. While a daemon update is on trial nothing moves: vault
calls that would move it fail (5300) until the update is committed, and a
deleted bot's name stays reserved meanwhile. Once a vault is in `vault/`,
nothing is copied into it: an
old folder that holds anything different, as after saving on an older daemon,
is kept whole with its own key as `users/<id>/vault/passwords-<time>-<id>/`,
and so is one holding any other file, such as a backup, or a folder under the
vault's or key's name. A key file already in `vault/` with no vault beside it
(from a failed first save) is set aside as `vault.key.before-move-<id>`, kept,
so the old vault moves in with its own key: its key file, or the keychain's
key once that is found to open it and the file isn't. A key file in place that can't be
read now, or a keychain that can't answer, leaves the move to be tried again.

Items keep to KeePass conventions so KeePassXC shows them: a login's standard
fields; an API key in the entry's password with its variable in the `Variable`
field; an SSH key as an attachment with KeePassXC's `KeeAgent.settings` beside
it (never added to an agent when the vault opens), its passphrase as the
password and its public half in `Public key`; an identity's fields as named
string fields. The type is the entry's custom data `hexbot.type`; an entry
without one is a login, or an SSH key when `KeeAgent.settings` is attached.
An item lists the bots that may use it in `hexbot.bots`; `bots: null` means
every bot, including bots created later. Deleting a bot takes it off every
list; the bot's name stays reserved until that succeeds.

A site's icon is the entry's KeePass custom icon. After a list or a save the
daemon asks the site of each login or API key without an icon for one, as
KeePassXC's Download favicon does: the page's `apple-touch-icon` or largest
non-SVG `rel=icon`, else `/favicon.ico`, kept as a PNG of at most 64 pixels.
An SSH key whose passphrase takes more than 128 bcrypt rounds to open is
refused. Entries in KeePass's recycle bin, or a group inside it, are gone:
no list, lookup, fill or lease finds them. Bare IP addresses are never asked, and every request, redirect and icon link
goes through `common::safe_get`, which follows the daemon's own
`security.allow_private_urls` (off by default; a bot's override never counts).
While it is off, a site on the user's own network gets letters, and so does
every new site behind a VPN or proxy that answers DNS with placeholder
addresses (such as `198.18.0.0/15`). At most six icons are tried per site. A
site without an icon is asked again after a week, when the item's site
changes, or once the setting is turned on.
An icon set in a KeePass app stays, even when its item's site changes, and
Hexbot never removes an icon it didn't fetch.
Items that find one emit `hexbot.vault.changed`.

- `hexbot.vault.list {}` → `{items: [Item], bots: [string], store: "keychain"
  | "secret_service" | "file" | "locked" | null}`. An `Item` is `{id, type:
  "login" | "api_key" | "ssh_key" | "identity", title, url, site, username,
  bots, notes, icon, updated_at}` with, by type, `has_password, has_code`;
  `variable, has_key`; `host, public_key, algorithm, fingerprint,
  has_passphrase`; or `fields` (the names of the filled identity fields) and
  `name`, the identity's full name, which the owner's list shows and a bot's
  list leaves out. Never a password, key or code key, and no other identity
  value.
- `hexbot.vault.save {id?, type?, title?, url?, username?, notes?, bots?, ...}`
  → `{item}`. Without `id` it creates an item of `type` (login by default);
  a type never changes. Secrets: a login's `password` and `code` (an
  `otpauth://` link or base32 key; empty removes it); an API key's `key` and
  `variable` (letters, digits and `_`, never one the shell, the loader or
  Hexbot reads; default from the title, `OpenAI` → `OPENAI_API_KEY`); an SSH
  key's `private_key` (OpenSSH format; one with a passphrase needs
  `passphrase`, which must open it) and `host`; an identity's `fields`, an
  object of `name, email, phone, company, address1, address2, city, region,
  postcode, country, birthday, passport, license, national_id`, where an empty
  value clears one. Fields left out stay. `url` must be http or https.
- `hexbot.vault.generate {title, host?, notes?, bots?}` → `{item}`: a new Ed25519 SSH key.

Replacing an SSH key's private key keeps every other attachment and the
user's KeePassXC agent options, changing only the key's name in
`KeeAgent.settings`; it is refused (4202) when KeePassXC reads the key from a
file on disk, or when the key or its settings are also stored under another
name in the same entry or in one of its earlier versions, as KeePassXC
stores an identical attachment once (another entry sharing it keeps its
copy). The key card checks this before it shows. A key's attachment is the
one `KeeAgent.settings` names; with no settings, the entry's only
attachment. A passphrase given for a key without one is
refused, as is an API key containing a NUL character. The reader's record of
who uses each attachment is rebuilt on every load, so removing one entry's
use never drops a copy another still has, and an icon is removed only when no
entry, version or group shows it.
- `hexbot.vault.set_bots {id, bots, expected?}` → `{item}`. With `expected`,
  the bots the app showed, it refuses (4209) when they changed meanwhile, so a
  stale switch never gives back a bot someone took away.
- `hexbot.vault.delete {id}` → `{deleted}`.
- `hexbot.vault.reveal {id}` → `{item}` with `password, code: {code,
  valid_for} | null`, `key`, `private_key, passphrase`, or `fields`, for the
  owner's own clients.
- `hexbot.vault.icons {}` → `{icons: {<icon id>: "data:image/png;base64,…"}}`.

Changes, a bot's card included, emit `hexbot.vault.changed {}` and, for apps
from before the rename, `hexbot.passwords.changed {}`. Those apps keep
`hexbot.passwords.list | save | set_bots | delete | reveal`, which see and
change logins only, in their old shapes (`{logins}`, `{login}`). Apps meeting
a daemon from before the Vault say to update it.

The bot tool `hexbot_vault` is offered to a bot with Computer use or a
terminal, in its own chat and its scheduled jobs; rooms and threads
between bots never get it. `list` returns `{id, type, title}` with a login's
`site, username, has_code`, an API key's `site, variable`, an SSH key's
`host, public_key`, or an identity's `fields`. `ask {type?: login | api_key |
ssh_key}` shows the sign-in card or the key card (refused in a job); what it
saves goes to every bot (a replacement keeps the bots that had it). `fill {id, fields: [{field, coordinate}]}` types a login's `username |
password | code` or an identity's fields into the page on the bots' computer:
it runs automatically in Auto and Bypass (including in scheduled jobs) and
asks first in Manual. A `ref` from the retired browser
is refused. Listing the vault looks for missing site icons, which writes a
note of the look into the file, so a KeePass app with it open sees it change. `generate {title, host?}` (refused in a job) makes an SSH key and returns its
public key. Filling and leasing need the item shared with the bot, the
primary bot included: it lists every item to manage them, and uses only what
it is given. A save refuses (5301) when another app, such as KeePassXC,
changed the vault since Hexbot read it; the icon writer reads it again and
retries. An API key's variable and an SSH key's public half are read from
the entry each time, so edits made in a KeePass app count. The primary bot, in its own chat, also has `share {id, bots}`,
`update {id, title?, url?, username?, variable?, host?}` and `delete` (always
asks).

API keys and SSH keys reach a command through the bash tool's `vault: [id]`,
on this computer only. The extension asks the daemon with the bridge request
`hexbot_vault_lease {ids, computer, check: true}` for the items' titles (with
an API key's variable and an SSH key's host) and their `revisions`, then asks
the user (Manual) or the reviewer (Auto) every time; the reviewer gets the
titles in place of the ids, and the card never offers Always allow. Bypass
asks nobody, but the daemon still checks every id. Right before the command
runs it leases them with the `revisions` it was allowed with, refused (4302)
when an item changed since: an API key joins the command's environment as its variable, and SSH keys
go into an OpenSSH `ssh-agent` started for that command, added from stdin, so
`SSH_AUTH_SOCK` is all the command gets. The key values are replaced with
`[hidden]` in the command's output as it streams, through Pi's own `exec`
wrapped by the extension, before Pi buffers, truncates, shows or spools any of
it, and again in the result. Its stderr joins stdout in the command itself
(`exec 2>&1`), so there is one stream; every byte any occurrence of a key
covers, overlapping or not, is hidden, each run as one `[hidden]`, and only
the last (longest key − 1) bytes wait for the next chunk. An API key shorter
than eight characters, as a KeePass app can leave one, is refused (4202). The check, the revisions and the keys each come
from one read of the vault, the sharing check included. `hexbot_vault_release
{lease}` ends the agent when the command ends; a lease also ends as soon as
its conversation is stopped or closed, however that happens (a lease
registered after a Stop is refused, its agent killed), when the daemon shuts
down, and after four hours at most; the agent's keys expire after four hours
by themselves, and a supervisor (`/bin/sh`) holding the read end of a pipe
from the daemon ends the agent the moment that pipe closes, a daemon crash
included. After leasing,
the extension checks the approval mode, working directory and this
computer's terminal again and releases the lease if any changed. Two API
keys with the same variable can't go to one command (4202). A scheduled job
can't be asked or reviewed, and runs in Auto even for a bot in Bypass, so its
commands can't use saved keys. A command that reaches the network, as SSH does, also needs
`full_access`. The bash tool offers `vault` only in a conversation whose
frozen tools include `hexbot_vault`. Commands on another computer can't use
the vault yet. A key card's answer is checked before the card settles (an
API key of at least eight characters, an OpenSSH key its passphrase opens),
so a wrong one keeps the card open.

### Providers and models

Provider configuration lives on the daemon in `config.yaml`. Set
`model_overrides.<provider>.<model>.context_window` to supply a missing context
window. When no window is known, Hexbot assumes 32,768 tokens. For the
custom/Ollama endpoint, `model.context_length` takes precedence for every model,
including fallbacks, and is also sent as `num_ctx`. Bot configuration overrides
deployment values.
Before Pi starts, Hexbot writes compaction settings to the bot's Pi directory
using the final model registry. The 16,384-token reserve and 20,000-token recent
context budgets are each capped at a quarter of the model's window. Running
sections keep the settings loaded at start; workspace `.pi/settings.json`
cannot override them. See the [daemon reference](../backend/hexbot-core/README.md#storage-and-compatibility)
and [provider setup guide](https://hexbot.app/docs/providers/).

- `hexbot.providers.list {}` → `{providers: [{id, label, configured,
  auth_type, models_source}]}` (all core providers). `configured` is
  always a boolean: key providers are checked against the deployment
  `.env` and the process env, OAuth providers against the core auth
  store in `auth.json`, read by `backend/hexbot-core/src/providers.rs`. `label` is the provider's display
  name, never the raw slug.
- `hexbot.providers.set_key {provider, key}` / `hexbot.providers.clear_key {provider}`.
  Clearing a key, like `model.disconnect`, also sets `default_model` and
  `fallback_model` to null when they were on that provider, so nothing still
  points at it; bots on it keep their model and say so with
  `provider_connected`.
  Key changes and completed sign-ins refresh existing Pi credential copies.
  Open sections use the updated credentials on their next provider request.
  Disconnect removes the provider from those copies, including bots that are idle.
- `hexbot.providers.check_recovery {}` → `{checked: [string], resolved: number}`.
  Checks providers that currently have open quota/billing incidents (using
  free usage or balance endpoints where available, or a minimal probe
  otherwise, rate-limited per provider) and resolves those incidents once the
  provider accepts work again. Clients call this on window focus or app
  foreground only when at least one bot is `stopped`.
- `hexbot.models.list {provider?, include_unconfigured?, refresh?}` →
  `{curated: [Model], all: [Model], all_source, error?}` with
  `Model = {provider, id, label, context?, input_cost?, output_cost?, reasoning_levels?, fast?}`,
  built from `model.options`. Ids come from the profile list and the pinned
  Pi catalog. Naming a configured provider also asks it for its current list
  when that list holds only models an agent can run: OpenAI Codex (its
  `/models` endpoint with the ChatGPT sign-in, which also reports reasoning
  levels), a provider with a `models_url` such as OpenRouter, or one with no
  catalog of its own. Other providers are asked only with `refresh: true`. `reasoning_levels` are the thinking levels both Pi and the provider
  accept, in Pi's order, or whichever of them knows the model; it is absent
  when neither does. Levels a provider reports for a model newer than the
  pinned Pi are kept in `live_model_levels.json` and given to Pi. `fast` is
  true on a model that runs in fast mode: Claude Opus 5.5 on Anthropic, and
  each OpenAI Codex model whose live list offers the priority tier ChatGPT
  calls Fast, kept in `live_model_fast.json`. A
  recommended model the provider no longer lists is left out of `curated`. `provider` accepts the friendly aliases
  `openai` (→ `openai-api`), `chatgpt` (→ `openai-codex`), `claude`,
  `grok`, `glm`. `include_unconfigured` defaults to true when the named
  provider has no credentials; `model.options` returns empty skeleton rows
  for those, so `all` then falls back to the core's offline curated catalog
  and `all_source` reports `model.options | catalog | mixed | none`.
  LM Studio uses its OpenAI-compatible `/v1/models` endpoint. Unfiltered reads
  query providers only with `refresh: true`. The current configured model remains
  selectable if discovery fails, and `error` reports the failure.
  `context` is in tokens; `input_cost` / `output_cost` are the $/Mtok
  strings the core formats for its own picker (e.g. `"$3.00"`, `"free"`).

### Network and pairing

- `hexbot.network.get {}` → `{lan_enabled, bind_host, port, addresses}`
- `hexbot.network.set {lan_enabled}` → same; moves the listener to the new
  address and closes open connections with code 1012 so clients reconnect.
  The daemon does not restart and running bot turns continue. The reply's
  `restarting: true` is kept for older apps.
- `hexbot.pairing.code {}` → `{code, expires_at, link}` (loopback or paired
  device). `link` is `hexbot://pair?host=...&port=...#code=...`.
- `hexbot.devices.list {}` → `{devices: [{id, name, platform, created_at,
  last_seen_at, current: bool, push: bool}]}`. `push` marks a phone that takes
  pushes; the token stays on the daemon.
- `hexbot.devices.revoke {id}` → `{revoked: true}`
- `hexbot.devices.set_push {token, platform}` → `{ok: true}` stores the
  calling device's Expo push token (`ExponentPushToken[...]`) and platform
  (`ios` or `android`) for pushes about heartbeat messages, replies in a
  bot's chat still unread 4 seconds after they finished, and approval and
  question cards there still unanswered 30 seconds after they appeared;
  `{token: null}` stops them. Each push sets the app's icon badge to the
  owner's unread count over chats and rooms. When that count changes
  otherwise (a room message, a chat read on another device, a bot whose
  Notify me is off), an iPhone or iPad also gets a silent push with only the
  new count, 20 seconds after the first change and only if it differs from
  the last one sent; Android sets no number on an icon. Only
  the calling connection's own paired device changes.

### Local daemon identity

`GET /api/daemon/identity` returns `{install_id, pid}` only to a loopback peer that sends a loopback `Host` (`127.0.0.1`, `localhost` or `[::1]`), so it stays closed through Hex Connect and local proxies.
The app compares these with this home's `install_id` and `native-daemon.lock`
before reusing a daemon, including after an app-owned daemon exits. Stopping an
external service daemon through the app leaves its status as running.

### Connect daemon identity

`GET /api/connect/identity?nonce=<base64url>` is public, including through the
tunnel and with an HTML Accept header. It returns 404 when unregistered and
400 for a missing or invalid nonce. The nonce must be canonical unpadded
base64url encoding 16–64 bytes. An unavailable identity key returns JSON 503
with `code: "identity_unavailable"` while the daemon keeps serving. Successful responses carry `Cache-Control: no-store`.
Cross-origin GETs are public with `Access-Control-Allow-Origin: *`, without
credential permission. This exemption does not apply to other daemon routes.

The JSON response is `{daemon_id, public_key, signature}`. The public key is
32 raw Ed25519 bytes and the signature is 64 bytes, both unpadded base64url.
The signature covers these exact UTF-8 bytes, with no final newline:

```text
hexbot-identity-v1\n<daemon_id>\n<normalised Host>\n<nonce>
```

Host comes from the request's `Host` header, never a forwarded header. It is
lower-case, without a trailing DNS dot or port 80/443; other ports remain,
and IPv6 literals keep their brackets. The nonce is the encoded string,
not its decoded bytes. Host is client-chosen; anyone who can reach the daemon
can request a signature for any Host. Verify against the key obtained from Connect's daemon
list, not a key supplied by the answering address. This detects a wrong
address but cannot detect an on-path party relaying the real daemon's reply.
See [Connect trust](connect.md#trust) for the TLS and compatibility limits.

### Updates

A client newer than the daemon asks the daemon to update itself
(`docs/channels.md`, "Updating a daemon from a client").

- `hexbot.update.request {version, update_id?}` → `{accepted: true, method,
  version, update_id}`. `update_id` names this update in `outcome`; a client
  may pass its own (letters, digits, `-` and `_`, at most 64), otherwise the
  daemon makes one. 4216: not enough free space for the snapshot a service
  update takes first (`docs/channels.md`, "Trial and rollback"). `method` is the daemon's `update_capability`. With `desktop` the
  app running the daemon downloads and installs its own update and relaunches;
  with `service` the daemon fetches
  `daemon/native/<version>/<target>/manifest.json`, verifies the target archive
  and its SHA-256, activates the runtime, and restarts itself. Errors: 4210
  no capability, 4211 an update is already running, 4212 chronology or
  selection refused.
  A service update needs a positive manifest `builtAt` strictly greater than
  every one the daemon knows: its running, selected and recorded runtimes,
  across Stable and Nightly. The check repeats under the activation lock before
  publication. A higher version never authorizes an equal, older or unknown
  `builtAt`.
  With `desktop`, an app that is already current can restart a daemon it started
  on a verified runtime instead of updating itself, including on Linux outside
  the AppImage. It prepares that runtime before stopping the daemon. It reports
  success only once the replacement's home, PID and executable match. It never
  stops a daemon run by a service or another app. If preparation fails, including
  when the retained runtime cannot satisfy the client, the daemon keeps running.
  Failure after stopping or while waiting for readiness is reported; recovery
  may also fail.
  Unlike automatic service updates, explicit packaged POSIX selection may accept
  an equal positive `builtAt`, but only for a later canonical release Nightly
  (`X.Y.Z-nightly.YYYYMMDD.N`) with the same `X.Y.Z` and target. Equal `builtAt`
  does not mean the builds share a source commit. The selected manifest, complete
  file hashes and recorded identity must agree. Executable access is checked for
  the current user. Matching trusted bytes with permission damage can be repaired
  into owned staging without changing the damaged selection's permissions.
  The record's `builtAt` is a historical floor, separate from bundle identity.
  It may exceed the selected manifest's chronology after explicit setup chooses
  an older bundle. The selected bundle itself must be at the floor for a packaged
  tie or exact-version repair; automatic updates must still exceed the floor.
  Legacy Python handoff records omit `files` and `builtAt`. Packaged selection
  verifies their identity against the complete selected manifest, actual bytes
  and executable access, and derives chronology from that manifest while keeping
  every other known floor. A present invalid or conflicting `files` map still
  fails. Missing records or selected manifests, corrupt records and conflicting
  identities are refused, not treated as a first install. Since the Full app
  prepares before ordinary local attachment too, this can block starting or
  connecting to its local daemon.
  Automatic updates keep their strict chronology checks. Existing explicit
  `hexbot setup --activate` from a verified bundle can rewrite damaged metadata
  and keeps the highest valid `builtAt` it can still read independently. The
  installer's Headless Update or repair uses this path; Full has no installer
  runtime-repair route. Explicit installer choices may select an older bundle
  without lowering a readable historical floor.
  A service-download manifest must carry a release signature at `manifest.json.sig`
  (docs/release.md, "Update signing"); without a valid one the update fails
  before anything downloads, and the SHA-256 in the signed manifest then pins
  the archive.
- `hexbot.update.status {}` → `{capability, status, requested, version,
  update_id, percent, message, at, outcome}`. `outcome` is the last service
  update's result, `{id, from, to, status, reason, at}` with `status`
  `committed`, `rolled-back`, `failed` or `superseded`, or null. `status` is `idle`, `requested`, `checking`,
  `downloading`, `installing`, `staged`, `restarting`, `up-to-date`, or `failed`.
  `staged` is the version a `stage_only` request downloaded, or null.
  A successful update ends with the connection dropping and the daemon
  coming back on a verified runtime that satisfies the requesting client.

Update everything (`docs/channels.md`, "Updating everything at once") adds
these. `hexbot.info` says `app_updates: true` once the daemon has them.

- `hexbot.update.check {track?}` → `{track, current, latest, newer}`. Reads
  the signed `install/<track>.json` (signature at
  `install/<latest>/<track>.json.sig`); `track` defaults to the daemon's own.
  `newer` is true only when a service or app-run daemon would take that
  build: its signed native manifest's `builtAt` is above the daemon's floor.
  Cached for a minute.
- `hexbot.update.request` also takes `stage_only: true`, which downloads and
  checks the build and stops at `staged` (refused, 4210, for a daemon an app
  runs), and no `version`, which means the newest on the daemon's track. A
  request for the staged version restarts into it without downloading again,
  half a second after the reply.
- `hexbot.update.set_track {track}` → the same as `hexbot.update.check` for
  that track. Saves the fleet's track in `updates.track`; checks, requests
  without a version and `hexbot.update.status` (`track`) follow it.
- `hexbot.update.run {action: "begin" | "end", run_id}` → `{run}`. One run per
  daemon, kept in `runtime/update-run.json` for 30 minutes so it outlives the
  daemon's restart: a `begin` with another `run_id` while one is live is
  4409, the same `run_id` may begin again.
- `hexbot.apps.report {app_id, version, edition, platform, track,
  hosts_daemon, updater, request}` → `{reported: true}`. A desktop app, on its
  own connection: its updater (`status`, `available`, `downloaded`,
  `percent`, `message`) and the run's request it is working on (`{id, state,
  downloaded_version, error}`, `state` one of `preparing`, `ready`,
  `installing`, `postponed`, `failed`, `not_applied`). Kept by device and app
  id until that connection closes.
- `hexbot.apps.list {}` → `{apps: [report + {device, label, current}], older:
  [{device, label}], run}`. `current` marks the caller's own connection;
  `older` lists app connections (Origin `hexbot-app://app`) that never
  reported, which a run can't update. `hexbot.apps.changed` says to ask again.
- `hexbot.apps.update {device, app_id, action: "prepare" | "commit" |
  "cancel", request_id, run_id, version?, track?}` → `{sent: true}`. Passes the
  request to that app as `hexbot.apps.update_requested` on its connection
  only. The device must be the caller's own (4302); 4404 when the app isn't
  connected. `prepare` and `commit` need the `run_id` that holds the claim
  (`hexbot.update.run`), else 4409 "This update run is over"; `cancel` doesn't.
  A client from before run ids sends none and may act for the run its own
  device claimed.

### Users and usage

A daemon belongs to one person. Earlier builds let an admin invite others;
upgrading folds their bots, sections and rooms into the owner, revokes their
devices, and removes the invite and update methods.

- `hexbot.users.me {}` → `{id, display_name, role, can_rename: true}`.
  The name Get Started asks for; rooms show it on your messages. `role` is
  always `admin`.
- `hexbot.users.list {}` → `{users: [{id, display_name, role}]}`, only you.
  Kept with `role` so apps older than 0.1.6 still offer Bypass and the other
  owner controls.
- Renaming broadcasts owner-scoped `hexbot.users.changed`; clients refresh
  `hexbot.users.me`. Older daemons omit `can_rename`, so clients hide the editor
  and Get Started falls back to saving About you on an unknown-method error.
- `hexbot.users.me.set {display_name}` → `{id, display_name, can_rename: true}`.
  The name is trimmed, nonempty (4200) and at most 64 characters (4202).
- `hexbot.usage.summary {since?}` → `{input_tokens, output_tokens,
  estimated_cost_usd, by_bot}`.
- `hexbot.usage.report {edges}` → `{since, until, rows, previous, earlier}`,
  what Settings, Usage charts. `edges` are 2 to 8000 ascending Unix timestamps:
  each bucket's start, then the window's end. The client computes them in its
  own time zone, so a day stays midnight to midnight across daylight-saving
  changes. `rows` holds one entry per bucket, bot, model and place: `{t, bot,
  model, provider, place, calls, input, cache_read, cache_write, output, cost}`,
  where `t` is the bucket's edge. `place` is `chat`, `thread` (between bots),
  `room`, `job`, `subagent`, `heartbeat`, `dream` or `other` (deleted
  conversations and messages sent with `hexbot send`). Zeroed copies of earlier
  calls, made when a conversation is copied, are left out. `previous` is
  `{calls, tokens, cost}` for the window as long just before the first edge.
  `earlier` is `{tokens, cost}` from before the native runtime, which kept
  running totals with no time per call, so it is on no day and in no window; a
  profile whose old database can't be read is skipped. Bad edges return 4202.
  Clients fall back to `hexbot.usage.summary` on an unknown-method error.

### Diagnostics

What Settings, Advanced, Diagnostics shows (`backend/hexbot-core/src/diagnostics.rs`).
Everything but the prompt cache lives in memory since the daemon started; no
span holds message text, only names, timings, token counts and error messages.

- `hexbot.diagnostics.get {span_name?}` → `{generated_at, daemon, host,
  launch, resources, load, caches, spans, failures}`:
  - `daemon`: pid, version, Pi version, `started_at` (Unix ms), uptime,
    supervisor (`desktop`, `service` or null) and home.
  - `host`: hostname, OS and kernel, architecture, processor and cores,
    memory total and available, load averages, and the disk holding the home.
  - `launch`: `total_ms` from `hexbot serve` to ready and its `phases`
    (`name`, `start_ms`, `duration_ms`).
  - `resources`: a sample of the daemon's process tree every 5 seconds for
    an hour (`samples`: total CPU as percent of one core, RSS, process count,
    and the daemon's own), and the live tree (`processes`, depth first, with
    `label` naming the daemon and each bot's Pi process, and ten minutes of
    `history`).
  - `load`: open sections, running turns, bot process capacity, connected
    sockets, requests in the last minute and runs in the last hour.
  - `caches.prompt`: input tokens read from the provider's cache over the
    last 24 hours, in all, `by_bot` and `by_model`. `caches.sqlite`: page
    cache hits and misses of every connection, `db::open` timing, statement
    counts and time, the `slowest` and `busiest` statements, and file sizes.
  - `spans`: per-name statistics (`count`, `errors`, `avg_ms`, `p95_ms`,
    `max_ms`) over the last 4000 spans, the latest 200 (`recent`, only
    `span_name` when given), and the latest 50 runs (`traces`). A span is an
    RPC (`rpc`, named by method), a run (`run <bot>`), or a model call
    (`model <model>`) or tool (`tool <name>`) inside one.
  - `failures`: failed RPCs, runs (not interruptions) and bot processes that
    ended while open: `recent` (newest first) and `common`, grouped once
    numbers, ids, quoted text and URLs are set aside.
- `hexbot.diagnostics.trace {trace}` → `{trace, spans}`: one run's spans,
  the run first.
- `hexbot.diagnostics.logs {file?, before?, query?, errors?}` → `{files, file,
  lines, size, before, more}` (`backend/hexbot-core/src/log_files.rs`): the
  plain files in `<home>/logs` (`name`, `size`, `modified` in Unix ms, newest
  first) and one page of one of them, read from the end. Without `file` it
  reads the daemon's own output: `daemon.log` under the app,
  `service-error.log` under the service, otherwise the newest file; `file`
  null means the folder is empty. A name not in `files` answers 4204.
  `lines` are oldest first, at most 1000, each `{offset, text, level}` with
  `level` `error`, `warning` or null guessed from its words; a line keeps
  16,000 characters. `query` matches case-insensitively and `errors` keeps
  only error lines. One page reads at most 16 MiB; while `more`, pass
  `before` for the page before it.

Polling `gateway.ping` and the diagnostics methods are not recorded.

### Hex Connect

- `hexbot.connect.status {}` → `{registered, daemon_id, slug,
  tunnel_hostname, tunnel_running, last_heartbeat_at, last_error, identity_error}`.
  The two nullable error fields report tunnel/Connect and identity problems
  separately. Settings refreshes them every five seconds while the panel is open.
- `hexbot.connect.register_start {daemon_name?}` → `{device_code, user_code,
  verify_url, interval}`
- `hexbot.connect.register_poll {device_code}` → `{status}`. An approved result
  stores the daemon and tunnel credentials on the daemon and mirrors
  `dashboard.public_url`. The RPC returns only status, never those credentials.
- `hexbot.connect.disconnect {}` stops Connect, deletes `connect.json` before
  `connect-identity.key`, and removes the mirrored public URL.

### Events emitted by the plugin

`hexbot.bots.changed {name}`, `hexbot.sections.changed {id, bot}`,
`hexbot.memory.user.changed {}`, `hexbot.network.changed {}`. Session-less,
broadcast to every connection. When a message lands in a chat outside its
turns (earlier versions did this for dream reports; dreams now post nothing),
`hexbot.sections.changed` also carries `reload`: true when a client showing
the chat should open it again to read the report. The report never stops the
chat's process. While a turn runs, `reload` is false and a second
`hexbot.sections.changed {id, bot, reload: true}` follows when that turn
ends, always after the report is stored: when it settles, when a manual
compaction finishes or fails, when Pi refuses the message, or when its
process exits. Persisting an out-of-band hidden user question in a peer thread
(including after a write retry) also emits `hexbot.sections.changed {id,
reload: true}` so open thread viewers reload the incoming question.
Connect registration and disconnection emit `hexbot.connect.changed {}`.
Room mutations emit `hexbot.rooms.changed {id, deleted?}`; `add_member` and
`remove_member` also name the bot in `bot` and `name`. Room deletion,
including last-member removal, sets `deleted: true`. Deletion, `add_member` and
`remove_member` then emit an owner-scoped, session-less `hexbot.bots.changed
{}`. Every persisted room event
emits `hexbot.rooms.event {room_id, event}`. Turn state changes emit
`hexbot.rooms.turn {id, room_id, bot, live_session_id, status}`. Room events go
to the owner.
Dream triggers emit `hexbot.dreaming.changed {bot}`.
Vault changes emit `hexbot.vault.changed {}` and `hexbot.passwords.changed {}`.
Connector mutations emit `hexbot.connectors.changed {connector, bot?}` and
`hexbot.bots.changed`. Recording a runtime failure emits
`hexbot.bots.incident {bot, section_id, room_id, session_id, incident: {id,
bot, section_id, room_id, session_id, kind, connector, text, created_at,
resolved_at}}`. Room failures include their room ID in both the payload and
incident. Bot reads return that ID in `status_detail.room_id` for attributable
legacy room failures too. Resolving an incident does not emit an incident event; automatic provider
quota recovery emits `hexbot.bots.changed {resolved_incidents,
resolved_sections}`.

## Pairing and auth over HTTP

- `GET /auth/login` starts browser sign-in through Hex Connect with a
  one-time state cookie. `GET /auth/callback` validates the state and grant,
  then sets the browser cookie and returns to the web bundle.
- `GET /login?code=<pairing code>` is the one-time sign-in link `hexbot
  serve` prints: it redeems the code once, sets the browser cookie, and
  redirects to `next`. `GET /` never carries a credential, on any bind
  address; an HTML request without a valid cookie is redirected to `/login`.
  The served page sets `window.__HERMES_AUTH_REQUIRED__=true`, kept for older
  clients; the web bundle reads it only to know a daemon served it.

- `POST /hexbot/pair {code, device_name, platform}` → `{device_token,
  device_id, daemon_name}`; the code is single-use and expires in 10 minutes.
- Device tokens use `Authorization: Bearer <token>`. Prefer `POST
  /api/auth/ws-ticket` then `/api/ws?ticket=<single-use ticket>`; tickets expire
  after 30 seconds. The legacy `/api/ws?token=<device token>` upgrade requires
  a loopback peer and a loopback Host. Direct bearer or cookie
  upgrade remains accepted remotely. Keep long-lived tokens out of URLs; the CLI
  sends its credential in an Authorization header.
- `DPoP: <signed JWT>` optionally binds a new device at `/hexbot/pair` or
  `/auth/password-login`. Password-login responses include `device_token`
  and `device_id` only when proof is attached. Without proof, browsers retain
  only the HttpOnly cookie; `return_token` does not enable token disclosure.
  Bound tokens require this header at `/api/auth/ws-ticket`, `/hexbot/session`,
  and direct `/api/ws` authentication, including tokens carried in cookies.
  Proof failures never fall back to bearer; see error codes below.
  A WebSocket ticket carries the proof-authenticated device forward, so its
  upgrade needs no further proof. Unbound devices keep the old behavior.
- Proof header: `typ: dpop+jwt`, `alg: ES256`, public P-256 `jwk`. Claims:
  `htm` is the HTTP method, `htu` is the HTTP(S) request URL without query or
  fragment, `iat` is integer seconds within ±60 of daemon time, `jti` is unique
  per key, and `ath` is base64url SHA-256 of a presented token. At Connect login,
  hash the entire `cg_<jwt>` password. The daemon compares Host, port, and path,
  normalizing case, IPv6 brackets, and default ports using the proof URL's
  scheme. Transport scheme and forwarded headers do not widen trust.
  See `docs/auth.md` for replay limits.
- Connect `POST /api/daemons/{id}/grant` accepts optional `jkt`, a base64url
  SHA-256 JWK thumbprint, and signs it as `cnf: {jkt}`. Such a grant requires a
  matching proof at daemon login. No proof on an ordinary pairing request or
  a grant without `cnf` creates an unbound device.
- `POST /hexbot/session` with the bearer token sets the browser cookie session
  for the web bundle.

Proof failures at these HTTP endpoints carry
`WWW-Authenticate: DPoP error="invalid_dpop_proof"` and JSON
`{error: "invalid_dpop_proof", code, message}`:

| `code` | HTTP | Meaning |
| --- | --- | --- |
| `invalid_dpop_proof` | 401 | Invalid claims, signature, request binding, token hash, or replayed `jti` |
| `dpop_proof_required` | 401 | A bound token or grant was presented without proof |
| `dpop_key_mismatch` | 401 | The proof key differs from the token or grant binding |
| `dpop_clock_skew` | 401 | Proof time differs by more than 60 seconds; response also includes `server_time` and `proof_time` (Unix seconds) |
| `dpop_cache_full` | 503 | Replay cache limit reached; retry later (`Retry-After: 1`) |

Clients must distinguish these responses from a revoked credential: show the
error, retain the target, and retry with fresh proofs using reconnect backoff
and any `Retry-After` minimum delay. A key mismatch requires pairing again. An ordinary credential 401 has no DPoP code
or challenge. Database failures remain HTTP 500. The cache counts only
authenticated bound-token uses (1,024 per key, 65,536 total); login proofs rely
on the pairing code or grant's single-use protection instead. CORS exposes
`WWW-Authenticate` and `Retry-After` to remote browser clients.

## CLI

- `hexbot serve [--host IP] [--port N] [--lan | --no-lan]`: starts the Rust
  daemon with Pi agents. `HEXBOT_HOME` selects the daemon state directory.
  Started in a terminal without a supervisor, it prints a one-time sign-in
  link for a browser on the same machine (`docs/auth.md`).
- `hexbot pair [--sign-in]`: prints the pairing code, expiry, address, pairing link, and QR code.
  `--sign-in` preserves outstanding codes for startup links; ordinary pairing replaces the previous code.
- `hexbot connect [status|disconnect]`: registers, inspects, or disconnects
  this daemon from Hex Connect.
- `hexbot lan on|off`: turns "Allow other devices" on or off, through the
  running daemon or offline under its home lock.
- `hexbot status [--json]`, `hexbot service install|uninstall|start|stop|restart|status|logs`,
  and `hexbot setup [--activate]`: the Headless commands, described in
  `backend/hexbot-core/README.md`.
- `hexbot heartbeat on | off | status BOT | now BOT | set BOT TEXT`: turns
  every bot's heartbeat on or off, shows a bot's checklist and recent runs,
  runs one, or replaces its checklist. Status, now, and set need the daemon
  running.
- `hexbot computer [on | off | restart | reset | pause | resume | size
  small|medium|large]`: shows the bots' computer or changes it, through the
  running daemon. `pause` and `resume` stop and restart the bots' actions on
  it; `give-back`, the earlier name, still resumes them.
- `hexbot diagnostics`: prints `hexbot.diagnostics.get` as JSON from the
  running daemon, the same report as Settings, Advanced, Diagnostics.
- `hexbot devices list|revoke`, `hexbot bots list|create|delete`,
  `hexbot rooms list`, and `hexbot send <bot> <text>`.
- `hexbot plugins [list [--bot NAME]]` and `hexbot plugins assign
  connector|skill|package ID [BOT ...]`: `hexbot.plugins.list` and
  `hexbot.plugins.set_bots`, with or without a running daemon.
- Native commands use the running daemon when available, preserving event
  delivery and the single runtime owner. Offline mutations require its home lock.
