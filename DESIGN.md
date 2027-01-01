# Hexbot design

What we build and why. `AGENTS.md` says how to work in this repo and
defines the words used here. When code and this file disagree, fix one of
them in the same pull request.

## 1. Product

Hexbot is a free, open-source alternative to hosted assistants such as Grok
Bot. Named bots, each with a face, a model, skills and its own memory, do
real jobs for one person, adapt to them, and get better over time without
being asked.

- **Growth is invisible.** A bot learns from its chats, notes and dreams.
  The app never shows a "learning" UI; the bot just behaves better.
  Memory, Notes and Heartbeat stay where they are for anyone who looks.
- **Self-hosted.** A Rust daemon runs the bots on the user's own computer.
  The desktop app, a browser and the phone app are clients of it.
- **Any model.** Every core provider works. Users pay their own provider
  costs; Hexbot provides no tokens.
- **One person per daemon.** No invites, roles or other accounts. One
  person may run several daemons and switch between them.
- **Desktop first, phone as an equal client.** Screens are designed on
  desktop. The phone app has every feature the desktop app has, except
  hosting a daemon.

## 2. Design language

Simple, capable, alive. We reference Grok Bot's layout and interactions
closely and use our own type, icons and faces. A design language of our
own comes later; until then, consistency beats novelty.

### Look

- **Neutral.** The chrome is greys, black and white. There is no signature
  colour. Unread dots, links, focus rings and selection use the text
  colour. Purple marks a bot waiting for you. Red, green and amber signal
  errors, success and warnings.
- **The faces are the colour.** Each bot's face and colour is its identity.
  Faces and Voice bars can animate while active. Brief transitions can
  show where a sent message or file goes, or how a card becomes its result.
  Keep the chat anchored. When a side panel slides in or out, wrap the chat
  once at its new width. Keep the panel's contents in place until it leaves.
  Never animate a copy of a secret field. With Reduce Motion, show the
  destination immediately.
- **Liquid glass on every surface.** Desktop, browser, iOS and Android.
  Glass is for floating controls: top bars, the composer, menus, popovers,
  the home dock. Content always sits on solid colour. With Reduce
  Transparency, glass falls back to a solid chrome colour.
- **Flat, not boxed.** Structure comes from whitespace, hairlines and one
  level of rounded cards. Never nest cards.
- **Rounded.** On desktop, the chat and the list float as panes (radius 22)
  inset 7px on a grey canvas. On phones, the list and conversations fill
  the screen edge to edge. The buttons clear the status bar and home
  indicator. Content scrolls under the floating controls with a soft edge.
  iOS 26 shapes the blur around the glass. Other platforms fade into the
  screen colour. Search and the composer stay just above the keyboard.
  When a phone folds, rotates or shares its screen with another app,
  the attachment and model menus stay within the window and scroll if needed.
  A field being edited on a card stays above the keyboard.
  Rows in a list are rounded tiles (radius 12) that fill on press
  or selection. Settings rows lead with a 28px icon chip. The composer is
  one glass pill holding the attach button, the field and Send. Switches
  are black when on, never tinted.
- **Notices** sit in one card just above the composer, never as a toast
  over the screen. The card is flat: solid surface, hairline, no tint, no
  timestamp; only its icon carries the status colour. The title says what
  happened, the detail says what to change, and the first button goes to
  the fix ("Change model"); Retry is plain text. Provider errors are put
  in plain words (`apps/web/src/lib/explain-error.ts`). Why you can't send
  yet goes in the message field's placeholder.
- **Type:** the system font, 14px base on desktop, the platform's body size
  on phones. Monospace for code.
- **Tokens:** every colour, radius and shadow is a token
  (`apps/web/src/styles/tokens.css`, `apps/mobile/src/ui/theme.ts`). The
  two files hold the same values under the same meanings; change both
  together. No raw colours in components.
- **Copy** is short, concrete and uses glossary words. No "seamless", no
  exclamation marks.

### One component set

- Desktop's components are the reference: button, icon button, input,
  switch, select, segmented control, menu, dialog, row, group, card, chip,
  avatar, top bar. The phone app has the same components with the same
  look, sized for touch (`apps/mobile/src/ui/`).
- Hexbot draws its own top bars, back buttons, sheets, menus, fields,
  switches and segmented controls on every platform. The phone app never
  uses the system's navigation bar, toolbar items, context menus or form
  controls for these.
- Only what the operating system must own stays native: the list beside
  the chat on iPad and iPhone Duo, the keyboard, the share sheet, the photo
  and file pickers, and permission prompts.
- A component appears in both apps or in neither. Port the behaviour, not
  the markup: the apps share wire types and pure logic, not components.

### Screen anatomy

- **Desktop:** the sidebar list of chats and rooms beside the open chat.
  Settings, a bot's settings and a room's settings open as one glass window
  over the app, with a sidebar of sections. Editing one thing (a bot's name
  and face, a new plugin) is a smaller dialog.
- **Phone:** the home list, then pages that push in from the right. Every
  page has Hexbot's top bar: a round glass back button on the left, the
  title in the middle, at most one action (such as Save) on the right.
  Editing one thing is a sheet. Settings sections are the same sections as
  desktop's sidebar, in the same order with the same names and icons.
- **Phone home:** one list, newest first, the primary bot pinned. Your
  initials at the top left open Settings. The dock at the bottom holds + (new
  bot, new room) and Search. There are no tabs and no other home buttons.
- **Search everything:** the search box over the list, on every client,
  finds bots and rooms by name, then messages, files and visuals in every
  chat and room, newest first. The daemon searches (`search.rs`); every word
  must appear, and case and accents do not matter. A result opens its chat
  or room on that message, however old. Threads between bots, jobs,
  dreams and archived rooms stay out. Search inside one conversation stays in
  that conversation.
- **Chats and rooms** open on the newest messages. Scrolling up
  loads earlier messages a page at a time and keeps the reader's place.
- **Status** is shown where it happens: a face's mood, "Waiting for you" in
  the list, and notices stacked above the composer. Waiting clears as soon
  as the last question or approval is answered or expires, even if the bot
  is still working. There is no separate status page.
- **A running turn is the normal state.** Every element renders correctly
  mid-turn. One line at the foot of a turn says what the bot is doing
  ("Searching the web for CER dates"), built in the app from the running
  step, so it costs no tokens. On personal computers, terminal and Computer
  Use steps name the computer while they run. Between steps, or when a chat
  opens partway through a turn, the line says "Working…" until the next step
  or reply. During a summary it says "Summarising older messages…", even
  when the chat reopens. The line goes away when the turn ends. A card the
  bot waits on sits above the line. Nothing sits under it.
- **An answered approval** leaves one small line under the message, in line
  with its text: what you chose and what it was for. The line unrolls in
  place, with no box: its first line never moves, the rest of the command
  follows it, then the reason and the saved rule. On phones the newest
  message holds its place instead, so the line rises as it opens. In a room
  the card just goes.

### Settings map

The same on desktop and phone:

| Group | Sections |
| --- | --- |
| Models | Providers, Usage |
| Bots | Plugins, Vault |
| Connections | Devices, Hex Connect |
| You | Memory, Voice, Approvals, Notifications, Appearance |
| App | Updates, Privacy, About |
| Advanced | Diagnostics, Experimental |

Voice appears once it is installed from Plugins, and the microphone once a
provider is chosen there. Usage appears when the
daemon supports it. A bot's settings are likewise one list of sections,
the same on both apps.

## 3. Plugins and devices

- **My plugins** groups installed MCP servers, skills, connected services
  and shared device services. A service appears as soon as a device offers
  it, even before the first grant.
- **Discover** is the marketplace. Search by service, collection, author
  or skill. Install a collection or select individual skills. The daemon
  downloads the pinned source only on install and verifies it before
  saving instructions, scripts and references together. MCP servers stay
  in Discover so a second account gets its own name, credentials and bot
  access. Marketplace installs start with no bots. Discover also offers
  custom servers, skill creation and services to connect.
- **Plugins** are what bots can use: connectors (a service such as Gmail,
  Notion or web search), MCP servers, and skills. The user chooses which
  bots get each installation on the daemon. Installing
  or turning one on always asks the user, even in Bypass. When the primary
  bot changes access for several bots, show one card per plugin. List only
  the bots whose access would change. The user can deselect any of them
  before approving. Freeze that list when asking, even for “all bots”.
  Setting up a connector saves and tests it in one step. Ask only for
  the fields it needs. SearXNG with no URL runs on the daemon's computer.
  What the test found stays on screen until the user clicks Done; an edit
  returns to the test.
- **MCP server sign-in.** A server that signs in through a browser (OAuth)
  says so by itself, and reaches no bot until the user signs in. Sign in,
  Sign out and Sign in again sit on the server's own page. The daemon keeps
  the sign-in, bound to the server's address, and renews it as a bot's turn
  starts, never partway through. Bots never see it and can't start one.
- **Devices** shows the daemon computer, the bots’ shared Linux desktop
  and every paired client, including those sharing nothing. Map and List
  show the same devices. Desktop apps report their hostname at each
  connection, even with all sharing off. Phones use the name their OS
  makes available. Keep a custom label and show the hostname beside it.
  Signing in again with the same verified key
  and address keeps that sign-in and its grants. A LAN pairing and a
  Hex Connect sign-in remain independently revocable. Two operating systems on one
  laptop have separate identities. Group offline browsers and older
  sign-ins for the same key or default name under Other sign-ins unless they
  have sharing or access configured. Search and revocation include them.
  A device can have several live connections. Its Connection tab shows the current route,
  latency, standby routes and failed probes. Paired apps check only addresses
  advertised by the daemon. Verify a signed challenge before using a new
  route. Prefer the lowest latency at connection time and preserve a live
  chat. Switching from HTTPS to a direct HTTP route requires a fresh
  signed check of this pairing’s opt-in before sending credentials.
- **Sharing** has two decisions. The owner offers a capability on a device,
  then chooses which bots may use it. The same grants appear under the
  device, the plugin and the bot. A Mac can share Notes with one bot
  without sharing a terminal. Phones can share calendar and location.
  The phone supplies its time zone with Calendar. Freeze default time ranges
  before asking for approval so the request covers exactly the dates shown.
  An unavailable source keeps its grants and the owner can revoke them.
  Older device plugins cover all sharing devices until the owner narrows
  them. Revoking one source preserves the other known sources, including
  those offline. A named source must never silently resolve to another device.
  A preferred source wins among available, authorized devices when the
  user leaves the choice open. A preference grants no permissions.
- **Bot access** is per bot and device. Custom uses individual grants.
  Full Access follows every service the device shares now or later. No
  access suspends the bot's permissions without deleting them. The device
  switch pauses all bots. Neither changes approval mode or OS consent.
- **Environments** are the computers a bot can work on. A new Full or
  Headless install defaults to one shared Linux VM. Without a VM, an
  explicit installer choice enables the host terminal with Auto checks.
  Give each bot a working folder and keep screen access separate. Missing
  VM dependencies never grant host access. A paired desktop
  can share its screen independently of its terminal. Custom screen
  access requires the Computer Use plugin. Ask before enabling it for
  a bot with other assigned screens. Phones
  and tablets never offer a screen or terminal.
- **VM apps.** A bot with terminal access to the bots' computer can start
  a web service on its loopback interface under the usual command approvals.
  The chat keeps a link to that launch. Only opening it creates a tunnel,
  using the client's current route to the daemon. Desktop opens an isolated
  window on a temporary local port. Browsers and phones open a sandboxed
  page through the daemon. Never forward the daemon's credentials to an app.
  App access expires after one hour and depends on the client's sign-in
  and the bot's terminal grant. Reopen the chat link for another hour.
  Closing a preview leaves the service running until stopped in the VM.
- In a private chat, a bot with Computer Use can ask for a screenshot or
  window list from a named paired computer already sharing its screen.
  Ask even in Bypass. Allow once covers just that read. Always allow
  gives that bot screen access on that computer, with the usual app
  approvals. The bot can continue on it immediately. Keep the prompt and
  default computer unchanged until the next message. After reading a
  paired screen or window list, ask before sending a message to another
  bot in that turn, even in Bypass.
- **Activity** shows recent device requests from the running daemon.
  Keep only time, bot, action and outcome. Stop can cancel a pending
  request to a paired device. Do not store arguments or results here.
- The chat **+** menu uploads copies, shares live folders on supported
  daemon computers and paired desktops, or names a device in the draft.
  Dropping files or folders on a bot chat attaches copies without giving
  the bot access to the originals. Each file gets its own attachment.
  Inside folders, skip files and subfolders whose names start with a dot.
  On a paired computer, use the native picker to offer a folder to this
  pairing. The owner can assign that folder from any client. Keep the
  absolute path on the source. Sharing a folder grants no terminal or
  screen access. Shared folders include
  existing and future subfolders and allow changes to the originals.
  Existing file protections still apply. Paired Windows folders are
  read-only in Auto and Manual. The chat picker keeps offline devices
  searchable but disables them until they reconnect. Choosing an online
  device adds its name and stable ID to the draft without changing access.
  Bot settings and Devices both revoke access. Screenshots share only
  the selected pixels. Choosing an enabled skill or plugin inserts a
  request into the draft using the bot's existing permissions.
- Ask about missing access in the owner's chat, including in Bypass.
  Allow once covers the requested read, Always allow saves a grant to the
  named source, and Deny refuses the request. The device tool only waits
  for an offline service before sending work, never after dispatch.
- Heartbeat and private Dreaming may use the bot’s standing read grants.
  Preserve job restrictions and keep private device reads out of room dreams.
  For a teammate, ask the owner in the sending bot’s private chat. Consent
  covers one result or future reads of the named service on that device
  in that direction. The recipient gains no independent device access.
  Let the owner revoke the transfer in Devices, Bot access.
- On phones, **Apple Health** groups all health categories under one entry
  in Devices and Plugins. On iOS, **Share Apple Health** starts with no
  categories selected. Choose categories and bots separately for each
  pairing. Turning it off pauses all reads and keeps the choices.
  Bots read on demand while the app is open. Keep device switches separate
  from HealthKit authorization and never infer consent from an empty result.
  Today’s summary has its own switch for steps, active energy and average
  heart rate, including synced Watch data, in a bot's own chat.
- Device availability and routing never change a conversation's prompt.
  Resolve and check a bot's device permissions on every call.
- **Floating primary bot** is on by default in the desktop app. Settings,
  Appearance turns it on or off on this computer. While another app is in
  front, show only the primary bot’s movable face. Dragging moves the face.
  Clicking it starts selection with a crosshair and highlights the window
  under the pointer. Click a window or drag an area to attach one screenshot
  in a single-line message bar. The bar takes focus with a removable
  thumbnail. Escape cancels either step. Only Enter or Send with text opens
  the mini chat and sends the question with the remaining selection. Keep
  other drafts separate, including files already uploaded for a later send.
  If delivery is unconfirmed, keep the screenshot out of later messages
  even after the user leaves and reopens the chat.
  Preserve interrupted room text and draft files across a reconnect to the
  same daemon. Keep the current chat’s file editors mounted as the window
  resizes, including unsaved edits. Never substitute the display or a
  different window.
  Expand opens the full chat. If an upload fails or the user leaves during
  upload, keep the question and screenshot available to retry or dismiss
  in the original chat. Do the same if an older daemon rejects the question.
  Keep failed questions in memory across temporary disconnects. Offer retry
  only when the same daemon and primary bot are back. Returning to the chat
  never retries a failed send. Close returns to the face.
- **Window screenshots on this Mac** lets you set a global shortcut in
  Settings, Devices. Capture the active window before bringing Hexbot
  forward. Focus the open bot draft, keeping its words and files, or
  return to the last bot chat. **Attach recent window** in the + menu
  selects the frontmost visible window outside Hexbot. Capture by window
  ID only. The app name, icon and window title stay on the Mac.
  Screenshots stay in the draft until Send.
- **Choose window or area…** freezes the display at full clarity. Hover to
  outline a window and show its app and title. Select the whole window,
  drag a rectangle or choose the entire display. Hold Command to add more.
  Preview the selections before attaching them to the draft.
- On a Mac, **Hexbot Computer Use** owns the permissions for bots to see
  and control the screen. The permission guide offers that helper to drag
  into both lists in System Settings. Show **Allowed** under **Computer
  Use permissions** when the helper confirms both grants. Bot access is
  a separate choice.
  On a Headless Mac, `hexbot devices permissions` prints the helper path
  for the running service. Window screenshots you attach yourself still
  use the desktop app’s own Screen Recording permission.
- During Computer Use on a personal desktop, show the bot’s colored
  pointer and face at the action. It ignores clicks and fades when idle.
  On a Mac, let a bot choose a display or a window. A covered window
  can accept supported Accessibility actions without taking focus. Check
  the window and app again before acting. If a control is unavailable,
  stop. Bringing a window forward or moving it is a separate action.

## 4. Bots

- **Bot:** a profile with a soul (`SOUL.md`), memory (`MEMORY.md`), daily
  notes, skills, a model and an approval mode. No cap on bots.
- **New bot:** the face itself opens and closes the shape and colour picker.
  A shuffle icon beside it picks another face at random.
- **The hexagon** is Hexbot's own shape. HexBot starts as one, in a random
  colour. In the phone app, empty screens show the mark from the logo in the
  text colour. The faces on its connect screen are all different, with the
  hexagon on top.
- **Default model:** setup and Settings, Providers let you choose a model,
  its reasoning level and Fast mode where available. New bots on that model
  start with those choices unless you override them. Existing bots keep
  their settings. Changing the default model resets reasoning and speed.
- **Chat:** one ongoing conversation per bot, like a contact. It never
  ends; older messages are summarised. In a long chat whose prompt cache
  expired, the next message starts a short summary. If the history still
  fits, give that summary 20 seconds, then carry on with the original
  context. New messages queue during a summary. Stop and Recall still
  interrupt it. Deleting the bot deletes the chat.
- **Questions and Vault requests** leave the bot free to work on independent
  steps. When it runs out of work it waits without polling. Each answer
  resumes the same turn, even if other cards are still open. A Vault card
  returns only the saved item's details or an error. Actions that require
  approval still wait for it.
- **Duplicate bot:** copies the soul, face, model, skills and tools under a
  new name. It never copies the chat, memory, notes, scheduled jobs, Discord,
  WeChat, shared devices or Vault items given only to the original. **Copy
  plugin access** is off each time, so a copy reaches no account unless the
  user says so. Computers are those a new bot gets, less any the original does
  not have. The primary bot cannot be copied, and a copy of a bot in Bypass
  follows the daemon's approval mode.
- **Delete bot:** type the bot's displayed name exactly, including capitals
  and spaces. On success, desktop fades from settings to a remaining chat
  and the phone dismisses the card over the updated list.
- **Prompt caching is sacred.** Each conversation is one persistent Pi
  session with a cached prefix. Never mutate past context, swap tools or
  rebuild the system prompt mid-conversation. Exceptions: after a
  compaction the prompt is refreshed if the next request starts a new run;
  when a bot's tools, servers or environments change, its chat is rebuilt
  once at its next message (`tools_stale` in `runtime.rs`). Rooms, threads,
  jobs and delegates keep what they started with.
- **Memory:** soul and memory are injected every turn, each with a
  character limit (defaults 4,000 and 2,200). Notes are one file a day,
  never injected, deleted after 30 days. About you is one text per user,
  written only by the user, read by every bot.
- **Dreaming:** daily (default 03:00) each bot reads what was said since its
  last dream and folds what lasts into memory with its own model. It never
  touches the soul or About you and posts nothing in the chat. Summaries
  written with tool output in view are untrusted input.
- **Heartbeat:** every 30 minutes each bot works through its own
  `HEARTBEAT.md` checklist without its chat history, read-only, and posts
  in its chat (with a notification) only when something needs the user.
  An empty checklist runs nothing.
- **Scheduled jobs** run unattended: they cannot write memory, notes or the
  soul; what they want remembered is a proposal the next dream reviews.
- **Primary bot:** HexBot, created by onboarding, cannot be deleted. In its
  own chat only it can manage bots, rooms, jobs and settings; deleting
  anything and changing settings, approval modes or working folders always
  ask, even in Bypass. Credentials and network settings stay with the user.
  HexBot can read every bot's schedule in one request and change a room's
  whole group in one step. Replacing the group keeps the room and its
  history. An empty group cannot stand in for deleting a room.
- **Bots talking to bots:** bots are not each other's subagents. A bot asks
  another only for context the other likely has, in a private one-to-one
  thread the user can open. It passes on work only when the user asks.
  The asked bot puts a question for the asking bot in its reply
  (`clarify` with `to` set to that bot): no card, no notification. Only
  a question for the user is a card that notifies them.
- **Rooms:** a group chat. An @-mentioned bot answers; an optional main bot
  answers when nobody is mentioned. Limits per human turn (eight bot turns,
  token budgets) stop runaway rooms. A bot tagging a person (`@user` or
  their handle) waits, and notifies the owner as a card does; a bot
  tagging a bot asks that bot, question or not, and notifies nobody.
  `rooms.rs` decides who speaks.
- **Discord rooms:** a bot joins Discord as its own app. People there are
  not the owner, so a Discord room stays Manual with no main bot, and its
  bots get notes, the web and their server only.
- **WeChat:** the user scans a QR code and the bot is reachable in their
  WeChat, through WeChat's own bot feature. Only the person who scanned can
  write to it, so it is the owner in the bot's one chat, not a room. Replies
  to what came from WeChat go back there as text; approvals are only given
  in Hexbot, and a question can be answered in either.
- **Mail and messages** are drafted as cards in the bot's chat; only the
  user sends. No approval mode lets a bot send email on its own. The user
  can send a draft from any mailbox the bot has on; the daemon offers them
  on the card and takes no other. A reply sent from another mailbox is a
  new email, and the card says so.
- **Reactions, tags, visuals, shared files:** a chat shows what bots say,
  not how they got there. Files a bot touches while working stay out of
  the chat; it shares the ones the user asked for. Chats and rooms show the
  words as they arrive and keep one copy of the finished reply.
  Pictures, video and audio keep the same space while loading, playing or
  retrying, even when a cached chat opens. History carries picture sizes
  so a picture fits its space from the start. The daemon caches a small
  first frame for each video when FFmpeg is available. Select a video or
  audio clip to load its player. Visuals load separately and can be retried
  in place. History keeps references to photos you sent so they open on
  other clients.
- **Quotes** say what the next message is about. Right-click a message, or
  hold it on a phone, for its menu: a row of emoji on a bot's message, Reply,
  Copy and what else it offers. Selecting words shows a plus, **Add to
  message**; on phones it is Add, in Select text. Quotes wait above
  the composer, several at once, and go ahead of the words as a Markdown quote
  naming who said it (`apps/web/src/lib/quotes.ts`), so any model reads them
  and nothing already in the chat changes. A quote alone can't be sent, and
  Copy on a sent reply takes your words without the quotes. In a room, a reply
  to a bot is for that bot unless the words mention another; a bot named inside
  a quote is not called. A chat you can only read offers Copy.
- **Visuals** run directly in the chat on every client. They fill the chat
  column and grow with the page up to 2,000 pixels, then scroll inside it.
  Expand opens a second view beside the chat or in a sheet on the phone.
  Both views use a neutral page in light and dark mode. The bot's colour
  appears only behind the icon next to the title. The title appears once.
  The app supplies CSS variables for readable text and labelled charts.
  Secondary text has at least 7:1 contrast and status and series colours
  at least 4.5:1 on the page and both raised surfaces.

## 5. Architecture

- **Daemon** (`backend/hexbot-core/`, Rust) owns storage (`~/.hexbot`),
  rooms, tools, approvals, scheduling, providers, the WebSocket API and the
  web UI. **Pi** (`backend/pi-runtime/`, pinned) runs the agent loop; the
  private extension adapts tools and events. Complexity belongs at these
  boundaries; handlers and components stay plain.
- **Tool calls.** Let bots ask for related items together, such as reading
  several skills or sharing several files. Return enough context for the
  next decision. A browser click can return the updated page, and a bot
  that knows its next step can skip that snapshot.
- **Clients:** the React bundle in `apps/web/` runs in Electron
  (`apps/desktop/`) and in browsers served by the daemon. The Expo app in
  `apps/mobile/` reuses `apps/web/src/lib/types.ts` and talks through
  `apps/mobile/src/core/useMobile.ts`.
- **One socket, made for a bad link.** Every client speaks JSON-RPC over one
  WebSocket at `/api/ws`, extended by `hexbot.*` methods. A request carries
  a key and runs once however often it is sent. Events have a position, and
  a new socket resumes from the last one seen. A phone can do the same after
  a brief sleep. A socket can die without closing, so the client checks one
  that has gone quiet when it sends, and when the computer wakes or the
  network changes. It replaces the socket only if the daemon answers a new
  request while the socket stays silent, and never waits for an address that
  does not answer. The client tries for 30 seconds and gives the first new
  send during a drop a fresh 30 seconds. Retrying an unconfirmed message
  keeps its ID in both chats and rooms. A second draft stays separate
  until the first send is confirmed or discarded.
- **Send less.** On a remote link, clients can ask for compressed answers
  and repeated pieces of a streamed reply can share the message's identity.
  Uploads start small and grow with the link. Tool screenshots stay with
  the bot unless it shares them. The wire types in
  `apps/web/src/lib/types.ts` are the protocol reference.
- **Notifications.** Only the chat or room in front of the user stays
  quiet. Other bots can still reach them. A covered conversation or an
  unfocused window cannot mark a message read. Each bot's Notify me switch
  applies across devices. Messages between bots stay quiet.
  Settings, Notifications offers 20 sounds and Silent for each of four
  events on this device. A reply after a successful tool call in a chat or
  room, or a scheduled result, is Task complete. Other replies and
  heartbeat messages are New message.
  Questions and approvals are Waiting for you. Errors are Bot stopped.
  The default sounds are Velvet for messages, Daybreak for completed tasks,
  Look up for questions and approvals, and Dusk for errors. Previewing a
  sound leaves the saved choice alone until Save.
- **Phone notifications.** An open phone shows live alerts. On iPhone each
  bot's alerts look like a person's in a messaging app: its name, its face,
  its words, and one stack for each chat or room, open or closed. Hex
  Connect carries an opaque id, the phone's sound choice and the bot's name
  and message sealed for that phone (`push_seal.rs`), never text it can
  read. The key stays on the phone, and every sealed alert is one size. A
  phone that cannot open one, and Android while the app is closed, says only
  that a bot has a message.
  The daemon gives unread replies, heartbeat messages, job results and
  room messages four seconds to be read, and questions and approvals
  30 seconds to be answered. Each chat and room reply has its own pending
  push. Retries survive a restart, skip phones the push service already
  accepted and expire after six hours.
- **Auth:** a browser on the daemon's computer signs in with a one-time
  link; other clients pair with a one-time code or QR and get a long-lived,
  revocable device token. The daemon listens on localhost until the user
  allows other devices.
- **Hex Connect** (`apps/connect/`, connect.hexbot.app) reaches a daemon from
  outside the LAN: Clerk accounts, one Cloudflare tunnel per daemon. It
  brokers identity and a hostname; chat traffic never passes through it.
  Pairing never depends on it. On phones, scan a pairing QR from HexbotOS
  or Hexbot, check the address and tap Pair. Only then offer Hex Connect.
  Continue locally leaves the phone on direct routes. Setup registers the
  daemon with browser approval if needed, then checks the tunnel against
  the identity at the paired address. The phone remembers both routes for
  one pairing and verifies the tunnel again after a cold start. Turning
  remote access off on the phone leaves the daemon registered. A separate
  account sign-in keeps its own revocable device token.
- **A chat keeps its order.** Messages are stored in the order they were
  sent (`send_order.rs`), even when one waits for a reply to stop. A reply
  goes under the message it answers, and a card or failed message stays
  where it first appeared, live and after a reload.
- **Restarts carry on.** A daemon that stops in order, as it does to update,
  writes down the work it cut off (`resume.rs`). At the next start each cut
  reply gets a hidden note to carry on, appended like any message so the
  cached prefix stays; cut jobs, dreams and heartbeats run again, except a
  heartbeat that already messaged the user. A reply the user stopped stays
  stopped. A crash writes nothing, so work that crashed the daemon never
  starts again by itself.
- **Packaging:** one installer offers Full (app and daemon), Client (app
  only) and Headless (daemon as a user service plus the `hexbot` CLI). The
  daemon runs as a launchd or systemd user service and keeps running when
  the app quits. `~/.hexbot` survives uninstall unless the user asks.

## 6. Security and privacy

- **Approval modes:** Auto (default, `smart`), Manual, Bypass (`off`), per
  bot and per room. On the daemon computer, chats and rooms can write
  ordinary files outside the workspace and use the network in all modes.
  Check local commands for dangerous operations before running them.
  In Auto the sandbox contains ordinary commands and inline code, so they run
  at once. A model reviews flagged commands, uploads, anything that reaches
  outside the workspace, and, once a step was stopped, every later command
  on the daemon computer in that turn. A reviewed step runs, goes back to the bot with the reason, or
  asks the owner. Auto asks only about a consequence the owner has not
  agreed to, an Ask first rule, a step it would block after three others in
  the turn, or a step no review could judge. What the owner asked for covers
  the ordinary steps to it, and signing in with a saved key where it
  belongs. It never covers losing data, reaching other services or going
  public.
  Manual asks the owner directly. Bypass skips ordinary checks and removes
  the OS sandbox. All modes block recognized catastrophic commands and ask
  before file tools change agent instructions. Command detection and model
  review can miss harmful actions. Auto and Manual keep OS protections for
  credentials and Git metadata. Ordinary commands keep `~/.ssh` read-only
  and do not inherit an SSH agent. macOS blocks local service sockets
  except for DNS and a leased agent. On macOS and Linux, commands can
  write in the workspace, output folders and temporary storage. Outside
  those folders, the sandbox checks Git settings before opening destinations
  named in the command. On macOS, naming a file in an existing folder
  also allows writes to ordinary files beside it for temporary copies and
  journals. Protected folders and shared temporary directories are exempt.
  Linux opens the containing folder. For large trees the sandbox retries
  with existing subfolders read-only. This retry skips Git settings inside
  those subfolders, so hooks or settings they reference elsewhere can
  remain writable. File tools also check the repository
  around each named and resolved destination. On Linux, parents of startup
  files stay read-only even when the files are absent. File tools can
  still write ordinary files directly in the user's home folder.
  Linux keeps drives in `/run/media` available, hides other host
  services in `/run` and masks existing filesystem sockets it can identify
  at launch, except for the leased agent. Abstract sockets and services
  listening on network ports can remain reachable.
  Unattended jobs, delegates and the Python tool keep their workspace
  restrictions.
- **Connector approvals.** Bots use enabled connectors directly. X search
  and Notion reads need no card. Auto routes Notion searches and
  queries through the read tool even when a bot calls the write tool.
  Auto also recognizes search and fetch on Notion's official MCP server
  when it omits read hints. Group related edits in one API request where
  possible. Auto reviews each write request, including the full batch.
- **Environments:** on the bots' computer commands run without prompts in
  Auto and Bypass. On a user's computer Auto checks every command. Desktop
  actions on this computer and the user's computers ask once per app.
  Terminals, editors, coding agents, remote desktops and Hexbot itself never
  take a bot's input.
- **Secrets:** Vault uses one KeePass file per user by default. Connecting
  1Password in Plugins switches that user's Vault to a single dedicated
  vault named Hexbot. Items start shared with every bot. Access changes
  belong on the item in Vault, including for items added in 1Password.
  Disconnecting restores the local vault. Switching never copies items,
  and an unavailable provider must never cause a silent switch.
  A bot can make a new Login with a random password, or a new SSH key,
  without a card. It gets the item, never the password or private key.
  The vault tool never returns a secret to a bot. The daemon types fields
  and passes keys to one command at a time. In a private chat, a bot with
  terminal access on the daemon's computer can use a shared Login for SSH.
  Ask every time, even in Bypass. Show the saved account, host, port and
  remote command. OpenSSH must already trust the host key. Give the
  password only to OpenSSH, never to a bot's shell.
  Connector grants and keys live where bots' shells cannot read them,
  except in Bypass. The model never sees an OAuth token. An OpenAI-compatible
  server's key stays in the daemon's `.env`. Its own certificate is trusted
  only by the user, by fingerprint and for one address; nothing is sent to
  a server before its certificate is accepted.
- **Windows daemons** have no tool sandbox yet, so Manual and Auto refuse
  local commands, file tools, local Computer Use and Vault fills there.
- **Usage data** is anonymous counts sent to PostHog only after the user
  turns it on. Events are listed in `apps/shared/src/usage-data.ts`; never
  send content, names, paths or identifiers. UI copy says "usage data".
  The App Store and Google Play privacy answers match: no tracking; product
  interaction and error types optional and not linked to the user; the
  install ID and push token not linked to the user.
- Report vulnerabilities as `SECURITY.md` says.

## 7. Channels

- **Stable** is the default after the first release. Aim for a release every
  two weeks when ready. Select a successful Nightly, then change only the
  version and release notes in a newer commit. Test the signed packages in
  private for at least 72 hours. Approval publishes those same files. The
  name stays `Hexbot [alpha]` while the version is `0.x`.
- **Nightly** builds daily from `main` when shipped code changes. The patch
  number is one above the latest published Stable. For example, Stable
  `0.1.5` leads to `0.1.6-nightly.<YYYYMMDD>.<run>`. Keep the last 14.
  iOS nightlies go to the public TestFlight link. Android nightlies are an
  APK on the download page, always signed with the same key; the app does not
  update itself.
- **Dev** runs from the checkout with `pnpm dev`.
- **HexbotOS** has its own row in Settings, Updates on clients paired to a
  PC with the OS updater. It shows the daily check. Update installs just
  that system release and leaves the restart to the owner. Updating Hexbot
  or changing tracks never installs a system release.
- **Update results** go away by themselves. A successful one counts down
  five seconds beside the message; a failed one stays until the user
  dismisses it.
- A candidate is private testing of Stable. The three channels remain
  separate from the editions (Full, Client) and install options (Full,
  Client, Headless). Only `release.yml` writes to `updates.hexbot.app`.
- Risky changes start off in Experimental. Test both settings and remove
  the switch once the change is ready. Daemon permissions always apply.
- A broken release can be withdrawn. Stop offering the affected files or
  restore the previous signed links. Never roll back a user's data or reuse
  a published version. Ship the repair as a newer patch.
