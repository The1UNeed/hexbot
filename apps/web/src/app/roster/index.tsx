import { useNavigate, useParams } from '@tanstack/react-router'
import { Hexagon, Pin, Plus, Search, Settings, Shuffle, SquarePen } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'

import { Avatar, PersonAvatar } from '../../components/ui/avatar'
import { FaceChoices } from '../../components/ui/avatar-builder'
import { Button } from '../../components/ui/button'
import { Dialog } from '../../components/ui/dialog'
import { Input } from '../../components/ui/input'
import { ContextMenu, Menu, type MenuItem } from '../../components/ui/menu'
import { RoomCluster } from '../../components/ui/room-cluster'
import { ScrollArea } from '../../components/ui/scroll-area'
import { Select } from '../../components/ui/select'
import { StatusDot, StatusTag, UnreadCount } from '../../components/ui/status-dot'
import { Switch } from '../../components/ui/switch'
import { providerModels } from '../../lib/api'
import { approvalModes } from '../../lib/approval-modes'
import {
  avatarPng,
  type AvatarStyle,
  botFace,
  DEFAULT_AVATAR_STYLE,
  randomStyle
} from '../../lib/avatar-builder'
import { toHandle } from '../../lib/bot-handle'
import { getBridge } from '../../lib/bridge'
import { cn } from '../../lib/cn'
import { setShownSection, usePageFocused } from '../../lib/page-visible'
import { previewLine } from '../../lib/preview'
import { reasoningOptions, runningLevel } from '../../lib/reasoning'
import { matchesQuery } from '../../lib/search'
import { toMillis } from '../../lib/time'
import type {
  Bot,
  FoundPlace,
  ModelOption,
  ReasoningEffort,
  Room,
  RoomEvent,
  Section
} from '../../lib/types'
import { useChatSelection } from '../../lib/use-chat-selection'
import { useEverywhere, useSearchesEverywhere } from '../../lib/use-everywhere'
import { useBotList, useBots } from '../../stores/bots'
import { useConnection } from '../../stores/connection'
import { useDrafts } from '../../stores/drafts'
import { useEmotion } from '../../stores/emotions'
import { useMe } from '../../stores/me'
import { roomStatus, roomUnread, roomUnreadCount, useRoomList, useRooms } from '../../stores/rooms'
import { searchActions } from '../../stores/search'
import {
  introduceBot,
  knownChat,
  legacyChat,
  type LiveSections,
  liveSectionsOf,
  markSectionsRead,
  sectionsActions,
  useSections
} from '../../stores/sections'
import { useSettings } from '../../stores/settings'
import { useTranscripts } from '../../stores/transcripts'
import { useUi } from '../../stores/ui'
import { useAppBadge } from '../app-badge'
import { botRowState, chatShown } from '../bot-mood'
import { rememberedTab } from '../bot-settings/tabs'
import { type LiveMood, liveMoodsOf } from '../conversation/steps'
import { UpdatePill } from '../update-pill'

import { DuplicateDialog, useCanDuplicate } from './duplicate-dialog'
import { FoundEverywhereList } from './everywhere'
import { needsPrimary, PrimaryChoice } from './primary-choice'
import { WaitingThreads } from './waiting-threads'

const DAY = 86_400_000

const rowClass =
  'flex w-full items-center gap-3 rounded-panel px-2.5 py-2.5 text-left outline-none transition-colors duration-[var(--hex-motion-fast)] hover:bg-foreground/[0.04] data-[popup-open]:bg-foreground/[0.04]'

const rowFocus = 'ring-1 ring-foreground/40'

// Stable empty array: a fresh [] per render would re-render forever.
const NO_EVENTS: RoomEvent[] = []

export function relativeTime(raw: number | null): string {
  const value = toMillis(raw)

  if (!value) {
    return ''
  }

  const elapsed = Math.max(0, Date.now() - value)

  if (elapsed < 60_000) {
    return 'now'
  }

  if (elapsed < 3_600_000) {
    return `${Math.floor(elapsed / 60_000)}m`
  }

  if (elapsed < DAY) {
    return `${Math.floor(elapsed / 3_600_000)}h`
  }

  if (elapsed < 7 * DAY) {
    return `${Math.floor(elapsed / DAY)}d`
  }

  return new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' }).format(value)
}

/** The primary bot first, then the most recently active. */
export const orderedBots = (bots: Bot[]) =>
  [...bots].sort(
    (a, b) =>
      Number(Boolean(b.primary)) - Number(Boolean(a.primary)) ||
      toMillis(b.last_activity_at) - toMillis(a.last_activity_at)
  )

export function Field({ children, label }: { children: React.ReactNode; label: string }) {
  return (
    <label className="grid gap-1.5">
      <span className="text-[length:var(--text-secondary)] text-muted">{label}</span>
      {children}
    </label>
  )
}

export type RosterItem = { item: Bot | Room; kind: 'bot' | 'room' }

/**
 * Pinned by you; the primary bot starts pinned. Older daemons send no
 * `pinned_at`, and their primary bot stays on top.
 */
export const isPinned = ({ item, kind }: RosterItem) =>
  item.pinned_at != null ||
  (item.pinned_at === undefined && kind === 'bot' && Boolean((item as Bot).primary))

/** What you pinned, in the order you pinned it, then bots and rooms by recent activity. */
export const orderedRosterItems = (bots: Bot[], rooms: Room[]): RosterItem[] =>
  [
    ...bots.map(item => ({ item, kind: 'bot' as const })),
    ...rooms.filter(room => !room.archived_at).map(item => ({ item, kind: 'room' as const }))
  ].sort(
    (a, b) =>
      Number(isPinned(b)) - Number(isPinned(a)) ||
      toMillis(a.item.pinned_at) - toMillis(b.item.pinned_at) ||
      toMillis(b.item.last_activity_at) - toMillis(a.item.last_activity_at)
  )

/** What a right click on a row or a pinned face offers. */
function rowMenu({
  onDuplicate,
  onMarkRead,
  onPin,
  onRename,
  onSettings,
  pinned,
  unread
}: {
  /** Left out for rooms, the primary bot and a daemon that can't copy a bot. */
  onDuplicate?: () => void
  onMarkRead: () => void
  /** Left out for a daemon from before pins, which can't pin. */
  onPin?: () => void
  onRename: () => void
  onSettings: () => void
  pinned: boolean
  unread: boolean
}): MenuItem[] {
  return [
    ...(onPin ? [{ label: pinned ? 'Unpin' : 'Pin', onSelect: onPin }] : []),
    { disabled: !unread, label: 'Mark as read', onSelect: onMarkRead },
    { label: 'Rename…', onSelect: onRename },
    ...(onDuplicate ? [{ label: 'Duplicate…', onSelect: onDuplicate }] : []),
    { label: null, separator: true },
    { label: 'Settings', onSelect: onSettings }
  ]
}

const pinMark = <Pin aria-label="Pinned" className="shrink-0 text-muted" role="img" size={12} />

/** A pinned bot or room: its face, large, and its name, three to a row above the list. */
const tileClass =
  'flex w-1/3 min-w-0 flex-col items-center gap-1.5 rounded-panel pt-2.5 pb-2 outline-none transition-colors duration-[var(--hex-motion-fast)] hover:bg-foreground/[0.04] data-[popup-open]:bg-foreground/[0.04]'

const tileName = 'truncate text-[length:var(--text-secondary)] font-medium'

/** Rename comes back to the roster, which owns the one rename dialog. */
/** `draft` and `error` reopen the dialog on a name the daemon refused. */
type Renaming = { draft?: string; error?: string; id: string; kind: 'bot' | 'room'; name: string }

function RoomRow({
  active,
  focused,
  onOpen,
  onRename,
  onSettings,
  query,
  room,
  tile = false
}: {
  active: boolean
  focused: string | null
  onOpen: (id: string) => void
  onRename: (renaming: Renaming) => void
  onSettings: (id: string) => void
  query: string
  room: Room
  /** Drawn as a pinned face above the list. */
  tile?: boolean
}) {
  const bots = useBots(state => state.byName)
  const events = useRooms(state => state.eventsByRoom[room.id] ?? NO_EVENTS)
  const turns = useRooms(state => state.liveTurnsByRoom[room.id])
  const currentId = useMe(state => state.me?.id)

  if (!matchesQuery(room.name, query)) {
    return null
  }

  const active_ = room.members.filter(member => member.member_kind === 'bot' && !member.left_at)
  const latest = events.at(-1)
  const status = roomStatus(events, turns)
  const unread = roomUnread(room, events, currentId)
  // The room on screen is read as its messages land.
  const unreadCount = active ? 0 : roomUnreadCount(room, events, currentId)
  const dot = status === 'idle' && unread ? 'done' : status
  const pinned = isPinned({ item: room, kind: 'room' })

  const menu = rowMenu({
    onMarkRead: () => latest && void useRooms.getState().markRead(room.id, latest.seq),
    onPin:
      room.pinned_at === undefined
        ? undefined
        : () =>
            void useRooms
              .getState()
              .pin(room.id, !pinned)
              .catch(() => undefined),
    onRename: () => onRename({ id: room.id, kind: 'room', name: room.name }),
    onSettings: () => onSettings(room.id),
    pinned,
    unread
  })

  if (tile) {
    return (
      <ContextMenu items={menu}>
        <button
          className={cn(
            tileClass,
            active && 'bg-background shadow-card',
            focused === `room:${room.id}` && rowFocus
          )}
          data-roster-id={`room:${room.id}`}
          onClick={() => onOpen(room.id)}
          type="button"
        >
          <span className="relative">
            <RoomCluster bots={bots} room={room} size="xl" status={dot} />
            <UnreadCount className="absolute -top-1 -right-1.5" count={unreadCount} />
          </span>
          <span className={cn(tileName, 'max-w-full px-1')}>{room.name}</span>
        </button>
      </ContextMenu>
    )
  }

  return (
    <ContextMenu items={menu}>
      <button
        className={cn(
          rowClass,
          active && 'bg-background shadow-card',
          focused === `room:${room.id}` && rowFocus
        )}
        data-roster-id={`room:${room.id}`}
        onClick={() => onOpen(room.id)}
        type="button"
      >
        <RoomCluster bots={bots} room={room} status={dot} />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="truncate font-semibold">{room.name}</span>
              {pinned ? pinMark : null}
            </span>
            <StatusTag status={status} />
          </span>
          <span className="flex items-center gap-2">
            <span className="block min-w-0 flex-1 truncate text-[length:var(--text-secondary)] text-muted">
              {typeof latest?.payload.text === 'string'
                ? latest.payload.text
                : `${active_.length} bot${active_.length === 1 ? '' : 's'}`}
            </span>
            <UnreadCount count={unreadCount} />
          </span>
        </span>
      </button>
    </ContextMenu>
  )
}

interface BotRowProps {
  active: boolean
  bot: Bot
  /** True while a bot-to-bot thread overlays the chat, so unread replies still show a dot. */
  covered?: boolean
  draft: boolean
  focused: string | null
  live: LiveSections
  /** The live face of each section with a reply streaming. */
  moods: Record<string, LiveMood>
  onDuplicate: (bot: Bot) => void
  onOpen: (bot: string) => void
  onRename: (renaming: Renaming) => void
  onSettings: (bot: string) => void
  query: string
  sections: Section[]
  /** Drawn as a pinned face above the list. */
  tile?: boolean
}

/** A bot and its one chat with you: opening the row opens the chat. */
function BotRow({
  active,
  bot,
  covered = false,
  draft,
  focused,
  live,
  moods,
  onDuplicate,
  onOpen,
  onRename,
  onSettings,
  query,
  sections,
  tile = false
}: BotRowProps) {
  const emotion = useEmotion(bot.name)
  const canDuplicate = useCanDuplicate(bot)

  if (!matchesQuery(`${bot.display_name} ${bot.name}`, query)) {
    return null
  }

  const { available, dot, mood, status, unread, unreadCount } = botRowState(
    bot,
    sections,
    live,
    moods,
    active && !covered,
    emotion
  )

  // The last thing either side said in the chat, as a messaging app lists it.
  const chat = legacyChat(available, bot.name)
  const preview = chat && 'section' in chat ? previewLine(chat.section.preview) : ''
  const label = preview || bot.title || bot.description

  const pinned = isPinned({ item: bot, kind: 'bot' })

  const menu = rowMenu({
    onDuplicate: canDuplicate ? () => onDuplicate(bot) : undefined,
    onMarkRead: () =>
      void markSectionsRead(unread.map(section => section.id)).catch(() => undefined),
    onPin:
      bot.pinned_at === undefined
        ? undefined
        : () =>
            void useBots
              .getState()
              .pin(bot.name, !pinned)
              .catch(() => undefined),
    onRename: () => onRename({ id: bot.name, kind: 'bot', name: bot.display_name }),
    onSettings: () => onSettings(bot.name),
    pinned,
    unread: unread.length > 0
  })

  const primaryMark = (
    <Hexagon aria-label="Primary bot" className="shrink-0 text-muted" role="img" size={12} />
  )

  if (tile) {
    return (
      <ContextMenu items={menu}>
        <button
          className={cn(
            tileClass,
            active && 'bg-background shadow-card',
            focused === `bot:${bot.name}` && rowFocus
          )}
          data-roster-id={`bot:${bot.name}`}
          onClick={() => onOpen(bot.name)}
          type="button"
        >
          <span className="relative">
            <Avatar {...botFace(bot)} mood={mood} name={bot.display_name} size="xl" />
            <StatusDot className="right-0.5 bottom-0.5" status={dot} />
            <UnreadCount className="absolute -top-1 -right-1.5" count={unreadCount} />
          </span>
          <span className="flex max-w-full items-center gap-1 px-1">
            <span className={tileName}>{bot.display_name}</span>
            {bot.primary ? primaryMark : null}
          </span>
        </button>
      </ContextMenu>
    )
  }

  return (
    <ContextMenu items={menu}>
      <button
        className={cn(
          rowClass,
          active && 'bg-background shadow-card',
          focused === `bot:${bot.name}` && rowFocus
        )}
        data-roster-id={`bot:${bot.name}`}
        onClick={() => onOpen(bot.name)}
        type="button"
      >
        <span className="relative shrink-0">
          <Avatar {...botFace(bot)} mood={mood} name={bot.display_name} size="lg" />
          <StatusDot status={dot} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="truncate font-semibold">{bot.display_name}</span>
              {bot.primary ? primaryMark : pinned ? pinMark : null}
            </span>
            {status === 'idle' && draft ? (
              <SquarePen aria-label="Draft" className="shrink-0 text-muted" size={12} />
            ) : (
              <StatusTag status={status} />
            )}
          </span>
          {label || unreadCount ? (
            <span className="flex items-center gap-2">
              <span className="block min-w-0 flex-1 truncate text-[length:var(--text-secondary)] text-muted">
                {label}
              </span>
              <UnreadCount count={unreadCount} />
            </span>
          ) : null}
        </span>
      </button>
    </ContextMenu>
  )
}

/**
 * What the new-bot form starts on: a choice from an earlier open while its
 * provider is still connected, else the default from Settings while its
 * provider is. A provider since removed is no start for a new bot.
 */
export function startingModel(
  value: { model: string; provider: string },
  providers: readonly { id: string }[],
  defaultModel: null | string | undefined
): { model: string; provider: string } {
  const connected = (id: string) => providers.some(item => item.id === id)

  if (value.provider && connected(value.provider)) {
    return { model: value.model, provider: value.provider }
  }

  const [provider = '', ...rest] = (defaultModel ?? '').split('/')

  return connected(provider) ? { model: rest.join('/'), provider } : { model: '', provider: '' }
}

export function RosterColumn() {
  const params = useParams({ strict: false }) as { bot?: string; section?: string }
  const navigate = useNavigate()
  const { asking, cancel: cancelChat, selectChat } = useChatSelection()
  const bots = useBotList()
  const rooms = useRoomList()
  const sectionMap = useSections(state => state.byId)
  const drafts = useDrafts(state => state.byId)
  const connection = useConnection()
  const me = useMe(state => state.me)
  const [query, setQuery] = useState('')
  const [botDialog, setBotDialog] = useState(false)
  const [roomDialog, setRoomDialog] = useState(false)
  const [renaming, setRenaming] = useState<null | Renaming>(null)
  const [duplicating, setDuplicating] = useState<Bot | null>(null)
  const searchesEverywhere = useSearchesEverywhere()
  const everywhere = useEverywhere(query)

  const [newBot, setNewBot] = useState<{
    fast?: boolean
    model: string
    name: string
    pickedModel?: boolean
    provider: string
    reasoning: null | ReasoningEffort
  }>({ model: '', name: '', provider: '', reasoning: null })

  const [newBotError, setNewBotError] = useState<null | string>(null)
  const [creatingBot, setCreatingBot] = useState(false)
  const [showModel, setShowModel] = useState(false)

  const [newStyle, setNewStyle] = useState<AvatarStyle>(DEFAULT_AVATAR_STYLE)
  const [newModels, setNewModels] = useState<ModelOption[]>([])
  const providers = useSettings(state => state.providers)
  const settings = useSettings(state => state.settings)

  const configuredProviders = useMemo(
    () => providers.filter(item => item.configured === true),
    [providers]
  )

  useEffect(() => {
    if (!botDialog) {
      return
    }

    // Another client may have changed the default. Seed only after refreshing,
    // and keep a model the user picked while the requests were in flight.
    let current = true
    const store = useSettings.getState()
    void Promise.all([store.refreshProviders(), store.refresh()])
      .then(() => {
        if (!current) {
          return
        }

        const { providers, settings } = useSettings.getState()
        const connected = providers.filter(item => item.configured)
        setNewBot(value => ({
          ...value,
          ...startingModel(value, connected, settings?.default_model)
        }))
      })
      .catch(error => current && setNewBotError(String(error)))

    return () => {
      current = false
    }
  }, [botDialog])
  useEffect(() => {
    if (!newBot.provider) {
      setNewModels([])

      return
    }

    // A slower answer for a provider no longer chosen is dropped.
    let current = true
    void providerModels(newBot.provider)
      .then(list => {
        if (!current) {
          return
        }

        setNewModels(list)
        setNewBot(value => ({
          ...value,
          model: list.some(item => item.id === value.model) ? value.model : (list[0]?.id ?? '')
        }))
      })
      .catch(() => current && setNewModels([]))

    return () => {
      current = false
    }
  }, [newBot.provider])

  const pickModel = (provider: string, model = '') =>
    setNewBot(value => ({ name: value.name, provider, model, pickedModel: true, reasoning: null }))

  const newModel = newModels.find(item => item.id === newBot.model)

  const defaults =
    settings?.default_model === `${newBot.provider}/${newBot.model}` ? settings : null

  const reasoning = newBot.reasoning ?? defaults?.default_reasoning_effort
  const level = runningLevel(reasoning ?? 'medium', newModel)
  const levels = reasoningOptions(newModel)
  const fast = newBot.fast ?? defaults?.default_fast ?? false
  const [focused, setFocused] = useState<string | null>(null)
  const root = useRef<HTMLDivElement>(null)
  // The chat column shows the clicked bot opening, not the chat it leaves.
  useEffect(() => {
    useUi.getState().setOpeningBot(asking)

    return () => useUi.getState().setOpeningBot(null)
  }, [asking])
  useEffect(() => {
    if (!useBots.getState().loaded) {
      void useBots.getState().refresh()
    }
  }, [])
  useEffect(() => {
    if (!useRooms.getState().order.length) {
      void useRooms.getState().refresh()
    }
  }, [])

  // The store only learns a section once it opens; the bot's own list knows it sooner.
  const activeSectionDoneAt = params.section
    ? (
        sectionMap[params.section] ??
        bots.flatMap(bot => bot.sections_recent).find(section => section.id === params.section)
      )?.done_at
    : null

  // Read only once you look at it: a closed app window, a background tab or a
  // window behind another app has not shown it to you, so the daemon still
  // wakes the phone about it.
  const pageFocused = usePageFocused()
  const openThread = useUi(state => state.thread)
  const peerRoute = useUi(state => state.peerRoute)

  // A chat hidden behind another bot's loading face or an open bot-to-bot thread has not been seen.
  const hidden = Boolean(openThread) || Boolean(asking && asking !== params.bot)

  // Once per finish: a refused read puts the dot back, and asking again would loop.
  const acknowledged = useRef<null | string>(null)
  useEffect(() => {
    const finish = `${params.section}:${activeSectionDoneAt}`

    if (
      params.section &&
      activeSectionDoneAt &&
      pageFocused &&
      !hidden &&
      acknowledged.current !== finish
    ) {
      acknowledged.current = finish
      void markSectionsRead([params.section]).catch(() => undefined)
    }
  }, [activeSectionDoneAt, hidden, pageFocused, params.section])

  // What a notification about the chat or room on screen checks (lib/notify.ts).
  const shownRoom = (params as { room?: string }).room

  const shown = openThread
    ? (openThread.sectionId ?? null)
    : !hidden
      ? shownRoom
        ? `room:${shownRoom}`
        : (params.section ?? null)
      : null

  useEffect(() => {
    setShownSection(shown)

    return () => setShownSection(null)
  }, [shown])
  const streamingSessions = useTranscripts(state => state.bySession)

  const liveSections = useMemo(() => liveSectionsOf(streamingSessions), [streamingSessions])
  const liveMoods = useMemo(() => liveMoodsOf(streamingSessions), [streamingSessions])

  const ordered = useMemo(() => orderedBots(bots), [bots])

  // Every way in starts on a random face none of the other bots has; its name never changes it.
  const openNewBot = () => {
    setNewStyle(randomStyle(ordered.flatMap(bot => [bot.face, bot.kept_face])))
    setNewBot(value => ({
      name: value.name,
      provider: value.pickedModel ? value.provider : '',
      model: value.pickedModel ? value.model : '',
      pickedModel: value.pickedModel,
      reasoning: null
    }))
    setBotDialog(true)
  }

  const roster = useMemo(() => orderedRosterItems(bots, rooms), [bots, rooms])

  const anyMatch = roster.some(entry =>
    matchesQuery(
      entry.kind === 'room'
        ? (entry.item as Room).name
        : `${(entry.item as Bot).display_name} ${(entry.item as Bot).name}`,
      query
    )
  )

  const { found } = everywhere

  const results = found
    ? found.messages.length + found.files.length + found.visuals.length
    : 0

  /** Where the search stands, when the results do not show it. */
  const searchStatus =
    results || everywhere.error
      ? null
      : everywhere.searching
        ? 'Searching…'
        : anyMatch
          ? null
          : searchesEverywhere
            ? `Nothing matches “${query}”.`
            : `No bots or rooms match “${query}”.`

  const open = (bot: string, section: string) => {
    useUi.getState().closeThread()
    void sectionsActions()
      .open(section)
      .catch(() => undefined)
    void navigate({ to: '/b/$bot/s/$section', params: { bot, section } })
  }

  const openRoom = (room: string) => {
    cancelChat()
    useUi.getState().closeThread()
    void navigate({ to: '/r/$room', params: { room } })
  }

  const openFound = ({ bot, id, room_id, section_id }: FoundPlace) => {
    searchActions().jumpTo(String(id), room_id ?? section_id)

    if (room_id) {
      openRoom(room_id)
    } else if (bot && section_id) {
      cancelChat()
      open(bot, section_id)
    }
  }

  const openRoomSettings = (room: string) =>
    void navigate({ to: '/r/$room/settings', params: { room } })

  const openBotSettings = (bot: string) =>
    void navigate({ to: '/b/$bot/settings/$tab', params: { bot, tab: rememberedTab(bot) } })

  /**
   * The bot's one chat, as the daemon names it: this window's list cannot
   * tell one recovery set aside. An older daemon's may be picked by the user.
   * One it named on this connection opens at once; the chat view asks again.
   */
  const openChat = async (bot: string) => {
    useUi.getState().beginThreadLookup()
    const known = knownChat(bot)

    if (known) {
      cancelChat()
      open(bot, known.id)

      return
    }

    const chat = await selectChat(bot)

    if (chat) {
      open(bot, chat.id)
    }
  }

  const keyboard = (event: React.KeyboardEvent) => {
    const target = event.target as HTMLElement

    // Only the search box and rows take roster keys. Buttons keep their own, and
    // menus and dialogs, whose keys reach here through their portals, keep theirs.
    if (
      !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key) ||
      !root.current?.contains(target) ||
      (target.tagName !== 'INPUT' && !target.closest('[data-roster-id]'))
    ) {
      return
    }

    const row = target.closest<HTMLElement>('[data-roster-id]')
    const rows = [...(root.current?.querySelectorAll<HTMLElement>('[data-roster-id]') ?? [])]

    // Enter on a row opens that row, as on any button.
    if (!rows.length || (row && event.key === 'Enter')) {
      return
    }

    event.preventDefault()

    if (event.key === 'Enter') {
      root.current
        ?.querySelector<HTMLElement>(`[data-roster-id="${CSS.escape(focused ?? '')}"]`)
        ?.click()
    } else {
      const from = rows.findIndex(node => node === row || (!row && node.dataset.rosterId === focused))
      const down = event.key === 'ArrowDown'
      const next = from < 0 ? (down ? 0 : rows.length - 1) : from + (down ? 1 : -1)
      const node = rows[(next + rows.length) % rows.length]!
      setFocused(node.dataset.rosterId ?? null)
      node.scrollIntoView?.({ block: 'nearest' })

      if (row) {
        node.focus()
      }
    }
  }

  /** Pinned bots and rooms sit above the list as faces; a search lists everything as rows. */
  const pinnedRoster = query ? [] : roster.filter(isPinned)
  const listRoster = query ? roster : roster.filter(entry => !isPinned(entry))

  const activeRoom = (params as { room?: string }).room

  // The chat you are looking at: on screen, in front, and not behind a thread.
  const lookingAt =
    pageFocused && !openThread && !peerRoute
      ? (asking ?? (params.section ? params.bot : null))
      : null

  useAppBadge({
    bots,
    rooms,
    sections: Object.values(sectionMap),
    shownBot: lookingAt ?? null,
    // The room reads what lands only while no thread or bot's face covers it.
    shownRoom: !openThread && !asking ? (activeRoom ?? null) : null
  })

  const rosterEntry = (entry: RosterItem, tile: boolean) =>
    entry.kind === 'room' ? (
      <RoomRow
        active={activeRoom === (entry.item as Room).id}
        focused={focused}
        key={`room:${(entry.item as Room).id}`}
        onOpen={openRoom}
        onRename={setRenaming}
        onSettings={openRoomSettings}
        query={query}
        room={entry.item as Room}
        tile={tile}
      />
    ) : (
      <BotRow
        active={chatShown((entry.item as Bot).name, asking, params)}
        bot={entry.item as Bot}
        covered={Boolean(openThread || peerRoute)}
        draft={Object.values(sectionMap).some(
          section => section.bot === (entry.item as Bot).name && Boolean(drafts[section.id])
        )}
        focused={focused}
        key={`bot:${(entry.item as Bot).name}`}
        live={liveSections}
        moods={liveMoods}
        onDuplicate={setDuplicating}
        onOpen={name => void openChat(name)}
        onRename={setRenaming}
        onSettings={openBotSettings}
        query={query}
        sections={Object.values(sectionMap).filter(
          section => section.bot === (entry.item as Bot).name
        )}
        tile={tile}
      />
    )

  const label =
    connection.status === 'connected'
      ? connection.daemon?.daemon_name || 'Connected'
      : connection.status === 'reconnecting'
        ? `Reconnecting ${connection.attempt}`
        : connection.status

  const dot =
    connection.status === 'connected'
      ? 'bg-success'
      : ['connecting', 'reconnecting'].includes(connection.status)
        ? 'bg-warning'
        : 'bg-danger'

  const macTitleBar = getBridge()?.platform === 'darwin'

  const footerIcon =
    'grid size-7 shrink-0 place-items-center rounded-full border border-border text-foreground'

  return (
    <div className="flex h-full min-h-0 flex-col" onKeyDown={keyboard} ref={root}>
      <ScrollArea
        bottom={
          <div className="px-2 pb-2">
            <UpdatePill className="hex-glass hex-glass-press mb-1 w-full rounded-full border-transparent hover:bg-[var(--hex-glass-bg)]" />
            <div
              // Not a row: no hover fill, so the glass keeps its density.
              className="hex-glass flex w-full items-center gap-3 rounded-full py-1.5 pr-2.5 pl-1.5"
            >
              <span className="relative">
                <PersonAvatar name={me?.display_name ?? 'You'} />
                <span
                  className={cn('absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full', dot)}
                  title={label}
                />
              </span>
              <span className="min-w-0 flex-1 truncate font-medium">
                {me?.display_name ?? 'You'}
              </span>
              <button
                aria-label="Settings"
                className="hex-focus grid size-7 place-items-center rounded-full text-muted transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
                onClick={() =>
                  void navigate({ to: '/settings/$tab', params: { tab: 'providers' } })
                }
                type="button"
              >
                <Settings size={14} />
              </button>
            </div>
          </div>
        }
        className="flex-1"
        gap={4}
        top={
          <header className={cn('px-3 pb-2', macTitleBar ? 'pt-[42px]' : 'pt-3')}>
            <div className="flex items-center gap-2">
              <label className="hex-glass hex-glass-field relative block min-w-0 flex-1 rounded-full">
                <Search className="absolute top-1/2 left-3 -translate-y-1/2 text-muted" size={14} />
                <Input
                  aria-label={searchesEverywhere ? 'Search everything' : 'Search bots and rooms'}
                  className="h-9 rounded-full border-transparent bg-transparent pl-9 hover:bg-transparent focus-visible:border-transparent focus-visible:bg-transparent"
                  onChange={event => {
                    cancelChat()
                    setQuery(event.target.value.toLowerCase())
                  }}
                  placeholder="Search"
                  value={query}
                />
              </label>
              <Menu
                items={[
                  {
                    label: 'New bot',
                    onSelect: openNewBot
                  },
                  {
                    'data-testid': 'roster-new-room',
                    disabled: !ordered.length,
                    label: 'New room',
                    onSelect: () => setRoomDialog(true)
                  }
                ]}
                trigger={
                  <button
                    aria-label="New"
                    className="hex-glass hex-glass-press grid size-9 shrink-0 place-items-center rounded-full text-foreground/75 hover:text-foreground"
                    type="button"
                  >
                    <Plus size={18} />
                  </button>
                }
              />
            </div>
          </header>
        }
        viewportClassName="hex-no-scrollbar px-2"
      >
        {needsPrimary(ordered) ? (
          <PrimaryChoice
            bots={ordered}
            onCreated={(bot, section, created) => {
              open(bot.name, section.id)

              if (created) {
                void introduceBot(section, bot)
              }
            }}
          />
        ) : null}
        {useBots.getState().loaded && ordered.length === 0 ? (
          <button className={cn(rowClass, 'bg-surface-2/60')} onClick={openNewBot} type="button">
            <span className={cn(footerIcon, 'size-10')}>
              <Plus size={18} />
            </span>
            <span className="font-semibold">Create new</span>
          </button>
        ) : null}
        {query ? null : (
          <WaitingThreads
            bots={ordered}
            onOpen={(bot, section) => {
              cancelChat()
              const peer = ordered.find(item => item.name === bot)?.status_detail?.peer_bot

              if (peer) {
                useUi.getState().openThread({ bot, peer, sectionId: section })
              } else {
                void navigate({ to: '/b/$bot/s/$section', params: { bot, section } })
              }
            }}
          />
        )}
        {pinnedRoster.length ? (
          <div className="flex flex-wrap justify-center pb-1" data-testid="roster-pinned">
            {pinnedRoster.map(entry => rosterEntry(entry, true))}
          </div>
        ) : null}
        {listRoster.map(entry => rosterEntry(entry, false))}
        {query ? (
          <FoundEverywhereList
            everywhere={everywhere}
            focused={focused}
            onOpen={openFound}
            query={query}
            rowClass={rowClass}
            rowFocus={rowFocus}
          />
        ) : null}
        {query ? (
          <p
            className={
              searchStatus
                ? 'px-3 py-6 text-center text-[length:var(--text-secondary)] text-muted'
                : 'sr-only'
            }
            role="status"
          >
            {searchStatus ?? (results ? `${results} found in chats and rooms` : '')}
          </p>
        ) : null}
      </ScrollArea>
      <Dialog
        description="A face and a name. It will ask you the rest in your chat."
        onOpenChange={value => {
          setBotDialog(value)

          if (!value) {
            setShowModel(false)
            setNewBotError(null)
          }
        }}
        open={botDialog}
        title="New bot"
      >
        <form
          className="grid gap-4 p-5"
          onSubmit={event => {
            event.preventDefault()
            const handle = toHandle(newBot.name)

            if (!handle) {
              setNewBotError('Give the bot a name with at least one letter or digit.')

              return
            }

            setNewBotError(null)
            setCreatingBot(true)
            const displayName = newBot.name.trim()
            void avatarPng(newStyle)
              .then(avatar =>
                useBots.getState().create({
                  display_name: displayName,
                  model: newBot.model,
                  name: handle,
                  provider: newBot.provider,
                  ...(newBot.reasoning ? { reasoning_effort: level } : {}),
                  ...(newModel?.fast && newBot.fast !== undefined ? { fast } : {}),
                  ...(avatar ? { avatar } : {}),
                  face: newStyle
                })
              )
              .then(async ({ bot, section }) => {
                setBotDialog(false)
                setNewBot({ model: '', name: '', provider: '', reasoning: null })
                setShowModel(false)
                open(bot.name, section.id)
                await introduceBot(section, bot)
              })
              .catch(error =>
                setNewBotError(error instanceof Error ? error.message : String(error))
              )
              .finally(() => setCreatingBot(false))
          }}
        >
          <NewBotFace
            onChange={setNewStyle}
            onShuffle={() =>
              setNewStyle(
                randomStyle([newStyle, ...ordered.flatMap(bot => [bot.face, bot.kept_face])])
              )
            }
            value={newStyle}
          />
          <Field label="Name">
            <Input
              aria-label="Bot name"
              autoFocus
              onChange={event => setNewBot(value => ({ ...value, name: event.target.value }))}
              placeholder="research"
              required
              value={newBot.name}
            />
          </Field>
          {showModel || !newBot.provider || !newBot.model ? (
            <div className="grid gap-4 @min-[460px]:grid-cols-2">
              <Field label="Provider">
                <Select
                  label="Provider"
                  onValueChange={provider => {
                    // The old provider's models must not be created with the new provider.
                    setNewModels([])
                    pickModel(provider)
                  }}
                  options={configuredProviders.map(item => ({ label: item.label, value: item.id }))}
                  placeholder="Provider"
                  value={newBot.provider || undefined}
                />
              </Field>
              <Field label="Model">
                <Select
                  label="Model"
                  onValueChange={model => pickModel(newBot.provider, model)}
                  options={newModels.map(item => ({ label: item.label, value: item.id }))}
                  placeholder="Model"
                  value={newBot.model || undefined}
                />
              </Field>
              {levels.length > 1 ? (
                <Field label="Reasoning">
                  <Select
                    label="Reasoning"
                    onValueChange={reasoning =>
                      setNewBot(value => ({ ...value, reasoning: reasoning as ReasoningEffort }))
                    }
                    options={levels}
                    value={level}
                  />
                </Field>
              ) : null}
              {newModel?.fast ? (
                <Field label="Fast mode">
                  <div className="flex items-center gap-2">
                    <Switch
                      aria-label="Fast mode"
                      checked={fast}
                      onCheckedChange={fast => setNewBot(value => ({ ...value, fast }))}
                    />
                    <span className="text-secondary text-muted">Costs more per token</span>
                  </div>
                </Field>
              ) : null}
            </div>
          ) : (
            <p className="flex items-center gap-2 text-[length:var(--text-secondary)] text-muted">
              <span className="min-w-0 truncate">
                Runs on{' '}
                {[
                  newModel?.label ?? newBot.model,
                  reasoning && levels.find(item => item.value === level)?.label,
                  newModel?.fast && fast && 'Fast'
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
              <button
                className="shrink-0 underline-offset-2 hover:text-foreground hover:underline"
                onClick={() => setShowModel(true)}
                type="button"
              >
                Change
              </button>
            </p>
          )}
          {newBotError ? (
            <p className="text-[length:var(--text-secondary)] text-danger" role="alert">
              {newBotError}
            </p>
          ) : null}
          <div className="flex justify-end gap-2 pt-1">
            <Button onClick={() => setBotDialog(false)} variant="ghost">
              Cancel
            </Button>
            <Button
              busy={creatingBot}
              disabled={!newBot.provider || !newBot.model || !newBot.name.trim()}
              type="submit"
              variant="primary"
            >
              Create bot
            </Button>
          </div>
        </form>
      </Dialog>
      <NewRoomDialog onClose={() => setRoomDialog(false)} onCreated={openRoom} open={roomDialog} />
      <DuplicateDialog
        bot={duplicating}
        onClose={() => setDuplicating(null)}
        onCreated={(bot, section) => open(bot.name, section.id)}
      />
      <RenameDialog onClose={() => setRenaming(null)} onRefused={setRenaming} renaming={renaming} />
    </div>
  )
}

function NewBotFace({
  onChange,
  onShuffle,
  value
}: {
  onChange: (style: AvatarStyle) => void
  onShuffle: () => void
  value: AvatarStyle
}) {
  const [choosing, setChoosing] = useState(false)

  return (
    <div className="grid justify-items-center gap-3">
      <div className="relative">
        <button
          aria-expanded={choosing}
          aria-label="Change face"
          className="hex-focus flex cursor-pointer rounded-2xl transition-transform duration-[var(--hex-motion-fast)] motion-safe:hover:scale-105"
          onClick={() => setChoosing(open => !open)}
          title="Change face"
          type="button"
        >
          <Avatar
            className="hex-pop-in size-24"
            key={`${value.shape}-${value.color}`}
            name="Preview"
            style={value}
          />
        </button>
        <Button
          aria-label="Shuffle face"
          className="absolute bottom-1 left-full cursor-pointer"
          onClick={onShuffle}
          size="icon"
          title="Shuffle face"
          type="button"
        >
          <Shuffle size={15} />
        </Button>
      </div>
      {choosing ? (
        <FaceChoices className="w-full max-w-[340px]" onChange={onChange} value={value} />
      ) : null}
    </div>
  )
}

function NewRoomDialog({
  onClose,
  onCreated,
  open
}: {
  onClose: () => void
  onCreated: (id: string) => void
  open: boolean
}) {
  const bots = useBotList()
  const role = useMe(state => state.me?.role)
  const settings = useSettings(state => state.settings)
  const [name, setName] = useState('')
  const [query, setQuery] = useState('')
  const [members, setMembers] = useState<string[]>([])
  const [mainBot, setMainBot] = useState('')
  const [approvalMode, setApprovalMode] = useState(settings?.approval_mode ?? 'smart')
  const [turns, setTurns] = useState(String(settings?.room_bot_turns_per_human_turn ?? 8))
  const [budget, setBudget] = useState(String(settings?.room_budget_tokens_per_human_turn ?? ''))
  const [error, setError] = useState<string | null>(null)
  // Settings can arrive after the dialog first renders; each opening starts from them.
  useEffect(() => {
    if (open) {
      setApprovalMode(settings?.approval_mode ?? 'smart')
      setTurns(String(settings?.room_bot_turns_per_human_turn ?? 8))
      setBudget(String(settings?.room_budget_tokens_per_human_turn ?? ''))
    }
  }, [open, settings])

  return (
    <Dialog onOpenChange={value => !value && onClose()} open={open} title="New room">
      <form
        className="grid gap-4 p-5"
        onSubmit={event => {
          event.preventDefault()
          void useRooms
            .getState()
            .create({
              approval_mode: approvalMode,
              limits: {
                bot_turns_per_human_turn: Number(turns),
                budget_tokens_per_human_turn: budget ? Number(budget) : null
              },
              main_bot: mainBot || undefined,
              members,
              name: name.trim()
            })
            .then(room => {
              onClose()
              onCreated(room.id)
            })
            .catch(reason => setError(String(reason)))
        }}
      >
        <Input
          aria-label="Room name"
          onChange={event => setName(event.target.value)}
          placeholder="Room name"
          required
          value={name}
        />
        <Input
          aria-label="Search bots"
          onChange={event => setQuery(event.target.value)}
          placeholder="Search bots"
          value={query}
        />
        {/* The list fades at its edges while it scrolls, without rules above and below. */}
        <ScrollArea className="max-h-44">
          <fieldset>
            <legend className="sr-only">Members</legend>
            {bots
              .filter(bot =>
                `${bot.display_name} ${bot.name}`.toLowerCase().includes(query.toLowerCase())
              )
              .map(bot => (
                <label className="flex items-center gap-3 py-2" key={bot.name}>
                  <input
                    checked={members.includes(bot.name)}
                    onChange={event =>
                      setMembers(items =>
                        event.target.checked
                          ? [...items, bot.name]
                          : items.filter(item => item !== bot.name)
                      )
                    }
                    type="checkbox"
                  />
                  <Avatar {...botFace(bot)} name={bot.display_name} size="sm" />
                  <span>{bot.display_name}</span>
                </label>
              ))}
          </fieldset>
        </ScrollArea>
        <label className="grid gap-1">
          <span>
            Main bot <span className="text-muted">(optional)</span>
          </span>
          <Select
            label="Main bot"
            onValueChange={value => setMainBot(value === '__none' ? '' : value)}
            options={[
              { label: 'No main bot', value: '__none' },
              ...members.map(name => ({
                label: useBots.getState().byName[name]?.display_name ?? name,
                value: name
              }))
            ]}
            placeholder="No main bot"
            value={mainBot || '__none'}
          />
        </label>
        <label className="grid gap-1">
          <span>Approval mode</span>
          <Select
            label="Room approval mode"
            onValueChange={value => setApprovalMode(value as typeof approvalMode)}
            options={approvalModes(role, approvalMode).map(({ label, value }) => ({
              label,
              value
            }))}
            value={approvalMode}
          />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="grid gap-1">
            <span>Bot turns</span>
            <Input
              aria-label="Bot turns per human turn"
              min="1"
              onChange={event => setTurns(event.target.value)}
              type="number"
              value={turns}
            />
          </label>
          <label className="grid gap-1">
            <span>Token budget</span>
            <Input
              aria-label="Token budget per human turn"
              min="1"
              onChange={event => setBudget(event.target.value)}
              placeholder="No limit"
              type="number"
              value={budget}
            />
          </label>
        </div>
        {error ? (
          <p className="text-danger" role="alert">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} variant="ghost">
            Cancel
          </Button>
          <Button disabled={!name.trim() || !members.length} type="submit" variant="primary">
            Create room
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

/**
 * Renames a bot (its display name; the handle stays) or a room. The new name
 * shows as the dialog closes; a name the daemon refuses comes back here.
 */
function RenameDialog({
  onClose,
  onRefused,
  renaming
}: {
  onClose: () => void
  onRefused: (renaming: Renaming) => void
  renaming: null | Renaming
}) {
  const [name, setName] = useState('')
  const [error, setError] = useState<null | string>(null)

  useEffect(() => {
    if (renaming) {
      setName(renaming.draft ?? renaming.name)
      setError(renaming.error ?? null)
    }
  }, [renaming])

  const trimmed = name.trim()

  return (
    <Dialog
      onOpenChange={value => !value && onClose()}
      open={Boolean(renaming)}
      title={renaming?.kind === 'room' ? 'Rename room' : 'Rename bot'}
    >
      <form
        className="grid gap-4 p-5"
        onSubmit={event => {
          event.preventDefault()

          if (!renaming || !trimmed) {
            return
          }

          const saved =
            renaming.kind === 'room'
              ? useRooms.getState().update(renaming.id, { name: trimmed })
              : useBots.getState().update(renaming.id, { display_name: trimmed })

          onClose()
          void saved.catch(reason =>
            onRefused({
              ...renaming,
              draft: trimmed,
              error: reason instanceof Error ? reason.message : String(reason)
            })
          )
        }}
      >
        <Field label="Name">
          <Input
            aria-label="Name"
            autoFocus
            onChange={event => setName(event.target.value)}
            onFocus={event => event.target.select()}
            required
            value={name}
          />
        </Field>
        {error ? (
          <p className="text-[length:var(--text-secondary)] text-danger" role="alert">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2 pt-1">
          <Button onClick={onClose} variant="ghost">
            Cancel
          </Button>
          <Button disabled={!trimmed || trimmed === renaming?.name} type="submit" variant="primary">
            Rename
          </Button>
        </div>
      </form>
    </Dialog>
  )
}
