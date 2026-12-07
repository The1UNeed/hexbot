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
    return { title: bot!.display_name || bot!.name, body: body(p.text, 'Finished.'), section: p.section_id }
  }
  if (event.type === 'hexbot.heartbeat.message' || event.type === 'hexbot.checkins.message') {
    const bot = botOf(p.bot)
    if (typeof p.section_id !== 'string' || p.section_id === context.open || !notifies(bot))
      return null
    return { title: bot!.display_name || bot!.name, body: body(p.text, 'New message.'), section: p.section_id }
  }
  if (event.type === 'hexbot.rooms.event') {
    const e = p.event as RoomEvent | undefined
    if (!e || e.kind !== 'message.bot' || typeof p.room_id !== 'string') return null
    const room = context.rooms.find(r => r.id === p.room_id)
    const bot = botOf(e.actor_id)
    if (!room || room.archived_at || room.discord || p.room_id === context.open || !notifies(bot))
      return null
    return {
      title: `${bot!.display_name || bot!.name} in ${room.name}`,
      body: body(e.payload?.text, 'New message.'),
      room: room.id
    }
  }
  return null
}

/** Conversations a notice was shown for while the app was open, and when. */
const shown = new Map<string, number>()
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

/** The app came to the front, or its connection came back: what replays now is old. */
export function settleFrom(now = Date.now()): void {
  settledFrom = now
}

/** Whether a notice may show now, past the replay after a return. */
export const settled = (now = Date.now()) => now - settledFrom >= SETTLE_MS

/**
 * Whether the daemon's push for `section` shows while the app is open: not
 * when the conversation is on screen, or for the one push that follows a
 * notice that just showed for it.
 */
export function remoteShows(section: unknown, now = Date.now()): boolean {
  if (typeof section !== 'string') return true
  if (section === onScreen) return false
  const at = shown.get(section)
  shown.delete(section)
  return at === undefined || now - at > COVERS_MS
}

export function resetNoticesForTests(): void {
  shown.clear()
  settledFrom = 0
  onScreen = null
}
