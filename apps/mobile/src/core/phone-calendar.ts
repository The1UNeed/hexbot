/**
 * The phone's calendar as `hexbot_calendar` reads it (`phone.rs` on the
 * daemon): times in the phone's own zone, written as the other calendars
 * write them. Pure, so it is tested without a phone; `phone.ts` does the
 * native work.
 */

/** A time as a bot writes it: a day, a local time, or an instant. */
export type When =
  | { day: [number, number, number] }
  | { instant: Date }
  | { local: [number, number, number, number, number, number] }

/** The most events one list returns, as the daemon's other calendars. */
export const MAX_EVENTS = 100

export class CalendarError extends Error {}

const fail = (message: string): never => {
  throw new CalendarError(message)
}

export function parseWhen(text: unknown, field: string): When {
  const value = typeof text === 'string' ? text.trim() : ''
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)

  if (day) return { day: [+day[1]!, +day[2]!, +day[3]!] }

  // An offset or Z: one instant everywhere.
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(value) && !Number.isNaN(Date.parse(value)))
    return { instant: new Date(value) }

  const local = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/.exec(value)

  if (local)
    return {
      local: [+local[1]!, +local[2]!, +local[3]!, +local[4]!, +local[5]!, +(local[6] ?? 0)]
    }

  return fail(
    `${field} must be a date like 2026-11-12 or a time like 2026-11-12T09:00, with an offset such as +13:00 if it isn't the phone's own time.`
  )
}

/** The instant a time is on this phone: local times and days in its own zone. */
export function instantOf(when: When): Date {
  if ('instant' in when) return when.instant
  if ('day' in when) return new Date(when.day[0], when.day[1] - 1, when.day[2])

  const [y, m, d, h, mi, s] = when.local

  return new Date(y, m - 1, d, h, mi, s)
}

const pad = (n: number) => String(n).padStart(2, '0')

/** A local time as the tool shows it: 2026-12-08T09:00:00. */
export function localText(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export function dayText(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** What a list covers: from and to as given, or today through the next week. */
export function spanOf(args: { from?: unknown; to?: unknown }, now = new Date()): [Date, Date] {
  const start = args.from ? instantOf(parseWhen(args.from, 'from')) : new Date(now.getFullYear(), now.getMonth(), now.getDate())
  let end: Date

  if (args.to) {
    const to = parseWhen(args.to, 'to')

    // A day as the end includes all of it, however long a clock change makes it.
    end = 'day' in to ? new Date(to.day[0], to.day[1] - 1, to.day[2] + 1) : instantOf(to)
  } else end = new Date(start.getTime() + 7 * 86_400_000)

  if (end <= start) fail('to must be after from')
  if (end.getTime() - start.getTime() > 366 * 86_400_000) fail('Ask for a year or less at a time.')

  return [start, end]
}

export interface PhoneEvent {
  allDay?: boolean
  calendarId: string
  endDate: Date | string
  id: string
  location?: null | string
  notes?: null | string
  recurrenceRule?: unknown
  startDate: Date | string
  title?: null | string
  url?: null | string
}

const asDate = (value: Date | string) => (value instanceof Date ? value : new Date(value))

const utcDayText = (date: Date) =>
  `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`

/** One event as the tool shows events. */
export function eventJson(event: PhoneEvent, calendarName: string) {
  const start = asDate(event.startDate)
  const end = asDate(event.endDate)
  const allDay = Boolean(event.allDay)
  // A whole day ends at its last day, which the tool includes.
  const last = allDay ? new Date(Math.max(start.getTime(), end.getTime() - 1)) : end
  // Android keeps whole days at UTC midnight; iOS at the phone's own midnight.
  const utc = allDay && start.getUTCHours() === 0 && start.getUTCMinutes() === 0 && start.getUTCSeconds() === 0
  const day = utc ? utcDayText : dayText
  const description = (event.notes ?? '').trim()

  return {
    all_day: allDay,
    attendees: [],
    calendar: event.calendarId,
    calendar_name: calendarName,
    description: description.length > 4000 ? `${description.slice(0, 4000)}…` : description,
    end: allDay ? day(last) : localText(end),
    id: event.id,
    link: event.url ?? '',
    location: event.location ?? '',
    meeting_link: '',
    organizer: '',
    repeats: Boolean(event.recurrenceRule),
    start: allDay ? day(start) : localText(start),
    title: (event.title ?? '').trim() || '(No title)'
  }
}

/** Whether an event holds every word of a query, case ignored. */
export function mentions(event: ReturnType<typeof eventJson>, query: unknown): boolean {
  const words = (typeof query === 'string' ? query : '').toLowerCase().split(/\s+/).filter(Boolean)
  const text = `${event.title} ${event.location} ${event.description}`.toLowerCase()

  return words.every(word => text.includes(word))
}

/** The start, end and whole-day flag a change sets, from what the bot wrote. */
export function timesOf(
  args: { end?: unknown; start?: unknown; time_zone?: unknown },
  zone: string,
  was?: { allDay: boolean; end: Date; start: Date }
): null | { allDay: boolean; end: Date; start: Date } {
  if (typeof args.time_zone === 'string' && args.time_zone.trim() && args.time_zone.trim() !== zone)
    fail(
      `The phone writes times in its own zone, ${zone}. Give the time in that zone, or with an offset such as +13:00.`
    )

  if (!args.start) {
    if (args.end) fail('Pass start with end.')

    return null
  }

  const start = parseWhen(args.start, 'start')
  const end = args.end ? parseWhen(args.end, 'end') : null

  if (end && 'day' in start !== 'day' in end)
    fail('start and end must be written the same way: both dates, or both times.')

  if ('day' in start) {
    const first = instantOf(start)
    let days = end ? Math.round((instantOf(end).getTime() - first.getTime()) / 86_400_000) : null

    // A move keeps an all-day event as many days long.
    if (days === null && was?.allDay)
      days = Math.max(Math.round((was.end.getTime() - was.start.getTime()) / 86_400_000) - 1, 0)

    if ((days ?? 0) < 0) fail('end must be after start')

    return {
      allDay: true,
      end: new Date(first.getFullYear(), first.getMonth(), first.getDate() + (days ?? 0), 23, 59, 59),
      start: first
    }
  }

  const from = instantOf(start)
  const to = end
    ? instantOf(end)
    : was && !was.allDay
      ? new Date(from.getTime() + (was.end.getTime() - was.start.getTime()))
      : new Date(from.getTime() + 3_600_000)

  if (to <= from) fail('end must be after start')

  return { allDay: false, end: to, start: from }
}

/**
 * Whole days as Android writes them: UTC midnights, the end the midnight after
 * the last day. iOS keeps the phone's own midnights.
 */
export function utcDays(times: { end: Date; start: Date }): { end: Date; start: Date } {
  return {
    end: new Date(Date.UTC(times.end.getFullYear(), times.end.getMonth(), times.end.getDate() + 1)),
    start: new Date(Date.UTC(times.start.getFullYear(), times.start.getMonth(), times.start.getDate()))
  }
}
