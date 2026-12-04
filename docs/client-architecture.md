# Client architecture

The web bundle in `apps/web` is the whole UI. Electron in `apps/desktop`
wraps it and adds native pieces over a small bridge. Read `docs/api.md` for
the daemon contract and `docs/auth.md` for auth flows.

## Stack

React 19, TypeScript strict, Vite, Tailwind v4, TanStack Router (file
routes), Base UI primitives, lucide icons, zustand for client state,
vitest and Testing Library for unit tests, Playwright for the Electron
end-to-end test. No Effect.

## Connection

A connection target is one of:

- `local`: the daemon this app spawned or found on 127.0.0.1. Inside
  Electron the token comes from `<HEXBOT_HOME>/local-device.token` via the
  bridge. In a browser the page came from the daemon (or the Vite dev server
  proxying it), and the HttpOnly session cookie set by the one-time sign-in
  link or the pairing form is the credential. The page itself never carries
  a token.
- `remote`: `{host, port, deviceToken}` obtained by pairing.

Connect sequence:

1. `POST /api/auth/ws-ticket` with `Authorization: Bearer <deviceToken>`
   (same-origin cookie in a browser), then open `/api/ws?ticket=<ticket>`
   within 30 seconds. Nothing is fetched first: every round trip before the
   socket is one more wait on a far link.
2. Wait for the `gateway.ready` event; keep its `replay_epoch`.
3. Call `hexbot.info`, `hexbot.settings.get`, `hexbot.bots.list`.

The reads every connection starts with (`FIRST_READS` in
`src/lib/connection.ts`: info, settings, About you, bots, rooms, the user
and sections) go out the moment the socket opens, before `gateway.ready` is
even read. The stores still ask in their own order, info first and the lists
after it; each call takes the answer that is already there, once, unless an
event arrived after it, in which case it asks as usual. On a far link that
is two round trips less before the first chat shows.

Daemon capabilities belong to the current target and replay epoch. Clear them
when that connection ends or changes, and publish `hexbot.info` independently
of other hydration RPCs. If info is unavailable, chat selection waits for a
successful info request before deciding whether create is safe on that daemon.

### A bad link

A lost socket is not a lost connection (`docs/api.md`, "Connection"). The
shared client (`@hermes/shared`, `JsonRpcGatewayClient`) is given a way to
reopen (`reopen`, another ticket) and then rides out a drop by itself: it
opens a new socket with `resume=<epoch>.<seq>`, the daemon sends every event
since the last one seen, and the client sends its unanswered calls again
under the keys they went out with, so none runs twice. While that happens the
connection status stays `connected` and the stores are not touched: the page
keeps what it shows, calls made meanwhile wait for the new socket, and the
store's `link` is `down`. What the daemon ties to one socket starts again when
the link is back: this computer is offered again, the app reports itself, and
`connects` moves on so media links are read again.

The client decides a socket is dead when a ping has gone 10 seconds with
nothing arriving after it (pings go every 4; a slow timer in a hidden tab
never counts against the socket), or sooner when asked to check (`probe`,
4 seconds): the supervisor
asks when the browser reports the network back and when the page returns to
the front. A ticket for a replacement socket gets 2.5, then 4, then 8 seconds;
after a first try that went nowhere two requests go out together, because
what killed the socket often killed the idle connections a request would
reuse, and such a request never fails by itself.

Only when no socket comes back for 30 seconds, the daemon restarted (another
`replay_epoch`), or it no longer holds the missed events, does the connection
end. Then the supervisor reconnects with exponential backoff from 1 s to 16 s,
forever, reset after 30 s stable, and everything is read again as after a
first connect; a new epoch drops live ids and reopens sections lazily. A 401
on ws-ticket means the device was revoked: clear the target and show the
connect screen.

Large answers arrive in compressed pieces, and chats read ahead of time
(`prefetchChats`) are asked for with `background`, so on a slow link they
come behind every reply and event instead of in front of them.

Without a saved target, a remembered chat or a direct app-page link returns
to connection setup before mounting that page. Full offers the local daemon
or another device; Client and browsers open the connect screen. Remembered
chat selection stays intact for reconnection. Revoked devices always return
to pairing, including Full.

A dropped connection never takes the app away. While the link is `down`, or
the status is `reconnecting`, the page stays in use and
`src/app/connection-notice.tsx` shows a small notice at the top: "Reconnecting
to <daemon>…" once a replaced socket has taken longer than 1.5 seconds, or
"Connection lost. Reconnecting, attempt N…" with "Reconnect now" and "Connect
to another daemon" once the connection itself ended. Chats already loaded
stay readable, and a message sent while the link is down goes out when it is
back: its bubble keeps its spinner meanwhile, and the 15 seconds before
"Delivery unconfirmed" start when the link returns. While the status is `reconnecting` a destructive confirmation is
cancelled rather than answered. Only a daemon that never answered (`offline`
on an app page) gets the full-window card in `src/app/connection-lost.tsx`,
with the page `inert` behind it: there is nothing of that daemon to show
yet. The connect and onboarding screens handle first contact themselves, so
neither covers them.

The RPC client is `@hermes/shared`'s `JsonRpcGatewayClient` wrapped in
`src/lib/rpc.ts`. Events arrive as notifications with method `event`;
`src/lib/events.ts` routes them by `params.session_id` to the transcript
store and by `params.type` for global events (`hexbot.*.changed`).

## Authorized startup cache

IndexedDB keeps a roster, recent room logs, and the last 50 opened chat histories
per daemon address. A cold launch reads none of this personal data until the
WebSocket has authenticated and `hexbot.info` has verified the install identity.
An identity change discards that address's old cache. A cold offline launch stays
empty until authorization succeeds; an already authorized view can keep its
messages behind the disconnected overlay.

Cached sections and bot recents carry no live session IDs. Running turns, cards
and activity are always read from the daemon. Chat routes still resolve the
canonical chat, and every open performs its normal history read and pending-card
reconciliation. The cache fills the wait after authorization, then the network
snapshot replaces it using the existing input and fragment identities. A retained
transcript takes precedence over cached rows during reloads. Inputs submitted
during a read cannot be matched to older occurrences by text alone.
Cached and fresh history use the same projection to hide interrupted kickoff prompts.

Each cached history keeps a recent suffix of at most 500 raw rows and 512 KiB
of JSON, with an oversized row omitted. Older history remains on the daemon.
Completed turns refresh kept histories after a two-second debounce. Whole
read/fetch/write operations are serialized per connection and chat; cache writes
alone would allow a slow old response to replace a newer snapshot. Invalidation
is checked again after persistence, and queued writes check it before committing.
Removing a section invalidates its pending reads and writes, even if listed again.
This client uses full-history reads, so it also works with daemons without history
cursors.
Room logs resume only from a verified contiguous baseline; a live event alone
never establishes one. Startup fetches and restores logs for at most 20 recently
active rooms; opening another room reads its log on demand. Persistence keeps only
those 20 logs, with each retained tail bounded by the same row/byte caps. The
fresh roster is published before optional log reads; each log succeeds or fails
independently. Room, section, and bot catalogs reserve authority order before
each request. Mutation replies retain that order, so a held response cannot outrank a newer
tombstone, list, lookup, or successful mutation. Lists account for pending IDs
absent from memory too. Older lists cannot delete a chat created while they
waited; newer lists invalidate older cold lookups even when the result is empty.
Cache restoration captures catalog authority before reading IndexedDB and fills
only IDs still unproven by the network. Cache readiness never establishes absence.
Room views observe explicit present, gone, or discarded outcomes, so concurrent
settings and conversation reads cannot mistake a superseded reply for deletion.
Live deletion, departure, archival, and membership updates invalidate older reads
and optional logs. Read acknowledgments only advance existing member read
positions; they never supersede pending history or overwrite room metadata.
Opening a room publishes its log without waiting for a best-effort acknowledgment.
Delayed permission failures also retain their original request order.

Roster subscriptions start after authorization. Persistence waits for the room
list, independently of optional logs or other startup reads. Queued roster and
log writes also check the room state they captured before committing.
Each roster write prunes persisted logs for deleted, departed, and archived rooms,
including rooms removed while the client was offline. Full section lists also
scan persisted history keys and the recency index, pruning disk-only deleted
chats while preserving work started after the list request. Cleanup uses the
active authorization generation, just like other cache writes.

A discarded startup room read is not evidence that the room is gone. Room views
retry when the connection opens, and only a current connection's completed read
can send a missing room back home.

Teardown invalidates pending cache work and stops roster subscriptions. A ticket
401, gateway revocation, or rejected device key also clears cached data and
personal stores. Queued writes and history replies cannot restore it afterward.
The cache is best effort: blocked IndexedDB or quota failures leave normal
network loading in place.

## Stores (zustand)

- `connection`: target, status (`idle | connecting | connected |
  reconnecting | unauthorized | offline`), `link` (`up | down`, the socket
  under a connected app), attempt count, daemon info.
- `bots`: map by name, from `hexbot.bots.list`; refreshed on
  `hexbot.bots.changed`.
- `sections`: map by id, per bot; refreshed on `hexbot.sections.changed`;
  `liveSessionId` per open section.
- `transcripts`: per live session id: ordered messages, streaming buffer,
  pending tool calls, pending approvals, usage. Messages are
  `{id, role, text, streaming, toolCalls, attachments, createdAt}`; a tool
  call is `{toolId, name, args, result, status, startedAt, durationS}`.
- `settings`: deployment settings from `hexbot.settings.get`, providers,
  network, devices.
- `ui`: theme, right panel open, sidebar width, last opened section, all
  persisted to localStorage.

Only the transcript store is hot; everything else is small.

A catalog live ID does not mean its history has loaded. Only `sections.open`
registers a chat as loaded; list refreshes and canonical lookups leave that
registration alone. A report reload drops that registration, including when
the chat is offscreen; the transcript stays on screen until the next read
replaces it, and is dropped only if it is still empty. Concurrent history opens share a request and reread
if another report invalidates the snapshot before it arrives.

Roster selections and Dream log entries resolve the daemon's canonical chat
on activation. Older daemons use the same explicit chooser and persist a pick
before opening it. Later navigation, unmount, or a daemon change cancels the
lookup before any further writes or navigation. Mobile omits a chat row's preview
when multiple preserved owner conversations make its source uncertain.

## Event mapping

| event | store action |
|---|---|
| `message.start` | begin assistant message (streaming) |
| `message.delta` | append text |
| `message.interim` | append commentary text if `already_streamed` is false |
| `message.complete` | finalize, attach usage, call `hexbot.sections.touch` |
| `reasoning.delta` | append to the message's reasoning trace; the conversation never shows it |
| `thinking.delta` | replace the daemon's status line (a wait notice); spinner copy is dropped |
| `tool.start` / `tool.complete` | add or resolve a tool call in the current assistant message; the running one, with its arguments, gives the live status its words and the face its mood (`lib/work-label.ts`) |
| `approval.request` | push an approval card (session scoped) and notify; one with a `form` is the sign-in card, answered with the username and password, the key card (`kind: "vault_secret"`), answered with `secret` and `passphrase`, or the plugin card (`kind: "plugin"`), answered with `values` and `provider` |
| `approval.resolved` / `approval.expire` | show that card's answer / drop it while unanswered |
| `clarify.request` / `clarify.resolved` / `clarify.expire` | push a question card / show its answers / stop it asking the daemon: until you write after it, its answer goes as your next message |
| `status.update` | header status line; `checking` replaces the live status with "Checking this step" until an empty `checking` line |
| `session.info` | update section's model and provider chips |
| `session.usage` | usage badge |
| `error` | inline error row |
| `hexbot.vault.changed` | refresh Settings, Vault while it is open |
| `hexbot.reactions.changed` | replace one message's reactions in `stores/reactions.ts`, by its history row; `input_id` finds your own message before it is read back from history |

Sending: `prompt.submit {session_id, text, attachments}`. Each file is
staged the moment it is dropped, picked or pasted, with `image.attach_bytes`
(images), `file.attach {data_url, name}` (other files) or `pdf.attach`, one
at a time (`app/conversation/draft-files.tsx`), in 192 KiB
`attachments.part` calls, so the chip's percentage is what the daemon has
confirmed and one part arrives well inside the daemon's 75 s silence limit
even at 100 kbit/s; the attach call then names the upload. A daemon without parts
cannot take a file back either: there the file stays on this device (`kept`)
and goes whole with Send, as before; only media and PDFs preview from the
local copy. A file taken out while it is on its
way sends no more parts. Send waits until every file is staged in
the chat's live session in this daemon process (`replay_epoch`); a reopen or
restart stages them again, and a file taken out is taken back with
`attachments.remove`. Stop: `session.interrupt`.

## Routes

- `/` redirects to the last opened section or to onboarding.
- `/b/$bot/s/$section` the three-column app.
- `/connect` pairing and address entry.
- `/onboarding/*` first-launch steps. The root layout also sends a connected
  user here once when their About you was never written, so the init page
  (name, what you do, preferences) runs at startup for existing installs too.
- `/settings/$tab` rendered as a dialog over the current route.

## Electron bridge (`window.hexbot`)

Closing the app window keeps its page and daemon connection alive in both
editions. Full keeps an app-owned daemon running; Client keeps receiving
notifications from its remote daemon. Chromium keeps its default background
throttling. A `message.complete` with `chat: true` (a bot's own chat, sent to
every client) requests one native notification with the turn's last words,
whichever chat the page shows, unless the turn failed (its Stopped
notification says so) or the bot's Notify me is off. Every notification goes
through `lib/notify.ts`, which shortens the text to 1,000 characters and stays
quiet only about the chat on screen while Hexbot is in front: the roster names
that chat (`setShownSection` in `lib/page-visible.ts`), the app passes
`backgroundOnly` for it and the main process checks the window's focus at
delivery time; a browser tab checks `document.hasFocus()`. A window left open
behind another app, or another chat, still notifies. Clicking a notification
opens the chat; the main process keeps the newest notifications referenced,
because Electron drops the click of one nothing refers to. Settings,
Notifications holds this device's permission and a test, the phones that take
pushes, and each bot's Notify me; a banner under the chat's header asks once
per device to turn notifications on. A chat is marked read only while the page
is focused, so a window behind another app leaves a reply unread for the
phone push.

The app cannot read its system's permission. macOS asks once whether Hexbot
may notify, the first time the app touches notifications; until Allow is
chosen it shows nothing the app sends and still reports each one as shown,
and a question left unanswered, or gone because the app quit, is never asked
again. So the main process touches notifications as the window opens
(`askToNotify` in `notify.ts`), which puts the question in front of the user,
and the page takes the user's word instead of the system's: the banner's
Enable sends a test and asks whether it appeared. Yes ends the banner
(`confirmed`); No offers the system's notification settings and another test.
Settings, Notifications has the same test and button.
macOS hides the window as before. Windows hides it to the tray, or minimizes
if tray setup fails. Linux always minimizes, because a tray object does not
prove that the desktop displays an icon, including on GNOME without a tray
extension. Use the dock or task switcher to restore the same page. The app
also restores it when it receives an activation or second-launch event, or
when you use the tray. Delivery of activation and second-launch events on
Linux depends on the desktop; GNOME Wayland has not been verified.
Windows and Linux have File > Quit as well as tray Quit.
Explicit quit, updater installation, Windows session end, and macOS/Linux
shutdown bypass close interception. The app never delays OS session events.
Desktop state patches are serialized per file so concurrent bounds and
settings changes preserve one another.

Exposed by the preload with contextIsolation on:

- `platform`, `version`, `isPackaged`.
- `daemon.status()`, `daemon.start()`, `daemon.stop()`,
  `daemon.onProgress(cb)` for the local runtime install and start.
- `daemon.localToken()` reads `~/.hexbot/local-device.token`.
- `pair(host, port, code, deviceName)` performs the password-login from
  the main process and returns the device token.
- `notify({title, body, sectionId?, backgroundOnly?})` shows a native notification;
  background-only requests stay silent only while the window is shown, not
  minimized and focused. Clicking focuses the window and navigates.
- `openNotificationSettings()` opens the system's page for Hexbot's
  notifications: System Settings on macOS, at Hexbot when the bundle id is
  known, and Windows Settings. It rejects on Linux, where the page hides the
  button.
- `openExternal(url)`, `pickFiles()`.
- `updater.state()`, `updater.check()`, `updater.download()`, `updater.install()`,
  `updater.setChannel(track)`, `updater.onStatus(cb)`. `stores/updates.ts`
  mirrors the state; `app/update-pill.tsx` shows it in the roster.
- `service.install()`, `service.status()` for launchd or systemd.

In a plain browser `window.hexbot` is undefined and the UI hides the
native-only controls.

## Testing

- Unit: stores and event mapping with recorded event fixtures; the RPC
  wrapper against a fake WebSocket.
- Component: composer, transcript rendering of streaming and tool calls,
  approval card.
- End to end: Playwright drives the packaged Electron app against a
  daemon started in a temp home with a stub provider: connect, create a
  bot, send a message, see a reply.

Ordinary bot-chat URLs resolve the daemon's chat before showing history or enabling
input, including restored URLs and already-loaded live IDs. Explicit teammate
threads keep their own route and accept only answers to existing approval and
question cards. Metadata or open failures offer Retry. The same
navigation and daemon guards cover closing bot settings, so a late lookup cannot
pull the user out of a later room or route. Mobile Pulse opens a waiting teammate
thread's approval or question on its own live ID; the web roster's waiting row
opens the thread's route from `status_detail.peer_bot` and `section_id`, and a
notification for a thread finds its bot through the same status or
`include_threads`. Ordinary bot taps still open the canonical owner chat. Reconnects discard old chooser state, and a fresh
modern capability never accepts a stale ordinary chooser row as canonical.

Closing settings for a deleted bot clears only that bot's remembered chat and
leaves through the normal Home route. A later navigation or daemon change
cancels that exit, including while chat selection is waiting.

The mobile app rides out a dropped socket the same way (`MobileSession`
gives the shared client its `reopen`): the session stays `connected`, nothing
is read again, and after 1.5 seconds the list's banner says "Reconnecting to
<daemon>…". Coming back to the front checks the socket at once. Its chats
read ahead of time are asked for with `background` too. Only a connection
that really ended goes `offline` and reconnects.

Mobile reconnect resolves an ordinary owner route through the daemon before
restoring history or enabling input, even when its old row still exists. A
failed lookup keeps input closed and offers Retry. Explicit peer threads and
rooms keep their own routes; older daemons keep their remembered explicit pick.

Onboarding's initial decision, Continue retry and first-bot creation use the
same route and daemon guard. Leaving that visit prevents later chat selection,
remembered-selection updates, navigation and bot introduction from its replies.
