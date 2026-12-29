/**
 * What pops up while the app is open: a bot's reply or heartbeat message in
 * its chat, or a message in a room, unless that conversation is on screen.
 * The daemon's push, which only this phone can read, waits a few
 * seconds for a reply nobody saw (heartbeat.rs); with the app open this shows
 * at once, from the event itself, with the bot's name and its words, which
 * never leave the phone. The push that follows for the same chat stays quiet.
 * Like the web app's (`apps/web/src/lib/events.ts`), each bot's Notify me
 * switch silences it.
 */
import { type GatewayEvent, messageSound, type SoundKind } from '@hermes/shared'
import { previewLine } from '../../../web/src/lib/preview'
import { roomNotification } from '../../../web/src/lib/room-notification'
import type { Bot, Room, RoomEvent } from './types'

export interface Notice {
  kind?: SoundKind
  id?: string
  /** The handle of the bot it is from. */
  bot?: string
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

const noticeEvents = new Set([
  'message.complete',
  'hexbot.heartbeat.message',
  'hexbot.checkins.message',
  'approval.request',
  'clarify.request',
  'hexbot.bots.incident',
  'hexbot.rooms.event'
])

/**
 * The notice an event calls for, or null. `open` is the conversation on
 * screen (a section or room id), null when a page covers it.
 */
export function noticeFor(
  event: GatewayEvent,
  context: { bots: Bot[]; rooms: Room[]; open: string | null }
): Notice | null {
  if (!noticeEvents.has(event.type)) return null
  const p = (event.payload ?? {}) as Record<string, unknown>
  const botOf = (name: unknown) => context.bots.find(b => b.name === name)
  const notifies = (bot?: Bot): bot is Bot => !!bot && bot.notify !== false
  if (event.type !== 'hexbot.rooms.event') {
    const bot = botOf(p.bot)
    if (!notifies(bot)) return null
    const title = bot.display_name || bot.name
    const room = typeof p.room_id === 'string' ? p.room_id : null
    const section = typeof p.section_id === 'string' ? p.section_id : null
    const destination = room || section
    if (!destination || destination === context.open) return null
    const target = {
      bot: bot.name,
      ...(typeof p.notice_id === 'string' && { id: p.notice_id }),
      ...(room ? { room } : { section: destination })
    }
    switch (event.type) {
      case 'message.complete':
        if (p.chat !== true || p.status !== 'complete' || p.error || p.interrupted || p.partial)
          return null
        return { ...target, kind: messageSound(p), title, body: body(p.text, 'Finished.') }
      case 'hexbot.heartbeat.message':
      case 'hexbot.checkins.message':
        return { ...target, kind: messageSound(p), title, body: body(p.text, 'New message.') }
      case 'approval.request':
      case 'clarify.request': {
        if (typeof p.request_id !== 'string') return null
        const question = Array.isArray(p.questions) ? p.questions[0]?.question : p.question
        const detail = event.type === 'approval.request' ? p.title || 'Approval needed.' : question
        return { ...target, kind: 'ask', title, body: body(detail, 'Waiting for you.') }
      }
      case 'hexbot.bots.incident': {
        const incident = p.incident as Record<string, unknown> | undefined
        if (!incident || incident.resolved_at || p.notification === 'none') return null
        return {
          ...target,
          kind: 'stopped',
          title: `${title} stopped`,
          body: body(incident.text, 'The bot stopped.')
        }
      }
      default:
        return null
    }
  }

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
    return p.room_id === context.open ? null : { ...asked.notice, kind: 'ask' }
  }
  if (e.kind !== 'message.bot' && e.kind !== 'turn.failed') return null
  if (e.payload?.notification === 'none') return null
  const room = context.rooms.find(r => r.id === p.room_id)
  const bot = botOf(e.actor_id)
  if (!room || room.archived_at || room.discord || p.room_id === context.open || !notifies(bot))
    return null
  const kind = roomNotification(room, e)
  if (kind === 'none' && e.kind === 'turn.failed') return null
  const name = bot.display_name || bot.name
  const notice: Notice = {
    bot: bot.name,
    id: `room-${e.seq}`,
    kind: kind === 'none' ? 'message' : kind,
    title: kind === 'stopped' ? `${name} stopped in ${room.name}` : `${name} in ${room.name}`,
    body: kind === 'stopped' ? body(e.payload?.error, 'The bot stopped.') : body(e.payload?.text, 'New message.'),
    room: room.id
  }
  // Held, not dropped: an older daemon may still wait on you for it.
  if (kind === 'none') {
    held.set(room.id, [...(held.get(room.id) ?? []), { seq: e.seq, notice }].slice(-SEEN_KEPT))
    return null
  }
  return notice
}

/** Chats a notice was shown for while the app was open, and when. */
const shown = new Map<string, number>()
// A room, a card and two rapid replies can all be pending at once. Match
// the daemon's opaque id before falling back to older, unkeyed pushes.
const delivered = new Map<string, number>()
export function noticeKey(device: unknown, conversation: unknown, id: unknown): string | null {
  return typeof id === 'string' ? JSON.stringify([device, conversation, id]) : null
}
export function alreadyDelivered(key: string, now = Date.now()): boolean {
  return now - (delivered.get(key) ?? -Infinity) < 6 * 3600_000
}
export function forgetNotice(key: string): void {
  delivered.delete(key)
}
export function rememberNotice(key: string, now = Date.now()): void {
  delivered.set(key, now)
  if (delivered.size > 512) delivered.delete(delivered.keys().next().value!)
}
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

let onDevice: string | null = null
export function setOnScreen(id: string | null, device: string | null = null): void {
  onScreen = id
  onDevice = device
}
/** When the app last came to the front or its connection came back. */
let settledFrom = 0

export function noticeShown(id: string, now = Date.now()): void {
  shown.set(id, now)
  for (const [key, at] of shown) if (now - at > COVERS_MS) shown.delete(key)
}

/**
 * A room starting to wait on you quiets the push for that wait if you saw
 * its message. A card's push in that room still shows.
 */
export function noteSeen(event: GatewayEvent, notice: Notice | null, now = Date.now()): void {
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
  target: { room?: unknown; section?: unknown; notice?: unknown; device?: unknown },
  now = Date.now()
): boolean {
  const room = target.section === undefined
  const id = room ? target.room : target.section
  if (typeof id !== 'string') return true
  if (id === onScreen && (!onDevice || !target.device || target.device === onDevice)) return false
  const key = noticeKey(target.device, id, target.notice)
  if (key) {
    if (alreadyDelivered(key, now)) return false
    rememberNotice(key, now)
    return true
  }
  const seen = room ? waits : shown
  const at = seen.get(id)
  seen.delete(id)
  return at === undefined || now - at > (room ? ROOM_COVERS_MS : COVERS_MS)
}

export function resetNoticesForTests(): void {
  shown.clear()
  delivered.clear()
  waits.clear()
  seenSeq.clear()
  held.clear()
  settledFrom = 0
  setOnScreen(null)
}
