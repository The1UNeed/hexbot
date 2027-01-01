import { useCallback, useEffect, useRef, useState } from 'react'
import { addNetworkStateListener } from 'expo-network'
import { AppState } from 'react-native'
import * as Crypto from 'expo-crypto'
import type { ComputerList, Device, DeviceService } from '../../../web/src/lib/types'
import { type GatewayEvent, replyPlace, SCROLL_HISTORY_BYTES } from '@hermes/shared'
import { MobileSession, type MobileConnectionState } from './session'
import {
  activeDaemonId,
  forgetDaemon,
  loadDaemons,
  loadToken,
  saveDaemon,
  saveRemote,
  selectDaemon
} from './storage'
import { pair } from './transport'
import { presentNotice } from './push'
import { answerPhone, loadShares, offerPhone, setShare, type PhoneShares } from './phone'
import { noteSeen, noticeFor, setOnScreen, settleFrom, settled } from './notices'
import { parsePairing, normalizeOrigin } from './links'
import {
  answeredApproval,
  bufferedRunEnded,
  emptyChat,
  heartbeatMessage,
  historyMessages,
  isChatVisual,
  isFailedCompletion,
  latestRunEvents,
  mergeTurnTools,
  pendingTurnTools,
  prependHistory,
  reduceChat,
  replayChat,
  settleTurnTools,
  unconfirmedTurnTools,
  withAnsweredCards
} from './chat'
import {
  OPEN_ROWS,
  afterEarlier,
  afterRead,
  cursorFor,
  fingerprint,
  keep,
  prefetchOrder,
  readAhead,
  type HeldRows,
  type HistoryRead
} from './chat-cache'
import { forgetChats, loadChat, loadIndex, saveChat, type DiskIndex } from './chat-disk'
import { mergeAsked, reduceRoom, restoreRoom, roomChat, roomMessage } from './room-chat'
import { ALL_LISTS, listsFor, type ListPart } from './list-refresh'
import { attachmentPrompt, MissingAttachment, UnconfirmedSend, unknownMethod } from './chat-send'
import { addNotice, type ComputersListed, latestReads } from './computer'
import {
  applyReactions,
  emptyReactions,
  indexReactions,
  restoreReactions,
  toggleReaction
} from './reactions'
import { modelLists, providerModels } from './models'
import {
  ROOMS_QUERY,
  SECTIONS_QUERY,
  botChat,
  listSections,
  ownerChat,
  rebind,
  routeId,
  stoppedIn,
  type ChatRoute
} from './routes'
import type {
  Bot,
  ChatMessage,
  ChatState,
  ChatTool,
  ComputerQuality,
  Computer,
  ComputerStatus,
  ConnectRoute,
  Reaction,
  ReactionsChanged,
  Section,
  Room,
  RoomEvent,
  CurrentUser,
  DaemonInfo,
  PendingApproval,
  Settings,
  SavedDaemon,
  Rpc
} from './types'
import { ClearedWaits } from '../../../web/src/lib/cleared-waits'
import { draftAnswerError, draftSender, forgetUnsentDraft } from '../../../web/src/lib/draft-card'
import type { EmailDraftAnswer, PluginAnswer } from '../../../web/src/lib/types'
import { voiceInstalled, voiceOn, type VoiceStatus } from '../../../web/src/lib/voice'
export type { ChatRoute }
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))
/** A room opens at its latest events and pages back this many at a time. */
const ROOM_PAGE = 200
const startsCard = (type: string) => type === 'approval.request' || type === 'clarify.request'
const endsCard = (type: string) =>
  type === 'approval.resolved' || type === 'approval.expire' ||
  type === 'clarify.resolved' || type === 'clarify.expire'
/** A bot posted on its own: its heartbeat, or a check-in on a daemon from before it. */
const postedOnItsOwn = (type: string) =>
  type === 'hexbot.heartbeat.message' || type === 'hexbot.checkins.message'

export function useMobile() {
  const [saved, setSaved] = useState<SavedDaemon[]>([])
  const [active, setActive] = useState<SavedDaemon | null>(null)
  const activeRef = useRef(active)
  activeRef.current = active
  /**
   * What chat-disk.ts keeps for the saved daemon now active, read as it is
   * chosen; used once the daemon's install id matches the one kept with it.
   */
  const disk = useRef<{ daemon: string; index: Promise<DiskIndex | null> } | null>(null)
  /** Chats with rows on disk not yet read into memory. */
  const onDisk = useRef(new Set<string>())
  const [connection, setConnection] = useState<MobileConnectionState>('offline')
  // The socket under a connected session is being replaced. Said only after
  // a moment: most of these are over before anyone would read about them.
  const [linkDown, setLinkDown] = useState(false)
  const linkTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const linkChanged = useCallback((link: 'up' | 'down') => {
    if (linkTimer.current) clearTimeout(linkTimer.current)
    linkTimer.current = null
    // A socket coming back replays what it missed; those are old news.
    if (link === 'up') settleFrom()
    if (link === 'down') linkTimer.current = setTimeout(() => setLinkDown(true), 1500)
    else setLinkDown(false)
  }, [])
  const [error, setError] = useState<string | null>(null)
  const [bots, setBots] = useState<Bot[]>([])
  const botsRef = useRef(bots)
  botsRef.current = bots
  const [rooms, setRooms] = useState<Room[]>([])
  const roomsRef = useRef(rooms)
  roomsRef.current = rooms
  const [sections, setSections] = useState<Section[]>([])
  const sectionsRef = useRef(sections)
  sectionsRef.current = sections
  const [info, setInfo] = useState<DaemonInfo | null>(null)
  const infoRef = useRef<DaemonInfo | null>(null)
  const refreshSequence = useRef(0)
  /** The read that last asked who the daemon is: a full refresh, or a reset. */
  const infoRead = useRef(0)
  const [settings, setSettings] = useState<Settings | null>(null)
  /** The bots' shared computer, once something shows it; events keep it current. */
  const [computer, setComputer] = useState<ComputerStatus | null>(null)
  const [devices, setDevices] = useState<Device[] | null>(null)
  const [deviceServices, setDeviceServices] = useState<DeviceService[]>([])
  const [computers, setComputersState] = useState<Computer[] | null>(null)
  // Whether something showed the computers, so a change reads them again.
  const computersShown = useRef(false)
  /**
   * What the latest read of the computers said on this connection: the
   * Computer card trusts `computers` only once it says 'listed'. A reconnect
   * makes it 'loading' again, since grants may have changed meanwhile.
   */
  const [computersListed, setComputersListed] = useState<ComputersListed>('loading')
  // Each read's number: an answer to any but the latest, from before a
  // reconnect, or from a daemon the phone has since left may name a grant
  // since taken back, so it's dropped.
  const computersRead = useRef(latestReads()).current
  /**
   * What computer actions left the user to do (Forget on a computer that
   * didn't confirm), kept for this daemon until each one's OK, wherever the
   * user goes meanwhile; a daemon switch clears them.
   */
  const [computerNotices, setComputerNotices] = useState<string[]>([])
  const readComputers = async (): Promise<Computer[]> => {
    const current = session.current
    const isLatest = computersRead.start()
    const latest = () => session.current === current && isLatest()
    // Shown even when it fails, so a change reads it again.
    computersShown.current = true
    try {
      const result = await rpc<ComputerList>('hexbot.computers.list')
      if (latest()) {
        setComputersState(result.computers)
        setDevices(result.devices ?? null)
        setDeviceServices(result.services ?? [])
        setComputersListed('listed')
      }
      return result.computers
    } catch (e) {
      if (latest()) setComputersListed(unknownMethod(e) ? 'older' : { error: errorText(e) })
      throw e
    }
  }
  /** Counts connections, so what a daemon forgets on restart is asked for again. */
  const [connects, setConnects] = useState(0)
  /** Counts heartbeat changes, so an open heartbeat card reads its status again. */
  const [heartbeats, setHeartbeats] = useState(0)
  /** Counts Discord changes, so an open Discord page shows the connection as it is. */
  const [discordChanges, setDiscordChanges] = useState(0)
  /** Counts WeChat changes, so an open WeChat page follows a scan. */
  const [wechatChanges, setWeChatChanges] = useState(0)
  /** Counts vault changes, a site icon found included, so an open Vault shows them. */
  const [vaultChanges, setVaultChanges] = useState(0)
  /** Counts changes to Voice, so its open page reads it again. */
  const [voiceChanges, setVoiceChanges] = useState(0)
  /**
   * Voice on this daemon: Settings, Voice shows once it is installed, the
   * microphone beside Send once it is also turned on. Null until this
   * connection says.
   */
  const [voice, setVoice] = useState<null | { installed: boolean; on: boolean }>(null)
  const showVoice = useCallback(
    (status: null | VoiceStatus) =>
      setVoice({ installed: voiceInstalled(status), on: voiceOn(status) }),
    []
  )
  const [user, setUser] = useState<CurrentUser | null>(null)
  const [route, setRoute] = useState<ChatRoute | null>(null)
  const [chat, setChat] = useState(emptyChat)
  /** Your messages the daemon has not answered for yet, by id. */
  const sends = useRef(new Set<string>())
  const chatRef = useRef(chat)
  chatRef.current = chat
  // The open chat's reactions; a room or a thread between bots has none.
  const [reactions, setReactions] = useState(emptyReactions)
  const [loading, setLoading] = useState(false)
  // The chat whose history the transcript shows; until then it is still opening.
  const [readId, setReadIdRaw] = useState<null | string>(null)
  const readIdRef = useRef<null | string>(null)
  const setReadId = useCallback((id: null | string) => {
    readIdRef.current = id
    setReadIdRaw(id)
  }, [])
  const [hasEarlier, setHasEarlier] = useState(false)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const session = useRef<MobileSession | null>(null)
  const routeRef = useRef<ChatRoute | null>(null)
  /** Originating chats/rooms behind an opened bot-to-bot thread so Back returns there. */
  const returnStack = useRef<ChatRoute[]>([])
  const [hasThreadReturn, setHasThreadReturn] = useState(false)
  const setReturn = useCallback((next: ChatRoute[]) => {
    returnStack.current = next
    setHasThreadReturn(next.length > 0)
  }, [])
  /** A profile or settings page is over the open chat, so what lands there is unseen. */
  const chatCovered = useRef(false)
  const canSeeChat = () =>
    !chatCovered.current &&
    AppState.currentState === 'active' &&
    session.current?.client.connectionState === 'open' &&
    session.current.client.linkState !== 'down'
  const liveId = useRef<string | null>(null)
  // The home list can be on screen while another client answers a card.
  const pendingCards = useRef(new Map<string, Set<string>>())
  const cleared = useRef(new ClearedWaits())
  // Live events for the open session's current in-flight turn, preserved across same-section reloads.
  const liveTurnEvents = useRef<{ sessionId: string; events: GatewayEvent[] } | null>(null)
  // A reconnect cannot restore an old owner row until canonical lookup succeeds.
  const ownerPending = useRef(false)
  const roomEvents = useRef<RoomEvent[]>([])
  const loadingEvents = useRef<GatewayEvent[] | null>(null)
  const loadingForSection = useRef<string | null>(null)
  const pendingSectionEvents = useRef<{ sectionId: string; events: GatewayEvent[] } | null>(null)
  // Keep completed asks and visuals across superseding reads until history confirms them.
  const pendingToolsBySection = useRef(new Map<string, ChatTool[]>())
  // Live turns and completing asks for any room behind an open peer thread, kept current while away so Back preserves them.
  const roomLiveByRoom = useRef(
    new Map<string, { lastSeq: number; room: Room; state: ChatState }>()
  )
  // Live turn events for any section behind an open peer thread, kept current while away so Back preserves running asks.
  const sectionLiveBySection = useRef(
    new Map<string, { events: GatewayEvent[]; sessionId: string }>()
  )
  // Events captured while an uncached openThread looks up a section from another screen.
  const threadLookupCapture = useRef<{ events: GatewayEvent[] } | null>(null)
  const replayingRoom = useRef(false)
  const threadLoading = useRef(false)
  const openSequence = useRef(0)
  // Navigation starts before canonical lookup; history sync and thread lookups have their own sequences.
  const navigation = useRef(0)
  const threadLookupSequence = useRef(0)
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** The lists change events made stale since the last read of them. */
  const staleLists = useRef(new Set<ListPart>())
  /** Each list's latest read, by refresh count. */
  const listRead = useRef(new Map<ListPart, number>())
  /**
   * Changes shown before the daemon answered, by `bot:<name>` or `room:<id>`.
   * Lists read before the change settled keep showing them; `settled` is the
   * refresh count when the daemon took it, so only a later list replaces them.
   */
  const shown = useRef(new Map<string, { patch: object; settled?: number; token: object }>())
  const mounted = useRef(true)
  // What this phone shares with bots (phone.ts): offered on every connection.
  const [phoneShares, setPhoneShares] = useState<PhoneShares>({ calendar: false, location: false })
  const phoneSharesRef = useRef(phoneShares)
  phoneSharesRef.current = phoneShares
  const phoneLoaded = useRef<Promise<PhoneShares> | null>(null)
  /**
   * Files uploaded here for a message that was not sent, by session: their
   * ids, or `all` on a daemon from before `attachments.remove`.
   */
  const unsent = useRef(new Map<string, Set<string> | 'all'>())
  /** The live session whose running turn was half in the history when it loaded. */
  const straddling = useRef<string | null>(null)
  /** An older daemon's sections to pick a bot's chat from, while asked. */
  const [choosing, setChoosing] = useState<{
    bot: Bot
    choices: Section[]
    current: () => boolean
  } | null>(null)
  /** Each bot's chat on an older daemon, so the user is asked once while the app runs. */
  const picked = useRef(new Map<string, string>())
  /**
   * Each bot's chat as the daemon last named it on this connection. A tap
   * opens it at once and asks the daemon again, which may name another.
   */
  const named = useRef(new Map<string, Section>())
  /** Each chat's rows as last read on this daemon, so it shows at once (chat-cache.ts). */
  const held = useRef(new Map<string, HeldRows>())
  /** The daemon `held` came from; another one at the same address never sees it. */
  const heldFor = useRef<string | null>(null)
  /** Held rows of the daemon now connected, once `hexbot.info` named it. */
  const heldRows = (id: string) => {
    const daemon = infoRef.current?.install_id
    return daemon && daemon === heldFor.current ? held.current.get(id) : undefined
  }
  const keepRows = (id: string, rows: HeldRows) => {
    const daemon = infoRef.current?.install_id
    if (!daemon || daemon !== heldFor.current) return
    keep(held.current, id, rows)
    onDisk.current.delete(id)
    const saved = disk.current?.daemon
    const kept = held.current.get(id)
    if (saved && kept) void saveChat(saved, daemon, id, kept, named.current)
  }
  /** Held rows, else the ones on disk, read into memory once. */
  const heldOrDisk = async (id: string): Promise<HeldRows | undefined> => {
    const inMemory = heldRows(id)
    const saved = disk.current?.daemon
    if (inMemory || !saved || !onDisk.current.has(id)) return inMemory
    const install = heldFor.current
    const rows = await loadChat(saved, id)
    onDisk.current.delete(id)
    // Another daemon since, or a read that holds newer rows.
    if (!rows || heldFor.current !== install || disk.current?.daemon !== saved) return heldRows(id)
    if (!heldRows(id)) keep(held.current, id, rows)
    return heldRows(id)
  }
  /**
   * Where the rows before the open chat's earliest end, on a daemon with
   * `history_pages`; null when it shows the whole history.
   */
  const screenBefore = useRef<string | null>(null)
  /** What each bot looked like when its chat was last read ahead. */
  const prefetched = useRef(new Map<string, string>())
  const prefetchRef = useRef<(bots: Bot[]) => void>(() => {})
  /** Chats that changed on screen since their rows were held: never drawn from them. */
  const changed = useRef(new Set<string>())
  const leftRef = useRef<(id: string) => void>(() => {})
  const cancelNavigation = useCallback((keepCapture?: { events: GatewayEvent[] }) => {
    const left = routeRef.current
    if (left?.kind === 'section') leftRef.current(left.section.id)
    navigation.current++
    openSequence.current++
    loadingEvents.current = null
    loadingForSection.current = null
    pendingSectionEvents.current = null
    if (!keepCapture || threadLookupCapture.current !== keepCapture)
      threadLookupCapture.current = null
    threadLoading.current = false
    setChoosing(null)
    setLoading(false)
  }, [])
  const rpc: Rpc = useCallback(async (method, params = {}, timeoutMs, options) => {
    const current = session.current
    if (!current || current.client.connectionState !== 'open')
      throw new Error('Connect to a daemon first.')
    let value: unknown
    try {
      value = await (options
        ? current.client.request(method, params, timeoutMs, undefined, options)
        : timeoutMs === undefined
          ? current.client.request(method, params)
          : current.client.request(method, params, timeoutMs))
    } catch (error) {
      if (
        (method === 'attachments.clear' ||
          method.startsWith('hexbot.jobs.') ||
          method.startsWith('hexbot.vault.')) &&
        /unknown method|method not found|unsupported method|not implemented/i.test(errorText(error))
      )
        throw new Error('This daemon is older than this app. Update it on that computer.')
      throw error
    }
    if (session.current !== current)
      throw new Error('The selected daemon changed. Retry on this daemon.')
    return value as never
  }, [])
  /**
   * Whether the daemon is still the one selected now. Taken when a question
   * opens and checked on its answer, so a switch to another daemon meanwhile
   * sends nothing there.
   */
  const sameSession = useCallback(() => {
    const at = session.current
    return () => session.current === at
  }, [])
  // Offers what this phone shares on the connection up now; a daemon from
  // before phones refuses, and the phone simply shares nothing there.
  const offerSharesRef = useRef(async () => {})
  offerSharesRef.current = async () => {
    const current = session.current
    const loading = phoneLoaded.current
    if (!loading) return
    const shares = await loading
    if (current !== session.current || loading !== phoneLoaded.current) return
    phoneSharesRef.current = shares
    setPhoneShares(shares)
    await offerPhone(rpc, shares).catch(() => undefined)
  }
  const setPhoneShare = useCallback(
    async (what: keyof PhoneShares, on: boolean) => {
      // From what was saved, even before it reached the screen, and after
      // any change still being made, so two quick ones both count.
      const connection = session.current
      const pairing = connection?.daemon.deviceId
      if (!pairing || !connection) throw new Error('Connect this phone first.')
      const before = phoneLoaded.current ?? loadShares(pairing)
      const change = before.then(saved => setShare(what, on, saved, pairing))
      phoneLoaded.current = change.catch(() => before)
      const next = await change
      if (connection !== session.current) return
      phoneSharesRef.current = next
      setPhoneShares(next)
      if (session.current?.client.connectionState === 'open')
        await offerPhone(rpc, next).catch(() => undefined)
    },
    [rpc]
  )
  // Forgotten when the lists reload or the daemon changes, so new keys and models show.
  const [models] = useState(() => modelLists(provider => providerModels(rpc, provider)))
  // Each clear hands out a new reader, so a model line already on screen loads again.
  const [listModels, setListModels] = useState(() => models.get)
  const clearModels = useCallback(() => {
    models.clear()
    setListModels(() => models.get)
  }, [models])
  // Messages sent from here name their files. Leaving takes back only the
  // ones uploaded here, so another app's draft in the same chat keeps its
  // files; it is best effort.
  const releaseStaged = useCallback((except?: string) => {
    const current = session.current
    for (const [sessionId, uploads] of unsent.current) {
      if (sessionId === except) continue
      unsent.current.delete(sessionId)
      if (current?.client.connectionState !== 'open') continue
      if (uploads === 'all') {
        void current.client.request('attachments.clear', { session_id: sessionId }).catch(() => {})
        continue
      }
      for (const id of uploads)
        void current.client
          .request('attachments.remove', { session_id: sessionId, id })
          .catch(() => {})
    }
  }, [])
  const leave = useCallback(() => {
    releaseStaged()
    cancelNavigation()
    roomLiveByRoom.current.clear()
    sectionLiveBySection.current.clear()
    setReturn([])
    routeRef.current = null
    liveId.current = null
    liveTurnEvents.current = null
    ownerPending.current = false
    setRoute(null)
    setHasEarlier(false)
  }, [releaseStaged, cancelNavigation, setReturn])
  /** The lists change events made stale, read together a moment after the first. */
  const readStaleLists = useCallback(() => {
    if (!staleLists.current.size || refreshTimer.current) return
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null
      const parts = new Set(staleLists.current)
      staleLists.current.clear()
      void refreshRef.current(false, parts).catch(e => setError(errorText(e)))
    }, 200)
  }, [])
  /**
   * Reads the daemon's lists: all of them on a connect, else only `parts`,
   * the ones a change event made stale (list-refresh.ts). A narrower read
   * started after a wider one still lands; only a read of the same list that
   * started later makes an earlier one's answer stale.
   */
  const refresh = useCallback(
    async (reconnecting = false, parts?: ReadonlySet<ListPart>) => {
      const current = session.current
      // Before the daemon's information arrives a full read is under way; a
      // narrower one now would only get in its way, so it waits for that read.
      if (parts && !infoRef.current) {
        for (const part of parts) staleLists.current.add(part)
        return
      }
      const want = (part: ListPart | 'info') =>
        part === 'info' ? !parts : !parts || parts.has(part)
      if (want('bots') || want('settings')) clearModels()
      if (want('bots')) cleared.current = new ClearedWaits()
      const sequence = ++refreshSequence.current
      if (!parts) infoRead.current = sequence
      const asked = (parts ?? new Set(ALL_LISTS)) as ReadonlySet<ListPart>
      for (const part of asked) listRead.current.set(part, sequence)
      const before = routeRef.current
      const [b, r, s, i, config, me] = await Promise.all([
        want('bots') ? rpc<{ bots: Bot[] }>('hexbot.bots.list') : null,
        want('rooms') ? rpc<{ rooms: Room[] }>('hexbot.rooms.list', ROOMS_QUERY) : null,
        want('sections')
          ? listSections(rpc, SECTIONS_QUERY).then(sections => ({ sections }))
          : null,
        want('info') ? rpc<DaemonInfo>('hexbot.info') : infoRef.current,
        want('settings') ? rpc<Settings>('hexbot.settings.get') : null,
        want('me') ? rpc<CurrentUser>('hexbot.users.me') : null
      ])
      // Only a later read of the same list makes this one stale.
      const latest = (part: ListPart) => listRead.current.get(part) === sequence
      if (!mounted.current || session.current !== current || !i) return
      if (![...asked].some(latest)) return
      const previousInfo = infoRef.current
      if (
        previousInfo &&
        (previousInfo.one_chat !== i.one_chat || previousInfo.install_id !== i.install_id)
      ) {
        cancelNavigation()
        picked.current.clear()
        named.current.clear()
        held.current.clear()
        prefetched.current.clear()
      }
      infoRef.current = i
      // A reconnect may reach another daemon at the same address, which reuses no rows.
      if (heldFor.current !== (i.install_id ?? null)) {
        held.current.clear()
        prefetched.current.clear()
        changed.current.clear()
        onDisk.current = new Set()
        heldFor.current = i.install_id ?? null
        // What the disk kept for this daemon: its chats open at once, and read only what is new.
        const saved = disk.current
        const kept = await saved?.index
        if (!mounted.current || session.current !== current) return
        if (saved && kept && kept.install !== i.install_id) void forgetChats(saved.daemon)
        else if (saved && kept && heldFor.current === kept.install) {
          onDisk.current = new Set(kept.chats)
          for (const [bot, chat] of kept.named) if (!named.current.has(bot)) named.current.set(bot, chat)
        }
      }
      const fresh = {
        bots: b && latest('bots') ? b.bots : null,
        rooms: r && latest('rooms') ? r.rooms : null
      }
      // A change shown early gives way only to a list of its kind read after it settled.
      for (const [key, change] of shown.current)
        if (
          change.settled !== undefined &&
          sequence > change.settled &&
          (key.startsWith('bot:') ? fresh.bots : fresh.rooms)
        )
          shown.current.delete(key)
      const overlay = <T extends object>(key: string, row: T): T => {
        const change = shown.current.get(key)
        return change ? { ...row, ...change.patch } : row
      }
      if (fresh.bots) {
        const next = fresh.bots.map(bot => overlay(`bot:${bot.name}`, cleared.current.apply(bot)))
        botsRef.current = next
        setBots(next)
        prefetchRef.current(next)
      }
      if (fresh.rooms) {
        const next = fresh.rooms.map(room => overlay(`room:${room.id}`, room))
        roomsRef.current = next
        setRooms(next)
      }
      if (s && latest('sections')) {
        sectionsRef.current = s.sections
        setSections(s.sections)
      }
      if (want('info')) setInfo(i)
      // Changes that came while the daemon's information was on its way: their
      // lists may be newer than the ones just read.
      if (!parts) readStaleLists()
      if (config && latest('settings')) setSettings(config)
      if (me && latest('me')) setUser(me)
      // The open conversation follows renames and edits, and closes once it is gone.
      // A route that moved to another conversation while the lists loaded may
      // be newer than them; the same one, copied by another read, rebinds again.
      const now = routeRef.current
      if (!before || !now || routeId(now) !== routeId(before)) return i
      // Reconnect resolves owner chats before restoring history, even if the
      // old row survived migration. It may also have disappeared from this list.
      if (reconnecting && now.kind === 'section' && ownerChat(now.section)) return i
      const next = rebind(now, {
        bots: botsRef.current,
        rooms: roomsRef.current,
        sections: sectionsRef.current
      })
      if (!next) {
        leave()
        return i
      }
      routeRef.current = next
      setRoute(next)
      return i
    },
    [rpc, clearModels, leave, cancelNavigation, readStaleLists]
  )
  /**
   * Shows a change to a bot or a room at once, such as a pin or a new name,
   * then asks the daemon. A refusal puts the old values back; the daemon's
   * change event brings the lists in line either way.
   */
  const change = useCallback(
    async <T>(
      target: { kind: 'bot'; name: string } | { kind: 'room'; id: string },
      patch: Partial<Bot> & Partial<Room>,
      work: () => Promise<T>
    ): Promise<T> => {
      const key = target.kind === 'bot' ? `bot:${target.name}` : `room:${target.id}`
      const token = {}
      const keys = Object.keys(patch) as (keyof typeof patch)[]
      let before: Record<string, unknown> | null = null
      const apply = <R extends object>(row: R, values: object) => ({ ...row, ...values })
      if (target.kind === 'bot') {
        const bot = botsRef.current.find(item => item.name === target.name)
        if (bot) before = Object.fromEntries(keys.map(k => [k, bot[k as keyof Bot]]))
        setBots(list => list.map(item => (item.name === target.name ? apply(item, patch) : item)))
      } else {
        const room = roomsRef.current.find(item => item.id === target.id)
        if (room) before = Object.fromEntries(keys.map(k => [k, room[k as keyof Room]]))
        setRooms(list => list.map(item => (item.id === target.id ? apply(item, patch) : item)))
      }
      shown.current.set(key, { patch: { ...shown.current.get(key)?.patch, ...patch }, token })
      try {
        const result = await work()
        const current = shown.current.get(key)
        if (current?.token === token) current.settled = refreshSequence.current
        return result
      } catch (error) {
        if (shown.current.get(key)?.token === token) {
          shown.current.delete(key)
          if (before) {
            const values = before
            if (target.kind === 'bot')
              setBots(list =>
                list.map(item => (item.name === target.name ? apply(item, values) : item))
              )
            else
              setRooms(list =>
                list.map(item => (item.id === target.id ? apply(item, values) : item))
              )
          }
        }
        throw error
      }
    },
    []
  )
  // A read lists all pending IDs but replays only one approval. Events during the read win.
  const restorePending = useCallback((sessionId: string, ids: string[], events: GatewayEvent[]) => {
    const pending = new Set(ids)
    for (const event of events) {
      if (event.session_id !== sessionId) continue
      const id = (event.payload as { request_id?: string } | undefined)?.request_id
      if (!id) continue
      if (startsCard(event.type)) pending.add(id)
      else if (endsCard(event.type)) pending.delete(id)
    }
    if (pending.size) {
      cleared.current.resume(sessionId)
      pendingCards.current.set(sessionId, pending)
    } else pendingCards.current.delete(sessionId)
  }, [])
  const observedFinish = useRef<Section['done_at']>(null)
  const readOnResume = useRef(false)
  /** A phone can wake before the socket resumes. Recheck visibility then,
   * using only the latest message actually shown in the open chat or room. */
  const readOpenChat = useCallback(() => {
    const target = routeRef.current
    readOnResume.current = session.current?.client.linkState === 'down'
    if (!target || !canSeeChat()) return
    if (target.kind === 'room') {
      const id = target.room.id
      const seq = roomEvents.current.at(-1)?.seq
      if (!seq) return
      void rpc('hexbot.rooms.mark_read', { id, seq }).catch(() => {})
      setRooms(list => {
        const room = list.find(r => r.id === id)
        if (!room?.unread_count || (room.unread_seq ?? 0) > seq) return list
        return list.map(r => r === room ? { ...r, unread_count: 0 } : r)
      })
      return
    }
    if (target.section.id !== readIdRef.current) return
    // A reconnect can replay this request after a different reply has arrived.
    const done_at = observedFinish.current
    if (done_at !== null)
      void rpc('hexbot.sections.mark_read', { id: target.section.id, done_at: done_at ?? null }).catch(() => {})
  }, [rpc])
  const syncRoom = useCallback(
    async (id: string) => {
      const sequence = ++openSequence.current
      loadingEvents.current = []
      const stale = () =>
        sequence !== openSequence.current ||
        routeRef.current?.kind !== 'room' ||
        routeRef.current.room.id !== id
      try {
        const [latest, { room }] = await Promise.all([
          rpc<{ events: RoomEvent[] }>('hexbot.rooms.log', {
            id,
            before_seq: Number.MAX_SAFE_INTEGER,
            limit: ROOM_PAGE
          }),
          rpc<{ room: Room }>('hexbot.rooms.get', { id })
        ])
        if (stale()) return
        const events = latest.events
        // Older daemons ignore before_seq and answer from the start; read the rest.
        if (events.length === ROOM_PAGE && events[0]?.seq === 1)
          for (;;) {
            const page = await rpc<{ events: RoomEvent[] }>('hexbot.rooms.log', {
              id,
              after_seq: events.at(-1)!.seq,
              limit: 1000
            })
            if (stale()) return
            events.push(...page.events)
            if (page.events.length < 1000) break
          }
        if (stale()) return
        roomEvents.current = events
        setHasEarlier((events[0]?.seq ?? 1) > 1)
        const buffered = loadingEvents.current ?? []
        loadingEvents.current = null
        for (const turn of room.turns ?? []) {
          if (turn.live_session_id && turn.pending_requests)
            restorePending(turn.live_session_id, turn.pending_requests, buffered)
        }
        const base = restoreRoom(room, events)
        const cached = roomLiveByRoom.current.get(id)
        roomLiveByRoom.current.delete(id)
        let mergedBase = base
        if (cached) {
          const settledBots = new Set(
            events
              .filter(
                e => e.seq > cached.lastSeq && (e.kind === 'message.bot' || e.kind === 'turn.failed')
              )
              .map(e => e.actor_id)
              .filter((bot): bot is string => Boolean(bot))
          )
          const turns = { ...base.turns }
          for (const [turnId, freshTurn] of Object.entries(turns)) {
            const previous = cached.state.turns[turnId]
            const sameTurn =
              previous?.roomTurnId && freshTurn.roomTurnId
                ? previous.roomTurnId === freshTurn.roomTurnId
                : !previous?.turnId || !freshTurn.turnId || previous.turnId === freshTurn.turnId
            if (previous && sameTurn && !settledBots.has(freshTurn.bot)) {
              const mergedAsked = mergeAsked(previous.asked, freshTurn.asked ?? [], 'prepend')
              const mergedTools = mergeAsked(previous.tools, freshTurn.tools, 'prepend')
              turns[turnId] = {
                ...freshTurn,
                ...previous,
                // Back can restore a turn that started or finished summarising while away.
                context:
                  (previous.context?.seq ?? 0) > (freshTurn.context?.seq ?? 0)
                    ? previous.context
                    : freshTurn.context ?? previous.context,
                ...(freshTurn.turnId && { turnId: freshTurn.turnId }),
                ...(mergedAsked.length && { asked: mergedAsked }),
                ...(mergedTools.length && { tools: mergedTools })
              }
            }
          }
          const completingAsks: Record<string, ChatTool[]> = {}
          const completingAskTurnIds: Record<string, string> = {}
          for (const [bot, asks] of Object.entries(cached.state.completingAsks ?? {})) {
            if (!settledBots.has(bot) && !Object.values(turns).some(t => t.bot === bot)) {
              completingAsks[bot] = asks
              const turnId = cached.state.completingAskTurnIds?.[bot]
              if (turnId) completingAskTurnIds[bot] = turnId
            }
          }
          const latestRoomTurnIds = {
            ...(cached.state.latestRoomTurnIds ?? {}),
            ...(base.latestRoomTurnIds ?? {})
          }
          mergedBase = roomChat({
            ...base,
            turns,
            completingAsks,
            completingAskTurnIds,
            latestRoomTurnIds
          })
        }
        setChat(mergedBase)
        routeRef.current = { kind: 'room', room }
        // Replayed approvals and events received during history loading go through the same reducer.
        replayingRoom.current = true
        try {
          for (const event of buffered) eventRef.current(event)
        } finally {
          replayingRoom.current = false
        }
        const updated = { kind: 'room' as const, room }
        routeRef.current = updated
        setRoute(updated)
        readOpenChat()
      } finally {
        if (sequence === openSequence.current) {
          loadingEvents.current = null
          loadingForSection.current = null
          pendingSectionEvents.current = null
        }
      }
    },
    [rpc, readOpenChat, restorePending]
  )
  type SectionOpenResult = HistoryRead & {
    section: Section
    busy?: boolean
    context?: ChatState['context']
    asks?: import('./types').RoomTurnAsk[]
    pending_clarify?: Record<string, unknown>
    pending_requests?: string[]
  }
  type PreloadedSection = {
    capture: { events: GatewayEvent[] }
    cursor?: string
    result?: SectionOpenResult
  }
  const retryHistory = useRef<(() => void) | null>(null)
  const syncChat = useCallback(
    async (initialFailure: string | null = null, preloaded?: PreloadedSection) => {
      const target = routeRef.current
      if (!target) return
      if (target.kind === 'room') return syncRoom(target.room.id)
      if (ownerPending.current) return
      let failure: string | null = initialFailure
      // Only the latest read of this chat can request a catch-up. A short
      // reconnect can run it early, or resume one deferred while offline.
      const catchUp = (sequence: number, delay: number) => {
        const retry = () => {
          if (retryHistory.current !== retry || session.current?.client.linkState === 'down') return
          retryHistory.current = null
          if (sequence !== openSequence.current) return
          const current = routeRef.current
          void syncChatRef.current(failure).catch(e => {
            if (routeRef.current === current) setError(errorText(e))
          })
        }
        retryHistory.current = retry
        setTimeout(retry, delay)
      }
      const sameLive = liveId.current
      const sameLoading = loadingForSection.current === target.section.id
      const priorBuffered = sameLoading ? (loadingEvents.current ?? []) : []
      const priorPending =
        !sameLive && pendingSectionEvents.current?.sectionId === target.section.id
          ? pendingSectionEvents.current.events
          : []
      const preloadedEvents = preloaded ? [...preloaded.capture.events] : []
      if (preloaded && threadLookupCapture.current === preloaded.capture)
        threadLookupCapture.current = null
      let reloadSeen = preloadedEvents.some(event => {
        const p = (event.payload ?? {}) as Record<string, unknown>
        return (
          event.type === 'hexbot.sections.changed' &&
          p.id === target.section.id &&
          p.reload === true
        )
      })
      const savedSection = sectionLiveBySection.current.get(target.section.id)
      sectionLiveBySection.current.delete(target.section.id)
      let carried: GatewayEvent[] = [
        ...(savedSection ? savedSection.events : []),
        ...(sameLive && liveTurnEvents.current?.sessionId === sameLive
          ? liveTurnEvents.current.events
          : []),
        ...priorPending,
        ...priorBuffered,
        ...preloadedEvents
      ]
      if (sameLive && carried.length)
        liveTurnEvents.current = {
          sessionId: sameLive,
          events: carried.filter(event => event.session_id === sameLive)
        }
      else if (!sameLive && carried.length)
        pendingSectionEvents.current = { sectionId: target.section.id, events: carried }
      for (let attempt = 0; ; attempt++) {
        const sequence = ++openSequence.current
        loadingEvents.current = []
        loadingForSection.current = target.section.id
        // What the daemon had taken when this read began; its rows may lack the rest.
        const taken = new Set(
          chatRef.current.messages.filter(m => !sends.current.has(m.id)).map(m => m.id)
        )
        let retrying = false
        try {
          const kept = heldRows(target.section.id)
          const cursor = attempt === 0 && preloaded?.result ? preloaded.cursor : cursorFor(kept)
          const result =
            attempt === 0 && preloaded?.result
              ? preloaded.result
              : await rpc<SectionOpenResult>('hexbot.sections.open', {
                  id: target.section.id,
                  ...(cursor && { history_cursor: cursor }),
                  ...(infoRef.current?.history_pages && { history_limit: OPEN_ROWS })
                })
          if (
            sequence !== openSequence.current ||
            routeRef.current?.kind !== 'section' ||
            routeRef.current.section.id !== target.section.id
          )
            return
          const restoredLiveId = result.section.live_session_id
          if (!restoredLiveId) throw new Error('Open this conversation again before sending.')
          const rows = afterRead(kept, result, cursor, Date.now())
          screenBefore.current = rows.complete ? null : (rows.before ?? null)
          setHasEarlier(Boolean(screenBefore.current))
          const busy =
            typeof result.busy === 'boolean'
              ? result.busy
              : (await rpc<{ status: string }>('session.status', { session_id: restoredLiveId }))
                  .status === 'working'
          if (sequence !== openSequence.current) return
          const messages = historyMessages(rows.rows, target.section.peer_bot)
          const pendingTools = busy
            ? pendingTurnTools(rows.rows, target.section.peer_bot, result.asks)
            : []
          const snapshotTurnId =
            messages.findLast(m => m.turnId)?.turnId ?? pendingTools.findLast(t => t.turnId)?.turnId
          let snapshot: ChatState = {
            ...emptyChat(),
            busy,
            context: result.context,
            messages,
            ...(pendingTools.length && { tools: pendingTools }),
            ...(snapshotTurnId && { turnId: snapshotTurnId }),
            // A reply already running when the chat opened lands after these rows.
            ...(busy && { turnAt: messages.length }),
            ...(failure && !busy && { error: failure })
          }
          // The snapshot goes first: an answer or Stop that arrived while it loaded is newer.
          if (result.pending_clarify)
            snapshot = reduceChat(snapshot, {
              type: 'clarify.request',
              session_id: restoredLiveId,
              payload: result.pending_clarify
            })
          const sessionEvents = [...carried, ...(loadingEvents.current ?? [])].filter(
            event => event.session_id === restoredLiveId
          )
          const tailAfterComplete = (events: GatewayEvent[]) => {
            for (let i = events.length - 1; i >= 0; i--) {
              if (events[i]?.type === 'message.complete' || events[i]?.type === 'error')
                return events.slice(i + 1)
            }
            return events
          }
          const replay = replayChat(snapshot, sessionEvents)
          if (replay.reread) setReadId(null)
          const replayedTools = [
            ...Object.values(replay.state.completingAsks ?? {}).flat(),
            ...(replay.state.completingVisuals ?? [])
          ]
          if (replayedTools.length) {
            const existing = pendingToolsBySection.current.get(target.section.id) ?? []
            pendingToolsBySection.current.set(
              target.section.id,
              mergeTurnTools(existing, replayedTools)
            )
          }
          failure = replay.state.error
          // A turn finished or a reload landed while the history loaded; read it again so its
          // replies/questions show once, carrying forward live events from any newer in-flight turn.
          if ((replay.reread || reloadSeen) && attempt < 2) {
            reloadSeen = false
            carried = tailAfterComplete(sessionEvents)
            liveTurnEvents.current = carried.length
              ? { sessionId: restoredLiveId, events: carried }
              : null
            pendingSectionEvents.current = carried.length
              ? { sectionId: target.section.id, events: carried }
              : null
            retrying = true
            continue
          }
        straddling.current = replay.state.busy ? restoredLiveId : null
        liveTurnEvents.current = replay.state.busy
          ? { sessionId: restoredLiveId, events: tailAfterComplete(sessionEvents) }
          : null
        let restored = { ...replay.state, error: failure }
        observedFinish.current = result.section.done_at
        // Heartbeat messages that arrived while it loaded carry no session; match the section.
        for (const event of loadingEvents.current ?? []) {
          const p = (event.payload ?? {}) as Record<string, unknown>
          if (
            postedOnItsOwn(event.type) &&
            p.section_id === target.section.id &&
            typeof p.row_id === 'string' &&
            typeof p.text === 'string'
          ) {
            restored = heartbeatMessage(restored, p.row_id, p.text)
            if (typeof p.timestamp === 'number') observedFinish.current = p.timestamp
          }
        }
        // What arrived during the read is on screen but not in its rows.
        const missed = (loadingEvents.current ?? []).some(
          event =>
            event.session_id === restoredLiveId ||
            (postedOnItsOwn(event.type) &&
              (event.payload as Record<string, unknown> | undefined)?.section_id === target.section.id)
        )
        const pending =
          result.pending_requests ??
          [...restored.questions, ...restored.approvals.filter(card => !card.decision)].map(
            card => card.requestId
          )
        const buffered = loadingEvents.current ?? []
        restorePending(
          restoredLiveId,
          pending,
          attempt === 0 && preloaded?.result ? [...preloadedEvents, ...buffered] : buffered
        )
        loadingEvents.current = null
        loadingForSection.current = null
        pendingSectionEvents.current = null
        keepRows(target.section.id, rows)
        if (missed) changed.current.add(target.section.id)
        else changed.current.delete(target.section.id)
        liveId.current = restoredLiveId
        setChat(previous => {
          // A message on its way when the read began may be in no row yet; it stays last.
          const unsent = previous.messages.filter(
            m =>
              m.inputId === m.id &&
              !taken.has(m.id) &&
              !restored.messages.some(row => row.inputId === m.id)
          )
          const sameSection = readIdRef.current === target.section.id || sameLive === restoredLiveId
          const priorTools = sameSection
            ? [
                ...(previous.completingAsks?.[target.section.bot] ?? []),
                ...(previous.completingAsks?.[''] ?? []),
                ...(previous.completingVisuals ?? [])
              ]
            : []
          const sectionPending = pendingToolsBySection.current.get(target.section.id) ?? []
          const remaining = unconfirmedTurnTools(
            mergeTurnTools(priorTools, sectionPending),
            restored.messages
          )
          if (remaining.length) pendingToolsBySection.current.set(target.section.id, remaining)
          else pendingToolsBySection.current.delete(target.section.id)
          const asks = remaining.filter(t => t.name === 'message_bot')
          const messages = sameSection
            ? [
                ...withAnsweredCards(restored.messages, previous.busy ? [] : previous.approvals, previous.messages),
                ...unsent
              ]
            : restored.messages
          // The running reply may answer one of those, which its replay did not have.
          const started = sessionEvents.findLast(event => event.type === 'message.start')
          const answers = (started?.payload as Record<string, unknown> | undefined)?.input_id
          return {
            ...restored,
            messages,
            ...(restored.turnAt !== undefined &&
              unsent.some(m => m.id === answers) && { turnAt: replyPlace(messages, answers) }),
            completingVisuals: remaining.filter(isChatVisual),
            completingAsks: asks.length ? { [target.section.bot]: asks } : {}
          }
        })
        // A daemon from before one chat names no purpose; keep the one the list marked.
        const section =
          'purpose' in result.section
            ? result.section
            : { ...result.section, purpose: target.section.purpose }
        const newRoute: ChatRoute = { ...target, section }
        routeRef.current = newRoute
        setRoute(newRoute)
        if (replay.reread) catchUp(sequence, 250)
        else {
          setReadId(target.section.id)
          readOpenChat()
        }
        return
        } catch (error) {
          if (sequence !== openSequence.current) return
          if (readIdRef.current !== null || !/timeout|timed out|websocket closed/i.test(errorText(error)))
            throw error
          catchUp(sequence, 1000)
          return
        } finally {
          if (!retrying && sequence === openSequence.current) {
            loadingEvents.current = null
            loadingForSection.current = null
            pendingSectionEvents.current = null
          }
        }
    }
  }, [rpc, syncRoom, readOpenChat, setReadId, restorePending])
  const syncChatRef = useRef(syncChat)
  syncChatRef.current = syncChat
  /**
   * Every bot's chat read ahead without starting the bot, two at a time, the
   * primary bot first; after that only a bot that changed. The open chat is
   * left to its own reads and events.
   */
  const prefetch = useCallback(
    (list: Bot[]) => {
      const current = session.current
      const info = infoRef.current
      if (!info?.section_history || !info.one_chat || current?.client.connectionState !== 'open')
        return
      const holds = (bot: Bot) => {
        const chat = named.current.get(bot.name)
        return Boolean(chat && (heldRows(chat.id) || onDisk.current.has(chat.id)))
      }
      const queue = readAhead(list, holds).filter(
        bot => prefetched.current.get(bot.name) !== fingerprint(bot)
      )
      const rank = new Map(prefetchOrder(list).map((bot, index) => [bot.name, index]))
      // Marked now, so a refresh while this runs does not read them twice.
      for (const bot of queue) prefetched.current.set(bot.name, fingerprint(bot))
      const stale = () => !mounted.current || session.current !== current
      const open = (id: string) =>
        routeRef.current?.kind === 'section' && routeRef.current.section.id === id
      const worker = async () => {
        for (let bot = queue.shift(); bot && !stale(); bot = queue.shift()) {
          try {
            const chat =
              named.current.get(bot.name) ??
              ((await botChat(rpc, bot.name, true, picked.current)) as { section: Section }).section
            if (stale()) return
            named.current.set(bot.name, chat)
            if (open(chat.id)) continue
            const kept = await heldOrDisk(chat.id)
            if (stale() || open(chat.id)) continue
            const cursor = cursorFor(kept, true)
            // Read ahead in the background: on mobile data it must never
            // arrive in front of a reply the person is waiting for.
            const read = await rpc<HistoryRead>(
              'hexbot.sections.history',
              {
                id: chat.id,
                ...(cursor && { history_cursor: cursor }),
                ...(info.history_pages && { history_limit: OPEN_ROWS })
              },
              undefined,
              { background: true }
            )
            // An open read, or the chat opening, holds newer rows than these.
            if (stale() || open(chat.id) || heldRows(chat.id) !== kept) continue
            const touched = kept?.touched ?? -(rank.get(bot.name) ?? 0)
            keepRows(chat.id, afterRead(kept, read, cursor, touched))
          } catch {
            // Read again on the next refresh; until then the chat loads when opened.
            prefetched.current.delete(bot.name)
          }
        }
      }
      void Promise.all([worker(), worker()])
    },
    [rpc]
  )
  prefetchRef.current = prefetch
  /** A chat left after it changed on screen reads what it missed, so it shows right next time. */
  leftRef.current = (id: string) => {
    if (!changed.current.has(id)) return
    const current = session.current
    const kept = heldRows(id)
    if (!infoRef.current?.section_history || !kept) {
      held.current.delete(id)
      return
    }
    const cursor = cursorFor(kept, true)
    void rpc<HistoryRead>(
      'hexbot.sections.history',
      {
        id,
        ...(cursor && { history_cursor: cursor }),
        ...(infoRef.current?.history_pages && { history_limit: OPEN_ROWS })
      },
      undefined,
      { background: true }
    )
      .then(read => {
        const open = routeRef.current?.kind === 'section' && routeRef.current.section.id === id
        // An open of it since holds newer rows than these.
        if (session.current !== current || open || heldRows(id) !== kept) return
        keepRows(id, afterRead(kept, read, cursor, kept.touched))
        changed.current.delete(id)
      })
      .catch(() => undefined)
  }
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  /** The conversation on screen, a section or room id; null under a page or on the list. */
  const onScreenId = () => {
    const target = routeRef.current
    if (!target || !canSeeChat()) return null
    if (target.kind === 'section' && target.section.id !== readIdRef.current) return null
    return target.kind === 'section' ? target.section.id : target.room.id
  }
  useEffect(() => {
    setOnScreen(onScreenId(), activeRef.current?.deviceId)
  }, [route, readId, connection, connects])
  /** A page went over the open chat, or came off it; what landed meanwhile is seen now. */
  const setChatCovered = useCallback(
    (covered: boolean) => {
      if (chatCovered.current === covered) return
      chatCovered.current = covered
      setOnScreen(onScreenId(), activeRef.current?.deviceId)
      if (!covered) readOpenChat()
    },
    [readOpenChat]
  )
  // Clear the dot with the last card, before the batched list refresh.
  const finishCard = useCallback((sessionId: string, requestId: string, sectionId?: string) => {
    const pending = pendingCards.current.get(sessionId)
    // A new connection can see an answer without knowing the other requests.
    if (!pending?.delete(requestId) || pending.size) return
    pendingCards.current.delete(sessionId)
    const waits = cleared.current
    waits.add(sessionId, sectionId)
    setBots(list => list.map(waits.apply))
  }, [])
  const onEvent = useCallback(
    (event: GatewayEvent) => {
      if (threadLookupCapture.current && !replayingRoom.current)
        threadLookupCapture.current.events.push(event)
      const target = routeRef.current
      const p = (event.payload ?? {}) as Record<string, unknown>
      // Work for what this phone shares: answered on this connection.
      if (event.type === 'hexbot.computers.request') {
        // The answer goes only to the daemon that asked: never to one chosen
        // while the phone was finding its place.
        const asked = session.current
        const reply: typeof rpc = (method, params, timeoutMs, options) =>
          session.current === asked
            ? rpc(method, params, timeoutMs, options)
            : Promise.reject(new Error('The selected daemon changed.'))
        if (p.kind === 'phone') {
          const current = (): PhoneShares =>
            AppState.currentState === 'active' && session.current === asked
              ? phoneSharesRef.current
              : { calendar: false, location: false }
          void answerPhone(reply, p, current(), current).catch(() => undefined)
        }
        return
      }
      // A message for a conversation not on screen pops up now, while the app is
      // open; not again when a room that loaded meanwhile replays what it held.
      if (!replayingRoom.current && AppState.currentState === 'active' && settled()) {
        const notice = noticeFor(event, {
          bots: botsRef.current,
          rooms: roomsRef.current,
          open: onScreenId()
        })
        noteSeen(event, notice)
        if (notice) void presentNotice(notice, activeRef.current?.deviceId ?? null).catch(() => undefined)
      }
      // A room's count goes up as its messages land past what its list counted.
      if (
        !replayingRoom.current &&
        event.type === 'hexbot.rooms.event' &&
        typeof p.room_id === 'string'
      ) {
        const landed = p.event as RoomEvent | undefined
        const counts =
          landed?.kind === 'message.bot' ||
          (landed?.kind === 'message.user' && landed.actor_kind !== 'human')
        if (landed && counts && p.room_id !== onScreenId())
          setRooms(list =>
            list.map(r =>
              r.id === p.room_id && landed.seq > (r.unread_seq ?? 0)
                ? {
                    ...r,
                    unread_count: (r.unread_count ?? 0) + 1,
                    unread_seq: landed.seq,
                    last_activity_at: Math.max(r.last_activity_at ?? 0, landed.created_at ?? 0)
                  }
                : r
            )
          )
      }
      const sessionId = event.session_id
      if (!replayingRoom.current && sessionId && typeof p.request_id === 'string') {
        if (startsCard(event.type)) {
          cleared.current.resume(sessionId)
          const pending = pendingCards.current.get(sessionId) ?? new Set<string>()
          pending.add(p.request_id)
          pendingCards.current.set(sessionId, pending)
        } else if (endsCard(event.type)) {
          finishCard(sessionId, p.request_id, typeof p.section_id === 'string' ? p.section_id : undefined)
        }
      }
      // A card settled anywhere drops its kept edits, whatever is on screen.
      if (
        (event.type === 'approval.resolved' || event.type === 'approval.expire') &&
        typeof p.request_id === 'string'
      )
        forgetUnsentDraft(p.request_id)
      // A computer came online, went away or changed bots: read them again if shown.
      if (event.type === 'hexbot.connectors.changed' && computersShown.current)
        void readComputers().catch(() => {})
      if (event.type === 'hexbot.computers.changed') {
        if (computersShown.current) void readComputers().catch(() => {})
        return
      }
      // Sent on every bot action there; it changes nothing else.
      if (event.type === 'hexbot.computer.changed') {
        setComputer(current =>
          current ? { ...current, ...(p as Partial<ComputerStatus>) } : current
        )
        return
      }
      // One message's reactions changed; nothing in the lists moves.
      if (event.type === 'hexbot.reactions.changed') {
        if (
          target?.kind === 'section' &&
          p.section_id === target.section.id &&
          typeof p.message_id === 'string' &&
          Array.isArray(p.reactions)
        )
          setReactions(current => applyReactions(current, p as unknown as ReactionsChanged))
        return
      }
      if (event.type === 'hexbot.heartbeat.changed') setHeartbeats(n => n + 1)
      if (event.type === 'hexbot.discord.changed') setDiscordChanges(n => n + 1)
      if (event.type === 'hexbot.wechat.changed') setWeChatChanges(n => n + 1)
      if (event.type === 'hexbot.vault.changed') setVaultChanges(n => n + 1)
      if (event.type === 'hexbot.voice.changed') setVoiceChanges(n => n + 1)
      if (
        event.type === 'hexbot.bots.changed' &&
        target?.kind === 'section' &&
        Array.isArray(p.resolved_sections) &&
        p.resolved_sections.includes(target.section.id)
      ) {
        setChat(c => (c.error ? { ...c, error: null } : c))
      }
      if (event.type.endsWith('.changed')) {
        for (const part of listsFor(event.type)) staleLists.current.add(part)
        readStaleLists()
      }
      // A dream report landed in this chat; read it again.
      if (
        event.type === 'hexbot.sections.changed' &&
        target?.kind === 'section' &&
        target.section.id === p.id &&
        p.reload === true
      ) {
        void syncChatRef.current().catch(e => setError(errorText(e)))
        return
      }
      // Keep live turns for any room behind an open peer thread up to date while away.
      if (!replayingRoom.current && roomLiveByRoom.current.size > 0) {
        const botName = (id: string) => botsRef.current.find(b => b.name === id)?.display_name || id
        for (const [roomId, entry] of roomLiveByRoom.current.entries()) {
          if (target?.kind === 'room' && target.room.id === roomId) continue
          const nextState = reduceRoom(entry.state, event, entry.room, botName)
          const nextSeq =
            event.type === 'hexbot.rooms.event' &&
            p.room_id === roomId &&
            typeof (p.event as RoomEvent | undefined)?.seq === 'number'
              ? Math.max(entry.lastSeq, (p.event as RoomEvent).seq)
              : entry.lastSeq
          if (nextState !== entry.state || nextSeq !== entry.lastSeq) {
            roomLiveByRoom.current.set(roomId, { ...entry, state: nextState, lastSeq: nextSeq })
          }
        }
      }
      // Keep live turn events for any section behind an open peer thread up to date while away.
      if (event.session_id && sectionLiveBySection.current.size > 0) {
        for (const [sectionId, entry] of sectionLiveBySection.current.entries()) {
          if (target?.kind === 'section' && target.section.id === sectionId) continue
          if (event.session_id !== entry.sessionId) continue
          const nextEvents =
            event.type === 'message.start' && bufferedRunEnded(entry.events)
              ? [event]
              : [...entry.events, event]
          sectionLiveBySection.current.set(sectionId, { ...entry, events: nextEvents })
        }
      }
      if (loadingEvents.current) {
        // These replies won't be visible until history arrives. A timeout
        // must not let the next live reply acknowledge them in the meantime.
        if (
          target?.kind === 'section' &&
          ((event.type === 'message.complete' && event.session_id === liveId.current) ||
            (postedOnItsOwn(event.type) && p.section_id === target.section.id))
        ) {
          setReadId(null)
          changed.current.add(target.section.id)
        }
        loadingEvents.current.push(event)
        return
      }
      if (!target) return
      if (target.kind === 'room') {
        if (p.room_id === target.room.id && event.type === 'hexbot.rooms.event') {
          const incoming = p.event as RoomEvent
          if (!incoming || roomEvents.current.some(e => e.seq === incoming.seq)) return
          roomEvents.current.push(incoming)
          roomEvents.current.sort((a, b) => a.seq - b.seq)
          // A log refresh acknowledges its buffered events together.
          if (!replayingRoom.current) readOpenChat()
        }
        setChat(c =>
          reduceRoom(
            c,
            event,
            target.room,
            id => botsRef.current.find(b => b.name === id)?.display_name || id
          )
        )
      } else {
        if (postedOnItsOwn(event.type)) {
          if (
            p.section_id === target.section.id &&
            typeof p.row_id === 'string' &&
            typeof p.text === 'string'
          ) {
            const [id, text] = [p.row_id, p.text]
            changed.current.add(target.section.id)
            setChat(c => heartbeatMessage(c, id, text))
            observedFinish.current = typeof p.timestamp === 'number' ? p.timestamp : undefined
            readOpenChat()
          }
          return
        }
        if (!event.session_id || event.session_id !== liveId.current) return
        changed.current.add(target.section.id)
        if (event.type === 'message.start') {
          if (liveTurnEvents.current?.sessionId === event.session_id) {
            liveTurnEvents.current.events.push(event)
          } else {
            liveTurnEvents.current = { sessionId: event.session_id, events: [event] }
          }
        } else if (event.type === 'message.complete' || event.type === 'error') {
          liveTurnEvents.current = null
        } else if (liveTurnEvents.current?.sessionId === event.session_id) {
          liveTurnEvents.current.events.push(event)
        } else {
          liveTurnEvents.current = { sessionId: event.session_id, events: [event] }
        }
        if (
          event.type === 'message.complete' &&
          (straddling.current === event.session_id || Boolean(target.section.peer_bot))
        ) {
          // Part of this turn was already in the history, or an out-of-band peer question
          // preceded this reply; re-read history so both question and reply stay separated,
          // keeping completed asks and visuals visible until history confirms them.
          straddling.current = null
          // The old rows stay on screen until the new history arrives. A
          // suspension or a failed read in the meantime must keep the push.
          setReadId(null)
          const failed = typeof p.error === 'string' ? p.error : null
          setChat(c => {
            const turnId =
              (typeof p.turn_id === 'string' ? p.turn_id : undefined) ??
              c.turnId ??
              c.tools.find(t => t.turnId)?.turnId
            const freshAfter =
              !turnId && c.startedFresh && c.turnAt !== undefined ? c.turnAt : undefined
            const freshExchange = !turnId && c.startedFresh ? c.freshExchange : undefined
            const failedTurn = isFailedCompletion(p, c.error)
            const finishedTools = settleTurnTools(
              c.tools.filter(t => t.name === 'message_bot' || isChatVisual(t)),
              failedTurn,
              turnId,
              freshAfter,
              freshExchange
            )
            if (finishedTools.length) {
              const sectionPending = pendingToolsBySection.current.get(target.section.id) ?? []
              pendingToolsBySection.current.set(
                target.section.id,
                mergeTurnTools(sectionPending, finishedTools)
              )
            }
            const finishedAsks = finishedTools.filter(t => t.name === 'message_bot')
            const existingAsks = c.completingAsks?.[target.section.bot] ?? []
            const completingAsks = finishedAsks.length
              ? {
                  ...(c.completingAsks ?? {}),
                  [target.section.bot]: mergeTurnTools(existingAsks, finishedAsks)
                }
              : c.completingAsks
            return {
              ...reduceChat(c, event),
              messages: c.messages,
              // History will supply the finished reply. Keep the answered cards
              // mounted until their matching rows can take over.
              approvals: c.approvals.filter(card => card.decision),
              completingVisuals: mergeTurnTools(c.completingVisuals ?? [], finishedTools.filter(isChatVisual)),
              ...(completingAsks && { completingAsks })
            }
          })
          void syncChatRef.current(failed).catch(e => setError(errorText(e)))
          return
        }
        setChat(c => reduceChat(c, event))
        // Read as it lands on screen, so the daemon does not wake this phone about it.
        if (event.type === 'message.complete') {
          observedFinish.current = typeof p.done_at === 'number' ? p.done_at : undefined
          readOpenChat()
        }
      }
    },
    [rpc, readOpenChat, setReadId, finishCard]
  )
  // A bot's own chat keeps reactions, on a daemon that has them. Read once its
  // history shows and after every reconnect; another chat starts with none.
  const reactIn =
    info?.reactions && route?.kind === 'section' && ownerChat(route.section) && readId === route.section.id
      ? route.section.id
      : null
  useEffect(() => setReactions(emptyReactions()), [reactIn])
  useEffect(() => {
    if (!reactIn) return
    let stale = false
    rpc<{ reactions: Reaction[] }>('hexbot.reactions.list', { section_id: reactIn }).then(
      result => {
        if (!stale) setReactions(indexReactions(result.reactions ?? []))
      },
      // Reactions are an extra: a chat that cannot read them shows none.
      () => {}
    )
    return () => {
      stale = true
    }
  }, [reactIn, connects, rpc])
  const reactionsRef = useRef(reactions)
  reactionsRef.current = reactions
  /** Leaves your emoji on a bot's message; the same emoji again takes it back. */
  const react = useCallback(
    async (messageId: string, emoji: string) => {
      if (!reactIn) return
      // Shown where you put it while the daemon catches up.
      const before = reactionsRef.current
      const toggled = toggleReaction(before, messageId, emoji)
      setReactions(toggled.state)
      try {
        const changed = await rpc<ReactionsChanged>('hexbot.reactions.set', {
          section_id: reactIn,
          message_id: messageId,
          emoji: toggled.emoji
        })
        setReactions(current => applyReactions(current, changed))
      } catch {
        // Refused, such as a message the chat no longer shows: that message back as it was.
        setReactions(current => restoreReactions(current, before, messageId))
      }
    },
    [reactIn, rpc]
  )
  const acknowledgedApprovals = useRef(new Set<string>())
  useEffect(() => {
    const visible = new Set<string>()
    for (const pending of chat.approvals) {
      if (pending.decision) continue
      const key = `${active?.id}:${connection}:${pending.sessionId}:${pending.requestId}`
      visible.add(key)
      if (acknowledgedApprovals.current.has(key)) continue
      void rpc('approval.received', {
        session_id: pending.sessionId,
        request_id: pending.requestId
      }).catch(() => acknowledgedApprovals.current.delete(key))
    }
    // Other room sessions can stream while a card waits; acknowledge it once per connection.
    acknowledgedApprovals.current = visible
  }, [chat.approvals, connection, active?.id, rpc])
  const eventRef = useRef(onEvent)
  eventRef.current = onEvent
  const activate = useCallback(
    async (daemon: SavedDaemon, suppliedToken?: string) => {
      cancelNavigation()
      const token = suppliedToken ?? (await loadToken(daemon.id))
      if (!token) throw new Error('This saved connection has no credential. Pair it again.')
      releaseStaged()
      session.current?.stop()
      setError(null)
      setActive(daemon)
      // Each pairing needs its own consent, including after a re-pair.
      phoneSharesRef.current = { calendar: false, location: false }
      setPhoneShares(phoneSharesRef.current)
      const loading = loadShares(daemon.deviceId)
      phoneLoaded.current = loading
      void loading.then(shares => {
        if (phoneLoaded.current === loading) setPhoneShares(shares)
      })
      setComputer(null)
      setComputersState(null)
      setDevices(null)
      setDeviceServices([])
      setComputerNotices([])
      computersRead.drop()
      setComputersListed('loading')
      computersShown.current = false
      setBots([])
      pendingCards.current.clear()
      setRooms([])
      setSections([])
      setInfo(null)
      infoRef.current = null
      infoRead.current = ++refreshSequence.current
      setSettings(null)
      setUser(null)
      setChoosing(null)
      picked.current.clear()
      named.current.clear()
      held.current.clear()
      heldFor.current = null
      onDisk.current = new Set()
      disk.current = { daemon: daemon.id, index: loadIndex(daemon.id) }
      prefetched.current.clear()
      pendingToolsBySection.current.clear()
      roomLiveByRoom.current.clear()
      sectionLiveBySection.current.clear()
      openSequence.current++
      loadingEvents.current = null
      routeRef.current = null
      liveId.current = null
      liveTurnEvents.current = null
      setReturn([])
      setRoute(null)
      setChat(emptyChat())
      setReadId(null)
      const next = new MobileSession(
        daemon,
        token,
        (state, failure) => {
          if (session.current !== next || !mounted.current) return
          // Any other state is its own story: the link matters only while connected.
          if (state !== 'connected') linkChanged('up')
          setConnection(state)
          if (failure) setError(failure.message)
          if (state === 'connected') setError(null)
          if (state === 'revoked') {
            leave()
            void forgetDaemon(daemon.id).then(loadDaemons).then(setSaved)
            void forgetChats(daemon.id)
            setActive(null)
            setRoute(null)
            routeRef.current = null
          }
        },
        async () => {
          if (session.current !== next || !mounted.current) return
          setConnects(count => count + 1)
          settleFrom()
          // Voice may have been installed or removed while away.
          setVoiceChanges(n => n + 1)
          // Grants may have changed while away: the list waits for this connection's read.
          computersRead.drop()
          setComputersListed('loading')
          // A reconnect can reach an upgraded daemon at the same address, and missed
          // sessionless room/section transitions while offline make background caches stale.
          cancelNavigation()
          roomLiveByRoom.current.clear()
          sectionLiveBySection.current.clear()
          pendingCards.current.clear()
          named.current.clear()
          prefetched.current.clear()
          const generation = navigation.current
          const before = routeRef.current
          ownerPending.current = before?.kind === 'section' && ownerChat(before.section)
          const current = () =>
            mounted.current && session.current === next && navigation.current === generation
          const previousInfo = infoRef.current
          infoRef.current = null
          setInfo(null)
          liveId.current = null
          liveTurnEvents.current = null
          setChat(emptyChat())
          setReadId(null)
          setLoading(true)
          try {
            const refreshing = refreshRef.current(true)
            // A narrower read of some lists since leaves this one standing.
            const sequence = infoRead.current
            const refreshed = await refreshing
            if (!current()) return
            if (!refreshed || sequence !== infoRead.current) {
              setError('Daemon information changed. Retry opening the conversation.')
              return
            }
            if (refreshed.one_chat === true || previousInfo?.install_id !== refreshed.install_id)
              picked.current.clear()
            if (before?.kind === 'section' && ownerChat(before.section)) {
              // Old daemons keep their explicit remembered choice. Modern ones
              // must name the canonical owner chat before any history is opened.
              await openSectionRef.current(before.bot)
            } else {
              await syncChatRef.current()
            }
            if (botsRef.current.some(b => b.status === 'stopped')) {
              void rpc('hexbot.providers.check_recovery', {}).catch(() => undefined)
            }
            void offerSharesRef.current()
          } catch (error) {
            if (current()) setError(errorText(error))
            throw error
          } finally {
            if (current()) setLoading(false)
          }
        },
        onEvent,
        link => {
          if (session.current !== next || !mounted.current) return
          linkChanged(link)
          if (link === 'down') setOnScreen(null)
          // Renew media links and phone shares on the new socket. Only
          // retry history if the open chat missed a reply or timed out.
          if (link === 'up') {
            setConnects(count => count + 1)
            retryHistory.current?.()
            if (readOnResume.current) readOpenChat()
            void offerSharesRef.current()
          }
        }
      )
      session.current = next
      clearModels()
      await selectDaemon(daemon.id)
      await next.connect()
    },
    [onEvent, releaseStaged, clearModels, cancelNavigation, leave, setReturn, readOpenChat]
  )
  useEffect(() => {
    mounted.current = true
    void (async () => {
      const list = await loadDaemons()
      setSaved(list)
      const last = await activeDaemonId()
      const daemon = list.find(d => d.id === last)
      if (daemon) await activate(daemon)
    })().catch(e => setError(errorText(e)))
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') {
        // What replays now was told of by the push while the app was away.
        settleFrom()
        const alreadyOpen = session.current?.client.connectionState === 'open'
        void session.current?.connect().catch(e => setError(errorText(e)))
        setOnScreen(onScreenId(), activeRef.current?.deviceId)
        if (alreadyOpen) readOpenChat()
        if (alreadyOpen && botsRef.current.some(b => b.status === 'stopped')) {
          void rpc('hexbot.providers.check_recovery', {}).catch(() => undefined)
        }
      } else {
        setOnScreen(null)
        if (state === 'background') session.current?.suspend()
      }
    })
    const network = addNetworkStateListener(state => {
      if (state.isConnected !== false) session.current?.networkChanged()
    })
    return () => {
      mounted.current = false
      navigation.current++
      openSequence.current++
      loadingEvents.current = null
      subscription.remove()
      network.remove()
      session.current?.stop()
      if (refreshTimer.current) clearTimeout(refreshTimer.current)
    }
  }, [activate, readOpenChat])
  const accept = useCallback(
    async (result: { daemon: SavedDaemon; token: string }) => {
      const daemon = result.daemon
      const saved = (await loadDaemons()).find(
        d => d.origin === daemon.origin && d.deviceId && d.deviceId === daemon.deviceId
      )
      const next = saved ? { ...daemon, id: saved.id } : daemon
      await saveDaemon(next, result.token)
      setSaved(await loadDaemons())
      await activate(next, result.token)
      return next.id
    },
    [activate]
  )
  const pairing = async (address: string, code: string) => {
    setLoading(true)
    setError(null)
    try {
      const parsed = parsePairing(address)
      return await accept(await pair(parsed?.origin ?? normalizeOrigin(address), parsed?.code ?? code))
    } catch (e) {
      setError(errorText(e))
      throw e
    } finally {
      setLoading(false)
    }
  }
  const openSection = async (
    bot: Bot,
    section?: Section,
    keepReturn = false,
    originOverride?: ChatRoute | null,
    preloaded?: PreloadedSection
  ) => {
    // Capture any in-flight or buffered events from the originating section BEFORE
    // cancelNavigation clears loadingEvents / pendingSectionEvents (e.g. tapping into
    // a peer thread while the originating chat is refreshing).
    const departingRoute = originOverride !== undefined ? originOverride : routeRef.current
    const departingSection = departingRoute?.kind === 'section' ? departingRoute.section : null
    const departingSectionId = departingSection?.id ?? null
    const departingLiveId =
      departingSection &&
      routeRef.current?.kind === 'section' &&
      routeRef.current.section.id === departingSection.id
        ? (liveId.current ?? departingSection.live_session_id ?? null)
        : (departingSection?.live_session_id ?? null)
    const departingEvents: GatewayEvent[] = []
    if (departingSectionId) {
      const seenEvents = new Set<GatewayEvent>()
      const addEvents = (list: readonly GatewayEvent[]) => {
        for (const ev of list) {
          if (!seenEvents.has(ev)) {
            seenEvents.add(ev)
            departingEvents.push(ev)
          }
        }
      }
      const currentLive = liveTurnEvents.current
      if (departingLiveId && currentLive && currentLive.sessionId === departingLiveId) {
        addEvents(currentLive.events)
      }
      if (pendingSectionEvents.current?.sectionId === departingSectionId) {
        addEvents(pendingSectionEvents.current.events)
      }
      if (loadingForSection.current === departingSectionId && loadingEvents.current) {
        addEvents(loadingEvents.current)
      }
      if (preloaded?.capture.events.length) {
        addEvents(preloaded.capture.events)
      }
    }
    cancelNavigation(preloaded?.capture)
    const generation = navigation.current
    const current = session.current
    const stale = () =>
      !mounted.current || generation !== navigation.current || session.current !== current
    // Guard each boundary too: an abandoned old-daemon list must not create
    // or unarchive a section, or change its remembered pick, after it returns.
    const lookup: Rpc = async (method, params) => {
      if (stale()) throw new Error('Navigation cancelled.')
      const result = await rpc(method, params)
      if (stale()) throw new Error('Navigation cancelled.')
      return result as never
    }
    setLoading(true)
    setError(null)
    try {
      const oneChat =
        (infoRef.current ?? (await lookup<DaemonInfo>('hexbot.info'))).one_chat === true
      const known = oneChat && !section ? named.current.get(bot.name) : undefined
      const found = known
        ? { section: known }
        : await botChat(lookup, bot.name, oneChat, picked.current, section)
      if (stale()) return
      if (oneChat && !section && 'section' in found) named.current.set(bot.name, found.section)
      if (known)
        void botChat(lookup, bot.name, oneChat, picked.current)
          .then(checked => {
            if (stale() || !('section' in checked) || checked.section.id === known.id) return
            named.current.set(bot.name, checked.section)
            void openSectionRef.current(bot)
          })
          .catch(() => undefined)
      if ('choices' in found) {
        setChoosing({ bot, choices: found.choices, current: () => !stale() })
        return
      }
      const selected = found.section
      const here = originOverride !== undefined ? originOverride : routeRef.current
      if (routeRef.current?.kind !== 'section' || routeRef.current.section.id !== selected.id)
        releaseStaged()
      if (!keepReturn) {
        if (
          selected.peer_bot &&
          here &&
          (here.kind !== 'section' || here.section.id !== selected.id)
        ) {
          if (here.kind === 'room') {
            roomLiveByRoom.current.set(here.room.id, {
              lastSeq: roomEvents.current.at(-1)?.seq ?? 0,
              room: here.room,
              state: chatRef.current
            })
          } else {
            const originSessionId =
              departingLiveId ??
              liveId.current ??
              here.section.live_session_id ??
              departingEvents.find(e => typeof e.session_id === 'string')?.session_id ??
              null
            if (originSessionId) {
              const sessionScoped = departingEvents.filter(e => e.session_id === originSessionId)
              sectionLiveBySection.current.set(here.section.id, {
                events: latestRunEvents(sessionScoped),
                sessionId: originSessionId
              })
            }
          }
          setReturn([...returnStack.current, here])
        } else if (!selected.peer_bot) {
          roomLiveByRoom.current.clear()
          sectionLiveBySection.current.clear()
          setReturn([])
        }
      }
      const target: ChatRoute = { kind: 'section', section: selected, bot }
      routeRef.current = target
      setRoute(target)
      ownerPending.current = false
      liveId.current = null
      liveTurnEvents.current = null
      // What is held shows now; sending waits for the read that makes the chat live.
      // Only rows still on disk wait for a read; held ones show in this same step.
      let kept = changed.current.has(selected.id) ? undefined : heldRows(selected.id)
      if (!kept && !changed.current.has(selected.id) && onDisk.current.has(selected.id)) {
        kept = await heldOrDisk(selected.id)
        // A list read meanwhile may have put a renamed copy of the same chat in its place.
        const here = routeRef.current
        if (stale() || here?.kind !== 'section' || here.section.id !== selected.id) return
      }
      setChat(
        kept
          ? { ...emptyChat(), messages: historyMessages(kept.rows, selected.peer_bot) }
          : emptyChat()
      )
      setReadId(null)
      await syncChat(null, preloaded)
    } catch (e) {
      if (!stale()) setError(errorText(e))
    } finally {
      if (!stale()) setLoading(false)
    }
  }
  const openSectionRef = useRef(openSection)
  openSectionRef.current = openSection
  /** Opens the section picked on an older daemon, or nothing when none is. */
  const choose = (section: Section | null) => {
    const asked = choosing
    if (asked && !asked.current()) return
    cancelNavigation()
    if (asked && section) void openSection(asked.bot, section)
  }
  const openRoom = async (room: Room, keepReturn = false) => {
    cancelNavigation()
    const generation = navigation.current
    const stale = () => !mounted.current || generation !== navigation.current
    if (!keepReturn) {
      roomLiveByRoom.current.clear()
      sectionLiveBySection.current.clear()
      setReturn([])
    }
    const cachedRoom = keepReturn ? roomLiveByRoom.current.get(room.id) : undefined
    setLoading(true)
    setError(null)
    releaseStaged()
    roomEvents.current = []
    setHasEarlier(false)
    routeRef.current = { kind: 'room', room }
    setRoute(routeRef.current)
    setChat(cachedRoom ? cachedRoom.state : emptyChat())
    setReadId(null)
    try {
      await syncRoom(room.id)
    } catch (e) {
      if (!stale()) setError(errorText(e))
    } finally {
      if (!stale()) setLoading(false)
    }
  }
  const openRoomRef = useRef(openRoom)
  openRoomRef.current = openRoom
  /**
   * Opens the private conversation in which `peer` asked `botName`.
   * Guarded by the navigation generation so a delayed lookup never overrides
   * a newer room or chat choice. An explicit `sectionId` is honored directly
   * (including archived history) without falling back to a newer thread or
   * the recipient's own chat.
   */
  const openThread = async (
    botName: string,
    peer: string,
    options?: { allowReverse?: boolean; sectionId?: string }
  ) => {
    // Snapshot navigation generation without advancing it so a failed lookup never cancels
    // the originating view's in-flight load or drops its buffered events/approvals.
    const lookupSeq = ++threadLookupSequence.current
    const generation = navigation.current
    const current = session.current
    const origin = routeRef.current
    const stale = () =>
      !mounted.current ||
      lookupSeq !== threadLookupSequence.current ||
      generation !== navigation.current ||
      session.current !== current
    const lookup: Rpc = async (method, params) => {
      if (stale()) throw new Error('Navigation cancelled.')
      const result = await rpc(method, params)
      if (stale()) throw new Error('Navigation cancelled.')
      return result as never
    }
    const capture = { events: [] as GatewayEvent[] }
    threadLookupCapture.current = capture
    const releaseCapture = () => {
      if (threadLookupCapture.current === capture) threadLookupCapture.current = null
    }
    const openFound = async (section: Section, preloaded?: PreloadedSection) => {
      const owner = botsRef.current.find(b => b.name === section.bot)
      if (!owner) {
        releaseCapture()
        if (!stale()) setError('This conversation is no longer available.')
        return
      }
      threadLoading.current = false
      await openSectionRef.current(owner, section, false, origin, preloaded)
    }
    // Preload any target thread before switching routes so a deleted or missing thread (e.g. 4204)
    // leaves the originating chat/room and its pending approvals untouched.
    const openById = async (id: string) => {
      threadLoading.current = true
      setLoading(true)
      setError(null)
      try {
        const cursor = cursorFor(heldRows(id))
        const opened = await lookup<SectionOpenResult>('hexbot.sections.open', {
          id,
          ...(cursor && { history_cursor: cursor })
        })
        if (stale()) return
        await openFound(opened.section, { capture, cursor, result: opened })
      } catch {
        if (!stale()) setError('This conversation is no longer available.')
      }
    }
    try {
      if (options?.sectionId) {
        await openById(options.sectionId)
        return
      }
      const between = (askedBot: string, asker: string) =>
        sectionsRef.current.find(
          s => s.bot === askedBot && s.peer_bot === asker && !s.archived_at
        )
      const asked = async (askedBot: string, asker: string) => {
        const found = await lookup<{ section: Section | null }>('hexbot.sections.thread', {
          bot: askedBot,
          peer: asker
        })
        return found.section
      }
      let found: Section | null = between(botName, peer) ?? null
      if (!found) {
        found = await asked(botName, peer)
        if (stale()) return
      }
      if (!found && options?.allowReverse) {
        found = between(peer, botName) ?? (await asked(peer, botName))
        if (stale()) return
      }
      if (found) {
        await openById(found.id)
        return
      }
      if (options?.allowReverse) {
        const owner = botsRef.current.find(b => b.name === botName)
        if (owner) {
          threadLoading.current = false
          await openSectionRef.current(owner, undefined, false, origin)
        }
        return
      }
      setError('This conversation is not available yet.')
    } catch (e) {
      if (!stale()) setError(errorText(e))
    } finally {
      releaseCapture()
      if (!stale() && threadLoading.current) {
        threadLoading.current = false
        setLoading(false)
      }
    }
  }
  const back = useCallback(() => {
    const here = routeRef.current
    if (here?.kind === 'section' && here.section.peer_bot && returnStack.current.length > 0) {
      const previous = returnStack.current.at(-1)!
      setReturn(returnStack.current.slice(0, -1))
      if (previous.kind === 'room') {
        const latestRoom = roomsRef.current.find(r => r.id === previous.room.id) ?? previous.room
        void openRoomRef.current(latestRoom, true)
      } else {
        const latestBot = botsRef.current.find(b => b.name === previous.bot.name) ?? previous.bot
        const latestSection =
          sectionsRef.current.find(s => s.id === previous.section.id) ?? previous.section
        void openSectionRef.current(latestBot, latestSection, true)
      }
      return
    }
    leave()
  }, [leave, setReturn])
  /**
   * `attachments` are the ids of the files uploaded for this message; the
   * daemon sends only those. Undefined leaves every staged file attached, for
   * daemons that do not give uploads an id.
   */
  const send = async (
    input: string,
    hasAttachments = false,
    attachments?: string[],
    files?: ChatMessage['attachments'],
    retryId?: string
  ) => {
    const text = attachmentPrompt(input, hasAttachments)
    const target = routeRef.current
    if (!target || !text) throw new Error('Enter a message or attach a file.')
    if (target.kind === 'section' && (target.section.peer_bot || !liveId.current))
      throw new Error('Open your chat before sending.')
    const stillSelected = sameSession()
    const here = () =>
      stillSelected() && routeRef.current && routeId(routeRef.current) === routeId(target)
    const messageId = retryId ?? Crypto.randomUUID()
    // A daemon with transcript identity keys the message, so Recall can name it.
    const inputId =
      target.kind === 'room' || infoRef.current?.transcript_identity ? messageId : undefined
    // The original broadcast or a history read can beat the missing answer.
    const landed = () =>
      target.kind === 'room'
        ? roomEvents.current.some(e => e.kind === 'message.user' && e.payload.input_id === messageId)
        : heldRows(target.section.id)?.rows.some(
            row => (row as { input_id?: string } | null)?.input_id === messageId
          )
    setError(null)
    if (retryId && landed()) {
      setChat(c => ({ ...c, error: null }))
      return
    }
    setChat(c => ({
      ...c,
      busy: true,
      error: null,
      messages:
        target.kind === 'section'
          ? [
              ...c.messages,
              {
                id: messageId,
                role: 'user',
                text,
                inputId,
                createdAt: Date.now(),
                ...(files?.length && { attachments: files })
              }
            ]
          : c.messages
    }))
    sends.current.add(messageId)
    try {
      if (target.kind === 'room') {
        const id = target.room.id
        const { event } = await rpc<{ event: RoomEvent }>('hexbot.rooms.send', {
          id,
          text,
          input_id: inputId
        })
        // A duplicate acknowledgement is not broadcast a second time.
        if (here() && event && !roomEvents.current.some(e => e.seq === event.seq))
          eventRef.current({ type: 'hexbot.rooms.event', payload: { room_id: id, event } })
      } else {
        if (!liveId.current) throw new Error('Open this thread again before sending.')
        const sessionId = liveId.current
        await rpc('prompt.submit', {
          session_id: sessionId,
          text,
          attachments,
          // A retry may be the very reply that is running.
          interrupt: !retryId,
          ...(inputId && { input_id: inputId })
        })
        // The message took the files it names; any others staged here stay tracked.
        const uploads = unsent.current.get(sessionId)
        if (attachments && uploads instanceof Set) {
          for (const id of attachments) uploads.delete(id)
          if (!uploads.size) unsent.current.delete(sessionId)
        } else unsent.current.delete(sessionId)
      }
    } catch (e) {
      if (!here()) throw e
      if (inputId && landed()) return
      const detail = errorText(e)
      const code = (e as { code?: number } | null)?.code
      const reserved = code === 4202 && /already reserved/i.test(detail)
      if (reserved && retryId) {
        await syncChatRef.current().catch(() => {})
        if (!here()) throw e
        if (landed()) return
      }
      const missing = /attachment not found(?:: ([^;\s]+))?/i.exec(detail)
      const error = missing
        ? new MissingAttachment(missing[1])
        : inputId && (retryId || reserved || code === undefined || code === 5200)
          ? new UnconfirmedSend(inputId, reserved ? 'Waiting for the bot to take your message.' : detail)
          : e
      setChat(c => ({
        ...c,
        messages: c.messages.filter(m => m.id !== messageId),
        // A refused follow-up leaves a reply that is still running as it was.
        busy:
          target.kind === 'room' ? Object.keys(c.turns).length > 0 : c.turnAt !== undefined,
        // An unconfirmed send's notice stays with its returned draft.
        error: error instanceof UnconfirmedSend ? null : errorText(error)
      }))
      throw error
    } finally {
      sends.current.delete(messageId)
    }
  }
  /** The page before the open bot chat's earliest message, on a daemon with `history_pages`. */
  const loadEarlierRows = async (
    target: Extract<ChatRoute, { kind: 'section' }>,
    rows = OPEN_ROWS
  ) => {
    const before = screenBefore.current
    if (!before || loadingEarlier) return
    const id = target.section.id
    setLoadingEarlier(true)
    try {
      let page: HistoryRead
      try {
        page = await rpc<HistoryRead>('hexbot.sections.history', {
          id,
          history_before: before,
          history_limit: rows,
          ...(rows === OPEN_ROWS && { history_bytes: SCROLL_HISTORY_BYTES })
        })
      } catch (e) {
        // The chat changed under it, such as a message taken back: read it again.
        if ((e as { code?: number } | null)?.code === 4247) {
          // The page back is gone with it; reading again gives a new one.
          if (screenBefore.current === before) {
            screenBefore.current = null
            setHasEarlier(false)
          }
          void syncChatRef.current().catch(error => setError(errorText(error)))
          return
        }
        throw e
      }
      const here = routeRef.current
      if (here?.kind !== 'section' || here.section.id !== id || screenBefore.current !== before)
        return
      screenBefore.current = page.history_before ?? null
      setHasEarlier(Boolean(page.history_before))
      setChat(c => prependHistory(c, historyMessages(page.messages ?? [], here.section.peer_bot)))
      // Held as well while they start where the held rows do.
      const kept = heldRows(id)
      if (kept?.before === before) keepRows(id, afterEarlier(kept, page))
    } finally {
      setLoadingEarlier(false)
    }
  }
  /** Older messages; a bot's chat reads `rows` of them, more when a search needs them all. */
  const loadEarlier = async (rows?: number) => {
    const target = routeRef.current
    if (target?.kind === 'section') return loadEarlierRows(target, rows)
    const first = roomEvents.current[0]
    if (target?.kind !== 'room' || !first || loadingEarlier) return
    setLoadingEarlier(true)
    try {
      const events: RoomEvent[] = []
      const visible = () => events.some(e => roomMessage(e, target.room))
      // Keep going back past pages that show nothing, such as runs of turn events.
      for (let before = first.seq; before > 1 && !visible();) {
        const page = await rpc<{ events: RoomEvent[] }>('hexbot.rooms.log', {
          id: target.room.id,
          before_seq: before,
          limit: ROOM_PAGE
        })
        if (!page.events.length) break
        events.unshift(...page.events)
        before = page.events[0].seq
      }
      const here = routeRef.current
      if (here?.kind !== 'room' || here.room.id !== target.room.id) return
      if (roomEvents.current[0] !== first) return
      roomEvents.current = [...events, ...roomEvents.current]
      const older = events.flatMap(e => {
        const m = roomMessage(e, here.room)
        return m ? [m] : []
      })
      setChat(c => ({
        ...c,
        messages: [...older.filter(m => !c.messages.some(x => x.id === m.id)), ...c.messages]
      }))
      setHasEarlier((events[0]?.seq ?? 1) > 1)
    } finally {
      setLoadingEarlier(false)
    }
  }
  const stop = async () => {
    const target = routeRef.current
    if (target?.kind === 'room') await rpc('hexbot.rooms.stop', { id: target.room.id })
    else if (liveId.current) await rpc('session.interrupt', { session_id: liveId.current })
  }
  /**
   * Takes back your latest message in a bot's chat: a turn on it stops, and
   * the bot forgets it and everything after it. Answers with its text.
   */
  const recall = async (messageId: string): Promise<string | null> => {
    const sessionId = liveId.current
    const message = chat.messages.find(m => m.id === messageId)
    if (routeRef.current?.kind !== 'section' || !sessionId || !message) return null
    await rpc('session.recall', {
      session_id: sessionId,
      ...(message.inputId ? { input_id: message.inputId } : { row_id: message.id })
    })
    if (liveId.current === sessionId)
      setChat(c => {
        const index = c.messages.findIndex(m => m.id === messageId)
        return index < 0
          ? c
          : { ...c, messages: c.messages.slice(0, index), busy: false, error: null }
      })
    return message.text
  }
  /** Closes the error under a chat, and the bot's Stopped state for it, which would bring it back. */
  const dismissError = async () => {
    const target = routeRef.current
    setChat(c => ({ ...c, error: null }))
    setError(null)
    if (target?.kind !== 'section') return
    const owner = botsRef.current.find(b => b.name === target.section.bot)
    if (owner && stoppedIn(owner, target.section))
      await rpc('hexbot.bots.clear_status', { name: owner.name })
  }
  /** `answer` answers a sign-in, plugin or draft card: what was typed goes to the daemon, never the chat. */
  const approval = async (
    requestId: string,
    choice: string,
    answer?:
      | EmailDraftAnswer
      | PluginAnswer
      | { passphrase: string; secret: string }
      | { username: string; password: string }
  ) => {
    const pending = chat.approvals.find(a => a.requestId === requestId)
    if (!pending || pending.decision) return
    await rpc('approval.respond', {
      session_id: pending.sessionId,
      request_id: requestId,
      choice,
      ...answer
    }).catch((e: unknown) => {
      // A draft card's send or save the app gave up on may still have gone.
      if (!answer || !('mail_action' in answer) || pending.form?.kind !== 'email_draft') throw e
      const { service_name } = draftSender(pending.form, answer.mail_account)
      throw new Error(draftAnswerError(errorText(e), answer.mail_action, service_name))
    })
    // The card stays with its answer, as the daemon's approval.resolved says too.
    finishCard(pending.sessionId, requestId)
    const answered = (a: PendingApproval) =>
      a.requestId === requestId ? answeredApproval(a, { choice, ...answer }) : a
    setChat(c => {
      if (!c.turns[pending.sessionId]) return { ...c, approvals: c.approvals.map(answered) }
      const turn = c.turns[pending.sessionId]
      return roomChat({
        ...c,
        turns: {
          ...c.turns,
          [pending.sessionId]: { ...turn, approvals: turn.approvals.map(answered) }
        }
      })
    })
  }
  const answer = async (requestId: string, questionId: string, answer: string) => {
    const pending = chat.questions.find(q => q.requestId === requestId)
    if (!pending) return
    const result = await rpc('clarify.respond', {
      session_id: pending.sessionId,
      request_id: requestId,
      question_id: questionId,
      answer
    })
    if (
      result?.status === 'answered' ||
      (result?.status !== 'waiting' && pending.questions.length === 1)
    )
      finishCard(pending.sessionId, requestId)
    setChat(c => {
      const turn = c.turns[pending.sessionId]
      const questions = (turn ?? c).questions
        .map(q =>
          q.requestId === requestId
            ? { ...q, questions: q.questions.filter(question => question.id !== questionId) }
            : q
        )
        .filter(q => q.questions.length)
      return turn
        ? roomChat({ ...c, turns: { ...c.turns, [pending.sessionId]: { ...turn, questions } } })
        : { ...c, questions }
    })
  }

  // Read for each connection, which counts as a change, and each change to
  // Voice. Another daemon starts
  // unknown, so its microphone never shows on this one's word.
  const activeId = active?.id
  useEffect(() => setVoice(null), [activeId])
  useEffect(() => {
    const current = session.current
    if (!current || !voiceChanges) return
    void rpc<VoiceStatus>('hexbot.voice.status').then(
      status => {
        if (session.current === current) showVoice(status)
      },
      // A daemon from before Voice.
      () => {
        if (session.current === current) showVoice(null)
      }
    )
  }, [rpc, showVoice, voiceChanges])

  return {
    /** What this phone shares with bots, and turning one on or off. */
    phoneShares,
    setPhoneShare,
    saved,
    active,
    activeOrigin: () => session.current?.client.httpOrigin ?? active?.origin,
    connection,
    /** True while a connected session waits for a new socket; calls made then wait with it. */
    reconnecting: connection === 'connected' && linkDown,
    error,
    setError,
    bots,
    rooms,
    sections,
    info,
    settings,
    user,
    route,
    chat,
    loading,
    setChatCovered,
    /** The open chat's history is still on its way. */
    opening: route?.kind === 'section' && readId !== route.section.id,
    hasEarlier,
    loadingEarlier,
    loadEarlier,
    rpc,
    /** A provider's models, fetched once for every screen showing them. */
    models: listModels,
    refresh,
    async deleteBot(name: string) {
      await rpc('hexbot.bots.delete', { name })
      // Update the list under the card now. Starting a fresh read also
      // invalidates any older list that could put the bot back.
      botsRef.current = botsRef.current.filter(bot => bot.name !== name)
      setBots(botsRef.current)
      const open = routeRef.current
      if (open?.kind === 'section' && open.bot.name === name) leave()
      void refresh().catch(e => setError(errorText(e)))
    },
    change,
    syncChat,
    accept,
    setRemote: async (remote: ConnectRoute | null) => {
      const current = session.current
      if (!current || current.daemon.id !== active?.id)
        throw new Error('The selected daemon changed.')
      const next = await saveRemote(current.daemon, remote)
      if (session.current !== current) return
      setSaved(list => list.map(d => (d.id === next.id ? next : d)))
      const origin = current.client.httpOrigin
      if (!remote && origin?.startsWith('https:') && origin !== next.origin) {
        await activate(next)
      } else {
        current.updateRoutes(next)
        setActive(next)
      }
    },
    activate,
    pairing,
    openSection,
    choosing,
    choose,
    openRoom,
    send,
    stop,
    recall,
    /** The open chat's reactions, and `react` when the chat can take one. */
    reactions,
    react: reactIn ? react : undefined,
    dismissError,
    approval,
    answer,
    liveSessionId: () => liveId.current,
    computer,
    connects,
    heartbeats,
    discordChanges,
    wechatChanges,
    vaultChanges,
    voiceChanges,
    /** Voice is installed on this daemon; null until it says. */
    voiceInstalled: voice?.installed ?? null,
    /** Voice is installed and turned on, so the microphone shows; null until it says. */
    voiceOn: voice?.on ?? null,
    /** What a Voice change answered with, so the microphone follows at once. */
    voiceShown: showVoice,
    sameSession,
    /** Every computer bots can use, once something showed it (`machines.rs`). */
    computers,
    devices,
    deviceServices,
    refreshDevicePresence: async () => {
      const current = session.current
      try {
        const answer = await rpc<{ devices: Device[] }>('hexbot.devices.list')
        if (session.current === current)
          setDevices(prior => (prior === devices ? answer.devices : prior))
      } catch {
        // Reconnect will request a fresh list.
      }
    },
    /** What the latest read of the computers said on this connection. */
    computersListed,
    /** Reads the computers again; a daemon from before computers refuses it. */
    loadComputers: () => readComputers(),
    /** Run a `hexbot.computers.*` method, then read the list again. */
    computersCall: async (method?: string, params: Record<string, unknown> = {}) => {
      const current = session.current
      const done = method ? await rpc<{ note?: string }>(method, params) : null
      // What the action left the user to do joins the unread notices, for
      // this daemon only.
      if (done?.note && session.current === current)
        setComputerNotices(notices => addNotice(notices, done.note))
      // How the read went lands in `computersListed`, where an overtaken read
      // can't reach; only the action's own failure is thrown.
      return readComputers().catch(() => null)
    },
    /** Unread notices from computer actions, oldest first. */
    computerNotices,
    /** The user read one. */
    dismissComputerNotice: (notice: string) =>
      setComputerNotices(notices => notices.filter(other => other !== notice)),
    /** Read the computer's status, or run a `hexbot.computer.*` method and keep what it returns. */
    computerCall: async (
      method = 'hexbot.computer.status',
      params: Record<string, unknown> = {}
    ) => {
      const result = await rpc<ComputerStatus>(method, params)
      setComputer(current => ({ ...current, ...result }) as ComputerStatus)
      return result
    },
    appTunnel: async (bot: string, id: string, port: number) => {
      const current = session.current
      const { path } = await rpc<{ path: string }>('hexbot.computer.tunnel', { bot, id, port })
      if (!current || session.current !== current)
        throw new Error('The selected daemon changed. Open the app again.')
      return { origin: current.client.httpOrigin ?? active?.origin, path }
    },
    /** A link, relative to the daemon, to the computer's screen; with `control` it takes touches. */
    computerView: (control: boolean, quality: ComputerQuality = 'auto') =>
      rpc<{ path: string; control: boolean; expires_at: number }>('hexbot.computer.view', {
        control,
        quality
      }),
    /**
     * A file reached the daemon and waits for that session's next message.
     * Without an id, on a daemon that cannot take one file back, leaving
     * clears them all, as before.
     */
    stage: (sessionId: string, id: string | null) => {
      const uploads = unsent.current.get(sessionId)
      unsent.current.set(
        sessionId,
        id === null || uploads === 'all' ? 'all' : (uploads ?? new Set<string>()).add(id)
      )
      // The upload finished after its conversation was left. A chat still
      // open but reconnecting has no live id for a moment; its files stay.
      releaseStaged(liveId.current ?? (routeRef.current ? sessionId : undefined))
    },
    /** A staged file taken out of the composer, already taken back. */
    unstage: (sessionId: string, id: string) => {
      const uploads = unsent.current.get(sessionId)
      if (uploads !== 'all') uploads?.delete(id)
    },
    /** The daemon process this app talks to; a restart drops what was staged. */
    epoch: () => session.current?.client.epoch ?? null,
    openThread,
    back,
    leave,
    hasThreadReturn,
    disconnect: async () => {
      leave()
      session.current?.stop()
      session.current = null
      setActive(null)
      setRoute(null)
      routeRef.current = null
      setConnection('offline')
    },
    remove: async (id: string) => {
      // A forgotten daemon stops pushing to this phone. Only the connected one
      // can be told; revoking this device on another daemon stops it there.
      if (active?.id === id)
        await rpc('hexbot.devices.set_push', { token: null }).catch(() => undefined)
      if (active?.id === id) {
        leave()
        session.current?.stop()
        session.current = null
        setActive(null)
        setRoute(null)
        routeRef.current = null
      }
      await forgetDaemon(id)
      void forgetChats(id)
      setSaved(await loadDaemons())
    },
    retry: () => session.current?.connect()
  }
}
