/**
 * Each bot's chat held in memory, and on disk (chat-disk.ts), so opening it
 * shows it at once (as the web app does in `apps/web/src/stores/sections.ts`).
 * Chats are read ahead with `hexbot.sections.history`, which starts no bot,
 * and every read sends the daemon's cursor, so only rows newer than the ones
 * held come over. A daemon with `history_pages` sends a long chat's newest
 * rows only; `before` then pages back through the rest as the person scrolls.
 */
import type { Bot } from './types'

export interface HeldRows {
  rows: unknown[]
  /** The daemon's cursor for the end of `rows`. */
  cursor?: string
  /** False when `rows` are only the newest part of the history. */
  complete: boolean
  /**
   * Where the rows before these end, on a daemon with `history_pages`, so
   * Load earlier reads the page before them. Absent once trimming took rows
   * from the front: a read then starts over from the newest rows.
   */
  before?: string
  /** When the chat was last opened here; a chat only read ahead ranks below, by its bot's place. */
  touched: number
  /** Whole and within the budget, measured once: trimming leaves it be. */
  fits?: boolean
}

export interface HistoryRead {
  messages?: unknown[]
  history_cursor?: string
  history_delta?: boolean
  /** Null or absent when the rows are the whole history. */
  history_before?: string | null
}

/** How many rows a chat opens on, and each Load earlier adds, on a daemon with `history_pages`. */
export const OPEN_ROWS = 100

const PART_ROWS = 500
const PART_BYTES = 512 * 1024
/** Whole histories kept for the chats opened most recently; the rest keep their newest part. */
export const WHOLE = 4

/** The newest rows that fit the budget; one oversized row cannot take it all. */
export function newestPart(rows: unknown[]): unknown[] {
  let bytes = 2
  const kept: unknown[] = []
  for (const row of rows.slice(-PART_ROWS).reverse()) {
    const size = JSON.stringify(row).length + 1
    if (bytes + size > PART_BYTES) break
    bytes += size
    kept.push(row)
  }
  return kept.reverse()
}

/**
 * The cursor to send: rows that are the whole history, or the newest rows
 * with a page to go back to, can take what follows them.
 */
export function cursorFor(held: HeldRows | undefined, partial = false): string | undefined {
  return held && (partial || held.complete || held.before) ? held.cursor : undefined
}

/** Whether Load earlier can read rows before the held ones. */
export const hasEarlierRows = (held: HeldRows | undefined) => Boolean(held && !held.complete && held.before)

/** What is held after the page before `held` was read. */
export function afterEarlier(held: HeldRows, page: HistoryRead): HeldRows {
  return {
    ...held,
    rows: [...(page.messages ?? []), ...held.rows],
    complete: !page.history_before,
    before: page.history_before ?? undefined,
    fits: undefined
  }
}

/** What is held after a read that sent `sent` as its cursor. */
export function afterRead(
  held: HeldRows | undefined,
  read: HistoryRead,
  sent: string | undefined,
  touched: number
): HeldRows {
  const appended = read.messages ?? []
  const delta = Boolean(held && sent && read.history_delta)
  if (delta)
    return {
      rows: [...held!.rows, ...appended],
      cursor: read.history_cursor,
      complete: held!.complete,
      ...(held!.before && { before: held!.before }),
      touched
    }
  return {
    rows: appended,
    cursor: read.history_cursor,
    complete: !read.history_before,
    ...(read.history_before && { before: read.history_before }),
    touched
  }
}

/** Rows that take the rows after them: a whole history, or its newest exchanges with a page back. */
const based = (held: HeldRows) => Boolean(held.complete || held.before)

/** Keep `held` under `chat`, and trim whole histories past the most recent few. */
export function keep(map: Map<string, HeldRows>, chat: string, held: HeldRows): void {
  const part = newestPart(held.rows)
  const fits = part.length === held.rows.length
  map.set(chat, based(held) || fits ? { ...held, fits } : trimmed(held, part))
  // Only whole chats too big for the budget are trimmed, so none is measured twice.
  const whole = [...map]
    .filter(([, item]) => based(item) && !item.fits)
    .sort(([, a], [, b]) => b.touched - a.touched)
  for (const [key, item] of whole.slice(WHOLE)) map.set(key, trimmed(item, newestPart(item.rows)))
}

/** The newest part of `held`: its page back no longer starts where the rows do. */
export function trimmed(held: HeldRows, part = newestPart(held.rows)): HeldRows {
  const { before: _before, ...rest } = held
  return { ...rest, complete: false, rows: part, fits: false }
}

/** The bots in the order a person reaches for them: the primary bot, then the list's order. */
export function prefetchOrder(bots: Bot[]): Bot[] {
  return [...bots.filter(bot => bot.primary), ...bots.filter(bot => !bot.primary)]
}

/** The primary bot and the next few, as many chats as stay whole. */
export const READ_AHEAD = WHOLE + 1

/**
 * The bots whose chats are read ahead. With no cursor a read is the whole
 * history, so after a cold start only the bots a person reaches for first are
 * read; a chat already held reads only what is new, so it is always kept current.
 */
export function readAhead(bots: Bot[], holds: (bot: Bot) => boolean): Bot[] {
  return prefetchOrder(bots).filter((bot, index) => index < READ_AHEAD || holds(bot))
}

/** A bot that wrote, or finished working, has something new in its chat. */
export const fingerprint = (bot: Bot) =>
  `${bot.last_activity_at ?? ''}:${bot.status ?? ''}:${(bot.sections_recent ?? [])
    .map(section => `${section.id}@${section.updated_at ?? ''}`)
    .join(',')}`
