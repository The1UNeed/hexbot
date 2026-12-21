/**
 * Calendar, location and Apple Health start off for each pairing.
 * With local permission, the phone offers what it shares on its
 * own connection (`hexbot.computers.attach`), and answers the daemon's
 * requests for it there while Hexbot is open. A position is read when a bot
 * asks and never kept.
 */
import AsyncStorage from '@react-native-async-storage/async-storage'
import { Platform } from 'react-native'
import { phoneName } from './phone-name'

import {
  CalendarError,
  eventJson,
  MAX_EVENTS,
  mentions,
  spanOf,
  timesOf,
  utcDays
} from './phone-calendar'

const healthTypes = {
  health_steps: 'Steps',
  health_sleep: 'Sleep',
  health_heart_rate: 'Heart rate',
  health_workouts: 'Workouts',
  health_active_energy: 'Active energy',
  health_distance: 'Walking and running distance',
  health_weight: 'Weight'
} as const
type HealthType = keyof typeof healthTypes
const healthKeys = Object.keys(healthTypes) as HealthType[]
export const healthCategories = ['health', ...healthKeys] as const
type HealthCategory = (typeof healthCategories)[number]

export function healthService(category: HealthCategory) {
  return category === 'health' ? 'phone_health' : category
}

export function isHealthService(id: string) {
  return healthCategories.some(category => healthService(category) === id)
}

export function healthLabel(category: HealthCategory) {
  return category === 'health' ? 'Today’s summary' : healthTypes[category]
}

function sharesHealth(shares: PhoneShares, category: HealthCategory) {
  return Platform.OS === 'ios' && shares.appleHealth === true && shares[category] === true
}

interface HealthModule {
  request(category: HealthType): Promise<void>
  read(category: HealthType, start: number, end: number): Promise<unknown>
}
async function nativeHealth() {
  const { requireOptionalNativeModule } = await import('expo')
  const module = requireOptionalNativeModule<HealthModule>('HexbotHealth')
  if (Platform.OS !== 'ios' || !module)
    throw new CalendarError('Apple Health requires the Hexbot iOS app with Health access.')
  return module
}

export type PhoneShares = Partial<Record<HealthCategory, boolean>> & {
  appleHealth?: boolean
  calendar: boolean
  location: boolean
}

// Loaded only when the phone shares something, so nothing native loads before.
const nativeCalendar = () => import('expo-calendar/legacy')
const nativeLocation = () => import('expo-location')

const key = (pairing: string) => `hexbot.phone.shares.${pairing}`
async function healthKit() {
  if (Platform.OS !== 'ios') throw new Error('Apple Health requires iOS.')
  const { requireNativeModule } = await import('expo')
  return requireNativeModule<{
    requestAccess(): Promise<void>
    today(): Promise<Record<string, number>>
  }>('HexbotHealth')
}
const OFF: PhoneShares = { calendar: false, location: false }

type Rpc = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>

/** Whether this kind of phone can share at all: never the browser preview. */
export function canShare(): boolean {
  try {
    return Platform.OS === 'ios' || Platform.OS === 'android'
  } catch {
    return false
  }
}

export async function loadShares(pairing = ''): Promise<PhoneShares> {
  if (!canShare()) return OFF
  try {
    const saved = JSON.parse(
      (await AsyncStorage.getItem(key(pairing))) ?? '{}'
    ) as Partial<PhoneShares>

    const result: PhoneShares = {
      calendar: saved.calendar === true,
      location: saved.location === true
    }
    if (Platform.OS === 'ios') {
      for (const key of healthCategories) if (saved[key] === true) result[key] = true
      // Before the master switch, each category stood on its own.
      if (typeof saved.appleHealth === 'boolean') result.appleHealth = saved.appleHealth
      else if (healthCategories.some(key => result[key])) result.appleHealth = true
    }
    return result
  } catch {
    return OFF
  }
}

/**
 * Turns one on or off. Turning on asks the phone first; a refusal leaves it
 * off and says where to allow it.
 */
export async function setShare(
  what: keyof PhoneShares,
  on: boolean,
  current: PhoneShares,
  pairing = ''
): Promise<PhoneShares> {
  const next = { ...current, [what]: on }
  if (on) {
    if (what === 'appleHealth') {
      // Pausing keeps the category choices. Only choosing a category asks iOS.
      if (Platform.OS !== 'ios') throw new Error('Apple Health requires iOS.')
    } else if (what === 'calendar' || what === 'location') {
      const { granted } =
        what === 'calendar'
          ? await (await nativeCalendar()).requestCalendarPermissionsAsync()
          : await (await nativeLocation()).requestForegroundPermissionsAsync()

      if (!granted)
        throw new Error(
          what === 'calendar'
            ? 'The phone did not let Hexbot see its calendar. Allow it in the phone’s Settings, then try again.'
            : 'The phone did not let Hexbot see where it is. Allow it in the phone’s Settings, then try again.'
        )
    } else {
      if (!current.appleHealth) throw new Error('Turn on Apple Health first.')
      if (what === 'health') await (await healthKit()).requestAccess()
      else await (await nativeHealth()).request(what)
    }
  }

  await AsyncStorage.setItem(key(pairing), JSON.stringify(next))

  return next
}

/** Tells the daemon what this phone shares now; with nothing, it withdraws. */
export async function offerPhone(rpc: Rpc, shares: PhoneShares): Promise<void> {
  if (!canShare()) return
  await rpc('hexbot.computers.attach', {
    name: phoneName(),
    os: Platform.OS === 'ios' ? 'iOS' : 'Android',
    ...Object.fromEntries(
      healthCategories.filter(key => sharesHealth(shares, key)).map(key => [healthService(key), true])
    ),
    phone_calendar: shares.calendar,
    ...(shares.calendar && { calendar_zone: zone() }),
    phone_location: shares.location
  })
}

const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

async function eventCalendars(Calendar: Awaited<ReturnType<typeof nativeCalendar>>) {
  const all = await Calendar.getCalendarsAsync(Calendar.EntityTypes.EVENT)

  return all.filter(c => c.isVisible !== false)
}

/** The start, end and zone the phone stores an event's times in. */
function written(times: { allDay: boolean; end: Date; start: Date }) {
  if (times.allDay && Platform.OS === 'android') {
    const days = utcDays(times)

    return { endDate: days.end, startDate: days.start, timeZone: 'UTC' }
  }

  return { endDate: times.end, startDate: times.start, timeZone: zone() }
}

async function calendarAction(action: string, args: Record<string, unknown>): Promise<unknown> {
  const Calendar = await nativeCalendar()
  const calendars = await eventCalendars(Calendar)
  const name = (id: string) => calendars.find(c => c.id === id)?.title ?? 'Calendar'
  const writable = calendars.filter(c => c.allowsModifications)

  switch (action) {
    case 'calendars':
      return {
        calendars: calendars.map(c => ({
          can_edit: c.allowsModifications,
          id: c.id,
          name: c.title,
          primary: c.id === (writable.find(w => w.isPrimary) ?? writable[0])?.id,
          shown: true,
          time_zone: zone()
        })),
        time_zone: zone()
      }

    case 'list': {
      const [start, end] = spanOf(args)
      const max = Math.min(Math.max(Number(args.max) || 25, 1), MAX_EVENTS)
      const chosen = typeof args.calendar === 'string' && args.calendar && args.calendar !== 'primary'
        ? calendars.filter(c => c.id === args.calendar)
        : calendars

      if (typeof args.calendar === 'string' && args.calendar && args.calendar !== 'primary' && !chosen.length)
        throw new CalendarError('The phone has no such calendar. calendars lists them.')

      const events = chosen.length
        ? (await Calendar.getEventsAsync(chosen.map(c => c.id), start, end))
            .map(e => eventJson(e, name(e.calendarId)))
            .filter(e => mentions(e, args.query))
            .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))
        : []

      return { events: events.slice(0, max), more: events.length > max, time_zone: zone() }
    }

    case 'create': {
      if (typeof args.title !== 'string' || !args.title.trim()) throw new CalendarError('An event needs a title.')
      if (Array.isArray(args.attendees) && args.attendees.length)
        throw new CalendarError(
          "The phone's calendar can't invite guests. Leave attendees out, or use the user's Google or Outlook calendar."
        )
      const target =
        typeof args.calendar === 'string' && args.calendar && args.calendar !== 'primary'
          ? writable.find(c => c.id === args.calendar)
          : (writable.find(c => c.isPrimary) ?? writable[0])

      if (!target) throw new CalendarError('The phone has no calendar Hexbot can add events to.')
      const times = timesOf(args, zone())

      if (!times) throw new CalendarError('An event needs a start.')
      const id = await Calendar.createEventAsync(target.id, {
        allDay: times.allDay,
        location: typeof args.location === 'string' ? args.location : undefined,
        notes: typeof args.description === 'string' ? args.description : undefined,
        title: args.title,
        ...written(times)
      })

      return { calendar: target.id, id, link: '' }
    }

    case 'update': {
      if (Array.isArray(args.attendees)) throw new CalendarError("The phone's calendar can't change guests. Leave attendees out.")
      const was = await Calendar.getEventAsync(String(args.id)).catch(() => null)

      if (!was) throw new CalendarError('The phone has no event with that id. list shows them.')
      // The id is the series: a new time would move every date of it.
      if ((args.start || args.end) && was.recurrenceRule)
        throw new CalendarError(
          "That event repeats, and a new time would move every date of it. Change a repeating event's time in the phone's calendar app; its title, place and notes can change here."
        )
      const times = timesOf(args, zone(), {
        allDay: Boolean(was.allDay),
        end: new Date(was.endDate),
        start: new Date(was.startDate)
      })
      const change: Record<string, unknown> = {}

      if (typeof args.title === 'string') change.title = args.title
      if (typeof args.location === 'string') change.location = args.location
      if (typeof args.description === 'string') change.notes = args.description
      if (times) Object.assign(change, { allDay: times.allDay, ...written(times) })
      if (!Object.keys(change).length) throw new CalendarError('Name what to change.')
      // A repeating event changes in every occurrence.
      await Calendar.updateEventAsync(was.id, change, { futureEvents: true })

      return { calendar: was.calendarId, id: was.id, link: '' }
    }

    case 'delete': {
      const was = await Calendar.getEventAsync(String(args.id)).catch(() => null)

      if (!was) throw new CalendarError('The phone has no event with that id. list shows them.')
      const actual = (was.title ?? '').trim()

      if (actual.toLowerCase() !== String(args.title ?? '').trim().toLowerCase())
        throw new CalendarError(
          `That id is the event "${actual}", not "${String(args.title ?? '').trim()}". Pass its title to delete it.`
        )
      await Calendar.deleteEventAsync(was.id, { futureEvents: true })

      return { deleted: true, title: actual }
    }

    default:
      throw new CalendarError('Unknown calendar action.')
  }
}

async function where(): Promise<unknown> {
  const Location = await nativeLocation()
  const position = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced })
  const { latitude, longitude, accuracy } = position.coords
  const place = await Location.reverseGeocodeAsync({ latitude, longitude })
    .then(found => found[0] ?? null)
    .catch(() => null)

  return {
    accuracy_m: accuracy === null ? null : Math.round(accuracy),
    at: new Date(position.timestamp).toISOString(),
    latitude: Math.round(latitude * 1e5) / 1e5,
    longitude: Math.round(longitude * 1e5) / 1e5,
    place: place && {
      city: place.city ?? '',
      country: place.country ?? '',
      name: place.name ?? '',
      neighborhood: place.district ?? '',
      postcode: place.postalCode ?? '',
      region: place.region ?? '',
      street: [place.streetNumber, place.street].filter(Boolean).join(' '),
      time_zone: place.timezone ?? zone()
    }
  }
}

/**
 * Runs one request the daemon sent this phone and answers it, checked
 * against what the phone shares now, whatever the daemon thought.
 */
export async function answerPhone(
  rpc: Rpc,
  payload: Record<string, unknown>,
  shares: PhoneShares,
  current: () => PhoneShares = () => shares
): Promise<void> {
  const id = typeof payload.request_id === 'string' ? payload.request_id : null

  if (!id || payload.kind !== 'phone') return
  const app = payload.app
  const action = typeof payload.action === 'string' ? payload.action : ''
  const args =
    payload.args && typeof payload.args === 'object'
      ? (payload.args as Record<string, unknown>)
      : {}
  let body: { error?: string; result?: unknown }

  try {
    if (app === 'calendar') {
      if (!shares.calendar) throw new CalendarError('This phone does not share its calendar now.')
      body = { result: await calendarAction(action, args) }
      if (!current().calendar) throw new Error('Calendar sharing stopped.')
    } else if (app === 'health') {
      if (!sharesHealth(shares, 'health') || !sharesHealth(current(), 'health'))
        throw new Error('This iPhone is not sharing Apple Health.')
      if (action !== 'today') throw new Error('Only today’s summary is available.')
      const summary = await (await healthKit()).today()
      if (!sharesHealth(current(), 'health')) throw new Error('Apple Health sharing stopped.')
      if (!Object.keys(summary).length)
        throw new Error('No readings available today. Check access in Health on your iPhone.')
      body = { result: { ...summary, time_zone: zone() } }
    } else if (app === 'location') {
      if (!shares.location) throw new CalendarError('This phone does not share where it is now.')
      if (action !== 'where') throw new CalendarError('Unknown location action.')
      body = { result: await where() }
      if (!current().location) throw new Error('Location sharing stopped.')
    } else if (typeof app === 'string' && healthKeys.includes(app as HealthType)) {
      const key = app as HealthType
      if (!sharesHealth(shares, key) || !sharesHealth(current(), key))
        throw new CalendarError('This device does not share this Health category.')
      if (action !== 'samples') throw new CalendarError('Apple Health is read-only.')
      const end = args.end == null ? Date.now() : Date.parse(String(args.end))
      const start = args.start == null ? end - 86400000 : Date.parse(String(args.start))
      if (!Number.isFinite(end - start) || start >= end || end - start > 31 * 86400000)
        throw new CalendarError('Choose a time range of up to 31 days.')
      body = { result: await (await nativeHealth()).read(key, start, end) }
      if (!sharesHealth(current(), key)) throw new Error('Apple Health sharing stopped.')
    } else throw new CalendarError('This phone does not offer that service.')
  } catch (error) {
    body = {
      error: error instanceof Error ? error.message.slice(0, 2000) : 'The phone could not do that.'
    }
  }

  await rpc('hexbot.computers.reply', { request_id: id, ...body })
}
