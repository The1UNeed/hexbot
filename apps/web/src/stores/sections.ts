/**
 * Sections (= conversations = threads), keyed by id and grouped per bot.
 * Refreshed on `hexbot.sections.changed`. `liveSessionId` maps an open
 * section to the Hexbot live session its events arrive on.
 */

import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'

import {
  botsIntroduce,
  daemonInfo,
  HISTORY_PAGE,
  messagesFromHistory,
  sectionsCreate,
  sectionsEarlier,
  sectionsHistory,
  sectionsList,
  sectionsMarkRead,
  sectionsOpen,
  sectionsUnarchive,
  sessionHistory
} from '../lib/api'
import type { HistoryRow } from '../lib/api'
import { KICKOFF_MARKER } from '../lib/bot-kickoff'
import { CatalogAuthority } from '../lib/catalog-authority'
import {
  activeCacheScope,
  boundedHistory,
  cacheAccess,
  cacheCurrent,
  cachedHistory,
  forgetHistory,
  pruneHistories,
  rememberHistory,
  syncHistory
} from '../lib/device-cache'
import type { Bot, BotStatus, DaemonInfo, Message, RoomTurnAsk, Section } from '../lib/types'

import { useBots } from './bots'
import { connectionRead, useConnection } from './connection'
import {
  needsAnswer,
  releaseHeartbeatMessages,
  type SessionActivity,
  type Transcript,
  useTranscripts
} from './transcripts'

/** Interrupted hidden kickoffs must stay hidden in cached and fresh history. */
function chatMessages(rows: HistoryRow[], busy = false, asks?: RoomTurnAsk[]) {
  return messagesFromHistory(rows, { asks, busy }).filter(
    message => !(message.role === 'user' && message.text.includes(KICKOFF_MARKER))
  )
}

/**
 * A thread: the private conversation in which `peer_bot` asks `bot` for help.
 * The daemon leaves threads out of its lists; this guards every other path a
 * section can arrive by (a bot's recent sections, a changed event, an open).
 */
export const isThread = (section: Pick<Section, 'peer_bot'>) => Boolean(section.peer_bot)

/**
 * The bot a section belongs to, for a link that names only the section, such
 * as a notification. A thread is in no list, so the bot working or waiting
 * there names it.
 */
export function sectionBot(section: string): string | undefined {
  return (
    useSections.getState().byId[section]?.bot ??
    Object.values(useBots.getState().byName).find(
      bot => bot.status_detail?.peer_bot && bot.status_detail.section_id === section
    )?.name
  )
}

/**
 * A bot's chat on a daemon from before one chat per bot, which keeps many
 * sections and makes another on every create. Its update keeps the one with
 * the latest conversation, giving way only for report-only logs, which its
 * list cannot tell apart, renamed or not. So the chat is certain only while at
 * most one section has something said; otherwise those are the choices,
 * open ones first, newest first. Null for a bot with none: create makes it.
 * Never a thread.
 */
export function legacyChat(
  sections: Section[],
  bot: string
): { choices: Section[] } | { section: Section } | null {
  const chats = sections
    .filter(section => section.bot === bot && !isThread(section) && !section.purpose)
    .sort(
      (a, b) =>
        Number(Boolean(a.archived_at)) - Number(Boolean(b.archived_at)) ||
        (b.updated_at ?? 0) - (a.updated_at ?? 0)
    )

  const said = chats.filter(section => section.message_count > 0)

  if (said.length > 1) {
    return { choices: said }
  }

  const section = said[0] ?? chats[0]

  return section ? { section } : null
}

/** An older daemon's sections the user picks a bot's chat from, while asked. */
export interface ChatChoice {
  bot: string
  choices: Section[]
  /** Whether this lookup still belongs to the current navigation and daemon. */
  current: () => boolean
  /** The section picked, or null when the user picks none. */
  pick: (section: null | Section) => void
}

export interface SectionsState {
  byId: Record<string, Section>
  cachedMessages: Record<string, Message[]>
  restore: (sections: Section[]) => void
  restoreHistory: () => Promise<void>
  /**
   * A bot's one chat with you, made on first use. On an older daemon the
   * user may be asked to pick it; null when they pick none. A `check` of a
   * chat already shown neither cancels nor yields to other lookups.
   */
  chat: (bot: string, current?: () => boolean, check?: boolean) => Promise<null | Section>
  /** The choice `chat` is waiting on, if any. */
  choosing: ChatChoice | null
  /** Live ids are process-scoped; a new daemon epoch invalidates them all. */
  clearLive: () => void
  /** The daemon closed this section's live session; an open view reads it again. */
  forgetLive: (id: string) => void
  /** A turn crossing a history read needs a current durable snapshot. */
  finished: (sessionId: string) => void
  error: null | string
  idsByBot: Record<string, string[]>
  /** Each chat's history reads that succeeded in this window; it only grows. */
  historyReads: Record<string, number>
  /** Chats whose rows held here start after older ones the daemon still has. */
  earlierById: Record<string, true>
  /**
   * The rows before the oldest held, put in front of the chat's transcript.
   * False when there were none to read, or the chat changed and read again.
   */
  loadEarlier: (id: string, limit?: number) => Promise<boolean>
  liveSessionId: Record<string, string>
  loading: boolean
  loaded: boolean
  reset: () => void
  /**
   * The user just sent `text`: list the section now, ahead of the daemon's count, and
   * title an unnamed one after it the way the daemon will.
   */
  markTouched: (id: string, text?: string) => void
  open: (id: string) => Promise<{ liveSessionId: null | string; section: Section }>
  /**
   * Read a chat ahead of time, without starting its bot, so it shows at once
   * when opened. Only rows newer than the ones held come over. A chat with a
   * loaded transcript is skipped: its events keep it current. `rank` is its
   * bot's place in the list, which decides what stays whole in memory.
   */
  prefetch: (id: string, rank?: number) => Promise<void>
  /**
   * Open a thread for the side panel: its history with `peer`'s questions as
   * messages, and its live session registered so events stream in. The
   * thread itself stays out of the section index.
   */
  openThread: (
    id: string,
    peer: string
  ) => Promise<{ liveSessionId: null | string; messages: Message[]; section: Section }>
  refresh: (options?: { bot?: string; include_archived?: boolean }) => Promise<void>
  /** Titles from first messages still on their way to the daemon, by section id. */
  sendingTitles: Record<string, string>
  /** The first message reached the daemon, or failed: take the daemon's title again. */
  settleTitle: (id: string) => Promise<void>
}

/** What the daemon calls a section nobody has named yet. */
const DEFAULT_TITLE = 'New section'

const QUOTES = /^["'“”]+|["'“”]+$/g

// Rust's char::is_whitespace, which its trim uses; JavaScript's trim differs at U+0085 and U+FEFF.
const SPACE = '[\\t-\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]+'
const EDGE_SPACE = new RegExp(`^${SPACE}|${SPACE}$`, 'g')
const trim = (text: string) => text.replace(EDGE_SPACE, '')

/** The title the daemon gives a section from its first message (`clean_title` in catalog.rs). */
export const titleFromPrompt = (text: string) =>
  [
    ...trim(
      trim(text)
        .replace(QUOTES, '')
        .replace(/[.!]+$/, '')
        .replace(QUOTES, '')
    ).replace(/[\n\r]/g, ' ')
  ]
    .slice(0, 60)
    .join('')

/** A section as the daemon reported it, keeping the title of a first message still being sent. */
function withSendingTitle(section: Section, titles: Record<string, string>): Section {
  const title = titles[section.id]

  return title && section.title === DEFAULT_TITLE && !section.title_by
    ? { ...section, title, title_by: 'bot' }
    : section
}

function indexSections(
  sections: Section[],
  titles: Record<string, string>
): Pick<SectionsState, 'byId' | 'idsByBot'> {
  const byId: Record<string, Section> = {}
  const idsByBot: Record<string, string[]> = {}

  for (const section of sections) {
    if (isThread(section)) {
      continue
    }

    byId[section.id] = withSendingTitle(section, titles)
    idsByBot[section.bot] = [...(idsByBot[section.bot] ?? []), section.id]
  }

  return { byId, idsByBot }
}

function mergeSection(state: SectionsState, section: Section): Partial<SectionsState> {
  if (isThread(section)) {
    return {}
  }

  const existing = state.idsByBot[section.bot] ?? []
  // Only the list carries the preview; a rename or archive reply must not blank it.
  const preview = section.preview || state.byId[section.id]?.preview || ''
  // A daemon from before one chat names no purpose; the list marked Check-ins.
  const purpose = 'purpose' in section ? section.purpose : state.byId[section.id]?.purpose

  return {
    byId: {
      ...state.byId,
      [section.id]: {
        ...withSendingTitle(section, state.sendingTitles),
        preview,
        ...(purpose !== undefined && { purpose })
      }
    },
    idsByBot: {
      ...state.idsByBot,
      [section.bot]: existing.includes(section.id) ? existing : [section.id, ...existing]
    }
  }
}

function withoutKey<T>(items: Record<string, T>, id: string): Record<string, T> {
  const next = { ...items }
  delete next[id]

  return next
}

const authority = new CatalogAuthority()

export function sectionCacheRead(): (id: string) => boolean {
  const connected = connectionRead()
  const current = authority.cacheRead()

  return id => connected() && current(id)
}

/** Removal invalidates reads even if the same ID is subsequently listed again. */
const removals = new Map<string, number>()

function sectionRead(id: string): () => boolean {
  const generation = removals.get(id)
  const connected = connectionRead()
  const same = authority.session()

  return () => connected() && same() && removals.get(id) === generation
}

/** Update only chats this device already keeps, after a completed turn. */
const keeping = new Map<string, ReturnType<typeof setTimeout>>()

export function keepHistory(sectionId: string, sessionId: string): void {
  const access = cacheAccess()

  if (!access) {
    return
  }

  const activeSection = sectionRead(sectionId)

  const current = () =>
    cacheCurrent(access) && activeSection() && Boolean(useSections.getState().byId[sectionId])

  const key = JSON.stringify([access.scope, sectionId])
  clearTimeout(keeping.get(key))
  keeping.set(
    key,
    setTimeout(() => {
      keeping.delete(key)
      // An early canonical lookup may have opened before cache authorization.
      // Join that proving read before starting any background cache fetch.
      void (opening.get(sectionId) ?? Promise.resolve())
        .catch(() => undefined)
        .then(() =>
          syncHistory(access, sectionId, async () => {
            if (!current()) {
              return
            }

            const memory = heldHistory(sectionId)
            const cached = memory ?? (await cachedHistory<HistoryRow>(access.scope, sectionId))

            if (!cached || !current()) {
              return
            }

            // Only the turn's rows come over; memory and disk both keep them.
            const pages = useConnection.getState().daemon?.history_pages === true

            const read = await sessionHistory(
              sessionId,
              cached.cursor,
              pages ? HISTORY_PAGE : undefined
            )

            if (!current()) {
              return
            }

            const delta = Boolean(cached.cursor && read.history_delta)
            const rows = delta ? [...cached.rows, ...(read.messages ?? [])] : (read.messages ?? [])

            const { before, complete } = delta
              ? { before: cached.before, complete: cached.complete !== false }
              : pageOf(read)

            const cursor = read.history_cursor

            hold(sectionId, {
              before,
              complete,
              cursor,
              onDisk: true,
              rows,
              touched: memory?.touched ?? Date.now()
            })
            await rememberHistory(
              access.scope,
              sectionId,
              { before, complete, cursor, rows },
              current
            )
          })
        )
        .catch(() => undefined)
    }, 2000)
  )
}

/** Reloads asked for by section, so an open already under way reads it again. */
const reloads = new Map<string, number>()
/** Share history reads so a slower concurrent snapshot cannot replace a newer one. */
const opening = new Map<string, ReturnType<SectionsState['open']>>()
const terminals = new Map<string, number>()
const straddling = new Map<string, { id: string; current: () => boolean }>()
/** Failed-turn cards a history read was already asked for: one read each. */
const proving = new WeakSet<object>()

/** Each bot's chat on an older daemon, remembered across its reconnects. */
const picked = new Map<string, string>()
let pickedDaemon: DaemonInfo | null = null
let chatGeneration = 0
/**
 * Each bot's chat as the daemon last named it on this connection. A view
 * shows it at once and asks the daemon again, which may name another.
 */
const named = new Map<string, string>()

/**
 * Each chat's stored rows as this window last read them, with the daemon's
 * cursor for their end, so a chat shows at once and a read sends only what is
 * new. A chat read in the background keeps its newest part; one opened here
 * keeps it all, the last few opened only, and only that can rebuild its transcript.
 */
interface HeldHistory {
  /** `rows` are the whole history. */
  complete: boolean
  /**
   * `rows` are its newest part, from the start of an exchange, and this is
   * the daemon's token for the rows before them. Like a whole history they
   * take the rows after them; Load earlier messages reads the rest.
   */
  before?: string
  cursor?: string
  daemon: string
  /** Written to disk with this cursor by this window, so an unchanged read need not write. */
  onDisk?: boolean
  /** The newest part of `rows`, what the chat shows before it opens; measured once. */
  part: HistoryRow[]
  rows: HistoryRow[]
  scope: null | string
  /** When this window opened the chat; a chat only read ahead ranks below, by its bot's place. */
  touched: number
}

const held = new Map<string, HeldHistory>()
const WHOLE_HISTORIES = 8

function heldHistory(id: string): HeldHistory | undefined {
  const entry = held.get(id)
  const daemon = useConnection.getState().daemon?.install_id

  return entry && daemon && entry.daemon === daemon && entry.scope === activeCacheScope()
    ? entry
    : undefined
}

/** Rows that take the rows after them: a whole history, or its newest exchanges. */
const based = (history?: { before?: string; complete?: boolean }) =>
  Boolean(history && (history.complete || history.before))

function hold(
  id: string,
  history: Pick<HeldHistory, 'before' | 'complete' | 'cursor' | 'onDisk' | 'rows' | 'touched'>
): HeldHistory | undefined {
  const daemon = useConnection.getState().daemon?.install_id

  if (!daemon) {
    held.delete(id)
    publishEarlier()

    return undefined
  }

  const part = boundedHistory(history.rows)
  const kept = based(history)

  held.set(id, {
    ...history,
    before: kept ? history.before || undefined : undefined,
    daemon,
    part,
    rows: kept ? history.rows : part,
    scope: activeCacheScope()
  })

  // Past the most recent few, a history that does not fit keeps only its newest part.
  const whole = [...held]
    .filter(([, item]) => based(item) && item.part.length < item.rows.length)
    .sort(([, a], [, b]) => b.touched - a.touched)

  for (const [key, item] of whole.slice(WHOLE_HISTORIES)) {
    held.set(key, { ...item, before: undefined, complete: false, rows: item.part })
  }

  publishEarlier()

  return held.get(id)
}

/** Which chats Load earlier messages can read further back in. */
function publishEarlier() {
  const next: Record<string, true> = {}

  for (const [id, item] of held) {
    if (item.before) {
      next[id] = true
    }
  }

  const shown = useSections.getState().earlierById
  const keys = Object.keys(next)

  if (keys.length !== Object.keys(shown).length || keys.some(id => !shown[id])) {
    useSections.setState({ earlierById: next })
  }
}

/** What a read with `history_limit` says about the rows it sent. */
const pageOf = (read: { history_before?: null | string }) => ({
  before: read.history_before || undefined,
  complete: !read.history_before
})

/**
 * The live sessions whose transcript is exactly what a read with this cursor
 * built, and its messages then. A read that finds nothing newer leaves them be.
 */
const hydrated = new Map<string, { cursor: string; messages: Message[] }>()

const differentDaemon = (daemon: DaemonInfo) =>
  pickedDaemon &&
  (pickedDaemon.install_id !== daemon.install_id ||
    Boolean(pickedDaemon.one_chat) !== Boolean(daemon.one_chat))

function rememberDaemon(daemon: DaemonInfo) {
  if (differentDaemon(daemon)) {
    picked.clear()
  }

  pickedDaemon = daemon
}

/** Whether the daemon names each bot's one chat; one from before keeps many sections per bot. */
export async function oneChat(): Promise<boolean> {
  const { target, epoch, daemon } = useConnection.getState()
  const generation = chatGeneration
  const info = daemon ?? (await daemonInfo())
  const next = useConnection.getState()

  if (
    target === next.target &&
    epoch === next.epoch &&
    generation === chatGeneration &&
    (!next.daemon || next.daemon === info)
  ) {
    rememberDaemon(info)
  }

  return Boolean(info.one_chat)
}

/**
 * A bot's chat on a daemon from before one chat per bot: the one its list
 * makes certain, else the one the user picks, brought back if archived. Made
 * only for a bot with none, since create there makes another every time.
 */
async function olderChat(
  bot: string,
  ask: (choices: Section[]) => Promise<null | Section>,
  current: () => boolean
): Promise<null | Section> {
  const found = legacyChat(
    (await sectionsList({ bot, include_archived: true })).sections ?? [],
    bot
  )

  if (!current()) {
    return null
  }

  if (!found) {
    return (await sectionsCreate(bot)).section
  }

  const section =
    'section' in found
      ? found.section
      : (found.choices.find(choice => choice.id === picked.get(bot)) ?? (await ask(found.choices)))

  if (!section || !current()) {
    return null
  }

  // Older daemons update recency even for an open section. Persist the pick
  // before remembering it, so an upgrade keeps it without another message.
  const opened = (await sectionsUnarchive(section.id)).section

  if (!current()) {
    return null
  }

  picked.set(bot, section.id)

  return opened
}

export const useSections = create<SectionsState>((set, get) => ({
  byId: {},
  cachedMessages: {},
  async restoreHistory() {
    const access = cacheAccess()

    if (!access) {
      return
    }

    await Promise.all(
      [...opening.keys()].map(async id => {
        const current = sectionRead(id)
        const cached = await cachedHistory<HistoryRow>(access.scope, id)

        if (
          cached &&
          current() &&
          cacheCurrent(access) &&
          opening.has(id) &&
          !get().liveSessionId[id]
        ) {
          set(state => ({
            cachedMessages: { ...state.cachedMessages, [id]: chatMessages(cached.rows) }
          }))
        }
      })
    )
  },
  restore(sections) {
    set(state =>
      indexSections(
        [
          ...new Map([
            ...sections.map(
              section => [section.id, { ...section, live_session_id: null }] as const
            ),
            ...Object.values(state.byId).map(section => [section.id, section] as const)
          ]).values()
        ],
        state.sendingTitles
      )
    )
  },
  choosing: null,
  earlierById: {},
  error: null,
  historyReads: {},
  idsByBot: {},
  liveSessionId: {},
  loading: false,
  loaded: false,
  sendingTitles: {},

  reset() {
    authority.reset()
    removals.clear()
    opening.clear()
    held.clear()
    get().clearLive()
    set({
      byId: {},
      cachedMessages: {},
      earlierById: {},
      idsByBot: {},
      sendingTitles: {},
      loading: false,
      loaded: false,
      error: null
    })
  },

  async refresh(options = {}) {
    const current = connectionRead()
    const scope = activeCacheScope()
    const request = authority.request()
    set({ error: null, loading: true })

    try {
      const result = await sectionsList({ include_archived: true, ...options })

      if (!current()) {
        return
      }

      const state = get()
      const rows = result.sections ?? []

      const inScope = (id: string) =>
        !options.bot ||
        state.byId[id]?.bot === options.bot ||
        rows.some(section => section.id === id)

      const listed = authority.list(
        request,
        rows,
        state.byId,
        section => section.id,
        inScope,
        !options.bot
      )

      if (!listed) {
        return
      }

      for (const id of new Set([...Object.keys(state.byId), ...opening.keys()])) {
        if (authority.current(id, request) && authority.outcome(id) === 'gone') {
          removals.set(id, (removals.get(id) ?? 0) + 1)
          held.delete(id)
          void forgetHistory(scope, id)
          set(state => ({
            cachedMessages: withoutKey(state.cachedMessages, id),
            liveSessionId: withoutKey(state.liveSessionId, id)
          }))
        }
      }

      set(state => ({
        ...indexSections(listed, state.sendingTitles),
        loading: false,
        loaded: state.loaded || !options.bot
      }))

      if (!options.bot) {
        await pruneHistories(
          scope,
          rows.map(section => section.id),
          id => current() && authority.owns(request, id) && authority.outcome(id) === 'gone'
        )
      }
    } catch (error) {
      if (!current()) {
        return
      }

      set({ error: error instanceof Error ? error.message : String(error), loading: false })
    }
  },

  open(id) {
    const pending = opening.get(id)

    if (pending) {
      return pending
    }

    let ticket = authority.read(id)
    const { target, epoch, daemon } = useConnection.getState()
    const installation = daemon?.install_id
    const activeRead = sectionRead(id)
    const access = cacheAccess()
    const scope = access?.scope ?? null

    const current = () => {
      const next = useConnection.getState()

      return (
        activeRead() &&
        target === next.target &&
        epoch === next.epoch &&
        (!installation || !next.daemon?.install_id || installation === next.daemon.install_id)
      )
    }

    // Only the newest rows of a long chat come over; Load earlier messages reads the rest.
    const limit = daemon?.history_pages ? HISTORY_PAGE : undefined

    const read = async (): ReturnType<SectionsState['open']> => {
      if (!current()) {
        throw new Error('The selected daemon changed. Open this chat again.')
      }

      // What this window holds shows at once; the disk only when it holds nothing.
      let memory = heldHistory(id)

      const disk = memory || !access ? undefined : await cachedHistory<HistoryRow>(scope, id)

      if (!current()) {
        throw new Error('The selected daemon changed. Open this chat again.')
      }

      // A history on disk that takes the rows after it, like one held here.
      if (!memory && based(disk) && disk?.cursor) {
        memory = hold(id, {
          ...disk,
          complete: disk.complete === true,
          onDisk: true,
          touched: Date.now()
        })
      } else if (
        !memory &&
        !disk &&
        daemon?.section_history &&
        get().byId[id]?.message_count !== 0 &&
        !get().liveSessionId[id]
      ) {
        // Show existing history without waiting for Pi. For an empty chat,
        // open at once. It also returns anything written since the last list.
        try {
          const first = await sectionsHistory(id, undefined, false, limit)

          if (current()) {
            memory = hold(id, {
              ...pageOf(first),
              cursor: first.history_cursor,
              rows: first.messages ?? [],
              touched: Date.now()
            })
          }
        } catch {
          // The open reads it all, and says why when it cannot.
        }

        if (!current()) {
          throw new Error('The selected daemon changed. Open this chat again.')
        }
      }

      const cached = memory ?? disk
      const asked = reloads.get(id) ?? 0
      const completed = new Map(terminals)
      const readAt = Date.now()
      const knownLive = get().liveSessionId[id] ?? get().byId[id]?.live_session_id

      const inputsAtRead =
        useTranscripts
          .getState()
          .bySession[knownLive ?? '']?.messages.filter(message => message.role === 'user')
          .map(message => message.id) ?? []

      if (cached && !get().liveSessionId[id] && !(memory && get().cachedMessages[id])) {
        // The disk keeps only the newest part already.
        const rows = memory ? memory.part : cached.rows

        set(state => ({
          cachedMessages: { ...state.cachedMessages, [id]: chatMessages(rows) }
        }))
      }

      // Only rows that start an exchange can take the rows after them and rebuild the transcript.
      const cursor = based(memory) ? memory!.cursor : undefined
      let result

      try {
        result = await sectionsOpen(id, cursor, limit)
      } catch (error) {
        // A report can supersede a failed read as well as a successful snapshot.
        if (current() && (reloads.get(id) ?? 0) !== asked) {
          return read()
        }

        if (current() && (error as { code?: number } | null)?.code === 4204) {
          if (!authority.current(id, ticket)) {
            ticket = authority.read(id)

            return read()
          }

          authority.finish(id, ticket, 'gone')
          removals.set(id, (removals.get(id) ?? 0) + 1)

          for (const [bot, chat] of named) {
            if (chat === id) {
              named.delete(bot)
            }
          }

          held.delete(id)
          publishEarlier()
          set(state => ({ cachedMessages: withoutKey(state.cachedMessages, id) }))
          await forgetHistory(scope, id)
        }

        throw error
      }

      if (!current()) {
        throw new Error('The selected daemon changed. Open this chat again.')
      }

      const { asks, busy, context, pending_clarify, pending_requests, section } = result
      const live = section.live_session_id
      const appended = result.messages ?? []
      const delta = Boolean(cursor && memory && result.history_delta)
      const messages = delta ? [...memory!.rows, ...appended] : appended
      const unchanged = delta && !appended.length

      const page = delta
        ? { before: memory!.before, complete: memory!.complete }
        : limit
          ? pageOf(result)
          : { before: undefined, complete: true }

      const snapshotCurrent = () =>
        current() &&
        (reloads.get(id) ?? 0) === asked &&
        (!live || terminals.get(live) === completed.get(live))

      if (!snapshotCurrent()) {
        return read()
      }

      const authorized = cacheAccess()
      // An unchanged chat this window already stored is on disk as it is.
      const write = cacheCurrent(authorized) && !(unchanged && memory?.onDisk)

      if (write) {
        await rememberHistory(
          authorized!.scope,
          id,
          { ...page, cursor: result.history_cursor, rows: messages },
          snapshotCurrent
        )
      }

      if (!current()) {
        throw new Error('The selected daemon changed. Open this chat again.')
      }

      // Persistence can wait behind other writes or a transaction. Events
      // crossing either await invalidate hydration just like the network read.
      if (!snapshotCurrent()) {
        return read()
      }

      hold(id, {
        ...page,
        cursor: result.history_cursor,
        onDisk: write || (unchanged && memory?.onDisk),
        rows: messages,
        touched: Date.now()
      })

      if (live) {
        const wasActive = useTranscripts.getState().bySession[live]?.turnActive
        // Merging local rows into history needs the daemon's input and
        // fragment IDs. Without them the snapshot replaces what is shown.
        const identified = useConnection.getState().daemon?.transcript_identity === true
        const shown = useTranscripts.getState().bySession[live]
        const built = hydrated.get(live)

        const hasHydratedRunning = Boolean(
          shown?.messages.some(message =>
            message.toolCalls.some(call => call.status === 'running' && call.startedAt === 0)
          )
        )

        // Nothing new since the read that built what is shown, and nothing
        // happened to it since: only the snapshot's turn and cards settle.
        if (
          unchanged &&
          shown &&
          built?.cursor === cursor &&
          built?.messages === shown.messages &&
          !shown.unproven?.length &&
          !(busy && !shown.turnActive) &&
          !(hasHydratedRunning && !busy) &&
          !asks?.length
        ) {
          useTranscripts.getState().settle(live, id, { busy, pending: pending_requests, readAt })
        } else {
          useTranscripts.getState().open(
            live,
            id,
            chatMessages(messages, busy === true, asks),
            identified
              ? {
                  inputsAtRead,
                  reports: messages.filter(row => row.dream === true).map(row => String(row.row_id))
                }
              : undefined,
            { busy, pending: pending_requests, readAt }
          )
        }

        // Heartbeat messages that arrived while this loaded; the history may hold them already.
        for (const row of releaseHeartbeatMessages(id)) {
          useTranscripts.getState().heartbeatMessage(live, row)
        }

        const transcript = useTranscripts.getState().bySession[live]

        // A turn this read ended still reads again on its message.complete.
        if (transcript?.turnActive || wasActive) {
          straddling.set(live, { id, current })
        } else {
          straddling.delete(live)
        }

        if (context) {
          useTranscripts.getState().sessionContext(live, context)
        }

        if (pending_clarify) {
          useTranscripts.getState().clarifyRequest(live, pending_clarify, { notify: false })
        }

        const after = useTranscripts.getState().bySession[live]

        if (result.history_cursor && after) {
          hydrated.set(live, { cursor: result.history_cursor, messages: after.messages })
        } else {
          hydrated.delete(live)
        }
      }

      // Only a history read establishes a loaded chat. Catalog live IDs are
      // metadata; a list refresh or canonical lookup cannot restore its transcript.
      const catalogCurrent = authority.finish(id, ticket, 'present')
      set(state => ({
        ...(catalogCurrent ? mergeSection(state, section) : {}),
        cachedMessages: withoutKey(state.cachedMessages, id),
        historyReads: { ...state.historyReads, [id]: (state.historyReads[id] ?? 0) + 1 },
        liveSessionId: live ? { ...state.liveSessionId, [id]: live } : state.liveSessionId
      }))

      return { liveSessionId: live, section }
    }

    const request = syncHistory(access, id, read).finally(() => {
      if (opening.get(id) === request) {
        opening.delete(id)
      }
    })

    opening.set(id, request)

    return request
  },

  prefetch(id, rank = 0) {
    const { target, epoch, daemon } = useConnection.getState()

    const loaded = () => {
      const live = get().liveSessionId[id]

      return Boolean(live && useTranscripts.getState().bySession[live])
    }

    if (!daemon?.section_history || !daemon.install_id || opening.has(id) || loaded()) {
      return Promise.resolve()
    }

    const access = cacheAccess()
    const activeRead = sectionRead(id)

    const current = () => {
      const next = useConnection.getState()

      return (
        activeRead() &&
        target === next.target &&
        epoch === next.epoch &&
        daemon.install_id === next.daemon?.install_id &&
        !loaded()
      )
    }

    // Queued with this chat's opens, so neither replaces a newer snapshot. An
    // open that starts meanwhile waits for this read and shows what it brings.
    return syncHistory(access, id, async () => {
      if (!current()) {
        return
      }

      const memory = heldHistory(id)
      const disk = memory || !access ? undefined : await cachedHistory<HistoryRow>(access.scope, id)

      const known =
        memory ?? (disk && { ...disk, complete: disk.complete === true, touched: -rank })

      if (!current()) {
        return
      }

      const limit = daemon.history_pages ? HISTORY_PAGE : undefined
      const result = await sectionsHistory(id, known?.cursor, true, limit)

      if (!current()) {
        return
      }

      const appended = result.messages ?? []
      const delta = Boolean(known?.cursor && result.history_delta)

      const entry =
        delta && !appended.length && memory
          ? memory
          : hold(id, {
              ...(delta
                ? { before: known!.before, complete: known!.complete }
                : limit
                  ? pageOf(result)
                  : { complete: true }),
              cursor: result.history_cursor,
              onDisk: cacheCurrent(access),
              rows: delta ? [...known!.rows, ...appended] : appended,
              touched: memory?.touched ?? -rank
            })

      if (!entry) {
        return
      }

      if (entry !== memory || !get().cachedMessages[id]) {
        set(state => ({
          cachedMessages: { ...state.cachedMessages, [id]: chatMessages(entry.part) }
        }))
      }

      if (entry !== memory && cacheCurrent(access)) {
        void rememberHistory(access!.scope, id, entry, current)
      }
    })
  },

  async loadEarlier(id, limit = HISTORY_PAGE) {
    if (!heldHistory(id)?.before) {
      return false
    }

    const { target, epoch } = useConnection.getState()
    const activeRead = sectionRead(id)
    const access = cacheAccess()

    const current = () => {
      const next = useConnection.getState()

      return activeRead() && next.target === target && next.epoch === epoch
    }

    // Queued with this chat's reads, so the rows it goes in front of stay put.
    // The page back is read when its turn comes: one queued before may have moved it.
    const outcome = await syncHistory(access, id, async () => {
      const before = heldHistory(id)?.before

      if (!current() || !before) {
        return 'stale' as const
      }

      let page

      try {
        page = await sectionsEarlier(id, before, limit)
      } catch (error) {
        const latest = heldHistory(id)

        // The chat changed since these rows were read: they no longer take
        // the rows after them, and the next open reads its newest again.
        if ((error as { code?: number } | null)?.code === 4247 && latest?.before === before) {
          hold(id, { ...latest, before: undefined, complete: false })

          return 'changed' as const
        }

        throw error
      }

      const latest = heldHistory(id)

      if (!current() || latest?.before !== before) {
        return 'stale' as const
      }

      const older = page.messages ?? []

      const entry = hold(id, {
        ...pageOf(page),
        cursor: latest.cursor,
        // The disk keeps the newest part with its own token.
        onDisk: latest.onDisk,
        rows: [...older, ...latest.rows],
        touched: Date.now()
      })

      const live = get().liveSessionId[id]
      const shown = live ? useTranscripts.getState().bySession[live] : undefined

      if (live && shown) {
        useTranscripts.getState().prepend(live, chatMessages(older))
        const built = hydrated.get(live)
        const after = useTranscripts.getState().bySession[live]

        // What a read built is still what shows, older messages and all.
        if (built?.messages === shown.messages && after) {
          hydrated.set(live, { cursor: built.cursor, messages: after.messages })
        }
      } else if (entry && get().cachedMessages[id]) {
        // Not live yet, or its open failed: what shows is what this window holds.
        set(state => ({
          cachedMessages: { ...state.cachedMessages, [id]: chatMessages(entry.rows) }
        }))
      }

      return 'loaded' as const
    })

    if (outcome === 'changed' && current()) {
      await get().open(id)
    }

    return outcome === 'loaded'
  },

  async openThread(id, peer) {
    const readAt = Date.now()
    const { epoch, target } = useConnection.getState()

    const { asks, busy, messages, pending_clarify, pending_requests, section } =
      await sectionsOpen(id)

    const live = section.live_session_id

    const current =
      useConnection.getState().target === target && useConnection.getState().epoch === epoch

    if (live && current) {
      set(state => ({ liveSessionId: { ...state.liveSessionId, [id]: live } }))
      // Reconcile pending approvals and questions against the daemon's snapshot so cards
      // settled elsewhere during reconnect are retired rather than staying actionable.
      useTranscripts.getState().settle(live, id, { busy, pending: pending_requests, readAt })

      // The owner answers the receiving bot's questions here: threads have no other view.
      if (pending_clarify) {
        useTranscripts.getState().clarifyRequest(live, pending_clarify, { notify: false })
      }
    }

    return {
      liveSessionId: live,
      messages: messagesFromHistory(messages ?? [], { asks, busy: busy === true, sender: peer }),
      section
    }
  },

  markTouched(id, text = '') {
    set(state => {
      const section = state.byId[id]

      if (!section) {
        return state
      }

      const title =
        section.title === DEFAULT_TITLE && !section.title_by ? titleFromPrompt(text) : ''

      // The chat list shows what the user just said until the bot answers.
      return section.message_count && !title && !text
        ? state
        : {
            byId: {
              ...state.byId,
              [id]: {
                ...section,
                message_count: section.message_count || 1,
                ...(text ? { preview: text } : {}),
                ...(title ? { title, title_by: 'bot' as const } : {})
              }
            },
            sendingTitles: title ? { ...state.sendingTitles, [id]: title } : state.sendingTitles
          }
    })
  },

  async settleTitle(id) {
    if (!(id in get().sendingTitles)) {
      return
    }

    set(state => {
      const sendingTitles = { ...state.sendingTitles }
      delete sendingTitles[id]

      return { sendingTitles }
    })

    // The daemon titled the section before it answered, or kept its name, or refused the message.
    await get().refresh()
  },

  async chat(bot, active = () => true, check = false) {
    if (!check) {
      get().choosing?.pick(null)
    }

    const generation = check ? chatGeneration : ++chatGeneration
    const { target, epoch } = useConnection.getState()

    const current = () =>
      (check || generation === chatGeneration) &&
      target === useConnection.getState().target &&
      epoch === useConnection.getState().epoch &&
      active()

    const ask = (choices: Section[]) =>
      new Promise<null | Section>(resolve => {
        get().choosing?.pick(null)
        set({
          choosing: {
            bot,
            choices,
            current,
            pick: choice => {
              if (get().choosing?.choices === choices) {
                set({ choosing: null })
              }

              resolve(current() ? choice : null)
            }
          }
        })
      })

    // The daemon names the chat, never one recovery set aside.
    const modern = await oneChat()

    if (!current()) {
      return null
    }

    const ticket = authority.request()

    const section = modern
      ? (await sectionsCreate(bot)).section
      : check
        ? null
        : await olderChat(bot, ask, current)

    if (!section || !current()) {
      return null
    }

    if (authority.commit(section.id, ticket, 'present')) {
      set(state => mergeSection(state, section))
    }

    if (modern) {
      named.set(bot, section.id)
    }

    return section
  },

  clearLive() {
    hydrated.clear()
    set({ liveSessionId: {}, cachedMessages: {} })
    useTranscripts.getState().dropAll()
    straddling.clear()
    terminals.clear()
  },

  forgetLive(id) {
    reloads.set(id, (reloads.get(id) ?? 0) + 1)
    const closed = get().liveSessionId[id] ?? get().byId[id]?.live_session_id

    if (!closed) {
      return
    }

    hydrated.delete(closed)
    set(state => {
      const { [id]: _closed, ...liveSessionId } = state.liveSessionId

      return { liveSessionId }
    })
    // Keep the loaded transcript and its stream while the view reads again.
    const transcript = useTranscripts.getState().bySession[closed]

    if (
      transcript &&
      !transcript.messages.length &&
      !transcript.approvals.length &&
      !transcript.clarifies.length &&
      !transcript.status &&
      !transcript.context &&
      !transcript.info
    ) {
      useTranscripts.getState().drop(closed)
    }
  },

  finished(sessionId) {
    terminals.set(sessionId, (terminals.get(sessionId) ?? 0) + 1)
    const pending = straddling.get(sessionId)
    straddling.delete(sessionId)
    const { sectionId, unproven = [] } = useTranscripts.getState().bySession[sessionId] ?? {}
    const unread = unproven.filter(entry => !proving.has(entry))

    if (pending?.current() && get().liveSessionId[pending.id] === sessionId) {
      const { id } = pending
      unread.forEach(entry => proving.add(entry))
      get().forgetLive(id)
      // Coalesce with a mounted view or an already pending read. A failure
      // leaves the loaded mapping invalid, so the view retains its Retry path.
      void get()
        .open(id)
        .catch(() => undefined)
    } else if (unread.length && sectionId && get().liveSessionId[sectionId] === sessionId) {
      // A failed turn may be this client's input. The read that names its
      // durable row binds Retry; without one the card stays as it is.
      unread.forEach(entry => proving.add(entry))
      void get()
        .open(sectionId)
        .catch(() => undefined)
    }
  }
}))

useConnection.subscribe((next, previous) => {
  const changed = next.target !== previous.target || next.epoch !== previous.epoch
  const identityChanged = next.daemon && differentDaemon(next.daemon)

  if (changed || identityChanged || (!next.daemon && previous.daemon)) {
    useSections.getState().choosing?.pick(null)
    chatGeneration++
    named.clear()
  }

  // With no target or process identity, a reconnect cannot prove this is the
  // same daemon. Otherwise keep the pick dormant until info is checked again.
  if (changed || (!next.daemon && previous.daemon && (!next.target || !next.epoch))) {
    picked.clear()
    pickedDaemon = null
  }

  if (next.daemon) {
    rememberDaemon(next.daemon)
  }

  if (changed) {
    authority.reset()
    removals.clear()
    opening.clear()

    if (next.target !== previous.target) {
      useSections.getState().clearLive()
    }
  }
})

/** Sets `done_at` where `done` names a section and `applies`, here and in each bot's recent chats. */
function setDone(done: Map<string, Section['done_at']>, applies: (section: Section) => boolean) {
  const changes = (section: Section) => done.has(section.id) && applies(section)

  const changed = (section: Section) =>
    changes(section) ? { ...section, done_at: done.get(section.id) } : section

  useSections.setState(state =>
    Object.values(state.byId).some(changes)
      ? {
          byId: Object.fromEntries(
            Object.entries(state.byId).map(([id, section]) => [id, changed(section)])
          )
        }
      : state
  )
  useBots.setState(state =>
    Object.values(state.byName).some(bot => bot.sections_recent?.some(changes))
      ? {
          byName: Object.fromEntries(
            Object.entries(state.byName).map(([name, bot]) => [
              name,
              bot.sections_recent?.some(changes)
                ? { ...bot, sections_recent: bot.sections_recent.map(changed) }
                : bot
            ])
          )
        }
      : state
  )
}

/**
 * Marks chats read at once, in the list and in each bot's recent chats, then
 * tells the daemon. A refused chat shows unread again unless it finished since.
 */
export function markSectionsRead(ids: string[]): Promise<void> {
  const before = new Map<string, Section['done_at']>()

  for (const section of [
    ...Object.values(useSections.getState().byId),
    ...Object.values(useBots.getState().byName).flatMap(bot => bot.sections_recent ?? [])
  ]) {
    if (ids.includes(section.id) && section.done_at != null && !before.has(section.id)) {
      before.set(section.id, section.done_at)
    }
  }

  setDone(new Map([...before.keys()].map(id => [id, null])), section => section.done_at != null)

  return Promise.all(
    ids.map(id =>
      sectionsMarkRead(id, before.get(id) ?? null).catch((error: unknown) => {
        if (before.has(id)) {
          setDone(new Map([[id, before.get(id)]]), section => section.done_at == null)
        }

        throw error
      })
    )
  ).then(() => undefined)
}

export function sectionsActions(): SectionsState {
  return useSections.getState()
}

/** The bot's chat as the daemon last named it on this connection, while still listed. */
export function knownChat(bot: string): null | Section {
  const id = named.get(bot)
  const section = id ? useSections.getState().byId[id] : undefined

  return section?.bot === bot && !section.archived_at ? section : null
}

export function selectSectionsForBot(bot: null | string) {
  return (state: SectionsState): Section[] =>
    bot
      ? (state.idsByBot[bot] ?? [])
          .map(id => state.byId[id])
          .filter((item): item is Section => Boolean(item))
      : []
}

export function useSectionsForBot(bot: null | string): Section[] {
  return useSections(useShallow(selectSectionsForBot(bot)))
}

export function useSection(id: null | string): Section | undefined {
  return useSections(state => (id ? state.byId[id] : undefined))
}

export function useLiveSessionId(sectionId: null | string): null | string {
  return useSections(state => (sectionId ? (state.liveSessionId[sectionId] ?? null) : null))
}

/**
 * Ask the daemon to hand a fresh bot its hidden first prompt, so it greets
 * you and asks its questions. The daemon attaches this client to the section
 * before it submits, so the greeting streams here.
 */
export async function introduceBot(section: Section, bot: Pick<Bot, 'name'>): Promise<void> {
  try {
    await botsIntroduce(bot.name, section.id)
  } catch {
    // The bot exists either way; the user can just start typing.
  }
}

/** Per-section state the open transcripts know before the daemon does. */
export type LiveSections = Record<string, BotStatus>

/** What each open transcript says about its section: a card waiting on you, or a reply streaming. */
export function liveSectionsOf(
  bySession: Record<
    string,
    Pick<Transcript, 'approvals' | 'clarifies' | 'pending' | 'sectionId' | 'streamingMessageId'>
  >
): LiveSections {
  const live: LiveSections = {}

  for (const transcript of Object.values(bySession)) {
    if (!transcript.sectionId) {
      continue
    }

    if (needsAnswer(transcript)) {
      live[transcript.sectionId] = 'needs_you'
    } else if (transcript.streamingMessageId && live[transcript.sectionId] !== 'needs_you') {
      live[transcript.sectionId] = 'working'
    }
  }

  return live
}

/** Same per-section live status derived from `useTranscripts`'s low-frequency `sessionActivity`. */
export function liveSectionsFromActivity(
  sessionActivity: Record<string, SessionActivity>
): LiveSections {
  const live: LiveSections = {}

  for (const activity of Object.values(sessionActivity)) {
    if (!activity.sectionId) {
      continue
    }

    if (activity.needsAnswer) {
      live[activity.sectionId] = 'needs_you'
    } else if (activity.streaming && live[activity.sectionId] !== 'needs_you') {
      live[activity.sectionId] = 'working'
    }
  }

  return live
}

/** The daemon's word on a bot; a record without the field is idle. */
export function botStatus(bot: Bot | undefined): BotStatus {
  return bot?.status ?? 'idle'
}

/**
 * Whether the bot's status is about this section: the one its detail names,
 * or the bot's chat (`chat`) for a failure nothing else shows (`in_chat`).
 */
export function statusIsHere(
  bot: Bot | undefined,
  sectionId: null | string,
  chat = false
): boolean {
  const detail = bot?.status_detail

  return Boolean(
    detail && sectionId && (detail.section_id === sectionId || (chat && detail.in_chat))
  )
}

/**
 * A live card can arrive before the bot list catches up. Failures still take priority.
 */
export function sectionStatusOf(
  bot: Bot | undefined,
  sectionId: null | string,
  live: LiveSections = {},
  chat = false
): BotStatus {
  const status = botStatus(bot)

  if (status !== 'stopped' && sectionId && live[sectionId] === 'needs_you') {
    return 'needs_you'
  }

  if (status !== 'idle' && statusIsHere(bot, sectionId, chat)) {
    return status
  }

  return (sectionId && live[sectionId]) || 'idle'
}

/** A bot's dot: the daemon's word, unless a live section is waiting on you right now. */
export function botStatusWithLive(bot: Bot, sections: Section[], live: LiveSections): BotStatus {
  const status = botStatus(bot)

  if (status === 'stopped') {
    return status
  }

  const own = sections.map(section => live[section.id])

  if (own.includes('needs_you')) {
    return 'needs_you'
  }

  return status !== 'idle' ? status : own.includes('working') ? 'working' : 'idle'
}
