import { Ionicons } from '@expo/vector-icons'
import {
  type ComponentProps,
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import {
  ActivityIndicator,
  Alert,
  AppState,
  BackHandler,
  Linking,
  Platform,
  StyleSheet,
  View
} from 'react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { StatusBar } from 'expo-status-bar'
import { router, usePathname } from 'expo-router'
import * as ExpoLinking from 'expo-linking'
import * as WebBrowser from 'expo-web-browser'
import * as Crypto from 'expo-crypto'
import { openAppLink } from '../web/src/lib/app-link'
import { composerTools } from '../web/src/lib/composer-tools'
import { AlertFaces } from './src/AlertFaces'
import type { PendingApproval, SkillInfo } from './src/core/types'
import { avatarSrc } from './src/core/avatar'
import { offersComputer } from './src/core/computer'
import { waitingStatus } from './src/core/status'
import { reactionsOn } from './src/core/reactions'
import {
  attachInParts,
  encodeAnswer,
  forgetWholeOnly,
  imageMime,
  MissingAttachment,
  UnconfirmedSend,
  WholeFilesOnly
} from './src/core/chat-send'
import { daemonBehind } from '../web/src/lib/version-skew'
import { version as appVersion } from '../desktop/package.json'
import { type AttachSource, type PickedFile, pickAttachments } from './src/core/pickFile'
import AsyncStorage from '@react-native-async-storage/async-storage'
import {
  ChatChooser,
  ChatScreen,
  type ChatScreenProps,
  ComputerSheet,
  ConnectionScreen,
  DaemonSwitcher,
  FileSheet,
  HexConnectSetup,
  RecentFilesSheet,
  type HomeScreenProps,
  LibraryScreen,
  ModelSummary,
  ProviderGoneCard,
  providerGone,
  SearchSheet,
  SettingsScreen,
  type ApprovalChoice,
  type CardAnswer,
  type AttachmentView,
  type ComposerAttachment,
  type BotStatus,
  type BotSummary,
  type ChatItem,
  type ConversationSummary,
  type DaemonArea,
  type DaemonEntry,
  type DraftStore,
  type FaceSource
} from './src/screens'
import {
  Banner,
  Button,
  confirm,
  Field,
  Form,
  Group,
  Layer,
  LayerRoot,
  Row,
  Text,
  faceColor,
  ThemeProvider,
  useTheme
} from './src/ui'
import { MarkdownText, type ResolveTag } from './src/MarkdownText'
import { VisualFrame } from './src/VisualFrame'
import { visualDocument } from './src/core/visual'
import { askItemId, chatVisuals, mergeTurnTools, sharedFiles, turnAskGroups } from './src/core/chat'
import { type SearchDocument, searchEntries } from './src/core/search'
import { Management, type Panel } from './src/Management'
import { useMobile } from './src/core/useMobile'
import { ResourceSheet } from './src/screens/ResourceSheet'
import {
  canShare as canSharePhone,
  healthCategories,
  healthLabel,
  type PhoneShares
} from './src/core/phone'
import { captureUsage, sendDailyUsage, useUsageData, watchUsageErrors } from './src/core/usage'
import { useFeeling } from './src/core/feelings'
import { clearTapped, useTappedSection } from './src/core/tapped'
import { setAppBadge } from './src/core/push'
import { useNotificationsPrompt } from './src/core/notificationsPrompt'
import {
  botStatusOf,
  chatPreview,
  pulseTarget,
  purposeOf,
  routeId,
  stoppedIn,
  unreadOf as unreadOfBot,
  unreadCountOf
} from './src/core/routes'
import { previewLine } from '../web/src/lib/preview'
import { nameQuotes, quoteOf, type Speaker } from '../web/src/lib/quotes'
import { toMillis } from '../web/src/lib/time'
import {
  attachmentPrompt,
  type ImageSize,
  mediaKind,
  mediaOf,
  mediaSource,
  mimeOf,
  toolImageSize
} from '../web/src/lib/media'
import { type FileComment, withComments } from '../web/src/lib/file-comments'
import { asksOf, askTarget, askWords } from '../web/src/lib/asks'
import { settledCard } from '../web/src/lib/settled-cards'
import type { FoundEverywhere, FoundPlace } from '../web/src/lib/types'
import { namedPlugin, pluginRows } from '../web/src/lib/plugin-rows'
import { mediaUri } from './src/core/media'
import type { OpenedFile } from './src/core/files'
import { mixHex } from '../web/src/lib/visual-style'
import { CONNECT_ORIGIN, parseConnectCallback } from './src/core/links'
import {
  clearConnectSession,
  loadConnectSession,
  loadOpenedFiles,
  saveConnectSession,
  saveOpenedFiles
} from './src/core/storage'
import { chatFiles } from './src/core/recent-files'
import { useSplitLayout } from './src/shell/layout'
import {
  type ChatFile,
  recentFiles,
  rememberOpened
} from '../web/src/lib/recent-files'
import { connectGrant, request, RevokedError } from './src/core/transport'
import type { Bot, ChatTool, ConnectDaemon, PluginsList, Room, Section } from './src/core/types'
WebBrowser.maybeCompleteAuthSession()

function approvalItem(card: PendingApproval): ChatItem {
  return {
    kind: 'approval',
    id: `approval-${card.requestId}`,
    request: {
      ...card,
      choices: card.choices.filter(choice =>
        ['once', 'always', 'session', 'deny'].includes(choice)
      ) as ApprovalChoice[]
    }
  }
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))
const ms = (seconds: number | null | undefined) => (seconds == null ? undefined : seconds * 1000)
/**
 * The page of this app a Settings tag opens, by the page's name on the
 * desktop. Appearance, Privacy, About and Diagnostics have no page here.
 */
const SETTINGS_PANELS: Partial<Record<string, Panel['kind']>> = {
  approvals: 'settings',
  computer: 'computer',
  devices: 'computer',
  connect: 'connect',
  memory: 'about',
  network: 'network',
  notifications: 'notifications',
  passwords: 'vault',
  plugins: 'plugins',
  providers: 'providers',
  updates: 'updates',
  usage: 'usage',
  vault: 'vault',
  voice: 'voice'
}
/** One empty list, so a chat without comments keeps the same one. */
const NO_COMMENTS: FileComment[] = []
const EMPTY_BOTS: BotSummary[] = []
const EMPTY_ITEMS: ChatItem[] = []
function createDraftStore(initial = ''): DraftStore {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    set(next) {
      const updated = typeof next === 'function' ? next(value) : next
      if (updated === value) return
      value = updated
      for (const listener of listeners) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
/** Which status a conversation shows when several bots are busy in it. */
const URGENCY: Partial<Record<BotStatus, number>> = { needs_you: 3, stopped: 2, working: 1 }
/** Rows Search and Files read at a time from a long chat, the most the daemon sends at once. */
const WHOLE_ROWS = 2000
// A face picked in an app is drawn live, with its colour; otherwise the picture.
const faceOf = (b: Bot): FaceSource =>
  b.face
    ? { name: b.display_name, face: b.face }
    : { name: b.display_name, imageUri: avatarSrc(b.avatar) }
const roomMembersOf = (room: Room, bots: Bot[]): FaceSource[] =>
  room.members
    .filter(m => m.member_kind === 'bot' && !m.left_at)
    .flatMap(m => {
      const b = bots.find(bot => bot.name === m.member_id)
      return b ? [faceOf(b)] : []
    })
const DEMO_BOTS: BotSummary[] = [
  {
    id: 'owl',
    name: 'Owl',
    title: 'Chief of staff',
    description: 'Keeps the calendar, travel and family logistics in order.',
    preview: 'Your morning brief is ready.',
    status: 'needs_you'
  },
  {
    id: 'blue',
    name: 'Blue',
    title: 'Research',
    description: 'Reads papers and long reports, then says what changed.',
    preview: 'I found three papers on your topic.',
    status: 'idle'
  },
  {
    id: 'fern',
    name: 'Fern',
    title: 'Inbox manager',
    description: 'Sorts email, drafts replies and asks before sending anything.',
    preview: 'One draft needs your approval.',
    status: 'working',
    activity: 'Sorting 38 emails'
  },
  {
    id: 'milo',
    name: 'Milo',
    title: 'Developer',
    description: 'Fixes bugs in your projects and runs the tests before it says done.',
    preview: 'The tests pass. Ready to review.',
    status: 'idle'
  }
]
const DEMO_ITEMS: ChatItem[] = [
  { id: 'demo-1', kind: 'message', role: 'user', text: 'What needs my attention today?' },
  {
    id: 'demo-2',
    kind: 'message',
    role: 'bot',
    text: 'Your morning brief is ready.\n\nFern has one email draft for you to review. Milo finished the update and all tests pass. You have a clear afternoon after 2 pm.'
  },
  {
    id: 'demo-3',
    kind: 'notice',
    text: 'Demo conversation. Connect a daemon to send messages and run tools.'
  }
]
/** What the routes in `app/` draw, from the state the app keeps. */
export interface AppScreens {
  /** The list's data, for the iOS sidebar and the Android list alike. */
  homeProps: HomeScreenProps
  /** The open chat's props, for the title and buttons the route puts in the system's bar. */
  chatProps: ChatScreenProps | null
  /**
   * What sits beside the iOS sidebar: `settings`, `library`, or the open
   * chat's row (`${kind}-${id}`), or `chat` for one with no row, such as a
   * thread between bots; null for nothing.
   */
  selected: string | null
  /** Choose a sidebar row; null goes back to the list. */
  select: (key: string | null) => void
  /** The open chat or room, if any. */
  chat: ReactNode | null
  settings: ReactNode
  library: ReactNode
  /** The chat route was left, by its native back button or swipe. */
  onChatClosed: () => void
  /** A peer thread opened from another chat/room: Back returns there before leaving to Home. */
  hasThreadReturn: boolean
  /** Files are uploading: the chat stays open until they are sent. */
  uploading: boolean
  /**
   * Pages opened from Settings, a profile or a room's settings, in order. On
   * iOS each is pushed on the system's navigation stack beside the sidebar.
   */
  panels: Panel[]
  /** Draws the page at `index` of `panels` inside `frame`. */
  renderPanel: (index: number, frame: NonNullable<ManagementFrame>) => ReactNode
  /** Keeps the first `count` pages, as the system's back button or swipe leaves the rest. */
  keepPanels: (count: number) => void
}
type ManagementFrame = ComponentProps<typeof Management>['frame']
const Screens = createContext<AppScreens | null>(null)
export function useAppScreens(): AppScreens {
  const screens = useContext(Screens)
  if (!screens) throw new Error('useAppScreens outside App')
  return screens
}
/**
 * The app's state and its cards, around the navigation in `children`: on
 * iOS a SwiftUI split view (`app/_layout.ios.tsx`), on Android a native
 * stack (`app/_layout.tsx`).
 */
export default function App({ children }: { children?: ReactNode }) {
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <MobileApp>{children}</MobileApp>
      </ThemeProvider>
    </SafeAreaProvider>
  )
}

type AttachmentReply = { id?: string; path?: string; dimensions?: ImageSize }
/** Where a composer file is staged: the daemon, its process (`replay_epoch`) and the chat's live session. */
type Staging = { daemon: string | null; epoch: string | null; session: string | null }

function MobileApp({ children }: { children?: ReactNode }) {
  const mobile = useMobile()
  const split = useSplitLayout()
  const usage = useUsageData()
  const notificationsPrompt = useNotificationsPrompt(
    mobile.rpc,
    mobile.active?.deviceId,
    mobile.connection === 'connected'
  )
  // Counted once a day while the app is used, including after it comes back
  // from the background; nothing unless usage data is on.
  useEffect(() => {
    watchUsageErrors()
    void sendDailyUsage()
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') void sendDailyUsage()
    })
    return () => subscription.remove()
  }, [])
  const theme = useTheme()
  const [botPage, setBotPage] = useState<string | null>(null)
  const [addDaemon, setAddDaemon] = useState(false)
  const [panels, setPanels] = useState<Panel[]>([])
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [switching, setSwitching] = useState<string | null>(null)
  const [demo, setDemo] = useState(false)
  const [setupId, setSetupId] = useState<string | null>(null)
  const [initialLink, setInitialLink] = useState('')
  const [connectDaemons, setConnectDaemons] = useState<ConnectDaemon[] | null>(null)
  const [connectPending, setConnectPending] = useState(false)
  const [connectSession, setConnectSession] = useState<string | null>(null)
  const [visual, setVisual] = useState<{ title: string; html: string } | null>(null)
  const [file, setFile] = useState<AttachmentView | null>(null)
  /** The bots' computer card is open. */
  const [computerOpen, setComputerOpen] = useState(false)
  /** Search in the open conversation, and the message it last asked the transcript to show. */
  const [searchOpen, setSearchOpen] = useState(false)
  /** A bot's chat's Recent files, and the files opened from each chat on this phone. */
  const [resource, setResource] = useState<{ kind: 'device' | 'folder'; chat: string } | null>(null)
  const [filesOpen, setFilesOpen] = useState(false)
  const [openedFiles, setOpenedFiles] = useState<Record<string, ChatFile[]>>({})
  useEffect(() => {
    void loadOpenedFiles().then(saved => setOpenedFiles(current => ({ ...saved, ...current })))
  }, [])
  // `place` is the chat or room it is in, for a result found from the home list.
  const [focus, setFocus] = useState<{ id: string; nonce: number; place?: string } | null>(null)
  const [searchMemory, setSearchMemory] = useState('')
  const draftStore = useMemo(() => createDraftStore(), [])
  const earlyStore = useMemo(() => createDraftStore(), [])
  // Only a retry of the unchanged draft may use the previous message's key.
  const retry = useRef<{
    id: string
    text: string
    files: string[]
    comments: FileComment[]
    error: string
    // Keep an unconfirmed message out of a new draft started during the send.
    separate?: string
  } | null>(null)
  const sending = useRef<{ typing: boolean } | null>(null)
  // What was typed while a tapped chat opened, by its row: that chat's first draft.
  const earlyRef = useRef<{ row: string; text: string } | null>(null)
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([])
  const [sendingFiles, setSendingFiles] = useState<string[]>([])
  const [question, setQuestion] = useState<{
    requestId: string
    questionId: string
    text: string
    choices: string[]
    multiSelect: boolean
  } | null>(null)
  const attachmentData = useRef(
    new Map<
      string,
      {
        method: string
        params: Record<string, unknown>
        /** Where the file was uploaded, and the id and path the daemon gave it. */
        upload?: Staging & AttachmentReply
        /** The upload on its way; another one, or none, means its answer no longer counts. */
        going?: object
        /** Its turn came while the chat had no live session, as during a reconnect. */
        waiting?: boolean
        /**
         * Kept on the phone for a daemon from before part uploads, which
         * could not take it back: it goes with Send, as before.
         */
        kept?: boolean
      }
    >()
  )
  /** Files upload one after another, each as soon as it is picked. */
  const uploads = useRef<Promise<void>>(Promise.resolve())
  const [uploading, setUploading] = useState(false)
  const [readingDrops, setReadingDrops] = useState<ReturnType<typeof chatNow>[]>([])
  const [questionAnswer, setQuestionAnswer] = useState('')
  const [questionChoices, setQuestionChoices] = useState<string[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const pendingState = useRef<string | null>(null)
  const processedLink = useRef<string | null>(null)
  const mobileRef = useRef(mobile)
  mobileRef.current = mobile
  const nativeUrl = ExpoLinking.useURL()
  const panel = panels.at(-1) ?? null
  const act = useCallback((work: () => Promise<unknown>) => {
    void work().catch(e => mobileRef.current.setError(messageOf(e)))
  }, [])
  // Cards stack: a card already in the stack is returned to instead of opened twice.
  const navigate = (next: Panel, keep?: Record<string, string | boolean>) =>
    setPanels(stack => {
      let list = stack
      const top = list.at(-1)
      if (keep && top) list = [...list.slice(0, -1), { ...top, data: { ...top.data, draft: keep } }]
      let index = -1
      for (let i = list.length - 1; i >= 0; i--)
        if (list[i]!.kind === next.kind) {
          index = i
          break
        }
      return index >= 0 ? [...list.slice(0, index), next] : [...list, next]
    })
  const listConnect = async (token: string) => {
    const result = await request<{ daemons: ConnectDaemon[] }>(`${CONNECT_ORIGIN}/api/daemons`, {
      headers: { Authorization: `Bearer ${token}` }
    })
    setConnectSession(token)
    setConnectDaemons(result.daemons)
  }
  // The sign-in sheet and the app link can both deliver the same callback.
  const handledCallback = useRef<string | null>(null)
  const callback = useCallback(async (url: string) => {
    const state = new URL(url).searchParams.get('state')
    if (state && handledCallback.current === state) return
    handledCallback.current = state
    const stored = await AsyncStorage.getItem('hexbot.connect-pending')
    const pending = stored ? (JSON.parse(stored) as { state: string; at: number }) : null
    const expected = pendingState.current ?? pending?.state
    if (!expected || (pending && Date.now() - pending.at > 10 * 60000))
      throw new Error('Hex Connect sign-in expired. Start it again.')
    const token = parseConnectCallback(url, expected)
    pendingState.current = null
    await AsyncStorage.removeItem('hexbot.connect-pending')
    await saveConnectSession(token)
    await listConnect(token)
  }, [])
  useEffect(() => {
    if (!nativeUrl || processedLink.current === nativeUrl) return
    processedLink.current = nativeUrl
    void (async () => {
      let url = nativeUrl
      if (url.startsWith('exp://') || url.startsWith('exps://')) {
        const path = url.split('/--/')[1]
        if (!path) return
        url = `hexbot://${path}`
      }
      const parsed = new URL(url)
      if (parsed.protocol !== 'hexbot:') return
      if (parsed.hostname === 'connect') {
        await callback(url)
        return
      }
      if (parsed.hostname === 'demo') {
        setDemo(true)
        setBotPage(parsed.searchParams.get('bot'))
        return
      }
      if (parsed.hostname === 'pair') {
        setDemo(false)
        setSetupId(null)
        setInitialLink(url)
        setAddDaemon(true)
      }
      if (parsed.hostname === 'bot') {
        const bot = mobileRef.current.bots.find(b => b.name === parsed.searchParams.get('name'))
        if (bot) await mobileRef.current.openSection(bot)
      }
    })().catch(e => mobileRef.current.setError(messageOf(e)))
  }, [nativeUrl, callback])
  useEffect(() => {
    const opened = mobile.route
    const row =
      opened?.kind === 'room'
        ? `room-${opened.room.id}`
        : opened?.kind === 'section' && !opened.section.peer_bot
          ? `bot-${opened.bot.name}`
          : null
    const typed = earlyRef.current
    setVisual(null)
    setFile(null)
    retry.current = null
    draftStore.set(typed && typed.row === row ? typed.text : '')
    earlyRef.current = null
    earlyStore.set('')
    setAttachments([])
    attachmentData.current.clear()
    setQuestion(null)
  }, [
    mobile.route?.kind === 'section'
      ? mobile.route.section.id
      : mobile.route?.kind === 'room'
        ? mobile.route.room.id
        : null,
    mobile.active?.id,
    draftStore,
    earlyStore
  ])
  const firstQuestion = mobile.chat.questions[0]
  const firstQuestionId = firstQuestion?.questions[0]?.id
  useEffect(() => {
    const pending = mobileRef.current.chat.questions[0]
    const q = pending?.questions[0]
    if (q) {
      setQuestion({
        requestId: pending.requestId,
        questionId: q.id,
        text: q.text,
        choices: q.choices,
        multiSelect: q.multiSelect
      })
      setQuestionAnswer('')
      setQuestionChoices([])
    } else setQuestion(null)
  }, [firstQuestionId, firstQuestion?.requestId])
  const route = mobile.route
  const chatKey =
    route?.kind === 'section' ? route.section.id : route?.kind === 'room' ? route.room.id : null
  const openChat = useRef(chatKey)
  openChat.current = chatKey
  // Quotes from a chat and comments left on its files, waiting above its composer
  // for the next message, by daemon and chat. Not kept: they belong to this run.
  const [fileComments, setFileComments] = useState<Record<string, FileComment[]>>({})
  const commentKey =
    route?.kind === 'section' && mobile.active ? `${mobile.active.id}:${route.section.id}` : null
  // A room has no files to comment on, but its messages can be quoted.
  const waitingKey = mobile.active && chatKey ? `${mobile.active.id}:${chatKey}` : null
  const chatComments = (waitingKey && fileComments[waitingKey]) || NO_COMMENTS
  const withWaiting = (text: string, waiting: FileComment[]) =>
    withComments(
      text,
      waiting,
      route?.kind === 'room'
        ? route.room.members
            .filter(member => member.member_kind === 'bot' && !member.left_at)
            .map(member => member.member_id)
        : undefined
    )
  /** Opens a file on its card; a bot's chat remembers it for its Recent files. */
  const showFile = (opened: AttachmentView) => {
    setFile(opened)
    const path = opened.path
    if (!commentKey || !path || opened.staged) return
    setOpenedFiles(all => {
      const next = {
        ...all,
        [commentKey]: rememberOpened(all[commentKey] ?? [], {
          at: Date.now(),
          name: opened.name,
          path
        })
      }
      void saveOpenedFiles(next)
      return next
    })
  }
  // For the memoised tag handlers and transcript rows, which would otherwise keep an old chat's.
  const showFileRef = useRef(showFile)
  showFileRef.current = showFile
  const openFile = useCallback((opened: AttachmentView) => {
    showFileRef.current(opened)
  }, [])
  const setChatComments = (key: string, change: (list: FileComment[]) => FileComment[]) =>
    setFileComments(all => ({ ...all, [key]: change(all[key] ?? []) }))
  const sameDraft = (pending: NonNullable<typeof retry.current>) =>
    pending.files.join(',') === Array.from(attachmentData.current.keys()).join(',') &&
    pending.text ===
      withWaiting(attachmentPrompt(draftStore.get(), attachmentData.current.size > 0), chatComments)
  const retireSend = (pending: NonNullable<typeof retry.current>, discard = false) => {
    if (retry.current !== pending) return
    retry.current = null
    if (mobile.error === pending.error) mobile.setError(null)
    if (pending.separate === undefined && sameDraft(pending)) draftStore.set('')
    if (waitingKey) setChatComments(waitingKey, list => list.filter(c => !pending.comments.includes(c)))
    for (const id of pending.files) {
      if (discard) releaseUpload(attachmentData.current.get(id)?.upload)
      attachmentData.current.delete(id)
    }
    setAttachments(list => list.filter(file => !pending.files.includes(file.id)))
  }
  // A late room event or a fresh chat history can confirm a send whose
  // answer never arrived. Retire only the draft that came from that send.
  useEffect(() => {
    const pending = retry.current
    if (pending && mobile.chat.messages.some(m => m.inputId === pending.id)) retireSend(pending)
  }, [mobile.chat.messages])
  // Opening a chat or a room, from the list, a link or Settings, shows it in
  // the Chats tab's native stack; its back button closes it again.
  const shownChat = useRef<string | null>(null)
  const openKey = chatKey ?? (demo ? botPage : null)
  const [selected, setSelected] = useState<'chat' | 'settings' | 'library' | null>(null)
  // The row tapped beside the iOS list whose chat the daemon has not named yet.
  const [asked, setAsked] = useState<ConversationSummary | null>(null)
  // A lookup that ends without opening a chat, such as a dismissed chooser, lets go.
  useEffect(() => {
    if (asked && !mobile.loading && !mobile.error && !mobile.choosing) setAsked(null)
  }, [asked, mobile.loading, mobile.error, mobile.choosing])
  useEffect(() => {
    if (openKey) setAsked(null)
    if (openKey && openKey !== shownChat.current) {
      if (split) {
        setSelected('chat')
        // Pages pushed beside the list belong to what was there, such as New bot.
        setPanels([])
      } else router.navigate('/chat')
    }
    if (!openKey) setSelected(current => (current === 'chat' ? null : current))
    shownChat.current = openKey
  }, [openKey])
  // Crossing the split width swaps the stack for the split view or back: the
  // open chat, Settings or Bots & jobs moves across.
  const pathname = usePathname()
  const wasSplit = useRef(split)
  useEffect(() => {
    if (wasSplit.current === split) return
    wasSplit.current = split
    if (split)
      setSelected(
        openKey ? 'chat' : pathname === '/settings' ? 'settings' : pathname === '/bots' ? 'library' : null
      )
    else {
      const path = openKey
        ? '/chat'
        : selected === 'settings'
          ? '/settings'
          : selected === 'library'
            ? '/bots'
            : null
      if (path) router.navigate(path)
    }
  }, [split])
  // Search belongs to the conversation it was opened in. A result from the home
  // list waits for its own conversation, and goes once that one is left.
  const searchedIn = useRef(chatKey)
  useEffect(() => {
    const left = searchedIn.current
    searchedIn.current = chatKey
    setSearchOpen(false)
    setFilesOpen(false)
    setFocus(f =>
      f?.place && f.place !== left && (chatKey === null || chatKey === f.place) ? f : null
    )
    setSearchMemory('')
  }, [chatKey])
  const focusHere = focus && (!focus.place || focus.place === chatKey) ? focus : null
  const focusOlder =
    !!focusHere && !mobile.chat.messages.some(m => m.id === focusHere.id)
  const searchBot = route?.kind === 'section' ? route.bot.name : null
  // A bot's memory is searched too; read it when search opens.
  useEffect(() => {
    if (!searchOpen || !searchBot) return
    let live = true
    void mobile
      .rpc<{ memory_md?: string }>('hexbot.memory.bot.get', { bot: searchBot })
      .then(result => live && setSearchMemory(result.memory_md ?? ''))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [searchOpen, searchBot])
  // The message whose stopped turn's error was closed: still yours to recall.
  const [closedOn, setClosedOn] = useState<string | null>(null)
  // When the failure you closed happened; it stays closed while the bot's state catches up.
  const [closedSince, setClosedSince] = useState<number | null>(null)
  useEffect(() => {
    setPanels([])
    setSwitcherOpen(false)
    setBotPage(null)
    setSetupId(id => (id === mobile.active?.id ? id : null))
  }, [mobile.active?.id])
  useEffect(() => {
    if (!addDaemon) setInitialLink('')
  }, [addDaemon])
  useEffect(() => {
    if (Platform.OS !== 'android') return
    // Cards close themselves on back; this handles the screens under them.
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (addDaemon && mobile.active) {
        setAddDaemon(false)
        return true
      }
      if (demo) {
        setDemo(false)
        return true
      }
      return false
    })
    return () => subscription.remove()
  }, [mobile, addDaemon, demo])
  const signIn = async () => {
    setConnectPending(true)
    mobile.setError(null)
    try {
      const existing = await loadConnectSession()
      if (existing) {
        try {
          await listConnect(existing)
          return
        } catch (e) {
          if (!(e instanceof RevokedError)) throw e
          await clearConnectSession()
        }
      }
      const state = Crypto.randomUUID()
      pendingState.current = state
      await AsyncStorage.setItem(
        'hexbot.connect-pending',
        JSON.stringify({ state, at: Date.now() })
      )
      const url = `${CONNECT_ORIGIN}/connect/authorize?state=${encodeURIComponent(state)}&device=${encodeURIComponent(Platform.OS === 'ios' ? 'Hexbot on iPhone' : 'Hexbot on Android')}`
      if (Platform.OS === 'web') {
        throw new Error(
          'Hex Connect sign-in uses the installed iOS or Android app. Use local pairing for this browser preview.'
        )
      }
      const result = await WebBrowser.openAuthSessionAsync(url, 'hexbot://connect')
      if (result.type === 'success' && pendingState.current) await callback(result.url)
      else if (result.type !== 'success') {
        pendingState.current = null
        await AsyncStorage.removeItem('hexbot.connect-pending')
      }
    } finally {
      setConnectPending(false)
    }
  }
  const selectConnect = async (d: ConnectDaemon) => {
    if (!connectSession) return
    setConnectPending(true)
    try {
      await mobile.accept(await connectGrant(d, connectSession))
      setConnectDaemons(null)
      setDemo(false)
      setAddDaemon(false)
    } finally {
      setConnectPending(false)
    }
  }
  const attach = async (source: AttachSource | DataTransfer) => {
    if (mobile.route?.kind !== 'section') return
    const sessionId = mobile.liveSessionId()
    if (!sessionId) throw new Error('Open this chat again before attaching a file.')
    // Picking can take a while; the files belong to the chat it started in.
    // On Android the picker sends the app to the background, so the chat
    // reconnects meanwhile: that is still the same chat.
    const origin = chatNow()
    if (source === 'device' || source === 'folder') {
      setResource({ kind: source, chat: sessionId })
      return
    }
    const dropped = typeof source !== 'string'
    if (dropped && mobile.route.section.peer_bot) return
    if (dropped) setReadingDrops(reads => [...reads, origin])
    try {
      const { files, refused } = await pickAttachments(source)
      if (!sameChat(origin, chatNow())) {
        if (dropped || !files.length) return
        throw new Error('The chat changed while you picked. Attach the files again.')
      }
      stage(files, refused)
    } finally {
      if (dropped) setReadingDrops(reads => reads.filter(read => read !== origin))
    }
  }
  /** Puts files in the composer, each uploading as soon as it is added. */
  const stage = (files: PickedFile[], refused: string | null = null) => {
    const added: ComposerAttachment[] = []
    let tooBig: string | null = null
    for (const asset of files) {
      const image = imageMime(asset.name, asset.mimeType)
      const pdf = asset.mimeType === 'application/pdf' || asset.name.toLowerCase().endsWith('.pdf')
      if (image && asset.bytes > 25 * 1024 * 1024) {
        tooBig ??= `${asset.name}: Choose an image smaller than 25 MiB.`
        continue
      }
      const id = Crypto.randomUUID()
      attachmentData.current.set(id, {
        method: image ? 'image.attach_bytes' : pdf ? 'pdf.attach' : 'file.attach',
        params:
          image || pdf
            ? { content_base64: asset.base64, filename: asset.name }
            : {
                name: asset.name,
                data_url: `data:${asset.mimeType || 'application/octet-stream'};base64,${asset.base64}`
              }
      })
      // A picture, video or audio file shows from the phone's own copy.
      const kind = image ? 'image' : mediaKind(asset.mimeType ?? mimeOf(asset.name), asset.name)
      added.push({
        id,
        name: asset.name,
        kind,
        uri: kind === 'file' || kind === 'pdf' ? null : asset.uri,
        status: 'uploading'
      })
    }
    if (added.length) setAttachments(list => [...list, ...added])
    for (const item of added) uploadAttachment(item.id)
    const problem = refused ?? tooBig
    if (problem) throw new Error(problem)
  }
  const setAttachment = (id: string, patch: Partial<ComposerAttachment>) =>
    setAttachments(list => list.map(item => (item.id === id ? { ...item, ...patch } : item)))
  /** Where a file is staged: the daemon, its process, and the chat's live session. */
  const stagingNow = (): Staging => ({
    daemon: mobileRef.current.active?.id ?? null,
    epoch: mobileRef.current.epoch(),
    session: mobileRef.current.liveSessionId()
  })
  const sameStaging = (a: Staging, b: Staging) =>
    a.daemon === b.daemon && a.epoch === b.epoch && a.session === b.session
  /** The daemon and chat the composer belongs to, which a reconnect does not change. */
  const chatNow = () => ({
    daemon: mobileRef.current.active?.id ?? null,
    section:
      mobileRef.current.route?.kind === 'section' ? mobileRef.current.route.section.id : null
  })
  const sameChat = (a: ReturnType<typeof chatNow>, b: ReturnType<typeof chatNow>) =>
    a.daemon === b.daemon && a.section === b.section
  /** Takes back an upload nobody will send, on the daemon process that holds it. Best effort. */
  const releaseUpload = (upload?: Staging & { id?: string }) => {
    if (!upload?.session || !upload.id) return
    const now = stagingNow()
    if (upload.daemon !== now.daemon || upload.epoch !== now.epoch) return
    const { session, id } = upload
    // Tracked until the daemon has it back, so leaving the chat tries again
    // after a dropped connection.
    void mobileRef.current.rpc('attachments.remove', { session_id: session, id }).then(
      () => mobileRef.current.unstage(session, id),
      (e: { code?: number } | null) => {
        if (e?.code === 4204) mobileRef.current.unstage(session, id)
      }
    )
  }
  /**
   * Stages a picked file in this chat's live session, so Send only names what
   * the daemon holds. It waits its turn. While the chat has no live session,
   * as during a reconnect, it waits at 0% and goes once the chat is back; if
   * the daemon or the chat changed, nothing is sent and the file asks to be
   * retried.
   */
  const uploadAttachment = (id: string): Promise<void> => {
    const asset = attachmentData.current.get(id)
    if (!asset) return Promise.resolve()
    const going = {}
    const origin = chatNow()
    asset.going = going
    asset.waiting = false
    setAttachment(id, { status: 'uploading', error: undefined, progress: 0 })
    uploads.current = uploads.current.then(async () => {
      if (asset.going !== going || attachmentData.current.get(id) !== asset) return
      try {
        if (!sameChat(origin, chatNow())) throw new Error('Open this chat again, then retry.')
        const staging = stagingNow()
        const current = mobileRef.current
        if (!staging.session || current.connection !== 'connected' || current.loading) {
          asset.waiting = true
          return
        }
        const reply = await attachInParts<AttachmentReply>(
          mobileRef.current.rpc,
          staging.session,
          asset.method,
          asset.params,
          Crypto.randomUUID(),
          {
            ahead: true,
            onProgress: progress => {
              if (asset.going === going) setAttachment(id, { progress })
            },
            // Taken out, or the chat left: no more parts go.
            wanted: () => asset.going === going && attachmentData.current.get(id) === asset
          }
        )
        const upload = { ...staging, id: reply.id, path: reply.path, dimensions: reply.dimensions }
        // Removed, or the chat left, while it went.
        if (asset.going !== going || attachmentData.current.get(id) !== asset) {
          releaseUpload(upload)
          return
        }
        asset.upload = upload
        if (reply.id) mobileRef.current.stage(staging.session, reply.id)
        setAttachment(id, { status: 'ready', path: reply.path, progress: undefined })
      } catch (e) {
        if (asset.going === going && e instanceof WholeFilesOnly) {
          asset.kept = true
          // Not on the daemon yet: only what this phone can show previews.
          setAttachments(list =>
            list.map(item =>
              item.id === id
                ? { ...item, status: 'ready', progress: undefined, previewable: item.kind !== 'file' }
                : item
            )
          )
        } else if (asset.going === going)
          setAttachment(id, { status: 'failed', error: e instanceof Error ? e.message : String(e) })
      } finally {
        if (asset.going === going) asset.going = undefined
      }
    })
    return uploads.current
  }
  // A new daemon process, as after an update, may take parts.
  const daemonProcess = mobile.epoch()
  useEffect(() => forgetWholeOnly(), [daemonProcess])
  // Files whose turn came during a reconnect go once the chat is live again.
  const liveChat =
    mobile.connection === 'connected' && !mobile.loading ? mobile.liveSessionId() : null
  useEffect(() => {
    if (!liveChat) return
    for (const [id, asset] of attachmentData.current)
      if (asset.waiting) void uploadAttachment(id)
  }, [liveChat])
  const removeAttachment = (id: string) => {
    if (uploading) return
    const asset = attachmentData.current.get(id)
    attachmentData.current.delete(id)
    setAttachments(a => a.filter(item => item.id !== id))
    if (!asset) return
    asset.going = undefined
    releaseUpload(asset.upload)
  }
  // A finished upload opens as it will in the message: from the daemon's
  // copy, or from this phone's for a PDF (the daemon keeps only its page
  // pictures) and for a file kept here until Send.
  const openAttachment = (id: string) => {
    const item = attachments.find(file => file.id === id)
    const asset = attachmentData.current.get(id)
    if (item?.status !== 'ready' || !asset) return
    if (item.path && item.kind !== 'pdf' && !asset.kept) return setFile({ ...item, staged: true })
    const base64 =
      typeof asset.params.content_base64 === 'string'
        ? asset.params.content_base64
        : (String(asset.params.data_url ?? '').split(',')[1] ?? '')
    const mime =
      item.kind === 'pdf' ? 'application/pdf' : (imageMime(item.name) ?? mimeOf(item.name))
    setFile({ ...item, local: { name: item.name, mime, data_url: `data:${mime};base64,${base64}` } })
  }
  const saved: DaemonEntry[] = useMemo(
    () =>
      mobile.saved.map(d => ({
        id: d.id,
        name: d.name,
        address: new URL(d.origin).host,
        via: d.kind === 'connect' ? 'connect' : 'lan',
        current: d.id === mobile.active?.id
      })),
    [mobile.saved, mobile.active?.id]
  )
  const unreadOf = (b: Bot) => unreadOfBot(b, mobile.sections)
  const botByName = (name: string) => mobile.bots.find(b => b.name === name)
  // The bots' computer, once the Computer card or Settings, Devices read it.
  const vmComputer = mobile.computers?.find(c => c.id === 'vm')
  // A tapped bot message opens its chat once the daemon's lists have it.
  const tapped = useTappedSection()
  const openedTap = useRef<string | null>(null)
  // Restoring the last daemon at start can land after the switch; try again, a few times.
  const switchedTap = useRef<{ key: string; tries: number }>({ key: '', tries: 0 })
  useEffect(() => {
    if (!tapped || openedTap.current === tapped.key) return
    // Sent by another saved daemon: switch to it, then open once its lists load.
    const daemon = tapped.device ? mobile.saved.find(d => d.deviceId === tapped.device) : null
    if (daemon && mobile.active?.id !== daemon.id) {
      const tries = switchedTap.current.key === tapped.key ? switchedTap.current.tries : 0
      if (tries >= 3) return
      switchedTap.current = { key: tapped.key, tries: tries + 1 }
      act(() => mobile.activate(daemon))
      return
    }
    // A page or sheet over the conversation closes, even over the same one:
    // the tap is to see it.
    const closeOverConversation = () => {
      setPanels([])
      setBotPage(null)
      setComputerOpen(false)
      setAddDaemon(false)
      setSwitcherOpen(false)
      setConnectDaemons(null)
      setSearchOpen(false)
      setFilesOpen(false)
      setFile(null)
      setVisual(null)
      setQuestion(null)
    }
    // A room, from a notice or a push.
    const r = tapped.room ? mobile.rooms.find(item => item.id === tapped.room) : undefined
    if (r) {
      openedTap.current = tapped.key
      clearTapped()
      closeOverConversation()
      act(() => mobile.openRoom(r))
      return
    }
    const s = mobile.sections.find(item => item.id === tapped.section)
    const b = s && mobile.bots.find(item => item.name === s.bot)
    if (!s || !b) return
    openedTap.current = tapped.key
    clearTapped()
    closeOverConversation()
    act(() => mobile.openSection(b, s))
  }, [
    tapped?.key,
    tapped?.section,
    tapped?.room,
    tapped?.device,
    mobile.saved,
    mobile.active?.id,
    mobile.sections,
    mobile.rooms,
    mobile.bots
  ])
  const openRoomId = route?.kind === 'room' ? route.room.id : null
  const { bots, conversations, primaryBot, unreadTotal, waitingElsewhere } = useMemo(() => {
    const findBot = (name: string) => mobile.bots.find(b => b.name === name)
    // Where a busy bot is working or waiting when it is not its own chat: a room,
    // Check-ins, or a conversation with another bot. That row shows the status.
    const awayFromChat = (b: Bot) => {
      const detail = b.status_detail
      if (!detail || !b.status || b.status === 'idle') return null
      const room = detail.room_id
        ? mobile.rooms.find(r => r.id === detail.room_id && !r.archived_at)
        : undefined
      if (room) return { room }
      const section = detail.section_id
        ? mobile.sections.find(
            s =>
              s.id === detail.section_id &&
              s.bot === b.name &&
              (s.peer_bot || purposeOf(s, mobile.sections))
          )
        : undefined
      return section ? { section } : null
    }
    const urgent = (statuses: (BotStatus | undefined)[]) =>
      statuses.reduce<BotStatus | undefined>(
        (best, next) => ((URGENCY[next!] ?? 0) > (URGENCY[best!] ?? 0) ? next : best),
        undefined
      )
    const bots: BotSummary[] = mobile.bots.map(b => ({
      ...faceOf(b),
      id: b.name,
      primary: b.primary === true,
      title: b.title,
      description: b.description,
      preview: previewLine(chatPreview(b.name, mobile.sections, b.sections_recent) ?? '') || null,
      activity: b.status_detail?.text,
      status: botStatusOf(b, mobile.sections),
      updatedAt: ms(b.last_activity_at)
    }))
    const primaryBot = mobile.bots.find(b => b.primary)
    const checkins = primaryBot
      ? mobile.sections.find(
          s =>
            s.bot === primaryBot.name &&
            purposeOf(s, mobile.sections) === 'checkins' &&
            !s.archived_at
        )
      : undefined
    const conversations: ConversationSummary[] = demo
      ? DEMO_BOTS.map(b => ({ ...b, kind: 'bot' as const, face: b }))
      : [
          ...bots.map(b => {
            const raw = findBot(b.id)!
            const away = awayFromChat(raw)
            return {
              kind: 'bot' as const,
              id: b.id,
              name: b.name,
              face: b,
              preview: b.preview,
              activity: away ? null : b.activity,
              status: away ? undefined : b.status,
              updatedAt: b.updatedAt,
              primary: b.primary,
              // Older daemons send no pins; their primary bot stays on top.
              pinned: raw.pinned_at != null || (raw.pinned_at === undefined && b.primary),
              pinnedAt: ms(raw.pinned_at),
              unread: unreadOfBot(raw, mobile.sections).length > 0,
              unreadCount: unreadCountOf(raw, mobile.sections)
            }
          }),
          ...mobile.rooms
            .filter(r => !r.archived_at)
            .map(r => {
              const here = mobile.bots.filter(b => awayFromChat(b)?.room?.id === r.id)
              return {
                kind: 'room' as const,
                id: r.id,
                name: r.name,
                members: roomMembersOf(r, mobile.bots),
                discord: !!r.discord,
                status: urgent([...here.map(b => b.status), r.turns?.length ? 'working' : undefined]),
                activity: here.find(b => b.status === 'working')?.status_detail?.text,
                updatedAt: ms(r.last_activity_at),
                pinned: r.pinned_at != null,
                pinnedAt: ms(r.pinned_at),
                // The open room is read as its messages land.
                unreadCount: openRoomId === r.id ? 0 : (r.unread_count ?? 0)
              }
            }),
          ...(primaryBot && checkins
            ? [
                {
                  kind: 'checkins' as const,
                  id: checkins.id,
                  name: 'Check-ins',
                  face: faceOf(primaryBot),
                  preview: checkins.preview || null,
                  status:
                    awayFromChat(primaryBot)?.section?.id === checkins.id
                      ? primaryBot.status
                      : undefined,
                  updatedAt: ms(checkins.updated_at)
                }
              ]
            : [])
        ]
    // The number on the app's icon: every message not seen yet on the daemon in use.
    const unreadTotal = demo
      ? 0
      : conversations.reduce((total, c) => total + (c.unreadCount ?? 0), 0)
    // A bot waiting in a conversation with another bot has no row there; the list names it.
    const waitingElsewhere = bots.filter(b => {
      const bot = findBot(b.id)
      return bot?.status === 'needs_you' && !!awayFromChat(bot)?.section?.peer_bot
    })
    return { bots, conversations, primaryBot, unreadTotal, waitingElsewhere }
  }, [demo, mobile.bots, mobile.rooms, mobile.sections, openRoomId])
  const listsRead = mobile.connection === 'connected' && mobile.info !== null
  useEffect(() => {
    if (demo || listsRead) setAppBadge(unreadTotal)
  }, [demo, listsRead, unreadTotal])
  const currentOrigin = mobile.activeOrigin()
  const connectOrigin = mobile.active?.kind === 'connect'
    ? mobile.active.origin
    : mobile.active?.remote?.origin
  const daemon = useMemo(
    () =>
      demo
        ? {
            name: 'Demo',
            address: 'Preview only',
            via: 'demo' as const,
            state: 'connected' as const,
            detail: 'Connect a daemon to run your bots.'
          }
        : mobile.active
          ? {
              name: mobile.info?.daemon_name || mobile.active.name,
              address: new URL(currentOrigin ?? mobile.active.origin).host,
              via: currentOrigin === connectOrigin ? ('connect' as const) : ('lan' as const),
              state:
                mobile.connection === 'revoked'
                  ? ('unauthorized' as const)
                  : mobile.reconnecting
                    ? // Still connected: the list says so and nothing is taken away.
                      ('reconnecting' as const)
                    : mobile.connection,
              version: mobile.info?.version,
              platform: mobile.info?.platform
            }
          : null,
    [
      demo,
      connectOrigin,
      currentOrigin,
      mobile.active,
      mobile.info?.daemon_name,
      mobile.info?.version,
      mobile.info?.platform,
      mobile.connection,
      mobile.reconnecting
    ]
  )
  const settingsGroups: { title?: string; areas: DaemonArea[] }[] = useMemo(() => {
    const area = (
      key: DaemonArea['key'],
      label: string,
      icon: DaemonArea['icon'],
      detail?: string | null
    ): DaemonArea => ({ key, label, icon, detail })
    const licenses = { areas: [area('licenses', 'Licenses', 'document-text-outline')] }
    return demo
      ? [licenses]
      : // The groups of the desktop app's Settings, with the areas this phone has.
        [
          {
            title: 'Models',
            areas: [
              area('providers', 'Providers', 'key-outline'),
              area('usage', 'Usage', 'speedometer-outline')
            ]
          },
          {
            title: 'Bots',
            areas: [
              area(
                'plugins',
                'Plugins',
                'extension-puzzle-outline',
                'Connectors, MCP servers, skills'
              ),
              area('vault', 'Vault', 'lock-closed-outline', 'Logins, keys and identities')
            ]
          },
          {
            title: 'Connections',
            areas: [
              area('computer', 'Devices', 'desktop-outline', 'Sharing and bot access'),
              area('connect', 'Hex Connect', 'globe-outline')
            ]
          },
          {
            title: 'You',
            areas: [
              area('daemon-memory', 'Memory', 'bulb-outline', 'About you, dreaming'),
              // Only once Voice is installed from Plugins.
              ...(mobile.voiceInstalled
                ? [area('voice', 'Voice', 'mic-outline', 'Speak instead of typing')]
                : []),
              area('approvals', 'Approvals', 'shield-checkmark-outline', 'Models, budgets, workspace'),
              area('notifications', 'Notifications', 'notifications-outline')
            ]
          },
          {
            title: 'App',
            areas: [
              area('updates', 'Updates', 'download-outline', mobile.info?.version ?? null),
              area('privacy', 'Privacy', 'eye-off-outline'),
              area('licenses', 'Licenses', 'document-text-outline')
            ]
          },
          {
            title: 'Advanced',
            areas: [
              area('activity', 'Bot activity', 'pulse-outline'),
              area('experimental', 'Experimental', 'flask-outline', 'Features still being tried')
            ]
          }
        ]
  }, [demo, mobile.voiceInstalled, mobile.info?.version])
  // The bot whose chat this is; a room's messages name their own.
  const chatBot = route?.kind === 'section' ? route.bot.name : undefined
  const { botTurnTotal, items: historyItems, trailingAsk, trailingUntaggedSpeaker } =
    useMemo(() => {
      const botByName = (name: string) => mobile.bots.find(b => b.name === name)
      const messages = mobile.chat.messages
      const isRoom = route?.kind === 'room'
      const { botTurnTotal, groups: askGroups, trailingUntaggedSpeaker } = turnAskGroups(messages, {
        chatBot,
        isRoom
      })
      const trailingAskIds = new Set<string>()
      const trailingIndex = messages.length - 1
      const trailingGroup = !isRoom ? askGroups.get(trailingIndex) : undefined
    const items: ChatItem[] = messages.flatMap((m, index): ChatItem[] => {
      const askGroup = askGroups.get(index)
      return m.role === 'system'
        ? [{ kind: 'notice', id: m.id, text: m.text, tone: m.tone }]
        : [
            ...(m.decisions ?? []).map(approvalItem),
            // A conversation shows what bots say, the visuals they draw and the files they
            // share, not their steps.
            ...(m.role === 'assistant' ? chatVisuals(m.id, m.tools) : []).map(visual => ({
              kind: 'visual' as const,
              id: visual.toolId,
              visual
            })),
            {
              kind: 'message',
              id: m.id,
              role:
                m.role === 'user'
                  ? route?.kind !== 'room' || m.sender === mobile.user?.id
                    ? 'user'
                    : 'human'
                  : 'bot',
              text:
                m.role === 'user'
                  ? nameQuotes(m.text, handle => botByName(handle)?.display_name)
                  : m.text,
              // The files you sent; the files the bot chose to share, not every file it
              // touched; and what its media tools made. Pictures, video and audio play.
              attachments: [
                ...(m.attachments ?? []).map((file, i) => ({
                  dimensions: file.dimensions,
                  id: `${commentKey}-${m.id}-file-${i}`,
                  kind: file.kind ?? 'file',
                  name: file.name,
                  path: file.path,
                  uri: file.uri
                })),
                ...(m.role === 'assistant' ? sharedFiles(m.tools) : []).map(file => ({
                  dimensions: toolImageSize(m.tools, file.path),
                  id: `${commentKey}-${m.id}-${file.path}`,
                  kind: mediaKind(mimeOf(file.name), file.name),
                  name: file.name,
                  path: file.path
                })),
                // A file it made and then shared shows once.
                ...mediaOf(
                  (m.tools ?? []).map(t => ({ name: t.name, result: t.detail, status: t.status }))
                )
                  .filter(file => !sharedFiles(m.tools).some(shared => shared.path === file.path))
                  .map(file => ({
                    dimensions: toolImageSize(m.tools, file.path),
                    id: `${commentKey}-${file.path}`,
                    kind: file.kind,
                    name: file.name,
                    path: file.path
                  }))
              ],
              createdAt: m.createdAt,
              author:
                m.role === 'user'
                  ? { name: m.senderName || 'Former member' }
                  : m.sender && botByName(m.sender)
                    ? faceOf(botByName(m.sender)!)
                    : undefined,
              // The bot that spoke: a bot it names opens the conversation between the two.
              speaker: m.role === 'assistant' ? (m.sender ?? chatBot) : undefined,
              rowId: m.rowId,
              // Yours on what the bot said; the bot's on what you said.
              reactions: reactionsOn(mobile.reactions, m).map(reaction => ({
                emoji: reaction.emoji,
                mine: reaction.by === 'user'
              }))
            },
            // The draft, sign-in and plugin cards its tools showed, under its words, as
            // the user answered them. A live card leaves when its turn ends; this one stays.
            ...(m.tools ?? []).flatMap((t, index): ChatItem[] => {
              if (t.status === 'running' || t.status === 'unresolved') return []
              const card = settledCard({ ...t, result: t.detail })
              if (!card) return []
              return [
                {
                  kind: 'approval',
                  id: t.cardRequestId
                    ? `approval-${t.cardRequestId}`
                    : `card-${m.id}-${t.occurrenceId ?? index}-${t.id}`,
                  request: {
                    requestId: t.id,
                    choices: [],
                    decision: card.decision,
                    ...(card.failed && { failed: true }),
                    form: card.form,
                    ...(card.outcome && { outcome: card.outcome })
                  }
                }
              ]
            }),
            // The bots it messaged in this turn, grouped once per target (chats and rooms).
            ...(askGroup
              ? (() => {
                  const toolIdByTarget = new Map<string, string>()
                  const toolTurnByTarget = new Map<string, string>()
                  for (const t of askGroup.tools) {
                    if (t.name !== 'message_bot') continue
                    const targetKey =
                      askTarget({
                        args: t.args,
                        name: t.name,
                        result: t.detail,
                        status: t.status,
                        summary: t.action
                      }) ?? ''
                    if (!toolIdByTarget.has(targetKey)) toolIdByTarget.set(targetKey, t.id)
                    if (t.turnId && !toolTurnByTarget.has(targetKey))
                      toolTurnByTarget.set(targetKey, t.turnId)
                  }
                  return asksOf(
                    askGroup.tools.map(t => ({
                      args: t.args,
                      name: t.name,
                      result: t.detail,
                      status: t.status,
                      summary: t.action
                    }))
                  ).map((ask): ChatItem => {
                    const target = ask.target ? botByName(ask.target) : undefined
                    const words = askWords(ask, null)
                    const targetKey = ask.target ?? ''
                    const id = askItemId({
                      isRoom,
                      speaker: askGroup.speaker,
                      target: ask.target,
                      toolId: toolIdByTarget.get(targetKey),
                      turnId: askGroup.turnId ?? toolTurnByTarget.get(targetKey),
                      turnIndex: askGroup.turnIndex
                    })
                    if (!isRoom && index === trailingIndex) trailingAskIds.add(id)
                    return {
                      kind: 'ask',
                      id,
                      ...words,
                      name:
                        target?.display_name ??
                        ask.target ??
                        (words.before ? 'a teammate' : 'A teammate'),
                      face: target ? faceOf(target) : undefined,
                      bot: ask.target ?? undefined,
                      peer: askGroup.speaker,
                      ...(ask.sectionId ? { sectionId: ask.sectionId } : {}),
                      ...(ask.status === 'running' ? { running: true } : {})
                    }
                  })
                })()
              : [])
          ]
    })
    return {
      botTurnTotal,
      items,
      trailingAsk: trailingGroup ? { group: trailingGroup, itemIds: trailingAskIds } : undefined,
      trailingUntaggedSpeaker
    }
  }, [mobile.chat.messages, mobile.bots, mobile.user?.id, mobile.reactions, route?.kind, chatBot, commentKey])
  const items = useMemo(() => {
    const findBot = (name: string) => mobile.bots.find(b => b.name === name)
    const items = [...historyItems]
    const liveTurns =
      route?.kind === 'room'
        ? Object.values(mobile.chat.turns)
        : [{ ...mobile.chat, sessionId: 'section', bot: chatBot ?? '' }]
    // A reply still being written stays above what you sent after it began.
    const next =
      route?.kind === 'section' && mobile.chat.turnAt !== undefined
        ? mobile.chat.messages[mobile.chat.turnAt]?.id
        : undefined
    const nextAt = next === undefined ? -1 : items.findIndex(item => item.id === next)
    const sentSince = nextAt < 0 ? [] : items.splice(nextAt)
    const activeTurnBots = new Set(liveTurns.map(turn => turn.bot).filter(Boolean))
    const pushAsks = (
      speaker: string,
      tools: ChatTool[],
      turnId?: string,
      overrideTurnIndex?: number,
      startedFresh?: boolean
    ) => {
      const isRoom = route?.kind === 'room'
      const toolIdByTarget = new Map<string, string>()
      const toolTurnByTarget = new Map<string, string>()
      for (const t of tools) {
        if (t.name !== 'message_bot') continue
        const targetKey =
          askTarget({
            args: t.args,
            name: t.name,
            result: t.detail,
            status: t.status,
            summary: t.action
          }) ?? ''
        if (!toolIdByTarget.has(targetKey)) toolIdByTarget.set(targetKey, t.id)
        if (t.turnId && !toolTurnByTarget.has(targetKey)) toolTurnByTarget.set(targetKey, t.turnId)
      }
      asksOf(
        tools.map(t => ({
          args: t.args,
          name: t.name,
          result: t.detail,
          status: t.status,
          summary: t.action
        }))
      ).forEach(ask => {
        const target = ask.target ? findBot(ask.target) : undefined
        const words = askWords(ask, null)
        const targetKey = ask.target ?? ''
        const effectiveTurnId = turnId ?? toolTurnByTarget.get(targetKey)
        const turnIndex =
          overrideTurnIndex ??
          (!isRoom && !effectiveTurnId && !startedFresh && trailingUntaggedSpeaker === speaker
            ? Math.max(0, (botTurnTotal[speaker] ?? 1) - 1)
            : (botTurnTotal[speaker] ?? 0))
        items.push({
          kind: 'ask',
          id: askItemId({
            isRoom,
            speaker,
            target: ask.target,
            toolId: toolIdByTarget.get(targetKey),
            turnId: effectiveTurnId,
            turnIndex
          }),
          ...words,
          name: target?.display_name ?? ask.target ?? (words.before ? 'a teammate' : 'A teammate'),
          face: target ? faceOf(target) : undefined,
          bot: ask.target ?? undefined,
          peer: speaker,
          ...(ask.sectionId ? { sectionId: ask.sectionId } : {}),
          ...(ask.status === 'running' ? { running: true } : {})
        })
      })
    }
    const sameSectionTurn = (
      speaker: string,
      turnId: string | undefined,
      startedFresh?: boolean
    ) =>
      Boolean(
        trailingAsk &&
          trailingAsk.group.speaker === speaker &&
          (turnId ? trailingAsk.group.turnId === turnId : !trailingAsk.group.turnId && !startedFresh)
      )
    let mergedTrailing = false
    const consumeTrailingAsks = () => {
      if (!trailingAsk || mergedTrailing) return
      mergedTrailing = true
      for (let i = items.length - 1; i >= 0; i--) {
        const entry = items[i]
        if (entry?.kind === 'ask' && trailingAsk.itemIds.has(entry.id)) items.splice(i, 1)
      }
    }
    const sectionCompletingTools =
      route?.kind === 'section' && chatBot
        ? (mobile.chat.completingAsks?.[chatBot] ?? mobile.chat.completingAsks?.[''] ?? []).filter(
            t => t.name === 'message_bot'
          )
        : []
    let completingOffset = 0
    if (route?.kind === 'section' && chatBot && sectionCompletingTools.length) {
      const speaker = chatBot
      const byTurn = new Map<string, ChatTool[]>()
      for (const tool of sectionCompletingTools) {
        const key = tool.turnId
          ? `t:${tool.turnId}`
          : tool.freshExchange !== undefined
            ? `f:${tool.freshExchange}`
            : tool.afterHistoryCount !== undefined
              ? `a:${tool.afterHistoryCount}`
              : 'u'
        const group = byTurn.get(key)
        if (group) group.push(tool)
        else byTurn.set(key, [tool])
      }
      for (const [turnKey, groupTools] of byTurn) {
        const completingTurnId = turnKey.startsWith('t:') ? turnKey.slice(2) : undefined
        const isFreshUntagged = turnKey.startsWith('f:') || turnKey.startsWith('a:')
        if (!mergedTrailing && sameSectionTurn(speaker, completingTurnId, isFreshUntagged)) {
          consumeTrailingAsks()
          pushAsks(
            speaker,
            mergeTurnTools(trailingAsk!.group.tools, groupTools),
            completingTurnId ?? trailingAsk!.group.turnId,
            trailingAsk!.group.turnIndex
          )
        } else {
          pushAsks(
            speaker,
            groupTools,
            completingTurnId,
            (botTurnTotal[speaker] ?? 0) + completingOffset,
            true
          )
          completingOffset += 1
        }
      }
    }
    for (const turn of liveTurns) {
      const bot = findBot(turn.bot)
      const author = bot ? faceOf(bot) : { name: turn.bot }
      // A later tool can turn the streaming reply into an interim message.
      // Leave each answer beside the words that introduced its card.
      const answered = turn.approvals.filter(card => card.decision)
      turn.interim.forEach((text, i) => {
        items.push(...answered.filter(card => card.after === i).map(approvalItem))
        items.push({
          kind: 'message',
          id: `${turn.sessionId}-interim-${i}`,
          role: 'bot',
          text,
          author,
          speaker: turn.bot || undefined
        })
      })
      if (route?.kind === 'section') {
        const tools = [...(mobile.chat.completingVisuals ?? []), ...turn.tools]
        for (const visual of chatVisuals(turn.sessionId, tools)) {
          items.push({ kind: 'visual', id: visual.toolId, visual })
        }
      }
      items.push(
        ...answered
          .filter(card => card.after === undefined || card.after >= turn.interim.length)
          .map(approvalItem)
      )
      if (
        turn.streaming &&
        (route?.kind !== 'room' || !'(pass)'.startsWith(turn.streaming.trim().toLowerCase()))
      )
        items.push({
          kind: 'message',
          id: `${turn.sessionId}-streaming`,
          role: 'bot',
          text: turn.streaming,
          streaming: true,
          author,
          speaker: turn.bot || undefined
        })
      if (turn.bot) {
        const turnTools =
          route?.kind === 'room' && 'asked' in turn && turn.asked?.length
            ? turn.asked
            : (turn.tools ?? [])
        const liveAsks = turnTools.filter(t => t.name === 'message_bot')
        const liveTurnId = turn.turnId ?? liveAsks.find(t => t.turnId)?.turnId
        if (
          route?.kind !== 'room' &&
          liveAsks.length &&
          !mergedTrailing &&
          sameSectionTurn(turn.bot, liveTurnId, turn.startedFresh)
        ) {
          consumeTrailingAsks()
          pushAsks(
            turn.bot,
            mergeTurnTools(trailingAsk!.group.tools, turnTools),
            liveTurnId ?? trailingAsk!.group.turnId,
            trailingAsk!.group.turnIndex
          )
        } else {
          pushAsks(
            turn.bot,
            turnTools,
            turn.turnId,
            route?.kind !== 'room' && completingOffset
              ? (botTurnTotal[turn.bot] ?? 0) + completingOffset
              : undefined,
            turn.startedFresh
          )
        }
      }
      if (turn.error)
        items.push({
          kind: 'notice',
          id: `${turn.sessionId}-error`,
          text: turn.error,
          tone: 'danger'
        })
    }
    if (route?.kind === 'room') {
      for (const [speaker, text] of Object.entries(mobile.chat.completingText ?? {})) {
        if (activeTurnBots.has(speaker)) continue
        const bot = findBot(speaker)
        items.push({
          kind: 'message',
          role: 'bot',
          id: `completing-${speaker}`,
          author: bot ? faceOf(bot) : { name: speaker },
          speaker,
          text
        })
      }
      for (const [bot, tools] of Object.entries(mobile.chat.completingAsks ?? {})) {
        if (!activeTurnBots.has(bot)) pushAsks(bot, tools)
      }
    }
    items.push(...mobile.chat.approvals.filter(card => !card.decision).map(approvalItem))
    mobile.chat.questions.forEach(q =>
      q.questions.forEach(question =>
        items.push({
          kind: 'notice',
          id: `question-${question.id}`,
          text: `Question: ${question.text}`
        })
      )
    )
    items.push(...sentSince)
    return items
  }, [
    historyItems,
    botTurnTotal,
    trailingAsk,
    trailingUntaggedSpeaker,
    route?.kind,
    chatBot,
    mobile.bots,
    mobile.chat
  ])
  const send = (text: string, keepDraft = false) => {
    if (sending.current || !route) return
    // An unconfirmed send owns its input ID and staged files until it lands
    // or the user discards it. Never replace it with a second draft.
    const prior = retry.current
    if (prior?.separate !== undefined && !keepDraft) return
    const pending = mobile.chat.questions[0]
    // Comments alone don't answer the bot's question; they wait for the next message.
    if (pending?.questions[0] && !text.trim() && !attachmentData.current.size) return
    if (pending?.questions[0]) {
      if (attachmentData.current.size) {
        const q = pending.questions[0]
        setQuestion({
          requestId: pending.requestId,
          questionId: q.id,
          text: q.text,
          choices: q.choices,
          multiSelect: q.multiSelect
        })
        setQuestionAnswer(text)
        return
      }
      const q = pending.questions[0]
      act(async () => {
        await mobile.answer(pending.requestId, q.id, encodeAnswer(q.multiSelect, [], text))
        draftStore.set('')
      })
      return
    }
    // In a chat, a message sent while the bot works cuts its reply off and goes
    // next; rooms queue messages themselves.
    const previous = draftStore.get() || text
    const stillSelected = mobile.sameSession()
    const current = () => {
      const now = mobileRef.current.route
      return stillSelected() && now && routeId(now) === routeId(route)
    }
    const attempt = { typing: false }
    sending.current = attempt
    // The comments go with this message; a send that fails puts them back.
    const sentKey = waitingKey
    const sentComments = keepDraft && prior ? prior.comments : chatComments
    const sentFiles = new Map(attachmentData.current)
    if (keepDraft && prior)
      for (const id of sentFiles.keys()) if (!prior.files.includes(id)) sentFiles.delete(id)
    const files = sentFiles.size
    const said = withWaiting(attachmentPrompt(text, files > 0), sentComments)
    const fileIds = Array.from(sentFiles.keys())
    const retryId =
      prior?.text === said && prior.files.join(',') === fileIds.join(',') ? prior.id : undefined
    if (sentKey && sentComments.length) setChatComments(sentKey, list => list.filter(c => !sentComments.includes(c)))
    if (!keepDraft) draftStore.set('')
    act(async () => {
      const sessionId = mobile.liveSessionId()
      setUploading(true)
      try {
        const ids: string[] = []
        // Each file was staged as it was picked. One staged in a chat that
        // reopened since, or on a daemon that restarted, goes again first,
        // showing its progress; the message waits for it.
        for (const [id, asset] of sentFiles) {
          if (!current()) return
          if (asset.kept) {
            // Kept here for a daemon from before part uploads: it goes now, whole.
            const now = stagingNow()
            if (!now.session) throw new Error('Open this chat again before sending.')
            const reply = await attachInParts<AttachmentReply>(
              mobile.rpc,
              now.session,
              asset.method,
              asset.params,
              Crypto.randomUUID()
            )
            asset.upload = { ...now, id: reply.id, path: reply.path, dimensions: reply.dimensions }
            mobile.stage(now.session, null)
          } else if (!asset.upload || !sameStaging(asset.upload, stagingNow())) {
            // The copy staged in the chat before it reopened is taken back first.
            releaseUpload(asset.upload)
            await uploadAttachment(id)
            if (!asset.upload || !sameStaging(asset.upload, stagingNow()))
              throw new Error('A file did not upload. Retry or remove it, then send.')
          }
          if (asset.upload.id) ids.push(asset.upload.id)
        }
        if (!current() || sessionId !== mobileRef.current.liveSessionId())
          throw new Error('The conversation changed. Open it again before sending.')
        // Daemons older than upload ids send every staged file.
        const named = ids.length === files
        retry.current = null
        // The outgoing row takes the tiles now. Keep the staged files until
        // the reply so a failed send can restore them without uploading again.
        if (files) setSendingFiles(fileIds)
        await mobile
          .send(
            said,
            files > 0,
            named ? ids : undefined,
            // The daemon's copy, so a file you just sent previews before the chat reloads.
            attachments.filter(file => sentFiles.has(file.id)).map(({ id, name, kind, uri, path }) => ({
              id,
              name,
              kind,
              uri,
              dimensions: sentFiles.get(id)?.upload?.dimensions,
              path: sentFiles.get(id)?.upload?.path ?? path
            })),
            retryId
          )
          .catch((e: unknown) => {
            if (!current()) throw e
            const key = e instanceof UnconfirmedSend ? e.inputId : retryId
            if (key)
              retry.current = {
                id: key,
                text: said,
                files: fileIds,
                comments: sentComments,
                error: messageOf(e),
                separate: keepDraft || attempt.typing ? text : undefined
              }
            // A lost answer or a busy bot is no reason to upload everything
            // again. Replace only an upload the daemon says is missing.
            if (named && e instanceof MissingAttachment)
              for (const [id, asset] of sentFiles) {
                if (asset.kept || (e.uploadId && asset.upload?.id !== e.uploadId)) continue
                if (sessionId && e.uploadId) mobile.unstage(sessionId, e.uploadId)
                else releaseUpload(asset.upload)
                asset.upload = undefined
                void uploadAttachment(id)
              }
            throw e
          })
        if (!current()) return
        // A second file may have been picked while the answer was on its way.
        for (const id of sentFiles.keys()) attachmentData.current.delete(id)
        setAttachments(list => list.filter(file => !sentFiles.has(file.id)))
      } catch (e) {
        if (!current()) return
        if (!keepDraft && retry.current?.separate === undefined)
          draftStore.set(typed => (previous && typed ? `${previous}\n\n${typed}` : previous || typed))
        if (sentKey && sentComments.length)
          setChatComments(sentKey, list => [...sentComments, ...list.filter(c => !sentComments.includes(c))])
        throw e
      } finally {
        sending.current = null
        if (files) setSendingFiles([])
        setUploading(false)
      }
    })
  }
  // Off, `stream` reads a picture whole, as its card marks it up and saves it.
  const readFile = useCallback(async (path: string, stream = true) => {
    if (!liveChat || !mobile.active) throw new Error('Open this chat again.')
    const file = await mobileRef.current.rpc<OpenedFile & { media_path?: string }>(
      'hexbot.files.read', { session_id: liveChat, path, ...(stream ? { stream_media: true } : {}) }
    )
    return { ...file, mediaUrl: mediaSource(mobileRef.current.activeOrigin(), file.media_path) }
  }, [liveChat, mobile.active, mobile.connects])
  const loadMedia = useCallback((path: string, id: string) => {
    const key = JSON.stringify([mobile.active?.id, liveChat, id, path])
    return mediaUri(key, () => readFile(path), mobile.connects)
  }, [liveChat, mobile.active?.id, mobile.connects, readFile])
  const loadThumbnail = useCallback(async (path: string) => {
    const result = await mobileRef.current.rpc<{ data_url?: string | null }>(
      'hexbot.files.thumbnail', { session_id: liveChat, path }
    )
    return result.data_url ?? undefined
  }, [liveChat, mobile.connects])
  // An edit made on the file's card writes it back through the same chat.
  const writeFile = useCallback(
    (path: string, contents: { text: string } | { data_url: string }, version?: string) => {
      const current = mobileRef.current
      const sessionId = current.liveSessionId()
      if (!sessionId) return Promise.reject(new Error('Open this chat again.'))
      return current.rpc<{ version: string }>('hexbot.files.write', {
        session_id: sessionId,
        path,
        ...contents,
        ...(version ? { version } : {})
      })
    },
    []
  )
  /** A picture marked up on its card, added to the composer like a picked one. */
  const addPicture = (dataUrl: string, name: string) => {
    const comma = dataUrl.indexOf(',')
    const base64 = dataUrl.slice(comma + 1)
    const mimeType = /^data:([^;,]+)/.exec(dataUrl)?.[1] ?? 'image/png'
    act(async () =>
      stage([{ base64, bytes: Math.floor((base64.length * 3) / 4), mimeType, name, uri: dataUrl }])
    )
  }
  // The private conversation between two bots, guarded by `useMobile`'s navigation generation.
  const openThread = useCallback(
    (bot: string, peer: string, sectionId?: string, allowReverse = false) => {
      act(() => mobileRef.current.openThread(bot, peer, { allowReverse, sectionId }))
    },
    [act]
  )
  const canOpenTagFile = Boolean(liveChat && route?.kind === 'section' && !route.section.peer_bot)
  const [openingApp, setOpeningApp] = useState<string | null>(null)
  // What a tag in a message opens on this phone, for the bot that wrote it.
  const resolveTag = useCallback<ResolveTag>(
    (tag, speaker) => {
      const open = (kind: Panel['kind']) => ({ onPress: () => setPanels([{ kind }]) })
      switch (tag.kind) {
        case 'app':
          if (!speaker) return null
          return {
            label: openingApp === tag.id ? 'Opening…' : undefined,
            onPress: () => {
              if (openingApp) return
              setOpeningApp(tag.id)
              act(() =>
                openAppLink(
                  () => mobileRef.current.appTunnel(speaker, tag.id, tag.port),
                  Platform.OS === 'web' ? undefined : url => Linking.openURL(url)
                ).finally(() => setOpeningApp(null))
              )
            }
          }
        case 'bot': {
          const named = mobile.bots.find(b => b.name === tag.handle)
          if (!named) return null
          const paint = faceColor(faceOf(named))
          return {
            label: named.display_name || named.name,
            // The face colour, pulled toward the text so it reads on any bubble.
            color: paint ? (mixHex(paint.color, theme.text, 0.38) ?? paint.color) : undefined,
            onPress: () =>
              speaker && speaker !== tag.handle
                ? openThread(tag.handle, speaker, undefined, true)
                : act(() => mobileRef.current.openSection(named))
          }
        }
        case 'file':
          // Only a bot's own chat reads its files.
          return canOpenTagFile
            ? {
                onPress: () =>
                  showFileRef.current({
                    id: tag.path,
                    kind: mediaKind(mimeOf(tag.name), tag.name),
                    name: tag.name,
                    path: tag.path
                  })
              }
            : null
        case 'room': {
          const wanted = tag.room.trim().toLowerCase()
          const room =
            mobile.rooms.find(r => r.id === tag.room) ??
            mobile.rooms.find(r => r.name.trim().toLowerCase() === wanted)
          return room ? { onPress: () => act(() => mobileRef.current.openRoom(room)) } : null
        }
        case 'jobs': {
          // The named bot's jobs, or those of the bot that is speaking.
          const bot = mobile.bots.find(b => b.name === (tag.bot ?? speaker))
          return { onPress: () => setPanels([{ kind: 'jobs', bot }]) }
        }
        case 'settings': {
          const kind = SETTINGS_PANELS[tag.page]
          return kind ? open(kind) : null
        }
        case 'plugin':
        case 'skill':
          return {
            onPress: () =>
              act(async () => {
                // Its own card over the list; the list alone when it is not there.
                const found = namedPlugin(
                  pluginRows(await mobileRef.current.rpc<PluginsList>('hexbot.plugins.list')),
                  tag.kind,
                  tag.name
                )
                setPanels([
                  { kind: 'plugins' },
                  ...(found
                    ? [
                        {
                          kind: 'plugin' as const,
                          data: found as unknown as Record<string, unknown>
                        }
                      ]
                    : [])
                ])
              })
          }
      }
    },
    [act, canOpenTagFile, mobile.bots, mobile.rooms, openingApp, openThread, theme.text]
  )
  const renderMessageText = useCallback<NonNullable<ChatScreenProps['renderMessageText']>>(
    item =>
      item.text ? (
        <MarkdownText
          resolveTag={demo ? undefined : resolveTag}
          selectable={Platform.OS === 'web'}
          speaker={item.speaker}
          text={item.text}
          user={item.role === 'user'}
        />
      ) : null,
    [demo, resolveTag]
  )
  // Your latest message in a bot's chat, while the bot is on it or after its turn
  // stopped, with or without its closed error.
  const recallId = (() => {
    if (
      route?.kind !== 'section' ||
      route.section.peer_bot ||
      route.section.purpose ||
      !mobile.info?.recall
    )
      return null
    const owner = botByName(route.bot.name) ?? route.bot
    const last = mobile.chat.messages.findLast(m => m.role === 'user')
    const stopped =
      mobile.chat.busy ||
      !!mobile.chat.error ||
      mobile.chat.messages.at(-1) === last ||
      last?.id === closedOn ||
      (owner.status === 'stopped' && owner.status_detail?.section_id === route.section.id)
    return last && stopped ? last.id : null
  })()
  // A failure nothing else shows, such as a dream's, shows under the bot's chat.
  const stoppedElsewhere = (() => {
    if (route?.kind !== 'section') return null
    const owner = botByName(route.bot.name) ?? route.bot
    const detail = owner.status_detail
    return detail?.in_chat && detail.since !== closedSince && stoppedIn(owner, route.section)
      ? detail
      : null
  })()
  // Everything a conversation needs, for a bot thread and for the open room alike.
  const emotion = useFeeling(
    route?.kind === 'section' ? route.section.id : null,
    mobile.chat,
    !mobile.loading
  )

  const recall = useCallback(
    (id: string) =>
      confirm(
        'Recall',
        `${route?.kind === 'section' ? route.bot.display_name : 'The bot'} forgets this message and its reply. The text goes back in the message box.`,
        () =>
          act(async () => {
            const from = chatKey
            const text = await mobileRef.current.recall(id)
            // The message box belongs to the chat open now; another one keeps its own.
            if (text && openChat.current === from)
              draftStore.set(previous => (previous.trim() ? `${text}\n\n${previous}` : text))
          })
      ),
    [act, chatKey, draftStore, route?.kind, route?.kind === 'section' ? route.bot.display_name : null]
  )
  const approve = useCallback(
    (id: string, choice: ApprovalChoice, answer?: CardAnswer) => {
      // The sign-in and plugin cards wait for this to keep their form when it fails.
      const work = mobileRef.current.approval(id, choice, answer)
      act(() => work)
      return work
    },
    [act]
  )
  const chatFace = useMemo(
    () => (route?.kind === 'section' ? faceOf(route.bot) : undefined),
    [route?.kind === 'section' ? route.bot : null]
  )

  const entries = useMemo(
    () =>
      searchOpen
        ? searchEntries(mobile.chat.messages, m =>
            m.role === 'user'
              ? route?.kind !== 'room' || m.sender === mobile.user?.id
                ? 'You'
                : m.senderName || 'Former member'
              : ((m.sender && mobile.bots.find(b => b.name === m.sender)?.display_name) ??
                (route?.kind === 'section' ? route.bot.display_name : (m.sender ?? 'Bot')))
          )
        : [],
    [searchOpen, mobile.chat.messages, mobile.bots, mobile.user?.id, route]
  )
  // A long bot chat holds only its newest messages; Search and Files, and a
  // found message older than those, read the rest, so they find what is older
  // too. One page at a time, the next once it lands, and none after a page fails
  // until a result is chosen again.
  const wholeWanted = searchOpen || filesOpen || focusOlder
  const wholeReads = wholeWanted && (route?.kind === 'section' || focusOlder) && mobile.hasEarlier
  const wholeFailed = useRef(false)
  const wholeFor = useRef(focus)
  if (!wholeWanted || wholeFor.current !== focus) wholeFailed.current = false
  wholeFor.current = focus
  useEffect(() => {
    if (!wholeReads || mobile.loadingEarlier || wholeFailed.current) return
    void mobileRef.current.loadEarlier(WHOLE_ROWS).catch(() => {
      wholeFailed.current = true
    })
  }, [wholeReads, mobile.loadingEarlier, focus])
  const recent = useMemo(
    () =>
      filesOpen
        ? recentFiles(
            chatFiles(mobile.chat.messages),
            (commentKey && openedFiles[commentKey]) || []
          ).filter(item => item.path)
        : [],
    [filesOpen, mobile.chat.messages, commentKey, openedFiles]
  )
  const searchDocuments = useMemo<SearchDocument[] | undefined>(
    () =>
      route?.kind === 'section'
        ? [
            {
              kind: 'soul',
              text: (mobile.bots.find(b => b.name === route.bot.name) ?? route.bot).persona,
              title: 'Soul'
            },
            { kind: 'memory', text: searchMemory, title: 'Memory' }
          ]
        : undefined,
    [route, mobile.bots, searchMemory]
  )

  const unconfirmed = retry.current?.separate !== undefined ? retry.current : null
  // Reconnecting clears transport errors, but cannot confirm a previous send.
  const sendError = unconfirmed?.error ?? mobile.error
  const hasStreaming = Boolean(mobile.chat.streaming)
  const waiting = useMemo(
    () =>
      mobile.chat.busy && (!hasStreaming || mobile.chat.context?.compacting)
        ? waitingStatus(mobile.chat, handle => {
            const bot = mobile.bots.find(b => b.name.toLowerCase() === handle.toLowerCase())
            return bot ? bot.display_name || bot.name : undefined
          })
        : undefined,
    [
      mobile.chat.busy,
      hasStreaming,
      mobile.chat.checking,
      mobile.chat.context?.compacting,
      mobile.chat.interim,
      mobile.chat.startedFresh,
      mobile.chat.tools,
      mobile.chat.turnAt,
      mobile.bots
    ]
  )
  const holdComments = Boolean(mobile.chat.questions[0]?.questions[0])
  const hasLiveSession = Boolean(mobile.liveSessionId())
  const sendDisabledReason = uploading
    ? 'Sending message'
    : unconfirmed
      ? 'Retry or discard the previous message first'
      : readingDrops.some(read => sameChat(read, chatNow())) ||
          attachments.some(file => file.status === 'uploading')
        ? 'Uploading files'
        : attachments.some(file => file.status === 'failed')
          ? 'A file did not upload. Retry or remove it'
          : mobile.loading
            ? 'Opening conversation'
            : mobile.connection !== 'connected'
              ? 'Reconnect to send'
              : route?.kind === 'section' && route.section.peer_bot
                ? 'Conversation between bots'
                : route?.kind === 'section' && !hasLiveSession
                  ? 'Open this chat to send'
                  : undefined
  const chatError = mobile.chat.error || sendError || stoppedElsewhere?.text || null
  // A turn that stopped is explained in the bot's name; anything else, such
  // as a refused send, is its own heading.
  const errorBot = (() => {
    if (route?.kind !== 'section' || (sendError && !mobile.chat.error)) return undefined
    const owner = botByName(route.bot.name) ?? route.bot
    return stoppedElsewhere ||
      (mobile.chat.error &&
        owner.status === 'stopped' &&
        owner.status_detail?.section_id === route.section.id)
      ? route.bot.display_name
      : undefined
  })()
  const errorAt =
    !mobile.chat.error && !sendError && stoppedElsewhere
      ? toMillis(stoppedElsewhere.since)
      : undefined
  const refresh = () => {
    if (demo) return
    setRefreshing(true)
    return mobile
      .refresh()
      .then(() => {})
      .catch(e => mobile.setError(messageOf(e)))
      .finally(() => setRefreshing(false))
  }
  const reconnect = () =>
    act(async () => {
      await mobile.retry()
    })
  const openPanelFor = (c: ConversationSummary) => {
    if (demo) return
    if (c.kind === 'room') {
      const r = mobile.rooms.find(item => item.id === c.id)
      if (r) setPanels([{ kind: 'room', room: r }])
      return
    }
    const b = c.kind === 'checkins' ? primaryBot : botByName(c.id)
    if (b) setPanels([{ kind: 'bot', bot: b }])
  }
  // Pins, names and read marks show at once; the daemon's change event
  // refreshes the lists, and a refusal puts the old values back.
  const pinConversation = (c: ConversationSummary, pinned: boolean) =>
    act(async () => {
      const before =
        c.kind === 'room'
          ? mobile.rooms.find(r => r.id === c.id)?.pinned_at
          : botByName(c.id)?.pinned_at
      // Pinning again keeps its place among the pinned, as the daemon does.
      const pinned_at = pinned ? (before ?? Date.now() / 1000) : null
      await (c.kind === 'room'
        ? mobile.change({ kind: 'room', id: c.id }, { pinned_at }, () =>
            mobile.rpc('hexbot.rooms.pin', { id: c.id, pinned })
          )
        : mobile.change({ kind: 'bot', name: c.id }, { pinned_at }, () =>
            mobile.rpc('hexbot.bots.pin', { name: c.id, pinned })
          ))
    })
  const markConversationRead = (c: ConversationSummary) =>
    act(async () => {
      const b = botByName(c.id)
      if (c.kind !== 'bot' || !b) return
      const unread = new Map(unreadOf(b).map(s => [s.id, s.done_at]))
      const sections_recent = b.sections_recent.map(s =>
        unread.has(s.id) ? { ...s, done_at: null, unread_count: 0 } : s
      )
      await mobile.change({ kind: 'bot', name: b.name }, { sections_recent }, () =>
        Promise.all([...unread].map(([id, done_at]) => mobile.rpc('hexbot.sections.mark_read', { id, done_at })))
      )
    })
  const renameConversation = (c: ConversationSummary, name: string) =>
    c.kind === 'room'
      ? mobile.change({ kind: 'room', id: c.id }, { name }, () =>
          mobile.rpc('hexbot.rooms.update', { id: c.id, name })
        )
      : mobile.change({ kind: 'bot', name: c.id }, { display_name: name }, () =>
          mobile.rpc('hexbot.bots.update', { name: c.id, display_name: name })
        )
  const openConversation = (c: ConversationSummary) => {
    if (demo) {
      setBotPage(c.id)
      return
    }
    if (c.kind === 'room') {
      const r = mobile.rooms.find(item => item.id === c.id)
      if (r) act(() => mobile.openRoom(r))
      return
    }
    if (c.kind === 'checkins') {
      const s = mobile.sections.find(item => item.id === c.id)
      if (primaryBot && s) act(() => mobile.openSection(primaryBot, s))
      return
    }
    // Each bot has one chat with you.
    const b = botByName(c.id)
    if (b) act(() => mobile.openSection(b))
  }
  // Pulse opens where a busy bot works or waits; a bot tap opens its own chat.
  const openPulse = (id: string) => {
    // The list stays beside the chat on iOS; while a file uploads, the chat stays.
    if (uploading) return
    const b = botByName(id)
    if (!b) {
      setBotPage(id)
      return
    }
    const target = pulseTarget(b, mobile.rooms, mobile.sections)
    act(() =>
      'room' in target ? mobile.openRoom(target.room) : mobile.openSection(b, target.section)
    )
  }
  // The sidebar row of the open chat or room.
  const openChatRow = demo
    ? botPage && `bot-${botPage}`
    : route?.kind === 'room'
      ? `room-${route.room.id}`
      : route?.kind === 'section'
        ? purposeOf(route.section, mobile.sections) === 'checkins'
          ? `checkins-${route.section.id}`
          : // A thread with another bot is not the bot's own chat.
            route.section.peer_bot
            ? null
            : `bot-${route.bot.name}`
        : null
  // Also cancels a chat still opening, so it does not open after you left.
  const closeChat = () => {
    if (demo) setBotPage(null)
    else {
      mobileRef.current.back()
      setPanels([])
    }
  }
  /** Shows a chat's row, Settings or Bots & jobs beside the iOS sidebar; null goes back to it. */
  const select = (key: string | null, open = openConversation) => {
    const row = conversations.find(c => `${c.kind}-${c.id}` === key)
    if (key && key !== 'settings' && key !== 'library' && !row) return
    if (selected === 'chat' && key === null && mobileRef.current.hasThreadReturn) {
      if (uploading) return
      closeChat()
      return
    }
    if (selected === 'chat' && (key === null || key !== openChatRow)) {
      // Leaving a chat closes it, as back does; while a file uploads, it
      // stays. Another chat replaces it, so the column never empties. Explicit
      // sidebar destinations (Settings, Bots & jobs) leave outright instead of
      // popping the peer-thread return stack back to the originating chat.
      if (uploading) return
      if (row) setPanels([])
      else if (key === null) closeChat()
      else if (demo) setBotPage(null)
      else {
        mobileRef.current.leave()
        setPanels([])
      }
    }
    // Pages pushed beside the sidebar belong to what was shown there.
    const shown = selected === 'chat' ? openChatRow || 'chat' : selected
    if (key === null || key !== shown) setPanels([])
    setSelected(row ? 'chat' : (key as 'settings' | 'library' | null))
    // Until the daemon names the chat, its face loads in the column.
    setAsked(row && key !== openChatRow ? row : null)
    if (row && key !== openChatRow) open(row)
  }
  /** Opens the chat or room a search from the home list found something in, on that message. */
  const openFound = (place: FoundPlace) => {
    const id = place.room_id ?? place.bot
    const c = conversations.find(item => item.kind === (place.room_id ? 'room' : 'bot') && item.id === id)
    if (!c) return
    const b = place.bot ? botByName(place.bot) : undefined
    // A new chat can be open before the list has it.
    const s =
      mobile.sections.find(item => item.id === place.section_id) ??
      (route?.kind === 'section' && route.section.id === place.section_id ? route.section : undefined)
    const row = `${c.kind}-${c.id}`
    const here = split && selected === 'chat' && row === openChatRow
    // A file still uploading keeps its chat open.
    if (split && uploading && !here) return
    const focusOn = () =>
      setFocus(previous => ({
        id: place.room_id ? `room-${place.id}` : String(place.id),
        nonce: (previous?.nonce ?? 0) + 1,
        place: place.room_id ?? place.section_id
      }))
    // Pages pushed beside the sidebar cover the message.
    if (here) setPanels([])
    if (here && b && s) {
      // What arrived while it was open has the daemon's ids once read again.
      act(async () => {
        await mobile.openSection(b, s)
        // Another chat opened meanwhile keeps its place.
        if (openChat.current === s.id) focusOn()
      })
      return
    }
    const open = () => (b && s ? void act(() => mobile.openSection(b, s)) : openConversation(c))
    focusOn()
    if (split) select(row, open)
    else open()
  }
  const openRoomFromPanel = (room: Room) => {
    setPanels([])
    setBotPage(null)
    act(() => mobile.openRoom(room))
  }
  const actions = {
    attach,
    closeChat,
    disconnect: () => {
      setDemo(false)
      setBotPage(null)
      // The next daemon opens on its list, not on this one's Settings.
      setSelected(null)
      if (!split && router.canDismiss()) router.dismissAll()
      void mobile.disconnect()
    },
    dismissChatError: () => {
      if (unconfirmed && !mobile.chat.error) {
        confirm(
          'Discard previous message',
          'It may already have arrived. Your new draft will stay here.',
          () => retireSend(unconfirmed, true)
        )
        return
      }
      setClosedOn(mobile.chat.messages.findLast(m => m.role === 'user')?.id ?? null)
      if (stoppedElsewhere) setClosedSince(stoppedElsewhere.since)
      act(mobile.dismissError)
    },
    markConversationRead,
    openAttachment,
    openBotFromLibrary: (id: string) => {
      const b = botByName(id)
      if (b && !demo) setPanels([{ kind: 'bot', bot: b }])
    },
    openChatSettings: () => {
      if (uploading || !route) return
      setPanels([
        route.kind === 'room' ? { kind: 'room', room: route.room } : { kind: 'bot', bot: route.bot }
      ])
    },
    openComment: (comment: FileComment) => {
      if (!comment.path) return
      setFile({
        id: `comment-${comment.path}`,
        kind: mediaKind(mimeOf(comment.name), comment.name),
        name: comment.name,
        path: comment.path,
        // A picture still waiting in the composer is marked up only to send.
        staged: attachments.some(file => file.path === comment.path)
      })
    },
    openConversation,
    openHome: (c: ConversationSummary) => (split ? select(`${c.kind}-${c.id}`) : openConversation(c)),
    openFound,
    openLibrary: () => (split ? select('library') : router.navigate('/bots')),
    openPanelFor,
    openPulse,
    openRoomFromPanel,
    openSettings: () => (split ? select('settings') : router.navigate('/settings')),
    pinConversation,
    quote: (from: Speaker, words: string) => {
      if (!waitingKey) return
      const quote = quoteOf(from, words, handle => botByName(handle)?.display_name)
      setChatComments(waitingKey, list => [...list, { ...quote, id: Crypto.randomUUID() }])
    },
    reconnect,
    refresh,
    removeAttachment: (id: string) => {
      if (unconfirmed?.files.includes(id)) mobile.setError(unconfirmed.error)
      else removeAttachment(id)
    },
    removeComment: (id: string) => {
      if (waitingKey) setChatComments(waitingKey, list => list.filter(c => c.id !== id))
    },
    renameConversation,
    retryChat: () => {
      const pending = retry.current
      if (
        pending &&
        pending.error === sendError &&
        !mobile.chat.error &&
        mobile.connection === 'connected' &&
        !mobile.loading &&
        !mobile.chat.questions.length &&
        attachments.every(file => !pending.files.includes(file.id) || file.status === 'ready') &&
        (pending.separate !== undefined || sameDraft(pending))
      ) {
        send(pending.separate ?? draftStore.get().trim(), pending.separate !== undefined)
        return
      }
      act(async () => {
        await mobile.retry()
        await mobile.syncChat()
      })
    },
    select,
    send,
    unarchive: () =>
      act(async () => {
        if (!route) return
        await mobile.rpc(
          route.kind === 'section' ? 'hexbot.sections.unarchive' : 'hexbot.rooms.unarchive',
          { id: route.kind === 'section' ? route.section.id : route.room.id }
        )
        await mobile.syncChat()
        await mobile.refresh()
      }),
    uploadAttachment
  }
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  // Stable event delegates so memoized screens and transcript rows do not churn on unrelated updates.
  const stable = useMemo(
    () => ({
      addPrimaryBot: () =>
        act(async () => {
          const result = await mobileRef.current
            .rpc<{ bot: Bot; section: Section }>('hexbot.bots.create_primary', {})
            .catch(error => {
              if (!/unknown method|method not found/i.test(String(error))) throw error
              return mobileRef.current.rpc<{ bot: Bot; section: Section }>('hexbot.bots.create', {
                name: 'hexbot',
                display_name: 'HexBot'
              })
            })
          await mobileRef.current.refresh()
          await mobileRef.current.openSection(result.bot, result.section)
          // HexBot greets the user and says what it does, as it does on the web.
          await mobileRef.current
            .rpc('hexbot.bots.introduce', {
              name: result.bot.name,
              section: result.section.id
            })
            .catch(() => undefined)
        }),
      attach: (source: AttachSource | DataTransfer) => act(() => actionsRef.current.attach(source)),
      closeChat: () => actionsRef.current.closeChat(),
      disconnect: () => actionsRef.current.disconnect(),
      dismissAppError: () => mobileRef.current.setError(null),
      dismissChatError: () => actionsRef.current.dismissChatError(),
      draftChange: (value: string) => {
        if (sending.current) sending.current.typing = Boolean(value)
        if (retry.current?.separate === undefined) retry.current = null
        draftStore.set(value)
      },
      keepPanels: (count: number) =>
        setPanels(stack => (stack.length > count ? stack.slice(0, count) : stack)),
      loadEarlier: () => mobileRef.current.loadEarlier(),
      loadTools: async () => {
        const currentRoute = mobileRef.current.route
        if (currentRoute?.kind !== 'section') return { plugins: [], skills: [] }
        const bot = currentRoute.bot.name
        const [plugins, { skills }] = await Promise.all([
          mobileRef.current.rpc<PluginsList>('hexbot.plugins.list'),
          mobileRef.current.rpc<{ skills: SkillInfo[] }>('hexbot.skills.list', { bot })
        ])
        return composerTools(bot, plugins, skills)
      },
      markConversationRead: (c: ConversationSummary) => actionsRef.current.markConversationRead(c),
      newBot: () => setPanels([{ kind: 'bot-create' }]),
      newRoom: () => setPanels([{ kind: 'room-create' }]),
      openArea: (key: DaemonArea['key']) => setPanels([{ kind: key }]),
      openAttachment: (id: string) => actionsRef.current.openAttachment(id),
      openBotFromLibrary: (id: string) => actionsRef.current.openBotFromLibrary(id),
      openChatSettings: () => actionsRef.current.openChatSettings(),
      openComment: (comment: FileComment) => actionsRef.current.openComment(comment),
      openComputer: () => setComputerOpen(true),
      openFiles: () => setFilesOpen(true),
      openHome: (c: ConversationSummary) => actionsRef.current.openHome(c),
      duplicate: (c: ConversationSummary) => {
        const bot = mobileRef.current.bots.find(b => b.name === c.id)
        if (bot) setPanels([{ kind: 'bot-duplicate', bot }])
      },
      openFound: (place: FoundPlace) => actionsRef.current.openFound(place),
      searchEverywhere: (query: string) =>
        mobileRef.current.rpc<FoundEverywhere>('hexbot.search', { query }),
      openJobs: () => setPanels([{ kind: 'jobs' }]),
      openLibrary: () => actionsRef.current.openLibrary(),
      openPanelFor: (c: ConversationSummary) => actionsRef.current.openPanelFor(c),
      openProviders: () => setPanels([{ kind: 'providers' }]),
      openPulse: (id: string) => actionsRef.current.openPulse(id),
      openRoomFromPanel: (room: Room) => actionsRef.current.openRoomFromPanel(room),
      openRooms: () => setPanels([{ kind: 'rooms' }]),
      openSearch: () => setSearchOpen(true),
      openSettings: () => actionsRef.current.openSettings(),
      openSwitcher: () => setSwitcherOpen(true),
      openVoiceSetup: () => setPanels([{ kind: 'voice' }]),
      pairAgain: () => setAddDaemon(true),
      pinConversation: (c: ConversationSummary, pinned: boolean) =>
        actionsRef.current.pinConversation(c, pinned),
      quote: (from: Speaker, words: string) => actionsRef.current.quote(from, words),
      reconnect: () => actionsRef.current.reconnect(),
      refresh: () => actionsRef.current.refresh(),
      removeAttachment: (id: string) => actionsRef.current.removeAttachment(id),
      removeComment: (id: string) => actionsRef.current.removeComment(id),
      renameConversation: (c: ConversationSummary, name: string) =>
        actionsRef.current.renameConversation(c, name),
      retryAttachment: (id: string) => actionsRef.current.uploadAttachment(id),
      retryChat: () => actionsRef.current.retryChat(),
      select: (key: string | null) => actionsRef.current.select(key),
      send: (text: string) => actionsRef.current.send(text),
      stopRoom: () => act(mobileRef.current.stop),
      unarchive: () => actionsRef.current.unarchive()
    }),
    [act, draftStore]
  )
  const voiceScope =
    route && mobile.active && mobile.voiceOn
      ? `${mobile.active.id}:${route.kind === 'room' ? `room:${route.room.id}` : route.section.id}`
      : null
  // The microphone shows once Voice is installed from Plugins and turned on.
  const voice = useMemo(
    () => (voiceScope ? { onSetUp: stable.openVoiceSetup, rpc: mobile.rpc, scope: voiceScope } : undefined),
    [voiceScope, stable, mobile.rpc]
  )
  const isSectionRoute = route?.kind === 'section'
  const isRoomRoute = route?.kind === 'room'
  const sectionMedia = isSectionRoute && liveChat ? loadMedia : undefined
  const sectionOpenFile = isSectionRoute && liveChat ? openFile : undefined
  const sectionOpenAttachment = isSectionRoute ? stable.openAttachment : undefined
  const roomStop = isRoomRoute ? stable.stopRoom : undefined
  // A thread between two bots is theirs: you can only read it.
  const onQuote = isSectionRoute && route.section.peer_bot ? undefined : stable.quote
  const conversation = useMemo(
    () => ({
      items,
      hasEarlier: mobile.hasEarlier,
      loadingEarlier: mobile.loadingEarlier,
      onLoadEarlier: stable.loadEarlier,
      onOpenSearch: stable.openSearch,
      focus: focusHere,
      renderMessageText,
      loadMedia: sectionMedia,
      loadThumbnail: sectionMedia ? loadThumbnail : undefined,
      busy: mobile.chat.busy,
      // What the bot does right now, from the step it runs: "Opening Taobao".
      waiting,
      onSend: stable.send,
      comments: chatComments,
      onRemoveComment: stable.removeComment,
      onOpenComment: stable.openComment,
      // Comments alone don't answer a question the bot is waiting on.
      holdComments,
      draftStore,
      onDraftChange: stable.draftChange,
      // A bot's chat has no Stop: Recall takes a message back. A room keeps it.
      onStop: roomStop,
      attachments: sendingFiles.length
        ? attachments.filter(file => !sendingFiles.includes(file.id))
        : attachments,
      onRemoveAttachment: stable.removeAttachment,
      onOpenAttachment: sectionOpenAttachment,
      onRetryAttachment: stable.retryAttachment,
      onApprove: approve,
      rpc: mobile.rpc,
      voice,
      onOpenVisual: setVisual,
      onOpenFile: sectionOpenFile,
      onReact: mobile.react,
      onQuote,
      onOpenThread: openThread,
      onOpenProviders: stable.openProviders,
      sendDisabledReason,
      error: chatError,
      errorBot,
      errorAt,
      onDismissError: stable.dismissChatError,
      recallId,
      onRecall: recall,
      onRetry: stable.retryChat,
      onUnarchive: stable.unarchive
    }),
    [
      items,
      mobile.hasEarlier,
      mobile.loadingEarlier,
      stable,
      focusHere,
      renderMessageText,
      sectionMedia,
      loadThumbnail,
      mobile.chat.busy,
      waiting,
      chatComments,
      holdComments,
      draftStore,
      roomStop,
      attachments,
      sendingFiles,
      sectionOpenAttachment,
      approve,
      mobile.rpc,
      voice,
      sectionOpenFile,
      mobile.react,
      onQuote,
      openThread,
      sendDisabledReason,
      chatError,
      errorBot,
      errorAt,
      recallId,
      recall
    ]
  )
  const demoBot = demo && botPage ? DEMO_BOTS.find(b => b.id === botPage) : undefined
  const connection =
    !demo && (!mobile.active || addDaemon) ? (
      <ConnectionScreen
        key={initialLink}
        saved={saved}
        initialLink={initialLink}
        onCancel={mobile.active ? () => setAddDaemon(false) : undefined}
        usageData={usage.available ? { on: usage.on, onChange: usage.setOn } : undefined}
        onOpenSaved={id =>
          act(async () => {
            const target = mobile.saved.find(d => d.id === id)
            if (target) await mobile.activate(target)
            setAddDaemon(false)
          })
        }
        onPair={input =>
          act(async () => {
            const id = await mobile.pairing(
              input.mode === 'link' ? input.link : input.address,
              input.mode === 'code' ? input.code : ''
            )
            void captureUsage('daemon_paired', { method: input.mode })
            setSetupId(id)
            setAddDaemon(false)
          })
        }
        onConnectSignIn={() => act(signIn)}
        pending={
          mobile.loading
            ? 'pair'
            : connectPending
              ? 'connect'
              : mobile.connection === 'connecting'
                ? { savedId: mobile.active?.id ?? '' }
                : null
        }
        error={mobile.error}
        onDismissError={stable.dismissAppError}
      />
    ) : null
  const chatStatusValue = (() => {
    if (route?.kind !== 'section') return undefined
    const bot = botByName(route.bot.name) ?? route.bot
    if (stoppedIn(bot, route.section)) return 'stopped' as const
    if (mobile.chat.questions.length || mobile.chat.approvals.some(card => !card.decision))
      return 'needs_you' as const
    return bot.status_detail?.section_id === route.section.id ? bot.status : ('idle' as const)
  })()
  const sectionBot = route?.kind === 'section' ? route.bot : null
  const sectionRecord = route?.kind === 'section' ? route.section : null
  const sectionSubtitle = sectionRecord
    ? purposeOf(sectionRecord, mobile.sections) === 'checkins'
      ? 'Check-ins'
      : sectionRecord.peer_bot
        ? `With ${botByName(sectionRecord.peer_bot)?.display_name ?? sectionRecord.peer_bot}`
        : null
    : null
  const chatIntro = useMemo(
    () =>
      sectionBot ? (
        <View style={{ alignItems: 'center', gap: 4, maxWidth: 320 }}>
          {sectionBot.description ? (
            <Text align="center" tone="muted" variant="callout">
              {sectionBot.description}
            </Text>
          ) : null}
          <ModelSummary
            models={mobile.models}
            testID="chat-intro-model"
            value={{
              provider: sectionBot.provider ?? '',
              model: sectionBot.model ?? '',
              reasoning: sectionBot.reasoning_effort ?? ''
            }}
          />
        </View>
      ) : undefined,
    [sectionBot, mobile.models]
  )
  const chatNotice = useMemo(
    () =>
      // The bot's provider is gone: ask for a new model before the next message.
      sectionBot && sectionRecord && !sectionRecord.peer_bot && providerGone(sectionBot) ? (
        <ProviderGoneCard bot={sectionBot} models={mobile.models} rpc={mobile.rpc} />
      ) : undefined,
    [sectionBot, sectionRecord, mobile.models, mobile.rpc]
  )
  const offersChatComputer = Boolean(sectionBot && offersComputer(mobile.computersListed, sectionBot))
  const computerLive = Boolean(mobile.computer?.actor || mobile.computer?.control === 'user')
  const sectionArchived = Boolean(sectionRecord?.archived_at)
  const roomRecord = route?.kind === 'room' ? route.room : null
  const roomMembers = useMemo(
    () => (roomRecord ? roomMembersOf(roomRecord, mobile.bots) : undefined),
    [roomRecord, mobile.bots]
  )
  const roomSubtitle = useMemo(() => {
    if (!roomRecord || !roomMembers) return null
    const names = roomMembers.map(m => m.name)
    if (roomRecord.discord) return names.length ? `${names.join(', ')} in Discord` : null
    return names.length ? `${names.join(', ')} and you` : null
  }, [roomRecord, roomMembers])
  const roomDiscordUrl = roomRecord?.discord?.url ?? null
  const roomElsewhere = useMemo(
    () =>
      roomDiscordUrl
        ? {
            text: 'This room is in Discord. Reply there.',
            actionLabel: 'Open in Discord',
            onAction: () => void Linking.openURL(roomDiscordUrl)
          }
        : null,
    [roomDiscordUrl]
  )
  const chat = useMemo(
    () =>
      demoBot ? (
        <ChatScreen
          title={demoBot.name}
          face={{ name: demoBot.name }}
          items={DEMO_ITEMS}
          onSend={() => {}}
          onApprove={() => {}}
          sendDisabledReason="Connect a daemon to chat"
        />
      ) : sectionBot && !demo ? (
        <ChatScreen
          {...conversation}
          title={sectionBot.display_name}
          subtitle={sectionSubtitle}
          face={chatFace}
          emotion={emotion}
          status={chatStatusValue}
          opening={mobile.opening}
          intro={chatIntro}
          notice={chatNotice}
          onAttach={liveChat ? stable.attach : undefined}
          loadTools={stable.loadTools}
          onOpenComputer={offersChatComputer ? stable.openComputer : undefined}
          onOpenFiles={liveChat ? stable.openFiles : undefined}
          computerLive={computerLive}
          onOpenSettings={stable.openChatSettings}
          archived={sectionArchived}
        />
      ) : roomRecord && !demo ? (
        <ChatScreen
          {...conversation}
          title={roomRecord.name}
          subtitle={roomSubtitle}
          members={roomMembers}
          discord={!!roomRecord.discord}
          archived={!!roomRecord.archived_at}
          elsewhere={roomElsewhere}
          onOpenSettings={stable.openChatSettings}
        />
      ) : null,
    [
      demoBot,
      sectionBot,
      demo,
      conversation,
      sectionSubtitle,
      chatFace,
      emotion,
      chatStatusValue,
      mobile.opening,
      chatIntro,
      chatNotice,
      liveChat,
      stable,
      offersChatComputer,
      computerLive,
      sectionArchived,
      roomRecord,
      roomSubtitle,
      roomMembers,
      roomElsewhere
    ]
  )
  // What this phone shares, and its usage data switch, for Devices and Privacy.
  const phoneShares =
    canSharePhone() && !demo
      ? {
          ...mobile.phoneShares,
          onChange: (what: keyof PhoneShares, on: boolean) => {
            const current = mobile.sameSession()
            const apply = () => {
              if (current())
                void mobile
                  .setPhoneShare(what, on)
                  .catch(error =>
                    Alert.alert(
                      'Sharing could not be changed',
                      error instanceof Error ? error.message : String(error)
                    )
                  )
            }
            const inherited = mobile.devices?.find(d => d.current)?.access?.full ?? []
            const health = what !== 'calendar' && what !== 'location'
            const resume = what === 'appleHealth'
            const saved = healthCategories.filter(key => mobile.phoneShares[key])
            if (resume && !saved.length) return apply()
            const label = resume ? 'Apple Health' : health ? healthLabel(what).toLowerCase() : what
            if (on && (health || inherited.length)) {
              const names = inherited.map(
                id => mobile.bots.find(b => b.name === id)?.display_name ?? id
              )
              confirm(
                'Share ' + label + '?',
                [
                  resume
                    ? 'Your saved bot permissions will apply to ' +
                      saved.map(healthLabel).join(', ') +
                      '.'
                    : '',
                  health
                    ? 'When a bot reads Health data, results go to your daemon and the bot’s model provider. You can turn sharing off here at any time.'
                    : '',
                  names.length
                    ? 'Bots with Full Access will have access immediately, including ' +
                      names.join(', ') +
                      '.'
                    : ''
                ]
                  .filter(Boolean)
                  .join(' '),
                apply
              )
            } else apply()
          }
        }
      : undefined
  const phoneUsage = usage.available ? usage : undefined
  const userDisplayName = mobile.user?.display_name
  const hasUser = Boolean(mobile.user)
  const displayUser = useMemo(
    () => (hasUser ? { id: mobile.user?.id, name: userDisplayName! } : null),
    [hasUser, mobile.user?.id, userDisplayName]
  )
  const settingsScreen = useMemo(
    () => (
      <SettingsScreen
        daemon={daemon}
        error={mobile.error}
        onDismissError={stable.dismissAppError}
        user={displayUser}
        onSwitchDaemon={stable.openSwitcher}
        groups={settingsGroups}
        onOpenArea={stable.openArea}
        onReconnect={stable.reconnect}
        onPairAgain={stable.pairAgain}
        onDisconnect={stable.disconnect}
        refreshing={refreshing}
        onRefresh={demo ? undefined : stable.refresh}
      />
    ),
    [daemon, mobile.error, stable, displayUser, settingsGroups, refreshing, demo]
  )
  const archivedRoomsCount = useMemo(
    () => mobile.rooms.filter(r => r.archived_at).length,
    [mobile.rooms]
  )
  const libraryScreen = useMemo(
    () => (
      <LibraryScreen
        bots={demo ? DEMO_BOTS : bots}
        onOpenBot={stable.openBotFromLibrary}
        onNewBot={demo ? undefined : stable.newBot}
        onOpenJobs={demo ? undefined : stable.openJobs}
        onOpenRooms={demo ? undefined : stable.openRooms}
        archivedRooms={archivedRoomsCount}
      />
    ),
    [demo, bots, stable, archivedRoomsCount]
  )
  // A chat tapped beside the list, while the daemon names it: its face
  // loading, as an open chat shows while its history arrives, in place of
  // the chat open before it.
  const askedRow = asked && `${asked.kind}-${asked.id}`
  const askedRowRef = useRef(askedRow)
  askedRowRef.current = askedRow
  useEffect(() => {
    const typed = earlyRef.current
    earlyStore.set(typed && typed.row === askedRow ? typed.text : '')
  }, [askedRow, earlyStore])
  const onEarlyDraftChange = useCallback(
    (text: string) => {
      if (askedRowRef.current) earlyRef.current = { row: askedRowRef.current, text }
      earlyStore.set(text)
    },
    [earlyStore]
  )
  const opening = useMemo(
    () =>
      asked && askedRow !== openChatRow && !demo ? (
        <ChatScreen
          key={`${asked.kind}-${asked.id}`}
          title={asked.name}
          face={asked.face}
          items={EMPTY_ITEMS}
          opening
          onSend={() => {}}
          onApprove={() => {}}
          sendDisabledReason="Opening conversation"
          // What you type here becomes the chat's draft once it opens.
          draftStore={earlyStore}
          onDraftChange={onEarlyDraftChange}
          error={mobile.error}
          onDismissError={stable.dismissAppError}
          onRetry={() => actionsRef.current.openConversation(asked)}
        />
      ) : null,
    [asked, askedRow, openChatRow, demo, earlyStore, onEarlyDraftChange, mobile.error, stable]
  )
  const column = demoBot ? chat : opening || (route && !demo ? chat : null)
  // A profile or settings page over the chat, or another chat opening in its
  // place: what lands in it is not seen yet.
  const { setChatCovered } = mobile
  const covered = panels.length > 0 || !!opening
  useEffect(() => setChatCovered(covered), [covered, setChatCovered])
  const canPin = !demo && !mobile.bots.every(b => b.pinned_at === undefined)
  const showPrimaryChoice =
    !demo &&
    mobile.connection === 'connected' &&
    Boolean(mobile.info) &&
    mobile.bots.every(b => b.primary === false)
  const hasHexbotName = mobile.bots.some(b => b.name === 'hexbot')
  const primaryChoice = useMemo(
    () =>
      // A daemon from before the primary bot leaves `primary` out; an
      // empty one is offered HexBot too, falling back on older daemons.
      // Only a list loaded from the daemon counts: offline, it is just empty.
      showPrimaryChoice ? { onAdd: hasHexbotName ? undefined : stable.addPrimaryBot } : null,
    [showPrimaryChoice, hasHexbotName, stable]
  )
  const canSwitchDaemon = saved.length > 1
  const canDuplicate = !demo && mobile.info?.duplicate_bots === true
  const canSearch = !demo && mobile.info?.search === true && mobile.connection === 'connected'
  const homeSelected = selected === 'chat' ? (opening && askedRow) || openChatRow || null : selected
  const homeLoading = !demo && !mobile.info && mobile.connection === 'connecting'
  const homeProps = useMemo<HomeScreenProps>(
    () => ({
      error: mobile.error,
      onDismissError: stable.dismissAppError,
      conversations,
      // Beside the list where there is room; elsewhere the chat route opens.
      onOpen: stable.openHome,
      onSettings: demo ? undefined : stable.openPanelFor,
      // A daemon from before pins sends no pinned_at and can't pin.
      onPin: canPin ? stable.pinConversation : undefined,
      onMarkRead: demo ? undefined : stable.markConversationRead,
      onRename: demo ? undefined : stable.renameConversation,
      onDuplicate: canDuplicate ? stable.duplicate : undefined,
      onSearch: canSearch ? stable.searchEverywhere : undefined,
      onOpenFound: canSearch ? stable.openFound : undefined,
      waiting: demo ? EMPTY_BOTS : waitingElsewhere,
      onOpenPulse: stable.openPulse,
      onNewBot: demo ? undefined : stable.newBot,
      onNewRoom: demo ? undefined : stable.newRoom,
      notificationsPrompt: demo ? null : notificationsPrompt,
      primaryChoice,
      daemon,
      user: displayUser,
      // Beside the list where there is room; pushed on the stack elsewhere.
      onOpenSettings: stable.openSettings,
      onOpenLibrary: stable.openLibrary,
      onSwitchDaemon: canSwitchDaemon ? stable.openSwitcher : undefined,
      selected: homeSelected,
      onReconnect: stable.reconnect,
      refreshing,
      onRefresh: demo ? undefined : stable.refresh,
      loading: homeLoading
    }),
    [
      mobile.error,
      stable,
      conversations,
      demo,
      canPin,
      canDuplicate,
      canSearch,
      waitingElsewhere,
      notificationsPrompt,
      primaryChoice,
      daemon,
      displayUser,
      canSwitchDaemon,
      homeSelected,
      refreshing,
      homeLoading
    ]
  )
  const panelMobile = panels.length > 0 ? mobile : null
  const panelPhoneShares = panels.length > 0 ? phoneShares : undefined
  const panelPhoneUsage = panels.length > 0 ? phoneUsage : undefined
  const renderPanel = useCallback<AppScreens['renderPanel']>(
    (index, frame) =>
      panels[index] && panelMobile ? (
        <Management
          panel={panels[index]}
          frame={frame}
          active={index === panels.length - 1}
          onClose={() => setPanels([])}
          onBack={() => setPanels(stack => stack.slice(0, index))}
          onNavigate={navigate}
          mobile={panelMobile}
          onOpenRoom={stable.openRoomFromPanel}
          phoneShares={panelPhoneShares}
          phoneUsage={panelPhoneUsage}
        />
      ) : null,
    [panels, panelMobile, stable, panelPhoneShares, panelPhoneUsage]
  )
  const screensSelected = selected === 'chat' ? openChatRow || 'chat' : selected
  const screens = useMemo<AppScreens>(
    () => ({
      homeProps,
      chatProps: column?.props ?? null,
      selected: screensSelected,
      select: stable.select,
      chat: column,
      settings: settingsScreen,
      library: libraryScreen,
      onChatClosed: stable.closeChat,
      hasThreadReturn: mobile.hasThreadReturn,
      uploading: !!uploading,
      panels,
      renderPanel,
      keepPanels: stable.keepPanels
    }),
    [
      homeProps,
      column,
      screensSelected,
      stable,
      settingsScreen,
      libraryScreen,
      mobile.hasThreadReturn,
      uploading,
      panels,
      renderPanel
    ]
  )
  return (
    <Screens.Provider value={screens}>
      <LayerRoot>
        <View style={{ flex: 1, backgroundColor: theme.background }}>
          {mobile.chat.questions.length && !question && route ? (
            <Banner
              message="A bot needs your answer"
              actionLabel="Answer"
              testID="pending-question"
              onAction={() => {
                const pending = mobile.chat.questions[0]
                const q = pending.questions[0]
                setQuestion({
                  requestId: pending.requestId,
                  questionId: q.id,
                  text: q.text,
                  choices: q.choices,
                  multiSelect: q.multiSelect
                })
                setQuestionAnswer('')
                setQuestionChoices([])
              }}
            />
          ) : null}
          {mobile.active && daemonBehind(appVersion, mobile.info?.version ?? null) ? (
            <Banner
              message="This daemon is older than this app. Update it on that computer."
              testID="version-skew"
              tone="warning"
            />
          ) : null}
          <StatusBar style={theme.scheme === 'dark' ? 'light' : 'dark'} />
          <AlertFaces bots={mobile.bots} device={mobile.active?.deviceId} />
          <View
            accessibilityElementsHidden={!!connection}
            importantForAccessibility={connection ? 'no-hide-descendants' : 'auto'}
            style={{ flex: 1 }}
          >
            {children}
          </View>
          {connection ? <View style={StyleSheet.absoluteFill}>{connection}</View> : null}
          {/* A bot's chat shows its own loading: the bot's face and "Opening conversation". */}
          {mobile.loading && mobile.active && route?.kind !== 'section' && !opening ? (
            <View
              pointerEvents="none"
              style={{ position: 'absolute', top: 70, alignSelf: 'center' }}
            >
              <ActivityIndicator />
            </View>
          ) : null}
        </View>
        <Layer
          visible={!!visual}
          onClose={() => setVisual(null)}
          title={visual?.title || 'Visual'}
          testID="visual-sheet"
          scroll={false}
        >
          {visual ? (
            // The page sits on a card of its own, as the desktop shows it beside the chat.
            <View style={[visualCard, { backgroundColor: theme.surface }]}>
              <VisualFrame
                background={theme.surface}
                title={visual.title}
                document={visualDocument(visual.html, theme)}
              />
            </View>
          ) : null}
        </Layer>
        <FileSheet
          botName={route?.kind === 'section' ? route.bot.display_name : 'The bot'}
          comments={chatComments}
          file={file}
          onAddImage={route?.kind === 'section' ? addPicture : undefined}
          onClose={() => setFile(null)}
          onComment={
            commentKey
              ? comment =>
                  setChatComments(commentKey, list => [
                    ...list,
                    { ...comment, id: Crypto.randomUUID() }
                  ])
              : undefined
          }
          read={readFile}
          write={route?.kind === 'section' ? writeFile : undefined}
        />
        {resource && route?.kind === 'section' && resource.chat === mobile.liveSessionId() && (
          <ResourceSheet
            key={resource.chat}
            kind={resource.kind}
            mobile={mobile}
            bot={route.bot.name}
            close={() => setResource(null)}
            insert={hint => {
              if (resource.chat === mobile.liveSessionId())
                draftStore.set(previous => (previous.trim() ? previous.trimEnd() + ' ' : '') + hint)
              setResource(null)
            }}
          />
        )}
        <RecentFilesSheet
          botName={route?.kind === 'section' ? route.bot.display_name : 'The bot'}
          files={recent}
          onClose={() => setFilesOpen(false)}
          onOpen={opened =>
            opened.path &&
            showFile({
              id: `recent-${opened.path}`,
              kind: mediaKind(opened.mime, opened.name),
              name: opened.name,
              path: opened.path
            })
          }
          visible={filesOpen && route?.kind === 'section'}
        />
        <SearchSheet
          documents={searchDocuments}
          entries={entries}
          name={
            route?.kind === 'room'
              ? route.room.name
              : `your chat with ${route?.kind === 'section' ? route.bot.display_name : 'this bot'}`
          }
          onClose={() => setSearchOpen(false)}
          onDocument={file => {
            if (route?.kind !== 'section') return
            const bot = botByName(route.bot.name) ?? route.bot
            setPanels([
              { kind: 'bot', bot },
              { kind: file, bot }
            ])
          }}
          onMessage={id => setFocus(previous => ({ id, nonce: (previous?.nonce ?? 0) + 1 }))}
          onVisual={setVisual}
          visible={searchOpen && !!route}
        />
        <Layer
          visible={computerOpen}
          onClose={() => setComputerOpen(false)}
          title="Your bots' computer"
          testID="computer-sheet"
        >
          {computerOpen ? (
            <ComputerSheet
              bot={route?.kind === 'section' ? (botByName(route.bot.name) ?? route.bot) : undefined}
              bots={mobile.bots}
              call={mobile.computerCall}
              connects={mobile.connects}
              faceOf={faceOf}
              listed={mobile.computersListed}
              loadComputers={mobile.loadComputers}
              onEnable={
                route?.kind === 'section'
                  ? (older: boolean) =>
                      act(async () => {
                        const bot = botByName(route.bot.name) ?? route.bot
                        // The bots' computer as one of its environments, then
                        // Computer Use for its screen; an older daemon has no
                        // computers and takes Computer use as a tool.
                        if (!older) {
                          await mobile.rpc('hexbot.computers.grant', {
                            bot: bot.name,
                            capability: 'terminal',
                            computer: 'vm',
                            on: true
                          })
                          await mobile.computersCall('hexbot.connectors.set_for_bot', {
                            bot: bot.name,
                            enabled: true,
                            id: 'computer_use'
                          })
                        } else {
                          await mobile.rpc('hexbot.bots.update', {
                            name: bot.name,
                            tools: [...(bot.tools ?? []), 'computer_use']
                          })
                        }
                        await mobile.refresh()
                      })
                  : undefined
              }
              onSettings={() => {
                setComputerOpen(false)
                setPanels([{ kind: 'computer' }])
              }}
              vm={vmComputer}
              origin={mobile.activeOrigin() ?? null}
              status={mobile.computer}
              view={mobile.computerView}
            />
          ) : null}
        </Layer>
        {/* Beside the list, iOS pushes these pages on its stack (`src/shell/SplitView.tsx`). */}
        {split ? null : (
          <Management
            panel={panel}
            onClose={() => setPanels([])}
            onBack={panels.length > 1 ? () => setPanels(stack => stack.slice(0, -1)) : undefined}
            onNavigate={navigate}
            mobile={mobile}
            onOpenRoom={openRoomFromPanel}
            phoneShares={phoneShares}
            phoneUsage={phoneUsage}
          />
        )}
        <ChatChooser
          choices={mobile.choosing?.choices ?? []}
          name={
            mobile.choosing ? mobile.choosing.bot.display_name || mobile.choosing.bot.name : null
          }
          onChoose={mobile.choose}
        />
        <DaemonSwitcher
          visible={switcherOpen}
          onClose={() => setSwitcherOpen(false)}
          daemons={saved}
          botCount={mobile.bots.length}
          switching={switching}
          onSwitch={id =>
            act(async () => {
              const d = mobile.saved.find(d => d.id === id)
              if (!d) return
              setSwitching(id)
              try {
                setDemo(false)
                await mobile.activate(d)
                setSwitcherOpen(false)
              } finally {
                setSwitching(null)
              }
            })
          }
          onAdd={() => {
            setSwitcherOpen(false)
            setDemo(false)
            setAddDaemon(true)
          }}
          onForget={id => act(() => mobile.remove(id))}
        />
        {setupId && setupId === mobile.active?.id && !connection && !demo ? (
          <Layer
            visible
            compact
            title="Hex Connect"
            testID="pairing-complete"
            onClose={() => setSetupId(null)}
          >
            <HexConnectSetup mobile={mobile} onDone={() => setSetupId(null)} />
          </Layer>
        ) : null}
        <Layer
          visible={connectDaemons !== null}
          onClose={() => setConnectDaemons(null)}
          title="Hex Connect"
          testID="connect-picker"
        >
          <Form>
            {mobile.error ? <Banner message={mobile.error} testID="connect-error" /> : null}
            {connectPending ? <ActivityIndicator /> : null}
            {connectDaemons?.length ? (
              <Group>
                {connectDaemons.map(d => (
                  <Row
                    key={d.id}
                    title={d.name || d.daemon_name || d.tunnel_hostname}
                    subtitle={
                      d.status === 'unreachable'
                        ? 'Running, address unavailable'
                        : d.online
                          ? d.tunnel_hostname
                          : 'Offline'
                    }
                    testID={`connect-daemon-${d.id}`}
                    disabled={connectPending || !d.online}
                    onPress={() => act(() => selectConnect(d))}
                    chevron
                  />
                ))}
              </Group>
            ) : (
              <Text tone="muted">
                No daemons yet. Register a daemon from its Settings, Hex Connect, or run hexbot
                connect on its computer.
              </Text>
            )}
            <Button
              label="Refresh daemons"
              testID="connect-refresh"
              variant="secondary"
              onPress={() =>
                act(async () => {
                  if (connectSession) await listConnect(connectSession)
                })
              }
            />
            <Button
              label="Sign out of Hex Connect"
              testID="connect-sign-out"
              variant="plain"
              onPress={() =>
                act(async () => {
                  await clearConnectSession()
                  setConnectSession(null)
                  setConnectDaemons(null)
                })
              }
            />
          </Form>
        </Layer>
        <Layer
          visible={!!question}
          onClose={() => setQuestion(null)}
          title="Answer bot"
          testID="question-sheet"
          action={{
            label: 'Send',
            disabled: !questionAnswer.trim() && !questionChoices.length,
            onPress: () => {
              if (question)
                act(async () => {
                  await mobile.answer(
                    question.requestId,
                    question.questionId,
                    encodeAnswer(question.multiSelect, questionChoices, questionAnswer)
                  )
                  if (draftStore.get().trim() === questionAnswer.trim()) draftStore.set('')
                  setQuestion(null)
                  setQuestionAnswer('')
                  setQuestionChoices([])
                })
            }
          }}
        >
          <Form>
            {question ? (
              <>
                <Text>{question.text}</Text>
                {attachments.length ? (
                  <Text tone="muted">Your attached files will stay here for the next message.</Text>
                ) : null}
                <Group>
                  {question.choices.map(choice => {
                    const selected = question.multiSelect
                      ? questionChoices.includes(choice)
                      : questionAnswer === choice
                    return (
                      <Row
                        key={choice}
                        title={choice}
                        testID={`question-choice-${choice}`}
                        selected={selected}
                        trailing={
                          selected ? (
                            <Ionicons color={theme.accent} name="checkmark" size={22} />
                          ) : null
                        }
                        onPress={() =>
                          question.multiSelect
                            ? setQuestionChoices(list =>
                                list.includes(choice)
                                  ? list.filter(c => c !== choice)
                                  : [...list, choice]
                              )
                            : setQuestionAnswer(choice)
                        }
                      />
                    )
                  })}
                </Group>
                <Field
                  label={
                    question.multiSelect && question.choices.length ? 'Another answer' : 'Answer'
                  }
                  testID="question-answer"
                  value={questionAnswer}
                  onChangeText={setQuestionAnswer}
                  multiline
                />
              </>
            ) : null}
          </Form>
        </Layer>
      </LayerRoot>
    </Screens.Provider>
  )
}

// The visual's card inside its sheet, inset like the desktop's tab.
const visualCard = {
  borderRadius: 16,
  flex: 1,
  marginBottom: 12,
  marginHorizontal: 12,
  overflow: 'hidden'
} as const
