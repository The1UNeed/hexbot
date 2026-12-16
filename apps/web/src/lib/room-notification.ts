import type { Room, RoomEvent } from './types'

/** New daemons classify room messages with select_responders. For older
 * ones, check the room handles so a bot asking a teammate stays quiet. */
export function roomNotification(
  room: Room,
  event: RoomEvent
): 'message' | 'done' | 'ask' | 'stopped' | 'none' {
  const { actor_id: speaker, payload } = event
  const kind = payload?.notification

  if (event.kind === 'turn.failed') {
    return kind === 'stopped' ? 'stopped' : 'none'
  }

  if (kind === 'message' || kind === 'done' || kind === 'ask' || kind === 'none') {
    return kind
  }

  if (Array.isArray(payload?.to) && payload.to.length) {
    return 'none'
  }

  if (typeof payload?.text !== 'string') {
    return 'message'
  }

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

  if (tagged.has('user') || people.some(person => tagged.has(person))) {
    return 'ask'
  }

  const own = typeof speaker === 'string' ? speaker.toLowerCase() : ''

  if (bots.some(bot => bot !== own && tagged.has(bot))) {
    return 'none'
  }

  return payload.text.includes('?') && /\b(user|human|you)\b/i.test(payload.text)
    ? 'ask'
    : 'message'
}
