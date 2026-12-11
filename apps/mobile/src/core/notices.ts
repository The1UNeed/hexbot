/**
 * What pops up while the app is open: a bot's reply or heartbeat message in
 * its chat, or a message in a room, unless that conversation is on screen.
 * The daemon's push, which names no bot and holds no message, waits a few
 * seconds for a reply nobody saw (heartbeat.rs); with the app open this shows
 * at once, from the event itself, with the bot's name and its words, which
 * never leave the phone. The push that follows for the same chat stays quiet.
 * Like the web app's (`apps/web/src/lib/events.ts`), each bot's Notify me
 * switch silences it.
 */
import type { GatewayEvent } from '@hermes/shared'
import { previewLine } from '../../../web/src/lib/preview'
import type { Bot, Room, RoomEvent } from './types'

export interface Notice {
  title: string
  body: string
  /** The bot chat or room a tap opens. */
  section?: string
  room?: string
}

/** A notification shows a few lines; the whole message is in the chat. */
const BODY = 300
/**
 * Quiet this long after the app comes to the front or its connection comes
 * back, while missed events replay: the push already told of those.
 */
export const SETTLE_MS = 3000
/**
 * A notice keeps the push for the same message quiet, for this long: that
 * push comes a few seconds after it (heartbeat.rs). It quiets one push only,
 * so a card's push that follows in the same chat still shows.
 */
const COVERS_MS = 20_000
/**
 * A room's push, for a bot waiting on you or a question card, comes half a
 * minute after the message it is about (heartbeat.rs), so a wait covers it longer.
 */
const ROOM_COVERS_MS = 60_000

const body = (text: unknown, fallback: string) => {
  const line = typeof text === 'string' ? previewLine(text.trim()) : ''
  return (line.length > BODY ? `${line.slice(0, BODY - 1)}…` : line) || fallback
}

/**
 * The notice an event calls for, or null. `open` is the conversation on
 * screen (a section or room id), null when a page covers it.
 */
export function noticeFor(
  event: GatewayEvent,
  context: { bots: Bot[]; rooms: Room[]; open: string | null }
): Notice | null {
  const p = (event.payload ?? {}) as Record<string, unknown>
  const botOf = (name: unknown) => context.bots.find(b => b.name === name)
  const notifies = (bot?: Bot) => Boolean(bot) && bot!.notify !== false
  if (event.type === 'message.complete') {
    // A reply in a bot's own chat; a failed or stopped turn shows in the chat.
    if (p.chat !== true || p.status !== 'complete' || p.error || typeof p.section_id !== 'string')
      return null
    const bot = botOf(p.bot)
    if (p.section_id === context.open || !notifies(bot)) return null
    return {
      title: bot!.display_name || bot!.name,
      body: body(p.text, 'Finished.'),
      section: p.section_id
    }
  }
  if (event.type === 'hexbot.heartbeat.message' || event.type === 'hexbot.checkins.message') {
    const bot = botOf(p.bot)
    if (typeof p.section_id !== 'string' || p.section_id === context.open || !notifies(bot))
      return null
    return {
      title: bot!.display_name || bot!.name,
      body: body(p.text, 'New message.'),
      section: p.section_id
    }
  }
  if (event.type === 'hexbot.rooms.event') {
    const e = p.event as RoomEvent | undefined
    if (!e || typeof p.room_id !== 'string') return null
    // A daemon that waited on you for a message held back below: it is yours after all.
    if (e.kind === 'waiting.human') {
      const kept = held.get(p.room_id) ?? []
      const asked = kept.find(item => item.seq === Number(e.payload?.trigger_seq))
      if (!asked) return null
      held.set(
        p.room_id,
        kept.filter(item => item !== asked)
      )
      return p.room_id === context.open ? null : asked.notice
    }
    if (e.kind !== 'message.bot') return null
    const room = context.rooms.find(r => r.id === p.room_id)
    const bot = botOf(e.actor_id)
    if (!room || room.archived_at || room.discord || p.room_id === context.open || !notifies(bot))
      return null
    const notice = {
      title: `${bot!.display_name || bot!.name} in ${room.name}`,
      body: body(e.payload?.text, 'New message.'),
      room: room.id
    }
    // Held, not dropped: an older daemon may still wait on you for it.
    if (asksABot(room, e.actor_id, e.payload)) {
      held.set(room.id, [...(held.get(room.id) ?? []), { seq: e.seq, notice }].slice(-SEEN_KEPT))
      return null
    }
    return notice
  }
  return null
}

/**
 * Whether a bot's room message asks another bot and no person, as the daemon
 * routes it (`select_responders` in rooms.rs): that bot answers, not the user.
 * A bot its question tool asked (`payload.to`) answers whoever else it tags.
 */
function asksABot(
  room: Room,
  speaker: unknown,
  payload: RoomEvent['payload'] | undefined
): boolean {
  if (Array.isArray(payload?.to) && payload.to.length) return true
  if (typeof payload?.text !== 'string') return false
  // `@handle` after anything but a letter, digit, `_` or `-`, as `typed_handles` reads it
  // (Rust's alphanumeric is Unicode Alphabetic or a number, marks included).
  const tagged = new Set(
    [...payload.text.matchAll(/(?:^|[^\p{Alphabetic}\p{N}_-])@([\p{Alphabetic}\p{N}_-]+)/gu)].map(
      m => m[1]!.toLowerCase()
    )
  )
  const here = (kind: 'bot' | 'human') =>
    (room.members ?? []).filter(m => m.member_kind === kind && m.left_at == null)
  const bots = here('bot').map(m => m.member_id.toLowerCase())
  // A person goes by their id, or by a one-word name; a bot here keeps its own handle (`person_handles`).
  const people = here('human')
    .flatMap(m => {
      const name = (m.display_name ?? '').trim().toLowerCase()
      return /^[\p{Alphabetic}\p{N}_-]+$/u.test(name)
        ? [m.member_id.toLowerCase(), name]
        : [m.member_id.toLowerCase()]
    })
    .filter(handle => !bots.includes(handle))
  if (tagged.has('user') || people.some(person => tagged.has(person))) return false
  const own = typeof speaker === 'string' ? speaker.toLowerCase() : ''
  return bots.some(bot => bot !== own && tagged.has(bot))
}

/** Chats a notice was shown for while the app was open, and when. */
const shown = new Map<string, number>()
/** Rooms that started waiting on you while the app was open, and when. */
const waits = new Map<string, number>()
/** Each room's recent bot messages held back as asking another bot, with their notices. */
const held = new Map<string, { seq: number; notice: Notice }[]>()
/** Each room's recent bot messages you saw land, in a notice or on screen, newest last. */
const seenSeq = new Map<string, number[]>()
/** Bot messages a room remembers as seen: more than a turn's worth of bots. */
const SEEN_KEPT = 20
/** The conversation on screen, a section or room id; null under a page or on the list. */
let onScreen: string | null = null

export function setOnScreen(id: string | null): void {
  onScreen = id
}
/** When the app last came to the front or its connection came back. */
let settledFrom = 0

export function noticeShown(id: string, now = Date.now()): void {
  shown.set(id, now)
  for (const [key, at] of shown) if (now - at > COVERS_MS) shown.delete(key)
}

/**
 * Note what an event the open app saw keeps quiet: a chat's notice, the
 * push for that reply; a room starting to wait on you, the push for that
 * wait. A room's other messages have no push, so their notices quiet none
 * and a card's push in that room still shows.
 */
export function noteSeen(event: GatewayEvent, notice: Notice | null, now = Date.now()): void {
  if (notice?.section) noticeShown(notice.section, now)
  const p = (event.payload ?? {}) as Record<string, unknown>
  const e = p.event as RoomEvent | undefined
  if (event.type !== 'hexbot.rooms.event' || typeof p.room_id !== 'string') return
  if (e?.kind === 'message.bot' && (notice?.room === p.room_id || onScreen === p.room_id))
    seenSeq.set(p.room_id, [...(seenSeq.get(p.room_id) ?? []), e.seq].slice(-SEEN_KEPT))
  // Only a wait for a message you saw quiets its push, whoever spoke after it.
  else if (
    e?.kind === 'waiting.human' &&
    (notice?.room === p.room_id || seenSeq.get(p.room_id)?.includes(Number(e.payload?.trigger_seq)))
  )
    waits.set(p.room_id, now)
  // Answered, the wait pushes nothing: a card's push there later still shows.
  else if (e?.kind === 'message.user') waits.delete(p.room_id)
}

/**
 * The app came to the front, or its connection came back: what replays now
 * is old. A wait may have been answered meanwhile, unseen: none quiets a push.
 */
export function settleFrom(now = Date.now()): void {
  settledFrom = now
  waits.clear()
  seenSeq.clear()
  held.clear()
}

/** Whether a notice may show now, past the replay after a return. */
export const settled = (now = Date.now()) => now - settledFrom >= SETTLE_MS

/**
 * Whether the daemon's push to open `target` (its `section` or `room`) shows
 * while the app is open: not when the conversation is on screen, or for the
 * one push that follows a notice that just showed for it.
 */
export function remoteShows(
  target: { room?: unknown; section?: unknown },
  now = Date.now()
): boolean {
  const room = target.section === undefined
  const id = room ? target.room : target.section
  if (typeof id !== 'string') return true
  if (id === onScreen) return false
  const seen = room ? waits : shown
  const at = seen.get(id)
  seen.delete(id)
  return at === undefined || now - at > (room ? ROOM_COVERS_MS : COVERS_MS)
}

export function resetNoticesForTests(): void {
  shown.clear()
  waits.clear()
  seenSeq.clear()
  held.clear()
  settledFrom = 0
  onScreen = null
}
