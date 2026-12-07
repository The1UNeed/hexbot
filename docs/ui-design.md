# Hexbot client UI design

Milestone 1 scope. Grok Bot's layout and interactions as patterns, Hexbot's
own visual identity. Read `CLAUDE.md` for the words.

## Principles

1. Flat, not boxed. Structure comes from whitespace and single hairlines,
   never nested rounded cards.
2. One primitive per concern: one Button, one Input, one Menu, one Dialog,
   one Avatar, one Chip. Variants via CVA, never one-off styles.
3. Tokens over literals. Every colour, radius and shadow is a CSS variable in
   `src/styles/tokens.css`. No raw hex in components.
4. A running turn is the normal state. Every transcript element renders
   correctly mid-turn: tool calls, approvals, attachments. A bot's words
   appear one finished message at a time, never mid-sentence.
5. Keyboard first: Enter sends, Shift+Enter newline, Esc stops or closes,
   Cmd/Ctrl+K quick switcher (milestone 3).

## Tokens

- Font: system UI stack (SF Pro on macOS, Inter or Cantarell on Linux),
  14px base, 13px secondary, 12px meta, 20px title. Monospace for code:
  SF Mono, JetBrains Mono, monospace.
- Radii: 8px controls, 12px panels and cards, 18px message bubbles, full
  pills for the composer, chips and round icon buttons.
- Neutral first: the chrome is greys; colour comes from bot faces. Primary
  buttons are foreground-on-background (white on dark, black on light). The
  accent is reserved for unread dots and links.
- Light: bg #FFFFFF, surface #F5F5F5, surface-2 #EBEBEB, surface-3 #DEDEDE,
  text #141414, text-muted #767676, border #E3E3E3, accent #4F46E5,
  danger #D92D20, success #16A34A, warning #B54708.
- Dark: bg #0E0E0E, surface #171717, surface-2 #262626, surface-3 #343434,
  text #F4F4F4, text-muted #8E8E8E, border #2A2A2A, accent #8B85FF,
  danger #F4645B, success #34C759, warning #F7B24A.
- Chart series, for bot visuals only: light #4F46E5, #0D9488, #D97706,
  #DB2777, #2F7CF6, #65A30D; dark #8B85FF, #2DD4BF, #FBBF24, #F472B6,
  #4C9AFF, #A3E635. The first is the accent; the rest step apart in hue.
- Bot faces: Hexbot's nineteen outlines in twenty-one colours, with the icon's
  two capsule eyes, white except ink on Chalk, Peach, Lemon and Lilac. `lib/face-geometry.ts` is the source, copied to
  mobile by `apps/web/scripts/face-rest.mjs`. The [provenance note](face-provenance.md)
  records where the outlines, eyes, and poses come from.
  Faces picked in an app are stored as shape and colour, with a static PNG
  for other clients. The web app reads saved capsule-eye and
  flat-eye PNGs back into live faces; mobile shows legacy pictures as pictures. Other
  uploads replace the face until the photo is removed. Every bot without a
  photo has a face of its own, random for new bots and HexBot, and renaming
  it never changes it. Each mood moves the whole face and its eyes on springs
  (`lib/face-motion.ts`): idle sways, glances and blinks; listening tilts
  from side to side; searching peers one eye wide, then the other; working
  bobs while its eyes narrow on a steady beat; happy hops and squints; sleeping droops and breathes.
  Searching, working and happy faces now and then turn all the way round,
  with a sweep in tints of their colour. Thinking folds the face into three
  bobbing dots, writing into a pencil that scribbles, and loading
  into a whirl round a dot; the face unfolds when the mood ends. On the
  bots' computer the face shrinks and rides beside a pointer in its colour,
  as on the Computer tab: the two glide from spot to spot, the face a beat
  behind, and the pointer dips as if it clicked. A face
  leaving sleeping opens wide and throws sparks. The
  in-app mark sleeps on the connection-lost screen and loads while an update
  installs. A live turn starts thinking, searches while a
  search tool runs, writes while text streams, rides the pointer while a
  computer step runs, and works during other steps.
  Roster and header
  faces, including every face in a room's cluster, match their status dots;
  while a reply streams, the roster and header wear the chat's live face, so
  a thinking bot thinks in all three places; the big face on the bot's
  profile, in the side panel and Bot settings, wears its roster row's face;
  a cluster without a dot, as in room settings, stays idle. Faces in asks
  turn and look toward each other.
  Faces also show emotions (`lib/emotions.ts`), read from what happens in
  the open chat or room, never asked of the model: as a turn starts the
  bot is shy at thanks, sheepish at a correction, determined when asked
  to try again, surprised at alarm or shouting, amused at a laugh, excited
  at good news, cheerful at a greeting, and otherwise curious, the first
  that fits; a failed step confuses it, three frustrate it; a reply that
  fails or apologises is sad, one that reports passing tests, a merge or a
  deploy celebrates, one that got there after a failed step is relieved, a
  long or many-step one is proud, and one that ends in a question is
  curious. A quiet open chat gets bored after 3 minutes and
  drowsy after 8, and anything happening wakes it. Each emotion shows for
  a second or a few over what the bot is doing, on its header, live,
  roster and profile faces and its latest room message; drowsy stays
  until something happens. Moving between moods is one gesture: a blink
  and a dip, a jump for surprise, a slump for sadness, a jolt awake, and a
  hop, a turn and sparks to celebrate. Mobile shows the same emotions,
  still, on a bot chat's header and waiting faces; its profile face
  follows the bot's status, as its face in Library does.
  One frame loop moves every visible face and stops when none moves.
  Every face of one bot in one mood and look shares one motion, so the
  sidebar, header and chat copies sway, blink and glance in step however
  late each appeared.
  Reduced motion draws each mood's rest pose, morph included, and offscreen
  or hidden-page faces stop. Mobile draws the same settled expressions,
  and the same face riding a moving pointer on a chat's waiting line while
  the bot uses the computer.
  Clicking a face does nothing. Acts play only when the app gives a face
  one, such as typing while the bot works; they hold the face at rest and
  clean up with their React subtree.
  The site's faces, logo, favicon, and package icons use the same capsule
  eyes.
- Shadows only on floating layers (menus, dialogs, the glass chrome) and the
  cards that sit on the canvas: a hairline plus one soft shadow.
- Liquid glass (`hex-glass`, `hex-glass-strong` in `tokens.css`) is for
  floating chrome only: the name pill and round buttons above the chat, the
  composer, the waiting pill, the side panel, dialogs and menus. As on iOS,
  a clear fill blurs and saturates what scrolls under it, and a hairline
  specular rim catches light on the top-left edge and, fainter, on the
  bottom-right. Rim, edge glow and shadow are one `box-shadow`, so glass
  costs one backdrop blur and nothing else; no SVG filters. Pressing glass
  (`hex-glass-press`) swells it on a spring (`--hex-ease-glass`, 1.1, or
  1.04 for wide pills via `--hex-press-scale`) and lights it from within;
  letting go springs it back. Reduce transparency (macOS) or Transparency
  effects off (Windows) turns it solid in the app, Chrome and Edge; Linux
  has no such setting, and Safari and Firefox don't report it, so glass
  stays clear there. Content (bubbles, cards, rows) is never glass.
- Motion, one short scale in `tokens.css`: 120 ms (`fast`) for hover, press
  and menus; 180 ms (`rise`) for a label or popover arriving, a 4 px lift
  and a fade, never a scale; 320 ms (`enter`, `ease-spring`) for a chat
  message arriving whole, like a text: it springs up from its tail corner
  (bottom left for a bot, bottom right for you), the one place a scale is
  used. The live status appears and leaves with no motion; 240 ms (`panel`) for the side panel and for anything
  that unfolds or folds in the column; 320 ms (`enter`) for a whole screen.
  `ease-out` settles, `ease-in-out` is for things leaving, `ease-spring` is
  for small controls that snap into place (the switch knob). Only what
  arrives while the chat is open animates: history is drawn still. Continuous
  motion is kept to bot faces and a calm opacity breathe on an active
  bot-to-bot messaging pill. Respect prefers-reduced-motion.
- Focus: the accent ring, 2 px outside the shape (`hex-focus`), on every
  rounded control, including the glass pills.

## Layout

Three columns, resizable, min widths 240 / 480 / 300. The window is a grey
canvas: the roster sits on it directly, and the conversation and the side
panel are rounded cards (22 px) inset 8 px from its edges, with the resize
handles in the gutters. Under 700 px the conversation fills the window and
the roster slides in as a drawer. Heights use the visible viewport (`dvh`),
so a phone browser's toolbar never covers the composer, which grows to at
most 30 % of the height when the phone is held sideways.

On touch screens (`touch:`, no hover) actions that hover reveals, such as a
message's copy and retry, are always shown, and fields are at least 16 px so
Safari does not zoom in on focus. A foldable held half-open gets a layout per
pose (`tokens.css`): held like a book, the roster fills the left half and the
conversation the right, and windows open on the right half; held like a
laptop, messages sit above the fold, the composer below it, and windows open
on the top half. Safari 27.2 on iPhone Duo reports the pose (`device-posture`,
the Device Posture API feature flag) but not where the fold is, so there the
book pose splits the page at its middle when it is wider than tall. Browsers
with Viewport Segments place both poses on the exact halves.

### Left: roster

- Header: a window-drag strip (padded for the macOS traffic lights) with one
  row: the search pill and a round glass "+" menu (New bot, New room). No app name. The selected row is a white card on the canvas.
- List: bots and rooms in one list, newest message first, the primary bot
  pinned on top. A bot moves up when you or it writes in its chat. A bot row is
  its face (40px), name, the latest message in its chat (yours or the bot's,
  as one plain line; the bot's label until the chat has one), and a status dot
  on the face (see "Status colours"). No times. A pencil replaces the
  status tag while the bot's chat holds an unsent draft. A room row is the room's cluster
  (one face, or up to four in a 2x2 grid), name, latest message, and the
  same status dot. Both rows end in a status tag while it applies: a purple
  "Waiting" (question-mark icon) or a blue "Working" (wrench).
- A bot is one row: each bot has one chat with you, like a contact in a
  messaging app. Clicking the row opens it; the daemon makes it on first use.
  There are no section rows, no "More", and no archive.
- Bottom: the current user with a connection dot on their avatar and a
  settings gear.
- Selection: the open bot's row or the open room's row is filled.

### Centre: conversation

- Header: nothing but floating glass over the transcript, which scrolls
  under it. In the centre, a pill with the bot's face (status dot on it,
  expression matching the dot) and its name; clicking it opens or closes the side
  panel. Top right, while the panel is closed, the panel toggle. A chat has
  no title, rename, archive or delete. The model is chosen in Bot settings,
  Model, not in the chat.
- Transcript: a centred column capped at 52rem. Bot messages left-aligned in
  soft grey bubbles washed with the bot's face colour (14% light, 20% dark;
  plain grey for an uploaded photo), human messages right-aligned in inverse
  bubbles (black on light, white on dark). Secondary text inside a bot
  bubble, such as a name or a quote, is #5C5C5C light and #BEBEBE dark,
  4.5:1 or better on every wash; links are underlined in the text colour. A
  bot's own chat draws no faces in the column (the pill says whose chat it
  is); a room draws the bot's face and name beside its bubbles. Every bubble
  and card is fully rounded (20 px, a pill when it is one line) on a shared
  left edge; bubbles and cards from the same side in a row stack 4 px apart,
  and a new speaker starts 12 px lower. Each message a bot finishes is its
  own bubble, so a turn that says "I'll run both" and then reports back is
  two bubbles, live and after a reload. A bot's bubbles stand alone, with
  nothing under or beside them: no thinking line, no memory or soul marks,
  no copy or retry. A copy icon appears beside your own last bubble on
  hover. The same holds for history from before this change. Markdown body with code blocks (a fenced block
  is a block even without a language; its copy button shows on hover),
  tables, images. Time separators ("Today 9:13 PM") between days and after
  20 quiet minutes, after a reload too; a bot's reply counts from when it
  finished. Rooms and the mobile app separate the same way.
- Live status: from the moment a turn starts until the whole turn is done,
  a line sits at its foot, under the messages the bot has finished: the
  bot's face, in the mood of its work, and what it is doing in two tones,
  with no bubble behind it. The verb is in muted words and the thing it acts
  on is stronger: "Opening Taobao", "Searching the web for CER dates",
  "Reading notes.md". Between steps it reads "Thinking…" before anything
  happens, "Typing…" while the reply is written, "Working…" otherwise. The
  words come from the running step and its arguments (`lib/work-label.ts`),
  never from the model: a page is named by its site, a file by its own name,
  and a command, a script, the thinking and the provider's wait notice are
  never shown. While Auto mode checks a step the line only says "Working…";
  the step has not run. The line does not open. It stays while a step the
  user approved still runs. The face follows the step: it thinks, searches,
  reads down the page, writes, listens for an answer, works, or rides the
  moving pointer on the bots' computer; no spinner, no ring, no shimmer.
  What the bot is still writing stays hidden; the message appears whole when
  it is done and springs in. When the turn ends the line is gone at once and
  nothing takes its place. The mobile app shows the same words; it draws the
  reply as it is written, so it has no "Typing…".
- Tags: a link in a message that names something Hexbot knows is drawn as an
  icon and underlined words, in the text colour (`conversation/tags.tsx`,
  `lib/tags.ts`). A web page leads with its site's own icon, a globe when it
  has none; a bot with its face and its name in its colour, mixed toward the
  text so it reads on every bubble; a file, a room, scheduled jobs, a
  Settings page, a plugin and a skill with a line glyph. The underline is a
  quiet tint that strengthens on hover. A tag for something that is not
  there reads as its plain words; a scheduled jobs tag keeps its glyph and
  opens nothing, since this app has no page for jobs. The row that marks one bot
  messaging another ("Messaging Biology", "Message from Biology", "Messaged
  Biology") sits in the middle of the column, like the time separators, with
  the target bot in a rounded pill chip that opens their conversation full-view
  in the main pane (floating `Bot A ⇄ Bot B` header and `Close Chat` pill at the
  foot) rather than in the right sidebar; on mobile, the pill chip sits in the
  same centered row and taps into the thread screen. While a bot answers another
  bot in a private thread, its roster row stays quiet behind the scenes like
  dreaming or heartbeat unless it needs the user.
- Reactions: a face button appears beside a bot's bubble on hover (always on
  a touch screen) and opens a row of six emoji; the one already left is
  marked. A reaction is a small chip tucked under the bubble's corner, left
  for the bot's bubbles and right for yours. Your chip is a button that
  takes the reaction back; the bot's only names who left it. A bot's chat
  only. On mobile a long press on a bot's message opens the same row over
  Copy and Select text.
- Notices: everything a chat wants you to know that is not a message
  floats in one place, a stack of cards just above the composer: a turn
  that stopped, a chat that did not finish loading, "Waiting on you" while
  a bot has asked the human something (in a room it names the bot), tools
  that did not connect, and the offer to turn on notifications. The most
  urgent card is in front (failures, then what waits on you, then the
  rest; within each, one you can act on before one you can only read) and
  up to two others peek out behind it; "N more" lists them all and "Show
  less" stacks them again. Nothing is written into the transcript for a
  notice. What belongs to one message stays with it: its "Not sent" line,
  a question card, an approval. The phone shows a stopped turn as the same
  card above its composer.
- Thinking and steps: a conversation shows what bots say, never how they
  got there. Thinking, steps, and writes to memory, notes, or soul have no
  line, card, or mark in a chat, a room, or a thread between bots, on the
  app, the browser, or the phone. The side panel names only the step a bot
  is running, under its name; its Computer tab shows the bots' computer
  alone.
- Approvals: an inline card with the command or action in monospace, the
  reason, and Approve and Deny buttons. Manual and unreviewed cards can also
  offer Allow for now. Reviewed Auto steps never offer it. Requests
  raised by the daemon (code runs, browser scripts, cron) show Approve and
  Deny only. The card stays in the transcript after the decision, marked
  with the outcome.
- A bot's chat has no Stop: once a message is sent, Recall takes it back.
  In a room, while bots work, the composer's send button becomes Stop until
  you type. The field takes typing as soon as a chat shows, while it still
  opens; a message sent then goes once it has opened. Text does not
  type itself out; each message appears whole and springs in. In a room the
  bot's words arrive as its room message when its turn ends.
- Attachments sit above the message's bubble. A picture shows whole and
  opens over the chat in a lightbox; a video or audio file plays where it
  is, from the page's copy while it is open and the daemon's after. Every other
  file is a card: a page icon banded in its type's colour (PDF red,
  documents blue, spreadsheets green, presentations orange, code violet),
  its name cut in the middle so the extension stays ("esp32-c6-mini-1_mini-1u_d…
  .pdf"), and its size ("951kB"). A card opens the file beside the chat.
  Each file the bot shared in a message (`hexbot_share_file`) is the same
  card under its reply, with its kind in place of the size; files it only
  wrote or edited along the way, such as scripts and tests, do not show.
  A shared picture, video or audio file shows or plays there instead, and so
  do the voice replies, pictures and clips its media tools make. Select an audio or
  video filename to load its player. The daemon streams media over HTTP so the
  chat connection stays available during playback and seeking. If the file changes
  during playback, Reload opens its current version. The composer shows pictures as
  thumbnails and other files as cards, each with a remove button. A file
  uploads the moment it is dropped on the chat, picked or pasted, one at a
  time, in parts: a picture dims under its percentage, a card says
  "Uploading 42%" over a thin bar (or "Waiting to upload" behind another
  file). The percentage is what the daemon has confirmed, and it reaches 100%
  only when the daemon has the file staged. A daemon from before part
  uploads cannot take a file back, so there a file stays on this device
  until Send, as before, and only a picture, PDF, video or audio file
  previews from the local copy. Send waits until every file is up. A file that is up opens to preview as it will in the
  message (a picture over the chat, any other file beside it); one that did
  not upload says why ("Not uploaded: attachment exceeds 45 MiB") and tries
  again when clicked. Dragging files over the chat shows "Drop files to
  attach". On the phone each file shows its percentage while it uploads, the
  composer says "Uploading files" and Send waits, and a tap previews it. A room's
  cards only name the file. On the phone, the same card opens the file on
  its own card: a CSV or TSV as a table, Markdown formatted, other text as
  it is, a picture, video, audio file or PDF shown or played (Android has no
  PDF preview), and on iPhone Share saves or sends it. A visual's card there
  takes its bot's colour, like the bot's bubbles.
- Files beside the chat open as tabs in the side panel, next to any
  visuals, each shown and edited the way its kind wants. The panel button at
  the chat's top right (`PanelRight`, "Show files") opens them: the open tabs
  if there are any, otherwise the Recent page, a browser's new tab. + beside
  the tabs opens it again. It lists the chat's files newest first, once each:
  the ones you opened beside it on this device, the ones you attached, and
  the ones the bot shared or wrote ("You attached", "Scout edited"), with the
  time, or Open for a file in a tab. A file chosen there takes the page's
  tab. The name pill puts the bot's details on top instead; the tabs stay
  open, hidden, beneath them, and the panel button brings them back. The
  phone has the same list behind a Files button in the chat's bar, and a
  file there opens on its card. Text opens in the
  editor (Markdown and plain text formatted, code and data as plain text;
  Markdown with a table, image or HTML the editor would drop reads as the
  chat draws it, with Formatted and Markdown to switch, and is edited as
  Markdown);
  CSV and TSV as a table (Table or Text), with cells edited in place, rows
  and columns added or removed, copy and paste as tab-separated text; HTML
  and SVG rendered in a frame that runs no scripts (Preview or Source).
  Word files open as a page whose paragraphs are edited in place, Enter
  splitting one and Backspace joining it back; Excel files as their sheets,
  cells and formulas edited in place with their styles kept; PowerPoint
  files as their slides, with the text in boxes, shapes and tables edited in
  place. Only the parts changed are written back, so styles, charts and
  comments the panel does not show stay. Each saves 0.8 s after the last
  edit. A picture opens in a markup editor: select and move, pen,
  highlighter, arrow, line, rectangle, ellipse, text, numbered steps,
  pixelate and crop, seven colours, three sizes and undo for each step.
  Save writes PNG, JPEG and WebP back over the file; Add to message puts it,
  as marked up, in the composer; a picture opened from the viewer's Mark up
  is not saved, only added or downloaded.
- The panel has no field of its own: the chat's composer is the one place to
  write to the bot. Selecting text, a range of cells or an area of a picture
  offers Comment; a comment waits above the composer, numbered, naming its
  file and what it is about, and goes with the next message, the file named
  as a tag, so the bot finds the place and edits that file. Each edit the
  bot finishes shows in the tab as it lands, with "Updated by {bot}" for a
  moment; the editor follows unless it holds an edit not saved yet; when the
  bot adds something the formatted view would drop (a table), it switches to
  source. A save after the bot changed the file is refused rather than
  overwriting it; the edit stays, with "Load {bot}'s version" to drop it for
  the file as it is now. Sending a message saves every open file's edit
  first, and holds the message when one does not save; closing a tab or the
  panel saves first and keeps a file whose edit did not save. A PDF opens in
  the viewer; any other file offers a download. The phone has no side
  panel: a file opens on its card in front of the chat, where text and
  Markdown (Formatted or Edit) are edited in a field, CSV and TSV as a table
  whose picked cell the field under it edits (Add row adds one), and
  pictures are marked up with the same tools, colours and sizes, drawn by
  the desktop's renderer in a web view; a tap on a picture in a message
  opens it there. A picture waiting in the composer, or one the phone can't
  write in its own format (a GIF, or WebP on iPhone), is marked up only to
  add to the message. Save, or closing the card, writes
  the edit back; a save after the bot changed the file is refused with
  "Load {bot}'s version". Selecting words, a cell (a long press picks the
  range up to another) or an area of a picture offers Comment; the note is
  written at the bottom of the card, and the comment waits above the
  composer, numbered, and goes with the next message. Word, Excel and
  PowerPoint files stay without a preview there.
- Questions: when a bot asks through the clarify tool, a card with the
  question, the choices as rows A, B, C… (the first marked Recommended)
  and a field for the user's own answer. One click answers a single-choice
  question; multi-select and typed answers confirm with Done. An answered
  card collapses to the chosen line with a check. The card survives a
  reload: the daemon replays a pending question when the section opens,
  and answered cards come back from the section's history, each under the
  message that asked it.
- Sending (web and desktop): the field clears at once and your bubble greys
  with a small spinner beside it until the daemon takes it. After 15 s without confirmation, the
  bubble shows "Delivery unconfirmed · Retry". A refusal shows "Not sent · Retry".
  Hover for the reason. Retry uses the same input key when delivery is uncertain,
  so the daemon can recognize a message it already received. A turn that failed on your latest
  message in a bot's chat retries in place: Recall takes the message and the
  failed turn back and the same bubble sends again, so one copy stays. Until
  the bot takes a message its saved draft keeps it, so a reload never loses
  one that did not send. Rooms show the same bubble for sends. The phone
  keeps its error banner.
- Errors: a turn the bot could not finish, on your message or not (a
  provider error, a dream), is a Stopped card in the notice stack: "{bot}
  stopped", the time, the reason in plain words, and Retry or Fix
  {connector}. A request of this app's that failed with no message of its
  own, such as a Recall, has the same card headed "Didn't go through"; an
  upload that fails stays on its file in the composer. A failure stays a
  card while it is the chat's latest word or its Retry still sends your
  message; once the chat moves past it, it is one muted line in the
  history ("{bot} stopped · reason · time"), the reason on hover. One card per
  failure, even when the gateway and the daemon both report it. Retry requires
  durable input ownership. Older daemons offer no Retry for failed sends or
  answers; failed sends retain their draft for manual resend.
  A failed send or upload leaves any running answer, tools and Stop available,
  including with an older daemon.
  Every Stopped card has a close button (×) in its header. Closing one built
  from the bot's Stopped state for this chat clears that state
  (`hexbot.bots.clear_status`), so it does not come back. The phone's
  Stopped card closes the same way. A failure with no room or
  conversation of its own, such as a dream's or a scheduled job's, shows in
  the bot's chat, so a red dot always has a message you can read and close.
  When a bot stops on a provider usage limit, rate limit, or exhausted credit
  balance, the daemon watches for that provider to recover and clears those
  Stopped cards and red dots automatically across every bot sharing those
  credentials (and matching model for per-model limits) once the subscription
  resets, credits are added, credentials change, or a turn completes cleanly.
- Recall: your latest message in a bot's chat, while the bot works on it or
  after its turn stopped, shows Recall beside Copy on hover; the phone offers
  it on a long press. The message and everything after it leave the chat, and
  its text goes back to the composer ahead of anything typed since.

### Status colours

One colour per state, used everywhere a bot or room shows one: blue while
it works (the dot pulses), purple (the accent) when it needs you, red when
it stopped, green when it finished and you have not opened it yet on any device. The dot
sits on the face in the roster, at the start of the section row it is about,
on the face in the header pill, and on the room cluster. A section
row with an unsent draft and no status shows a draft icon in the same slot.
The composer pill takes the same colour; a stopped bot puts its error in a
one-line notice above it. Waiting is the pill under the header, not a
notice. Working and idle draw the plain pill.

### Composer

- A floating glass pill over the foot of the transcript, which scrolls
  under it: a round "+" attach button on the left, the field, and a round
  send arrow on the right that becomes a stop square while streaming.
- 46 px tall for one line, with 30 px round buttons set 8 px in so they
  stay concentric with the pill's corners as the field grows. Multiline
  textarea growing to 8 lines, then scrolling. Placeholder
  "Message {bot name}".
- Left: attach button (file picker; drag and drop anywhere over the
  transcript; paste images and text files). Attachments preview as chips
  above the textarea with remove buttons.
- Right: the microphone button (Voice), then the send button (accent) that
  turns into Stop while streaming.
- Recording takes over the pill, which keeps its place. Cancel sits where
  attach was and Done, in ink, where send was, so nothing is sent by
  mistake; the draft and its cursor wait out of sight. Between them the
  user's voice moves from right to left, a bar for each 80 ms: ink for
  sound, a dot for silence, faint dots for what is still to come. The time
  is beside Done. It is neutral, since red means something went wrong. Esc
  cancels and Enter is Done. With reduced motion, "Listening" and then
  "Hearing you" replace the bars. A spinner with a few words shows while the
  words become text, and Cancel stays. They go in at the cursor and are
  never sent by themselves. What went wrong shows above the field until
  dismissed. With Voice off, the button opens Settings, Voice. Until Voice
  is installed from Settings, Plugins, there is no button.
- Settings, Plugins shows Voice on its own shelf, For you, above the
  connectors: one card with Install, or Uninstall and Settings. It has no
  bots to choose.
- Settings, Voice starts with one card: what is in use, where recordings go,
  whether the model is in memory, Test, Free memory and Turn off. Under it,
  Local, Your server and Cloud are tabs that only show what there is. Local
  starts with the runtimes as pills, the suggested one marked, and one line
  naming those this computer can't run and why; the models below are the
  ones built for the runtime picked. A check means in use and nothing else:
  a cloud service opens to its key without one, and a model that isn't
  downloaded has no mark. Downloads show a thin bar in their row; while a
  runtime installs its packages or prepares a model, the bar is full and
  faint. Last, Keep the model in memory: until each recording is done, until
  it is unused for some minutes, or always. Before Voice is installed, the
  page is one card with Install Voice.
- @-mention: typing "@" opens a popover listing the section's bot and, in
  rooms, all members (milestone 3).

### Right: side panel

- A glass card opened from the name pill above the chat. Hovering the pill,
  or focusing it, lights its glass and slides a chevron in after the name
  (always shown without hover); open, the chevron points back. At the top, the
  bot's large face (click it for the Bot / Upload picker), its name and
  label as bare fields saved on blur ("Add a label" when empty), and while
  the bot works, a blue status chip saying what it is doing in plain words
  that opens Computer.
- Top right, Search and Close. Close sits alone as the panel opens, then
  splits once into the two (420 ms, `.hex-split`; none with reduced
  motion). Search swaps the face and tabs for a search box and results
  from the whole chat, grouped as Messages, Files (shared, or written by
  the bot, with their path), Visuals, and Soul and memory. Every word must
  match; case and accents do not matter; matches are marked. A message or
  file scrolls the chat to its message and tints it for 1.6 s, widening
  the shown history if it is older; under 1100 px the panel closes first.
  A visual opens beside the chat; soul and memory open their editor.
  Escape clears the box, then leaves search. Search belongs to the
  conversation and resets when you leave it. A room has no profile panel:
  a Search button beside Room settings opens the same search in the panel
  slot, over the room's messages and files. The pure search is
  `lib/search.ts`, which the mobile app shares.
- Four tabs in a segmented control:
  - Details: the description, a card with Model (opens Bot settings, Model)
    and the "Notify me" switch (notifications on the app, browser and phone
    when this bot replies, stops or needs you; in a browser that has not
    allowed notifications, an "Allow in this browser" row under it), a card of doors into Bot settings (Soul, Memory, Tools,
    Connectors, Skills), and "Bot settings" for the tab last used.
  - Library: the visuals the bot drew (each opens beside the chat), then
    images (a three-column grid) and files shared in the section, newest
    first; a file opens beside the chat.
  - Fingerprint: the bot's soul and memory as two cards, red and blue,
    each with the day the file last changed (`persona_updated_at` on the
    bot, `updated_at` from `hexbot.memory.bot.get`), and a door to Notes
    and dreaming. A card opens its file full window: an "About this file"
    note that is not part of it, the file formatted and edited in place
    (bold, italic, H1 to H3, bulleted and numbered lists), saved 0.8 s after
    typing stops and on close, Escape, or Cmd+S; opening alone saves
    nothing. Memory shows its length against its cap. The menu has View
    source, Copy, Download (Markdown) and Download as PDF (the system print
    dialog). An untouched editor follows the bot's own changes.
  - Computer: the bots' shared computer on top, when the bot has Computer
    use: its live screen, watch-only, with a still blue ring while a bot
    acts there or the bots are paused, and one line under it saying what is
    happening ("Scout is clicking on the computer", "Your bots are paused
    until you resume them."). Each bot that acted lately has a
    cursor on the screen: an arrow in its face colour with its face beside
    it. The cursor glides to where the bot acts, presses and rings on a
    click, and the face taps while the bot types; it fades after 45 seconds
    idle. Clicking the screen, or Open larger, opens it large over the app,
    where the user clicks and types while the bots keep working, each with
    its own cursor. "Pause bots", beside the line and in the window, gives
    the user the computer alone: the bots stop after the action they are on
    and wait until "Resume bots". Closing the window leaves a pause as it
    is. The small screen keeps playing under the window, and a screen
    switching links keeps its picture until the new one is up, so neither
    goes black. Cua's viewer draws no cursors of its own; the daemon keeps
    it out of presence. A
    menu has Open larger, Restart, Turn off and Reset… (asks first:
    everything on it is erased, for every bot), then "Quality on this
    device" with Auto (the default), 1080p · 60 fps, 1080p · 30 fps,
    720p · 60 fps and 720p · 30 fps, a check on the chosen one. An off
    computer shows "Turn on"; a daemon without Cua shows how to install it.
    Reached at a plain http:// address on the network, where the screen
    cannot play, it says so in place of the screen; Pause bots stays.
    Under it, the bot's other tool calls in the section, housekeeping
    included, newest first, each with its glyph, time and result mark,
    closed until clicked open to its arguments and output. Computer actions are not listed here; the
    screen and cursor show them. A plain-words line on top
    says what the bot is doing while a tool runs, and the tab shows a still
    blue dot.
    The mobile app shows the same computer on a front card from a computer
    button in the chat's header, which carries a dot while a bot acts there
    or the bots are paused: the screen with the same face cursors, which
    takes your touches while the bots keep working, the line under it,
    Pause bots or Resume bots, Restart, Turn off and Reset… as rows, and a
    "Quality on this device" group with the same five choices. Its screen,
    too, keeps its picture through a new link. Closing the card leaves a
    pause as it is.

    ![The Computer tab's menu with the quality choices](screens/computer-quality.png)
- Opening and closing is one 240 ms move: the panel's column widens or
  narrows while the chat column follows, and the card slides in from the
  right edge. The panel remembers open or closed, and its tab, per window.
  Under 1100 px it floats over the chat and slides in from the right.

### Settings windows

Settings, Bot settings and Room settings share one shell
(`components/ui/settings-shell.tsx`): a glass window (`hex-glass-strong`,
24 px radius) over the dimmed, blurred app, with a round glass close button
floating in the top right corner and no title bar. Tabs run down the left
(220 px, transparent over the glass) as icon-and-label rows under tiny muted
group labels; the active tab is a soft filled pill. When the window itself
is under 600 px wide (a container query, so half of a folded screen counts)
the tabs become one scrolling pill row on top. Room settings has no tabs and is a
narrower, single-column window.

A page is a 20 px title, one muted line, then grouped lists in the iOS and
macOS style: a small muted label, one white card (a faint white film in
dark) with hairline dividers, and rows of 52 px or more that hold a title, an
optional second line, and one control on the right (a switch, a select, a
small button, or a value). Choices such as approval modes are rows with a
check; text fields inside a card are bare, with their label on the left.
Longer texts (memory, the soul) are one card-shaped editor. Nothing is
nested inside a card and no row carries more than one line of explanation.

### Bot settings window

- Route `/b/$bot/settings/$tab`, rendered in the shared shell over the
  three columns; the bot's face and name sit at the top of the tab list.
  Closing returns to the chat that was open. `?connector=<id>` opens
  that connector's set-up sheet, which is how a "Fix Notion" action in the
  chat lands here.
- Tabs in three groups: Profile, Face, Soul, Model; Abilities (Memory, Tools,
  Connectors, Skills); Manage (Approvals, Heartbeat, Advanced).
- Tabs: Profile (the face as one Change face button that opens Face, name,
  label, description), Face (the bot as it will look, on a stage washed
  with its colour over a sample of its bubble, with Shuffle and Use a
  photo; beside it every shape in the chosen colour and every colour, the
  name of each pick beside its heading; a pick is saved at once; behind a
  photo the choices fade and still work, and Back to a face takes the
  photo off), Soul
  (full-height editor, template menu with a confirm, character count
  against the soul limit, the bot's own limit below), Model
  (configured providers only, the provider's model list with the
  curated models on top, reasoning levels the model supports, context and
  price when known), Memory (this bot's memory limit, its notes by day with
  one editor for the chosen day, and dreaming; the memory itself is edited
  from the side panel's Fingerprint tab; About you is
  shared and links to Settings, Memory), Tools (switches grouped as
  Computer, Senses, Working with others, plus the working directory),
  Connectors (below), Skills (installed skills with switches, grouped by
  category), Approvals (Inherit, Manual, Auto, and Bypass),
  Advanced (Delete bot with the
  type-the-name confirmation).
- Connectors: a search pill, filter chips (All, On for this bot, Needs
  setup), and rows grouped as Search and browsing, Notes and work,
  Social, MCP servers. Each row: a 28 px icon
  (Simple Icons brand glyph in white on the brand colour, Google's or
  Microsoft's own logo on white, or a neutral glyph for rows that front
  several providers), name, state in words,
  one-line description, and one control: "Set up" when the daemon has no
  credentials, a switch when it does, "Fix" in the primary style when the
  last use failed. Clicking the row expands it to the saved fields, the
  last error, Edit, Remove values, and for MCP servers Remove server. An
  "Add MCP server" row takes a name and a command or URL.
- The set-up sheet is a dialog over the window: the connector's fields
  (secrets masked, "Show advanced" for the rest), a provider select when
  the connector has several backends, a help line with a "Where to get
  it" link, a "Turn on for <bot>" switch defaulted on, an advanced "Use a
  different value for this bot only" switch, Cancel and "Connect and
  test". The daemon saves, tests, and the sheet closes only on success;
  a failed test keeps it open with the message under the field.
- Fields save on blur and switches on change. Errors show inline. No
  Save button.

## Screens outside the three columns

### First launch

1. Choice: "Where should Hexbot run?" with "On this computer" or "On another
   device".
2. Connect: address field (host:port or URL) and pairing code field, or
   paste a hexbot:// link. Shows daemon name after a successful probe.
3. Run locally: runtime install progress (uv, Python, Git, ripgrep,
   dependencies) with a log disclosure; then the service question ("Keep
   Hexbot running in the background when the app is closed", default on).
4. About you: name, what you do, and how bots should talk to you. Saved as
   the user's About you, so every bot they own reads it from the first
   message. Asked once per user, at the first startup where it is empty,
   also for users who already have bots. Skip saves an empty text.
5. Providers: add at least one provider key. A notice reads: "Hexbot does
   not include any model credits. Usage is billed by your providers."
6. Defaults and tools: the default model, then web search and the other
   tools that need their own account. Both can be skipped.
7. First bot: name, avatar, model. Persona optional. Creates the bot and its
   first section, lands in the chat.

### Settings (the shared shell, global tabs)

Tabs in five groups: Models (Providers, Usage), Devices (Network, Hex
Connect), You (Memory, Approvals, Appearance), App (Updates,
About), Advanced (Diagnostics). A daemon belongs to one person, so there is no Users tab; Memory
starts with your name, the one Get Started asked for.

- Providers: a search pill, then "Connected" and "More providers" cards,
  one row per provider with its state and one control ("Add key", "Sign
  in", or a Connected chip). A row expands to the key field with Save and
  Test, or the sign-in flow, and Remove key. A Defaults card holds the
  default and fallback model. The billing notice is the page's one line.
- Network: "Allow other devices on this network" switch, the addresses
  while it is on, a Paired devices card with Revoke and "Create link", and
  the pairing card (code, QR, link, Copy) once a link exists.
- Approvals: "Choose when Hexbot asks before a bot acts. Bots and rooms can
  override it." Modes Manual, Auto, and Bypass, one row each;
  a notice when the daemon has no OS sandbox.
- Appearance: theme System, Light, Dark; Sounds, off by default: a soft
  synthesised tone when a bot starts, finishes, or needs you, in the open
  conversation while the window is visible (`lib/sounds.ts`). Web and
  desktop only for now: the mobile app plays no audio of its own and
  leaves sound to the phone's notifications.
- Updates: current version, channel, check now.
- About: version, license, links.
- Diagnostics: what the daemon measured since it started, polled every 5
  seconds while the page is open, with Copy report. It takes a wider
  measure than other pages and has five pill views. Overview: six stat
  tiles (launch time, uptime, CPU, memory, prompt and database cache hits),
  the launch phases on one time axis, load, host, daemon, and this window's
  load and round trip. Resources: CPU and memory over the last hour, one
  series per chart with a crosshair readout, and the live process tree;
  selecting a process charts its last ten minutes. Traces: recent runs, each
  opening a waterfall of its model calls and tools with their details; span
  names with count, failures, average, p95 and max; and the span log,
  filtered by name. Failures: most common and last. Caches: prompt cache by
  bot and model, and the local database. Desktop and web only: the mobile
  app has no Diagnostics.

### Pairing on the daemon side

- `hexbot pair` prints the code, the addresses, and a QR in the terminal.
- The desktop app shows the same in Settings > Network.

## States

- Connecting, connected, reconnecting (a small notice at the top with the
  attempt count, Reconnect now and Connect to another daemon; the page stays
  in use and nothing is covered), unauthorised (device token revoked: return
  to the connect screen with a message), daemon offline (a daemon that never
  answered: full-panel message with retry).
- Empty roster: a single centred call to action to create a bot.
- New bot: a dialog with a face and a name, nothing else (provider and
  model come from the defaults; "Change" reveals them). The bot then asks
  the rest itself: the client calls `hexbot.bots.introduce` once it has
  opened the section, and the daemon's hidden first prompt
  (`backend/hexbot-core/src/catalog.rs`) makes the bot greet the user, ask up to three
  clarify questions shaped by its name, and write the answers into its
  soul and memory. The room's "Room settings" (the info button in the
  header, route `/r/$room/settings`) holds the name, the members with
  Make main and a two-step Remove, Add bot, approval mode, limits, and
  Delete room. Removing the last bot deletes the room, never the bot.
- Empty section: the bot's avatar, name, and title, and three suggested
  prompts derived from its description, drawn as plain grey pills (content,
  not glass).

## Accessibility

- All controls reachable by keyboard with visible focus rings using the
  accent colour.
- Live region announces new bot messages when the window is not focused.
- Colour contrast at least 4.5:1 for text in both themes.
