/**
 * Shared domain types.
 *
 * Wire shapes (`Bot`, `Section`, `DaemonInfo`, `Settings`, `Provider`,
 * `ModelOption`, `Device`, `NetworkInfo`) keep the daemon's snake_case field
 * names from DESIGN.md, "Architecture" so they can be used straight off the RPC result.
 * Client-side view models (`Message`, `ToolCall`, `Attachment`,
 * `ApprovalRequest`) use camelCase as described in
 * DESIGN.md, "Architecture".
 */

import type { ImageDimensions, ImageSize } from './media'
import type categories from './onepassword.json'

/** `always`: Always allow on Auto-reviewed cards and per-app desktop cards. */
export type ApprovalChoice = 'always' | 'deny' | 'once' | 'session'

export type ApprovalMode = 'manual' | 'off' | 'smart'

export type ApprovalRuleKind = 'allow' | 'ask'

/** One saved Auto-mode approval rule, created via Always allow or Settings, Approvals. */
export interface ApprovalRule {
  computer?: null | string
  created_at: number
  id: string
  kind: ApprovalRuleKind
  source: 'card' | 'manual'
  text: string
  tool?: null | string
}

/** One question a bot asks through the clarify tool. */
export interface ClarifyQuestion {
  choices: string[]
  multiSelect: boolean
  question: string
  /** Set for questions that arrived as one batch. */
  questionId?: string
}

/** Wire shape of `clarify.request`: one question, or a batch under `questions`. */
export interface ClarifyRequestPayload {
  message_id?: string
  turn_id?: string
  choices?: null | string[]
  multi_select?: boolean
  question?: string
  questions?: { choices?: null | string[]; multi_select?: boolean; qid: string; question: string }[]
  request_id?: string
  /** Set for a card in a bot's conversation in a room: its notification opens the room. */
  room_id?: string
}

export interface ClarifyRequest {
  messageId?: string
  turnId?: string
  /** Per question id (single questions use the request id) once answered. */
  answers: Record<string, string>
  /** The gateway stopped waiting; the card stays but no longer takes input. */
  expired?: boolean
  questions: ClarifyQuestion[]
  receivedAt: number
  requestId: string
  sessionId: string
}

/**
 * The sign-in card's fields, on an approval a bot asks with `hexbot_vault`
 * (`hexbot_passwords` before the rename). What the user types goes to the
 * daemon with the answer and is saved in the vault; the bot never sees it.
 */
export interface SignInForm {
  kind: 'sign_in'
  /** The host, such as app.schoology.com. */
  site: string
  title: string
  /** True when it replaces the password of a login already saved. */
  update?: boolean
  url?: string
  username?: string
}

/**
 * The draft card a bot shows with `hexbot_mail`: an email the user edits,
 * then sends or saves to Drafts themselves. A bot can't send on its own.
 */
export interface EmailDraftForm {
  bcc: string[]
  body: string
  cc: string[]
  /** With Messages: the conversation it goes to, which the card can't change. */
  chat?: string
  /** The signed-in address it goes out from. */
  from: string
  kind: 'email_draft'
  /** The message it answers, by its id. */
  reply_to?: null | string
  /** The mailboxes the user can send it from instead, this one included, when there are several. */
  senders?: MailSender[]
  service: MailService
  /** Gmail, Outlook, or the IMAP mailbox's service, such as iCloud Mail. */
  service_name: string
  subject: string
  to: string[]
}

/** A mailbox a draft card can go out from. */
export type MailSender = Pick<EmailDraftForm, 'from' | 'service' | 'service_name'>

/** The draft as the user left it on the card. */
export interface EmailDraft {
  bcc: string[]
  body: string
  cc: string[]
  reply_to?: null | string
  subject: string
  to: string[]
}

/** What the draft card answers with. */
export interface EmailDraftAnswer {
  draft: EmailDraft
  /** The mailbox it goes from, when the user chose another than the card's own. */
  mail_account?: MailService
  mail_action: 'save' | 'send'
}

/** The account a connector signs in to: Google or Microsoft. */
export type AccountProvider = 'google' | 'microsoft'

/**
 * The account a draft goes out from; the draft card names its mail by it.
 * `imap` is IMAP mail: any other mailbox, set up with an app password.
 */
/** `mac`: Mail on a Mac; `messages`: Messages on a Mac, a message rather than an email. */
export type MailService = 'imap' | 'mac' | 'messages' | AccountProvider

/** A sign-in to Google or Microsoft from Settings, Plugins. */
export interface AccountSignIn {
  /** Microsoft's device code. */
  code?: string
  /** The connectors it connected, once done. Older daemons leave it out. */
  connected?: string[]
  email?: null | string
  login_id: string
  message: string
  /** `device`: enter a code; `browser`: Google returns to the daemon. */
  mode: 'browser' | 'device'
  /** Where Google returns: a browser elsewhere can't load it, so its address is pasted back. */
  redirect_uri?: string
  /** The connector it was started for. */
  service: string
  /** Connectors asked for whose permissions the user left unticked. */
  skipped?: string[]
  status: 'cancelled' | 'done' | 'error' | 'pending'
  url: string
}

/** A key a plugin card asks for: never its value, only whether one is saved. */
export interface PluginFormField {
  help?: null | string
  /** The end of a saved value, such as …a1b2, when there is one. */
  hint?: null | string
  key: string
  label: string
  /** Where an MCP server takes it. */
  place?: 'env' | 'headers'
  /** True when it may be left empty, as with a free provider's optional key. */
  optional?: boolean
  /** The provider it belongs to, for a connector with several. */
  provider?: null | string
  secret?: boolean
  /** True when a value is saved; the field may then be left empty. */
  set?: boolean
  /** Where to get one. */
  url?: null | string
}

/**
 * The plugin card a bot shows with `hexbot_plugins`: install a package,
 * turn a plugin on, or set it up. The keys typed on it go to the daemon with
 * the answer and are saved as Settings, Plugins saves them.
 */
export interface PluginForm {
  action: 'disable' | 'enable' | 'install' | 'setup'
  /** The proposed bots, with stable handles for the answer. */
  bots?: { label: string; name: string }[]
  /** The bot name, or the whole list for older clients. */
  bot: string
  description?: string
  /** What an install runs, in words. */
  detail?: string
  /** What an install runs: its command line or address, then each value it is given. */
  run?: string[]
  /** True when it is for another bot than the one asking. */
  other?: boolean
  fields: PluginFormField[]
  /** A `BRAND_ICONS` key or `glyph:<name>`; skills and servers send none. */
  icon?: null | string
  /** The plugin's id, such as connector:notion or package:github. */
  id: string
  kind: 'plugin'
  name: string
  provider?: null | string
  providers?:
    | {
        /** Signed in already, for a provider with `sign_in`. */
        configured?: boolean
        description?: null | string
        id: string
        label: string
        /** The model provider whose browser sign-in it uses instead of a key. */
        sign_in?: null | string
      }[]
    | null
}

/** What a plugin card answers with. */
export interface PluginAnswer {
  bots?: string[]
  provider?: null | string
  values: Record<string, string>
}

/** What a vault item is. */
export type VaultItemType = keyof typeof categories | 'unsupported'

export interface VaultDetail {
  editable: boolean
  key: string
  kind: string
  label: string
}

/** An identity's fields, by the keys the daemon names them with (`vault::IDENTITY`). */
export type IdentityField =
  | 'address1'
  | 'address2'
  | 'birthday'
  | 'city'
  | 'company'
  | 'country'
  | 'email'
  | 'license'
  | 'name'
  | 'national_id'
  | 'passport'
  | 'phone'
  | 'postcode'
  | 'region'

/**
 * An item in Settings, Vault, as the daemon lists it: never a password, key,
 * code key or identity field beyond the name. Fields beyond the shared ones
 * belong to one type.
 */
export interface VaultItem {
  details?: VaultDetail[]
  files?: { id: string; name: string; size: number }[]
  has_notes?: boolean
  version?: number
  /** The bots that may use it; null means every bot, including new ones. */
  bots: null | string[]
  /** An SSH key's algorithm and fingerprint, such as ssh-ed25519 and SHA256:…. */
  algorithm?: null | string
  /** The names of the fields an identity has filled. */
  fields?: IdentityField[]
  fingerprint?: null | string
  /** A login's one-time code key. */
  has_code?: boolean
  has_key?: boolean
  has_passphrase?: boolean
  has_password?: boolean
  /** Where an SSH key signs in, such as git@github.com. */
  host?: string
  /** The site icon's id in `hexbot.vault.icons`; null shows letters. */
  icon: null | string
  id: string
  /** An identity's full name. */
  name?: string
  notes: string
  public_key?: string
  site: null | string
  title: string
  type: VaultItemType
  updated_at: null | number
  url: string
  username: string
  /** The environment variable a command reads an API key from. */
  variable?: string
}

/** What the owner sees of an item's secrets, by its type. */
export interface VaultRevealed {
  notes?: string
  values?: Record<string, string>
  code?: null | { code: string; valid_for: number }
  fields?: Partial<Record<IdentityField, string>>
  item: VaultItem
  key?: string
  passphrase?: string
  password?: string
  private_key?: string
}

/** Where the vault's key is kept; null before the first item. */
export type VaultKeyStore = 'onepassword' | 'file' | 'keychain' | 'locked' | 'secret_service' | null

/**
 * The key card's fields, on an approval a bot asks with `hexbot_vault` for
 * an API key or an SSH key. What the user pastes goes to the daemon with
 * the answer and is saved in the vault; the bot never sees it.
 */
export interface VaultSecretForm {
  host?: string
  kind: 'vault_secret'
  /** The host of an API key's service, when the bot named one. */
  site?: string
  title: string
  type: VaultItemType
  /** True when it replaces a key already saved. */
  update?: boolean
  url?: string
  variable?: string
}

export interface ApprovalRequest {
  messageId?: string
  turnId?: string
  choices: ApprovalChoice[]
  /** Present once the user answered; the card stays in the transcript. */
  decision?: ApprovalChoice
  /** The user agreed, but what the card was for didn't work. */
  failed?: boolean
  /** The command or action, rendered in monospace. */
  command?: string
  form?: EmailDraftForm | PluginForm | SignInForm | VaultSecretForm
  /** What a draft card did once the mailbox took it, and the email as it went. */
  outcome?: EmailDraftAnswer
  reason?: string
  receivedAt: number
  requestId: string
  /** Reusable rule text saved when the user clicks Always allow. */
  rule?: string
  sessionId: string
  /** Plain-English summary shown as the card heading instead of raw commands. */
  title?: string
  /** The tool call that showed the card, when the daemon names it. */
  toolId?: string
  toolName?: string
}

export interface Attachment {
  dimensions?: ImageSize
  dataUrl?: string
  id: string
  kind: AttachmentKind
  mime: string
  name: string
  /** Gateway-local path returned by `file.attach`. */
  path?: string
  /** Unknown for a file read back from history. */
  size?: number
  /** An object URL for a file this page still holds (a PDF just sent), to open beside the chat. */
  url?: string
}

export type AttachmentKind = 'audio' | 'file' | 'image' | 'pdf' | 'video'

export interface Avatar {
  data: string
  mime: string
}

export type BotApprovalMode = 'inherit' | ApprovalMode

export type BotStatus = 'idle' | 'needs_you' | 'stopped' | 'working'

export interface BotStatusDetail {
  action: null | { kind: 'fix_connector'; connector: string } | { kind: 'retry' }
  /**
   * A failure with no room or conversation of its own, such as a dream's:
   * the bot's chat shows it. Older daemons leave it out.
   */
  in_chat?: boolean
  /**
   * Set while the bot works or waits in a thread: the bot that asked it.
   * Threads have no roster row, so this is how the app opens one. Older
   * daemons leave it out.
   */
  peer_bot?: null | string
  room_id: null | string
  section_id: null | string
  session_id: null | string
  /** Epoch seconds. */
  since: number
  text: string
}

export interface Bot {
  /** Per-bot override; `inherit` follows the deployment setting. */
  approval_mode?: BotApprovalMode
  avatar: Avatar | null
  /** The face picked in an app, drawn live instead of `avatar`; older daemons leave it out. */
  face?: BotFace | null
  /** The bot's own face, put aside while it shows a photo; it comes back when the photo goes. */
  kept_face?: BotFace | null
  created_at: null | number
  description: string
  display_name: string
  last_activity_at: null | number
  model: null | string
  dream_enabled: boolean
  /** Notifications when the bot replies, stops or needs the user, on every device. */
  notify?: boolean
  name: string
  owner_id: string
  persona: string
  /** When SOUL.md last changed, in Unix seconds; null before it exists. Older daemons leave it out. */
  persona_updated_at?: null | number
  /** When you pinned its chat in the list; null when not pinned. Older daemons leave it out. */
  pinned_at?: null | number
  /** The one bot that looks after the others; it can't be deleted. Older daemons leave it out. */
  primary?: boolean
  /** Discord is on for it in Plugins, so its settings show Discord. Older daemons leave it out. */
  discord?: boolean
  /** WeChat is on for it in Plugins, so its settings show WeChat. Older daemons leave it out. */
  wechat?: boolean
  provider: null | string
  /**
   * Whether `provider` has a key or sign-in right now; null without a provider.
   * False means the chat asks for a new model before the next message. Older daemons leave it out.
   */
  provider_connected?: boolean | null
  /** How hard the model thinks; null means Pi's default, medium. */
  reasoning_effort?: null | ReasoningEffort
  /** Fast mode, where the model offers it (`ModelOption.fast`). Older daemons leave it out. */
  fast?: boolean
  sections_recent: Section[]
  sections_total: number
  skills: string[]
  status?: BotStatus
  status_detail?: BotStatusDetail | null
  title: string
  tools: string[]
  /** Tools set up on the daemon's computer; older daemons leave it out. */
  available_tools?: BotTool[]
  updated_at: null | number
  /** Per-bot working directory; null means the deployment workspace. */
  workdir?: null | string
  /** The bot's own soul and memory limits in characters; null follows Settings. Older daemons leave them out. */
  soul_char_limit?: null | number
  memory_char_limit?: null | number
  /** The limits in effect: the bot's own, else the setting. Older daemons leave them out. */
  soul_cap?: number
  memory_cap?: number
}

/** The bots' computer, one Cua sandbox per daemon (DESIGN.md, "Architecture"). */
/** `repairing`: the daemon brings back a computer lost with its container engine. */
export type ComputerState =
  | 'absent'
  | 'error'
  | 'repairing'
  | 'resetting'
  | 'restarting'
  | 'running'
  | 'starting'
  | 'stopped'
  | 'stopping'

export type ComputerSize = 'large' | 'medium' | 'small'
/**
 * How the computer's screen streams to this device. `auto` follows the
 * connection, from 1080p at 60 fps down to 720p at 30 fps; the others hold.
 */
export type ComputerQuality = '1080p30' | '1080p60' | '720p30' | '720p60' | 'auto'

/** Where a bot last acted, as fractions of the screen, and when. */
export interface ComputerCursor {
  action: string
  /** Seconds since the epoch. */
  at: number
  bot: string
  x: number
  y: number
}

/** Terminal or desktop on one computer: whether it can be used now, and the bots that may. */
export interface ComputerCapability {
  /** Saved permissions, including while sharing is paused. */
  assigned?: string[] | null
  /** Bots with the Computer Use plugin, including those without this screen. */
  computer_use?: string[] | null
  available: boolean
  bots: string[]
  /** This computer's desktop: shared with the bots, and set up for Cua. */
  on?: boolean
  ready?: boolean
  /** Why it can't be offered, when it can't. */
  note?: null | string
  /** This computer's terminal runs in the OS sandbox (not on Windows). */
  sandboxed?: boolean
}

/**
 * One place bots can act (`machines.rs`): the bots' computer (`vm`), the
 * daemon's own (`host`), or one of the user's computers (`device:<id>`),
 * online while Hexbot is open there and allowed.
 */
export interface Computer {
  default_terminal?: boolean | null
  offered_folders?: Record<string, string> | null
  can_share_folders?: boolean
  folders?: Record<string, { path: string; bots: string[] }> | null
  access?: DeviceAccess
  /** Apps a bot may always use there, by bot. */
  apps: Record<string, string[]>
  available: boolean
  desktop: ComputerCapability
  id: string
  kind: 'device' | 'host' | 'vm'
  name: string
  /** The bots' computer is in use; the others are always on. */
  on: boolean
  online: boolean
  os: string
  terminal: ComputerCapability
  /** The Mac apps a Mac shares with bots; null on any other computer.
   * `here`: set from any app (this computer); otherwise only on that Mac. */
  mac_apps?: MacApps | null
}

export interface MacApps {
  available: boolean
  here: boolean
  on: string[]
}

/** Work the daemon sends this app's own computer (`hexbot.computers.request`). */
export interface ComputerRequest {
  /** With kind `mac`: the Mac app and its action. */
  action?: string
  app?: string
  args?: Record<string, unknown>
  command?: string
  /** The action the daemon last checked: only an already running Cua may send it. */
  final?: boolean
  kind: 'desktop' | 'mac' | 'terminal' | 'folder'
  token?: string
  request_id: string
  timeout?: number
  tool?: string
}

export interface ComputerStatus {
  /** The action in progress, such as `click`, and the bot doing it. */
  activity: null | string
  actor: null | string
  /** Whether the daemon's computer has Cua; events leave it out. */
  available?: boolean
  /** `user` while the user has paused the bots; their actions wait for `bot`. */
  control: 'bot' | 'user'
  cursors: ComputerCursor[]
  error: null | string
  image?: string
  size?: ComputerSize
  sizes?: { cpu: number; memory_gb: number; name: ComputerSize }[]
  state: ComputerState
}

/** Pi's thinking levels; Pi clamps each to what the model supports. */
export type ReasoningEffort = 'high' | 'low' | 'max' | 'medium' | 'minimal' | 'off' | 'xhigh'

/** Keys of `Bot.tools`; each maps to one Hexbot toolset on the daemon. */
export type BotTool =
  | 'computer_use'
  | 'delegate'
  | 'files'
  | 'message_bots'
  | 'scheduling'
  | 'terminal'
  | 'vision'
  | 'voice'

/** A generated face's shape and colour ids (`lib/avatar-builder.ts`). */
export interface BotFace {
  color: string
  shape: string
}

export interface BotCreateInput {
  avatar?: string
  fast?: boolean
  face?: BotFace | null
  description?: string
  display_name?: string
  model: string
  name: string
  persona?: string
  provider: string
  reasoning_effort?: null | ReasoningEffort
  skills?: string[]
  title?: string
  tools?: string[]
}

export type BotUpdatePatch = Partial<Omit<BotCreateInput, 'avatar' | 'name'>> & {
  approval_mode?: BotApprovalMode
  avatar?: null | string
  dream_enabled?: boolean
  notify?: boolean
  workdir?: null | string
  soul_char_limit?: null | number
  memory_char_limit?: null | number
}

export type ConnectorGroup = 'computer' | 'devices' | 'mcp' | 'search' | 'social_home' | 'work'

export type ConnectorState = 'error' | 'not_set_up' | 'ready'

export interface ConnectorField {
  advanced: boolean
  help: string
  /** Masked tail of the stored value, like "…4f2a". */
  hint: null | string
  key: string
  label: string
  /** Leaving it empty is fine, as with a free provider's optional key. */
  optional?: boolean
  /** Provider this field belongs to; null when every provider needs it. */
  provider?: null | string
  secret: boolean
  set: boolean
  url: null | string
}

export interface ConnectorProviderOption {
  configured: boolean
  /** What to know before choosing it, such as needing no key. */
  description?: null | string
  id: string
  label: string
  /**
   * The model provider whose browser sign-in it uses instead of a key, such
   * as `xai-oauth` for SuperGrok. Older daemons leave it out.
   */
  sign_in?: null | string
}

/** One row of the connector catalog, with daemon and per-bot state. */
/** A Google or Microsoft connector's sign-in. */
export interface ConnectorAccount {
  email: null | string
  /** Google or Microsoft. Daemons from before the connectors split leave it out. */
  provider?: AccountProvider
  /** What a sign-in and a sign-out name: the connector. */
  service: string
  signed_in: boolean
}

export interface Connector {
  /** What a bot can do with it, a few words each. */
  abilities?: null | string[]
  /** Google and Microsoft: set up by signing in, not with a key. */
  account?: ConnectorAccount | null
  description: string
  /** Discord: each bot it is on for, with its own Discord app's state. */
  discord?: Record<string, DiscordBotState>
  /** WeChat: each bot it is on for, with its own connection's state. */
  wechat?: Record<string, WeChatBotState>
  enabled_bots: string[]
  /** Null when the list was fetched without a bot. */
  enabled_for_bot: boolean | null
  /** The account its connectors share, which groups them: Google's sit together. */
  family?: AccountProvider | null
  fields: ConnectorField[]
  group: ConnectorGroup
  /** A `BRAND_ICONS` key, or `glyph:<name>` for a neutral icon. */
  icon: string
  id: string
  last_error: null | { at: number; text: string }
  mcp?: {
    /** The server name in its tools' names (`mcp__<name>__<tool>`); may contain underscores. */
    name?: string
    running: boolean
    /** Its browser sign-in; null when it isn't known to need one. Older daemons omit it. */
    sign_in?: null | { expired: boolean; service: string; signed_in: boolean }
    test_failed?: boolean
    tool_count: number | null
    transport: 'http' | 'sse' | 'stdio'
  }
  name: string
  provider?: null | string
  providers?: ConnectorProviderOption[]
  /** Set up, so it can be given to a bot. Older daemons omit it. */
  ready?: boolean
  /** The bots it is set up for, as through a key in a bot's own settings. */
  ready_bots?: string[]
  /** On for these bots but waiting for setup: kept when the bots change, and given once set up. */
  waiting_bots?: string[]
  scope: 'bot' | 'daemon'
  state: ConnectorState
  state_text: string
}

export interface ConnectorTest {
  message: string
  ok: boolean
}

/** One of an MCP server's environment values or headers; the value stays on the daemon. */
export interface PluginValue {
  /** Masked tail of the value, like "…4f2a". */
  hint: null | string
  key: string
  set: boolean
}

export interface PluginServer {
  args?: string[]
  command?: string
  env: PluginValue[]
  headers: PluginValue[]
  transport: 'http' | 'stdio'
  url?: string
}

export interface SkillCollection {
  id: string
  title: string
  author: string
  description: string
  repo: string
  revision: string
  prefix: string
  /** Where the skills are, under `prefix`. Older daemons leave it out: `skills`. */
  folders?: string[]
  skills: string[]
  /** Catalog names already in use by a bot's private skills. */
  unavailable?: string[]
}

/** `hexbot.plugins.list`: each kind with the bots it is given to. */
export interface PluginsList {
  vault_provider?: string
  collections?: SkillCollection[]
  /** Connectors and MCP servers; a server also carries `server`. */
  connectors: (Connector & {
    bots: string[]
    kind: 'connector'
    server?: PluginServer
    /** The skills it comes with: a bot has them while it has the connector. */
    skills?: { description: string; disabled_globally?: boolean; name: string }[]
  })[]
  /** Absent on daemons from before packages. */
  packages?: {
    bots: string[]
    /** The skill collection it came from. Older daemons leave it out. */
    collection?: null | string
    connector: Connector | null
    description: string
    id: string
    /** The bot that asked for it, or null when you installed it. */
    installed_by: null | string
    kind: 'package'
    name: string
    ready: boolean
    /** A package of skills alone: the bots it is set up for, as through a key in a bot's own settings. */
    ready_bots?: string[]
    /** On for these bots but waiting for setup: kept when the bots change, and given once set up. */
    waiting_bots?: string[]
    server: null | PluginServer
    skills: { description: string; name: string }[]
    state: ConnectorState
    state_text: string
  }[]
  skills: (SkillInfo & {
    bots: string[]
    disabled_globally?: boolean
    id: string
    kind: 'skill'
    ready_bots?: string[]
    /** On for these bots but waiting for setup: kept when the bots change, and given once set up. */
    waiting_bots?: string[]
    source?: string
  })[]
}

export type PluginKind = 'connector' | 'package' | 'skill'

/** One row of Settings, Plugins, whatever its kind. */
export interface Plugin {
  bots: string[]
  /** A connector's group, a skill's category, or `mcp`, `skills`, `tools`. */
  category: string
  /** The connector row behind a connector or a server, for set-up and tests. */
  connector?: Connector | null
  description: string
  /** A skill switched off in Settings for every bot. */
  disabled_globally?: boolean
  /** Discord: each bot it is on for, with its own Discord app's state. */
  discord?: Record<string, DiscordBotState>
  /** WeChat: each bot it is on for, with its own connection's state. */
  wechat?: Record<string, WeChatBotState>
  icon: string
  id: string
  installed_by?: null | string
  kind: PluginKind
  name: string
  /** It can be given to a bot now; one that isn't can still be taken away. */
  ready: boolean
  /** The bots it can be given to while it is not set up for every bot. */
  ready_bots?: string[]
  /** On for these bots but waiting for setup: kept when the bots change, and given once set up. */
  waiting_bots?: string[]
  server?: null | PluginServer
  skills?: { description: string; disabled_globally?: boolean; name: string }[]
  source?: string
  state: ConnectorState
  state_text: string
}

/** Something a skill needs before bots can use it. */
export type SkillRequirement =
  | { kind: 'command'; name: string }
  /** One of these connectors on for the bot, by name: the skill comes with them. */
  | { kind: 'connector'; name: string[] }
  | { kind: 'env'; name: string }
  | { kind: 'platform'; name: string[] }

export interface SkillInfo {
  category: string
  description: string
  /** On for this bot and ready: what the bot sees. */
  enabled: boolean
  /** This bot's own switch, kept while the skill waits for setup. */
  enabled_for_bot?: boolean
  missing?: SkillRequirement[]
  name: string
  /** Everything it needs is on the daemon's computer. Older daemons omit it. */
  ready?: boolean
}

export type ConnectionStatus =
  'connected' | 'connecting' | 'idle' | 'offline' | 'reconnecting' | 'unauthorized'

export type ConnectionTarget =
  | { deviceToken: string; host: string; kind: 'remote'; port: number; tls: boolean }
  | { kind: 'local'; origin?: string }

export interface DaemonInfo {
  addresses: string[]
  auth_required: boolean | null
  daemon_name: string
  hermes_version: null | string
  home: string
  install_id: null | string
  lan_enabled: boolean
  platform: string
  /** The OS sandbox for shell and code tools, null when none; absent on older daemons. */
  sandbox?: 'bubblewrap' | 'sandbox-exec' | null
  /** `sandbox` once the daemon has sandboxed approvals; absent on older daemons. */
  approvals?: 'sandbox'
  /** Interactive local commands can use the network and write outside the workspace. */
  interactive_approvals?: true
  /** True once `hexbot.approvals.rules.*` remembers Always allow and Ask first rules. */
  approval_rules?: true
  /**
   * True once `hexbot.sections.create` returns the bot's one chat; an older
   * daemon makes a new section every time.
   */
  one_chat?: true
  /** True once `session.recall` takes back your latest message in a chat; absent on older daemons. */
  recall?: true
  /** True once `hexbot.reactions.*` keeps an emoji on a message in a bot's chat; absent on older daemons. */
  reactions?: true
  /** True once `hexbot.sections.history` reads a chat without starting its bot; absent on older daemons. */
  section_history?: true
  /**
   * True once the history methods take `history_limit` and `history_before`,
   * so a long chat opens on its newest rows and pages back; absent on older daemons.
   */
  history_pages?: true
  /** True once `hexbot.bots.duplicate` copies a bot; absent on older daemons. */
  duplicate_bots?: true
  /** True once `hexbot.search` looks through every chat and room; absent on older daemons. */
  search?: true
  /** Input, run and assistant fragment correlation metadata; absent on older daemons. */
  transcript_identity?: boolean
  /** How the daemon can update itself when asked; absent on older daemons. */
  update_capability?: 'desktop' | 'service' | null
  /** True once apps report to the daemon for Update everything; absent on older daemons. */
  app_updates?: true
  version: string
}

/** Where a `hexbot.search` result is: a message in a bot's chat or in a room. */
export interface FoundPlace {
  /** Unix seconds. */
  at: null | number
  /** Who said it: null for you in a chat, a bot's handle, or a person's id in a room. */
  author: null | string
  /** The name of someone who wrote from Discord. */
  author_name?: null | string
  bot?: string
  /** The message there: its row in a chat, its seq in a room. */
  id: string
  room_id?: string
  section_id?: string
}

/** `hexbot.search`: what matches in every chat and room, newest first within each kind. */
export interface FoundEverywhere {
  files: (FoundPlace & { name: string; path: string })[]
  messages: (FoundPlace & { snippet: string })[]
  /** True when a kind had more than the daemon sends. */
  more: boolean
  visuals: (FoundPlace & { snippet: string; title: string })[]
}

/** The last service update's result, by its id (DESIGN.md, "Channels"). */
export interface DaemonUpdateOutcome {
  at: string
  from: string
  id: string
  reason: null | string
  status: 'committed' | 'failed' | 'rolled-back' | 'superseded'
  to: string
}

/** `hexbot.update.status` (DESIGN.md, "Architecture"). */
export interface DaemonUpdateStatus {
  at: null | string
  /** The connected PC currently has the HexbotOS system updater. */
  hexbotos?: boolean
  capability: 'desktop' | 'service' | null
  message: null | string
  percent: null | number
  requested: null | string
  status:
    | 'checking'
    | 'downloading'
    | 'failed'
    | 'idle'
    | 'installing'
    | 'requested'
    | 'restarting'
    | 'staged'
    | 'up-to-date'
  /** Older daemons leave these out. */
  update_id?: null | string
  outcome?: DaemonUpdateOutcome | null
  version: null | string
}

/** A service is granted per bot and source. Saved grants survive a disconnect. */
export type AccessMode = 'blocked' | 'custom' | 'full'
export type DeviceAccess = {
  transfers?: { id: string; from: string; to: string; service: string; name: string }[]
  paused?: boolean
  blocked: string[]
  full: string[]
}

export interface DeviceService {
  assigned?: string[]
  computer_use?: string[] | null
  /** Present when several devices offer this service or a preference is saved. */
  preferred?: boolean
  access?: DeviceAccess
  all_devices: string[]
  available: boolean
  bots: string[]
  computer: string
  name: string
  service: string
}

export interface ComputerList {
  computers: Computer[]
  /** Older daemons return only the computers. */
  devices?: Device[]
  services?: DeviceService[]
}

export interface Device {
  hostname?: string | null
  os?: string | null
  /** A shared pairing ID for sign-ins verified with the same key. */
  installation_id?: string | null
  access?: DeviceAccess
  direct_lan?: boolean
  connections?: {
    route: string
    latency_ms: number | null
    address?: string
    state?: 'active' | 'disabled' | 'standby' | 'unavailable'
  }[]
  created_at: null | number
  current: boolean
  id: string
  last_seen_at: null | number
  name: string
  platform: string
  /** A phone that takes pushes. Older daemons leave it out. */
  push?: boolean
}

export interface Message {
  /** Exact accepted input correlation, never inferred from text or position. */
  inputId?: string
  /** One actual daemon run, including hidden or queued inputs. */
  turnId?: string
  /** Durable assistant fragment IDs represented by this bubble. */
  fragmentIds?: string[]
  /** Source identity of each closed text part and the current text. */
  partIds?: (string | undefined)[]
  textId?: string
  /**
   * The daemon's live status line (`thinking.delta`): a wait notice on a slow
   * provider. Replaced on every event, cleared by an empty one.
   */
  activity?: string
  attachments: Attachment[]
  /**
   * Set while Auto mode checks a step before it runs ("Checking this step",
   * a `checking` status line); an empty `checking` line clears it.
   */
  checking?: string
  /**
   * Cards this message's tools showed, restored from history and already
   * answered: a draft card, sign-in card or plugin card. Live cards are on
   * the transcript instead.
   */
  approvals?: ApprovalRequest[]
  /**
   * Questions this message asked, restored from history and already settled.
   * Live questions are cards on the transcript instead.
   */
  clarifies?: ClarifyRequest[]
  createdAt: number
  /** Inline error row attached to this message (`error` event). */
  error?: string
  id: string
  /**
   * What the bot said earlier in the same turn, one entry per message it
   * finished before calling a tool. Each is its own bubble; `text` is the
   * message after the last of them.
   */
  parts?: string[]
  role: MessageRole
  /**
   * When it was sent, for showing the time: a bot's reply when it finished,
   * from its last history row or its live completion. `createdAt` stays 0 on
   * restored messages, which marks them as history.
   */
  sentAt?: number
  /** Set once `message.complete` arrives with a non-ok status. */
  status?: string
  streaming: boolean
  text: string
  /** The reasoning trace, appended by `reasoning.delta`. */
  thinking?: string
  /** Fragment that produced this reasoning trace, when known. */
  thinkingId?: string
  /** Reasoning retained separately when one bubble folds several source fragments. */
  thinkingByFragment?: Record<string, string>
  toolCalls: ToolCall[]
  usage?: Usage | null
  /** When the last reasoning or tool event landed; with `createdAt` it times the work. */
  workUntil?: number
}

export type MessageRole = 'assistant' | 'system' | 'tool' | 'user'

/**
 * One emoji left on a message in a bot's chat (`hexbot.reactions.*`): yours on
 * what the bot said, the bot's on what you said. Each side leaves at most one
 * on a message.
 */
export interface Reaction {
  /** When it was left, in Unix seconds. */
  at: number
  /** The bot that left it, when `by` is `bot`. */
  bot?: string
  by: 'bot' | 'user'
  emoji: string
  /** The history row it is on (`row_id`). */
  message_id: string
}

/** `hexbot.reactions.changed`, and the reply to `hexbot.reactions.set`: one message's reactions now. */
export interface ReactionsChanged {
  /** The input your message was sent as, so a copy not yet read from history is found. */
  input_id?: string
  message_id: string
  reactions: Reaction[]
  section_id: string
}

export interface ModelOption {
  context?: number
  /** The model can run in fast mode: the same model, faster, at a higher price. */
  fast?: boolean
  id: string
  input_cost?: number
  label: string
  output_cost?: number
  provider: null | string
  /** Levels the model accepts, in order; absent when unknown. */
  reasoning_levels?: ReasoningEffort[]
}

export interface NetworkInfo {
  addresses: string[]
  bind_host: string
  lan_enabled: boolean
  port: number
  restarting?: boolean
}

export interface ConnectStatus {
  registered: boolean
  daemon_id: null | string
  slug: null | string
  tunnel_hostname: null | string
  tunnel_running: boolean
  last_heartbeat_at: null | number
  last_error: null | string
  identity_error?: null | string
}
export interface ConnectRegistration {
  device_code: string
  user_code: string
  verify_url: string
  interval: number
}

export interface PairingCode {
  code: string
  expires_at: number
  link: string
}

export interface ProviderLogin {
  code: string
  login_id: string
  message: string
  provider: string
  status: 'cancelled' | 'done' | 'error' | 'pending' | 'starting'
  supported?: boolean
  url: string
}

export interface Provider {
  /** `api_key`, or `oauth_*` for a subscription sign-in. */
  auth_type: string
  /** `null` means an external OAuth provider whose state is unknown. */
  configured: boolean | null
  id: string
  /** False for providers configured through a local SDK, process, or endpoint config. */
  key_supported?: boolean
  label: string
  models_source: string
  /** Set on an OpenAI-compatible server the user added. */
  server?: ProviderServer
}

/** An OpenAI-compatible server: its address, never its key. */
export interface ProviderServer {
  base_url: string
  /** The fingerprint of the server's own certificate, when the user trusted it. */
  certificate?: string
  /** Tokens; null when the daemon assumes its default. */
  context_length: null | number
  /** False for a server written into the daemon's config.yaml by hand. */
  editable: boolean
  has_key: boolean
}

export interface Section {
  archived_at: null | number
  bot: string
  created_at: null | number
  /** When the bot last finished a turn here that the user has not seen yet. */
  done_at?: null | number
  id: string
  /** Messages that came since you last read it. Older daemons leave it out; `done_at` then stands for one. */
  unread_count?: number
  live_session_id: null | string
  message_count: number
  /**
   * Set on a thread: the private conversation in which `peer_bot` asked `bot`
   * for help through `message_bot`. Threads stay out of every section list.
   */
  peer_bot?: null | string
  /**
   * Set on a section with its own job, such as a Check-ins from before the
   * heartbeat (`checkins`). It is never the bot's chat. Older daemons leave it out.
   */
  purpose?: null | string
  preview: string
  title: string
  /** `bot` when the bot named the section itself; null once the user renames it. */
  title_by: 'bot' | null
  updated_at: null | number
}

export interface SessionInfo {
  branch?: null | string
  cwd?: null | string
  model?: null | string
  profile_name?: null | string
  project?: null | string
  provider?: null | string
  skills?: string[]
  tools?: string[]
}

export interface Settings {
  approval_mode: ApprovalMode
  /** `provider/model` pre-filled for new bots. */
  default_model?: null | string
  /** Copied to new bots on this model. Older daemons omit both fields. */
  default_reasoning_effort?: null | ReasoningEffort
  default_fast?: boolean
  /** `provider/model` bots fall back to when their own provider fails. */
  fallback_model?: null | string
  /** `provider/model` that reviews Auto mode's steps; null is each bot's own model. */
  review_model?: null | string
  billing_notice_ack: boolean
  lan_enabled: boolean
  bot_daily_token_budget?: null | number
  room_bot_turns_per_human_turn?: number
  room_budget_tokens_per_human_turn?: null | number
  service_installed: boolean
  workspace_dir: string
  dream_enabled: boolean
  dream_time: string
  /** Every bot's heartbeat. Absent on daemons from before the heartbeat. */
  heartbeat_enabled?: boolean
  /** Anonymous usage data from this daemon (DESIGN.md, "Security and privacy"). Absent on older daemons. */
  usage_data?: boolean
  /** Default soul and memory limits in characters for bots without their own. Absent on older daemons. */
  soul_char_limit?: number
  memory_char_limit?: number
}

export interface HeartbeatRun {
  id: string
  bot: string
  kind: 'manual' | 'scheduled'
  started_at: string
  finished_at: null | string
  status: 'complete' | 'failed' | 'running'
  /** The run's own log, or why it failed. */
  summary: string
  /** It posted in the bot's chat. */
  messaged: boolean
}

/** A bot's heartbeat: its checklist, HEARTBEAT.md, and what came of it. */
export interface HeartbeatStatus {
  enabled: boolean
  every_minutes: number
  bot: string
  text: string
  cap: number
  /** Nothing to check yet, so nothing runs. */
  empty: boolean
  running: boolean
  next_run_at: null | string
  recent: HeartbeatRun[]
  /** The Check-ins conversation from before the heartbeat, while it is kept. */
  earlier_checkins: null | string
}

/** The one person a daemon belongs to. */
export interface CurrentUser {
  /** Absent on daemons without display-name editing. */
  can_rename?: boolean
  /** Older daemons may say member; they reject Bypass from members. */
  role?: 'admin' | 'member'
  id: string
  display_name: string
}
/** One span: an RPC, a run, or a model call or tool inside a run (`hexbot.diagnostics.get`). */
export interface DiagnosticsSpan {
  id: number
  trace: number
  parent: number | null
  name: string
  kind: 'model' | 'rpc' | 'run' | 'tool'
  /** Unix milliseconds. */
  start: number
  duration_ms: number
  error: string | null
  attrs: Record<string, unknown>
  /** Traces only: spans in the trace and how many failed. */
  spans?: number
  errors?: number
}

export interface DiagnosticsProcess {
  pid: number
  ppid: number
  depth: number
  name: string
  label: string | null
  /** Percent of one core. */
  cpu: number
  /** Resident memory in bytes. */
  rss: number
  /** `[unix ms, cpu, rss]`, oldest first. */
  history: [number, number, number][] | null
}

export interface DiagnosticsStatement {
  sql: string
  count: number
  total_ms: number
  avg_ms: number
  max_ms: number
}

export interface DiagnosticsCacheRow {
  name: string
  calls: number
  input: number
  cache_read: number
  cache_write: number
  output: number
  cost: number
  hit_rate: number | null
}

export interface DiagnosticsFailure {
  at: number
  kind: 'process' | 'rpc' | 'run'
  source: string
  message: string
  trace: number | null
}

export interface DiagnosticsFailureGroup {
  kind: DiagnosticsFailure['kind']
  source: string
  pattern: string
  example: string
  count: number
  first: number
  last: number
}

/** One file in `<home>/logs` (`hexbot.diagnostics.logs`). */
export interface DiagnosticsLogFile {
  name: string
  size: number
  /** Unix milliseconds of the last change. */
  modified: null | number
}

export interface DiagnosticsLogLine {
  /** Byte offset of the line in its file. */
  offset: number
  text: string
  /** The daemon's guess from the words in the line. */
  level: 'error' | 'warning' | null
}

/** `hexbot.diagnostics.logs`: one page of a log file, read from the end. */
export interface DiagnosticsLogs {
  files: DiagnosticsLogFile[]
  /** The file read, or null when the folder is empty. */
  file: null | string
  /** Oldest first. */
  lines: DiagnosticsLogLine[]
  size: number
  /** Pass as `before` for the page before this one. */
  before: number
  more: boolean
}

/** `hexbot.diagnostics.get`: what the daemon measured since it started. */
export interface DiagnosticsSnapshot {
  generated_at: number
  daemon: {
    pid: number
    version: string
    pi_version: string | null
    started_at: number
    uptime_s: number
    supervisor: string | null
    home: string
  }
  host: {
    hostname: string | null
    os: string
    os_version: string | null
    kernel: string | null
    arch: string
    cpu_model: string | null
    cpu_cores: number | null
    memory_total: number | null
    memory_available?: number | null
    load?: [number, number, number]
    disk_total?: number
    disk_available?: number
  }
  launch: {
    total_ms: number | null
    phases: { name: string; start_ms: number; duration_ms: number }[]
  }
  resources: {
    interval_s: number
    error: string | null
    samples: {
      t: number
      cpu: number
      rss: number
      processes: number
      daemon_cpu: number
      daemon_rss: number
    }[]
    processes: DiagnosticsProcess[]
  }
  load: {
    sessions: number
    running: number
    capacity: number
    capacity_free: number
    sockets: number
    open_runs: number
    rpc_per_minute: number
    runs_last_hour: number
  }
  caches: {
    prompt:
      | {
          window_h: number
          calls: number
          input: number
          cache_read: number
          cache_write: number
          output: number
          hit_rate: number | null
          by_bot: DiagnosticsCacheRow[]
          by_model: DiagnosticsCacheRow[]
        }
      | { error: string }
    sqlite: {
      opens: number
      open_avg_ms: number
      open_max_ms: number
      cache_hits: number
      cache_misses: number
      cache_hit_rate: number | null
      statements: number
      statement_avg_ms: number
      statement_total_ms: number
      busiest: DiagnosticsStatement[]
      slowest: DiagnosticsStatement[]
      db_bytes: number | null
      runtime_db_bytes: number | null
      wal_bytes: number | null
    }
  }
  spans: {
    kept: number
    capacity: number
    names: {
      name: string
      kind: DiagnosticsSpan['kind']
      count: number
      errors: number
      avg_ms: number
      p95_ms: number | null
      max_ms: number | null
      total_ms: number
      last_at: number
    }[]
    recent: DiagnosticsSpan[]
    traces: DiagnosticsSpan[]
  }
  failures: {
    total: number
    recent: DiagnosticsFailure[]
    common: DiagnosticsFailureGroup[]
  }
}

export interface UsageSummary {
  input_tokens: number
  output_tokens: number
  estimated_cost_usd: number
  by_bot:
    | Record<string, { input_tokens: number; output_tokens: number; estimated_cost_usd?: number }>
    | Array<{
        bot: string
        input_tokens: number
        output_tokens: number
        estimated_cost_usd?: number
      }>
}

/** Where a model call happened: a bot's chat, a room, a background run. */
export type UsagePlace =
  'chat' | 'dream' | 'heartbeat' | 'job' | 'other' | 'room' | 'subagent' | 'thread'

/** One bucket, bot, model and place from `hexbot.usage.report`. */
export interface UsageReportRow {
  /** Start of the bucket, Unix seconds. */
  t: number
  bot: string
  model: string
  provider: string
  place: UsagePlace
  calls: number
  input: number
  cache_read: number
  cache_write: number
  output: number
  cost: number
}

export interface UsageReport {
  since: number
  until: number
  /** `t` is the edge each row's bucket starts at. */
  rows: UsageReportRow[]
  /** The window as long just before `since`. */
  previous: { calls: number; cost: number; tokens: number }
  /**
   * Usage from before the native runtime, which kept running totals with no
   * time per call, so it has no day.
   */
  earlier: { cost: number; tokens: number }
}

export interface RoomMember {
  added_at: number
  added_by: string
  /** The member's display name; older daemons may leave it out. */
  display_name?: null | string
  last_read_seq: number
  left_at: null | number
  member_id: string
  member_kind: 'bot' | 'human'
  room_id: string
}

export interface RoomLimits {
  bot_daily_token_budget?: null | number
  bot_turns_per_human_turn?: null | number
  budget_tokens_per_human_turn?: null | number
  [key: string]: unknown
}

/** The Discord channel a room mirrors (`discord_channels`). */
export interface RoomDiscord {
  channel_id: string
  channel_name: null | string
  guild_id: string
  guild_name: null | string
  /** Opens the channel in Discord. */
  url: string
}

/**
 * How a bot acts in a Discord server: answers mentions and sees only them,
 * answers mentions and reads along, joins in as an active member, or answers
 * every message.
 */
export type DiscordMode = 'active' | 'everyone' | 'mentions' | 'reads'

/** A Discord server a bot's app is in. */
export interface DiscordServer {
  id: string
  /** Its own mode; null follows the bot's. */
  mode: DiscordMode | null
  name: string
}

/** A bot's own Discord app (`hexbot.discord.*`); null when it has none. */
export interface DiscordStatus {
  application_id: string
  bot: string
  connected_at: null | number
  /** What went wrong, in words, when `status` is `error`. */
  error: null | string
  /** Adds the bot's Discord app to a server. */
  invite_url: string
  /** How it acts in a server that has no mode of its own. Older daemons leave it out. */
  mode?: DiscordMode
  /** The Discord rooms the bot is in. */
  rooms: { channel_name: null | string; guild_name: null | string; id: string }[]
  /** The servers its app is in. Older daemons leave it out. */
  servers?: DiscordServer[]
  status: 'connecting' | 'error' | 'online'
  user_id: null | string
  username: null | string
}

/** A bot's Discord app as Plugins shows it; `not_connected` before its token. */
export interface DiscordBotState {
  error: null | string
  status: 'connecting' | 'error' | 'not_connected' | 'online'
  username: null | string
}

/** A bot's WeChat connection (`hexbot.wechat.*`). */
export interface WeChatStatus {
  bot: string
  connected_at: null | number
  /** What went wrong, in words, when `status` is `error`. */
  error: null | string
  status: 'connecting' | 'error' | 'online'
}

/** The QR code being scanned to connect a bot to WeChat. */
export interface WeChatLogin {
  error: null | string
  /** Black squares as an SVG path on a `size` by `size` grid; only while it can be scanned. */
  qr: { path: string; size: number } | null
  /** `code`: WeChat shows digits on the phone to type here. */
  state: 'code' | 'failed' | 'scan' | 'scanned'
  /** The address in the code, a page that shows it. */
  url: string
}

export interface WeChatState {
  /** WeChat is on for the bot in Plugins. */
  enabled: boolean
  login: null | WeChatLogin
  /** null: not connected. */
  wechat: null | WeChatStatus
}

/** A bot's WeChat as Plugins shows it; `not_connected` before its first scan. */
export interface WeChatBotState {
  error: null | string
  status: 'connecting' | 'error' | 'not_connected' | 'online'
}

export interface Room {
  approval_mode: BotApprovalMode | null
  archived_at: null | number
  created_at: number
  /** Set when the room is a Discord channel; older daemons leave it out. */
  discord?: null | RoomDiscord
  id: string
  last_activity_at: number
  limits: RoomLimits
  main_bot: null | string
  members: RoomMember[]
  name: string
  owner_id: string
  /** When you pinned it in the list; null when not pinned. Older daemons leave it out. */
  pinned_at?: null | number
  /** Messages since you last read it, other than yours. Older daemons leave it out. */
  unread_count?: number
  /** The newest event `unread_count` covers: later messages add to it. */
  unread_seq?: number
  /** Bots with a turn running now; older daemons leave it out. */
  turns?: Pick<
    RoomTurn,
    'asks' | 'bot' | 'context' | 'id' | 'live_session_id' | 'pending_requests' | 'turn_id'
  >[]
  updated_at: number
}

export type RoomEventKind =
  | 'limit.tripped'
  | 'member.added'
  | 'member.left'
  | 'message.bot'
  | 'message.user'
  | 'note'
  | 'turn.failed'
  | 'turn.started'
  | 'waiting.human'

export interface RoomEvent {
  actor_id: null | string
  /** `discord`: someone in the Discord channel, named in `payload.author`. */
  actor_kind: null | 'bot' | 'discord' | 'human' | 'system'
  created_at: number
  kind: RoomEventKind
  payload: Record<string, unknown> & {
    attachments?: unknown[]
    author?: { id?: string; name?: string }
    bot?: string
    /** One id per send, including its retries. Absent on older daemons. */
    input_id?: string
    text?: string
  }
  room_id: string
  seq: number
}

export interface RoomTurnAsk {
  args?: unknown
  context?: string
  message_id?: string
  occurrence_id?: string
  parent_occurrence_id?: string
  parent_tool_call_id?: string
  result?: unknown
  section_id?: null | string
  status: 'error' | 'ok' | 'running'
  tool_id: string
  turn_id?: string
}

export interface RoomTurn {
  /** Active or settled `message_bot` calls in this running turn; older daemons leave it out. */
  asks?: RoomTurnAsk[]
  bot: string
  /** A snapshot ordered with live context reports. */
  context?: Pick<ContextUsage, 'compacting' | 'seq'>
  /** Room-turn row identifier from `room_turns`, when the daemon reports it. */
  id?: string
  live_session_id: null | string
  /** Cards the running turn still waits on, at this read; older daemons leave it out. */
  pending_requests?: string[]
  room_id: string
  status: string
  /** Active Pi turn identifier, when the daemon reports it. */
  turn_id?: string
}

export interface StatusLine {
  kind: string
  text: string
}

export interface ToolCall {
  imageDimensions?: ImageDimensions
  computerName?: string
  /** Assistant fragment that issued this call, when the daemon proves it. */
  messageId?: string
  /** Stable per-call occurrence identifier shared by events, snapshots, and history. */
  occurrenceId?: string
  parentToolCallId?: string
  /** Occurrence ID of the enclosing parent tool call, distinguishing reused parent call IDs. */
  parentOccurrenceId?: string
  /** True once this call has matched a live or replayed `tool.start` in this session. */
  liveStarted?: boolean
  /** True once this call has matched a live or replayed `tool.complete` in this session. */
  liveCompleted?: boolean
  /** Error payload absorbed by an untagged settled ask while an identical sibling was still running. */
  absorbedError?: unknown
  /** Outcome counts from ambiguous colliding completions while multiple sibling calls ran. */
  ambiguousOutcomes?: { error?: unknown; failed: number; ok: number }
  args: unknown
  durationS: number | null
  name: string
  result: unknown
  startedAt: number
  status: ToolCallStatus
  summary?: string
  toolId: string
}

export type ToolCallStatus = 'error' | 'ok' | 'running' | 'unresolved'

export interface Usage {
  cost?: number
  input_tokens?: number
  output_tokens?: number
  total_tokens?: number
  [key: string]: unknown
}

/**
 * How full a section's context is, from the daemon with `session.usage` and
 * `hexbot.sections.open`. `tokens` is null when no estimate is available or
 * right after a summary; `window` and `compact_at` are null when the model is
 * unknown. The window is never called memory: Memory is the bot's MEMORY.md.
 */
export interface ContextUsage {
  /** Pi summarises above this threshold: window minus reserve, possibly zero or negative. */
  compact_at: null | number
  /** True from a compaction's start until the daemon says it is done. */
  compacting: boolean
  /** True while `tokens` is null because a compaction just ran, until the next reply. */
  recounting?: boolean
  /** Orders reports of one session; a report below the one held is stale. */
  seq?: number
  tokens: null | number
  window: null | number
}
