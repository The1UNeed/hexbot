import { beforeEach, describe, expect, it, vi } from 'vitest'

import { eventJson, instantOf, localText, mentions, parseWhen, spanOf, timesOf, utcDays } from './phone-calendar'

const native = vi.hoisted(() => ({
  calendars: [] as Record<string, unknown>[],
  events: [] as Record<string, unknown>[],
  created: [] as unknown[],
  updated: [] as unknown[],
  deleted: [] as unknown[],
  storage: new Map<string, string>(),
  granted: true
}))

vi.mock('expo', () => ({
  requireNativeModule: () => health,
  requireOptionalNativeModule: () => ({
    request: health.request,
    read: async (category: string, start: number, end: number) => ({
      category,
      start,
      end,
      samples: [{ value: 400, unit: 'count' }]
    })
  })
}))
vi.mock('expo-constants', () => ({ default: { deviceName: 'June’s phone' } }))
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => native.storage.get(key) ?? null,
    setItem: async (key: string, value: string) => void native.storage.set(key, value)
  }
}))
vi.mock('expo-calendar/legacy', () => ({
  EntityTypes: { EVENT: 'event' },
  requestCalendarPermissionsAsync: async () => ({ granted: native.granted }),
  getCalendarsAsync: async () => native.calendars,
  getEventsAsync: async (ids: string[]) => native.events.filter(e => ids.includes(e.calendarId as string)),
  getEventAsync: async (id: string) => {
    const found = native.events.find(e => e.id === id)
    if (!found) throw new Error('no such event')
    return found
  },
  createEventAsync: async (calendar: string, details: unknown) => {
    native.created.push({ calendar, details })
    return 'new-1'
  },
  updateEventAsync: async (...args: unknown[]) => void native.updated.push(args),
  deleteEventAsync: async (...args: unknown[]) => void native.deleted.push(args)
}))
const health = vi.hoisted(() => ({ requestAccess: vi.fn(), request: vi.fn(), today: vi.fn() }))

vi.mock('expo-location', () => ({
  Accuracy: { Balanced: 3 },
  requestForegroundPermissionsAsync: async () => ({ granted: native.granted }),
  getCurrentPositionAsync: async () => ({
    coords: { accuracy: 12.4, latitude: -36.848461, longitude: 174.763336 },
    timestamp: Date.UTC(2026, 11, 7, 1, 0)
  }),
  reverseGeocodeAsync: async () => [
    { city: 'Auckland', country: 'New Zealand', district: 'Ponsonby', name: '1 Queen St', postalCode: '1010', region: 'Auckland', street: 'Queen St', streetNumber: '1', timezone: 'Pacific/Auckland' }
  ]
}))

const { answerPhone, loadShares, offerPhone, setShare } = await import('./phone')

describe('the phone calendar', () => {
  it('reads times as the other calendars write them, in the phone zone', () => {
    expect(parseWhen('2026-12-08', 'start')).toEqual({ day: [2026, 12, 8] })
    expect(parseWhen('2026-12-08T09:30', 'start')).toEqual({ local: [2026, 12, 8, 9, 30, 0] })
    expect(instantOf(parseWhen('2026-12-08T09:30:00+13:00', 'start'))).toEqual(new Date('2026-12-07T20:30:00Z'))
    expect(localText(instantOf(parseWhen('2026-12-08T09:30', 'start')))).toBe('2026-12-08T09:30:00')
    expect(() => parseWhen('tomorrow', 'start')).toThrow(/start must be a date/)
  })

  it('lists a span: a day as the end includes it, and a year at most', () => {
    const [from, to] = spanOf({ from: '2026-12-08', to: '2026-12-08' })
    expect(to.getTime() - from.getTime()).toBe(86_400_000)
    expect(() => spanOf({ from: '2026-12-08', to: '2026-12-07' })).toThrow(/after from/)
    expect(() => spanOf({ from: '2026-01-01', to: '2027-06-01' })).toThrow(/a year or less/)
  })

  it('shows an event with its last whole day included', () => {
    const day = eventJson(
      { allDay: true, calendarId: 'c', endDate: new Date(2026, 11, 26), id: 'e', startDate: new Date(2026, 11, 25), title: 'Holiday' },
      'Home'
    )
    expect(day).toMatchObject({ all_day: true, calendar_name: 'Home', end: '2026-12-25', start: '2026-12-25' })
    const timed = eventJson(
      { calendarId: 'c', endDate: new Date(2026, 11, 8, 10), id: 'f', notes: 'Bring the forms', startDate: new Date(2026, 11, 8, 9), title: '' },
      'Work'
    )
    expect(timed).toMatchObject({ end: '2026-12-08T10:00:00', start: '2026-12-08T09:00:00', title: '(No title)' })
    expect(mentions(timed, 'forms')).toBe(true)
    expect(mentions(timed, 'piano')).toBe(false)
  })

  it('reads and writes whole days as Android keeps them, at UTC midnight', () => {
    const android = eventJson(
      {
        allDay: true,
        calendarId: 'c',
        endDate: new Date(Date.UTC(2026, 11, 26)),
        id: 'a',
        startDate: new Date(Date.UTC(2026, 11, 25)),
        title: 'Holiday'
      },
      'Home'
    )
    expect(android).toMatchObject({ end: '2026-12-25', start: '2026-12-25' })
    const days = utcDays({ end: new Date(2026, 11, 26, 23, 59, 59), start: new Date(2026, 11, 25) })
    expect(days).toEqual({ end: new Date(Date.UTC(2026, 11, 27)), start: new Date(Date.UTC(2026, 11, 25)) })
  })

  it('keeps an event as long when only its start moves, and refuses another zone', () => {
    const was = { allDay: false, end: new Date(2026, 11, 8, 10, 30), start: new Date(2026, 11, 8, 9) }
    const moved = timesOf({ start: '2026-12-09T14:00' }, 'Pacific/Auckland', was)!
    expect(moved.end.getTime() - moved.start.getTime()).toBe(90 * 60_000)
    expect(timesOf({}, 'Pacific/Auckland')).toBeNull()
    expect(() => timesOf({ end: '2026-12-09' }, 'Pacific/Auckland')).toThrow(/Pass start with end/)
    expect(() => timesOf({ start: '2026-12-09T14:00', time_zone: 'Europe/Paris' }, 'Pacific/Auckland')).toThrow(
      /own zone, Pacific\/Auckland/
    )
    expect(() => timesOf({ end: '2026-12-09T10:00', start: '2026-12-09' }, 'Pacific/Auckland')).toThrow(/same way/)
  })
})

describe('what this phone shares', () => {
  const replies: Record<string, unknown>[] = []
  const rpc = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === 'hexbot.computers.reply') replies.push(params!)
    return {} as never
  })
  const ask = (app: string, action: string, args: Record<string, unknown> = {}) =>
    answerPhone(rpc, { action, app, args, kind: 'phone', request_id: 'r1' }, { calendar: true, location: true }).then(
      () => replies.at(-1)!
    )

  beforeEach(() => {
    replies.length = 0
    vi.clearAllMocks()
    native.storage.clear()
    native.granted = true
    native.calendars = [
      { allowsModifications: true, id: 'home', isPrimary: true, isVisible: true, title: 'Home' },
      { allowsModifications: false, id: 'holidays', isVisible: true, title: 'Holidays' }
    ]
    native.events = [
      { calendarId: 'home', endDate: new Date(2026, 11, 8, 10).toISOString(), id: 'e1', startDate: new Date(2026, 11, 8, 9).toISOString(), title: 'Dentist' }
    ]
    native.created.length = 0
    native.updated.length = 0
    native.deleted.length = 0
  })

  it('starts off, and turns on only once the phone allows it', async () => {
    expect(await loadShares()).toEqual({ calendar: false, location: false })
    native.granted = false
    await expect(setShare('calendar', true, { calendar: false, location: false })).rejects.toThrow(/did not let Hexbot/)
    expect(await loadShares()).toEqual({ calendar: false, location: false })
    native.granted = true
    const on = await setShare('location', true, { calendar: false, location: false })
    expect(on).toEqual({ calendar: false, location: true })
    expect(await loadShares()).toEqual(on)
    await offerPhone(rpc, on)
    expect(rpc).toHaveBeenCalledWith('hexbot.computers.attach', {
      name: 'June’s phone',
      os: 'iOS',
      phone_calendar: false,
      phone_location: true
    })
    await offerPhone(rpc, { ...on, calendar: true })
    expect(rpc.mock.calls.at(-1)?.[1]).toMatchObject({
      phone_calendar: true,
      calendar_zone: Intl.DateTimeFormat().resolvedOptions().timeZone
    })
  })

  it('enables Apple Health without opting into any data until a category is chosen', async () => {
    const initial = await loadShares('one')
    await expect(setShare('health_steps', true, initial, 'one')).rejects.toThrow(
      'Turn on Apple Health'
    )
    const enabled = await setShare('appleHealth', true, initial, 'one')
    expect((await loadShares('one')).appleHealth).toBe(true)
    expect(health.requestAccess).not.toHaveBeenCalled()
    expect(health.request).not.toHaveBeenCalled()
    await offerPhone(rpc, enabled)
    expect(rpc.mock.calls.at(-1)?.[1]).toEqual({
      name: 'June’s phone',
      os: 'iOS',
      phone_calendar: false,
      phone_location: false
    })
    health.request.mockRejectedValueOnce(new Error('Unavailable'))
    await expect(setShare('health_steps', true, enabled, 'one')).rejects.toThrow('Unavailable')
    expect(await loadShares('one')).toEqual(enabled)
  })

  it('pauses existing Health shares together and resumes only the saved categories', async () => {
    const saved = { calendar: true, location: true, health: true, health_sleep: true }
    native.storage.set('hexbot.phone.shares.one', JSON.stringify(saved))
    const original = await loadShares('one')
    expect(original.appleHealth).toBe(true)
    await setShare('appleHealth', false, original, 'one')
    const paused = await loadShares('one')
    expect(paused.appleHealth).toBe(false)
    await offerPhone(rpc, paused)
    expect(rpc.mock.calls.at(-1)?.[1]).toEqual({
      name: 'June’s phone',
      os: 'iOS',
      phone_calendar: true,
      calendar_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      phone_location: true
    })
    for (const [app, action] of [
      ['health', 'today'],
      ['health_sleep', 'samples']
    ]) {
      const request = { app, action, kind: 'phone', request_id: 'read' }
      await answerPhone(rpc, request, paused)
      expect(replies.at(-1)?.error).toBeTruthy()
      const current = vi.fn().mockReturnValueOnce(original).mockReturnValue(paused)
      await answerPhone(rpc, request, original, current)
      expect(replies.at(-1)).toEqual({ request_id: 'read', error: 'Apple Health sharing stopped.' })
    }
    await setShare('appleHealth', true, paused, 'one')
    await offerPhone(rpc, await loadShares('one'))
    expect(rpc.mock.calls.at(-1)?.[1]).toEqual({
      name: 'June’s phone',
      os: 'iOS',
      phone_calendar: true,
      calendar_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      phone_location: true,
      phone_health: true,
      health_sleep: true
    })
  })

  it('scopes Health to this pairing and discards a reading revoked in flight', async () => {
    const enabled = await setShare('appleHealth', true, await loadShares('one'), 'one')
    const on = await setShare('health', true, enabled, 'one')
    expect(health.requestAccess).toHaveBeenCalledOnce()
    expect((await loadShares('one')).health).toBe(true)
    expect((await loadShares('two')).health).toBeFalsy()
    await offerPhone(rpc, on)
    expect(rpc).toHaveBeenCalledWith(
      'hexbot.computers.attach',
      expect.objectContaining({ phone_health: true })
    )
    const request = { app: 'health', action: 'today', kind: 'phone', request_id: 'r' }
    await answerPhone(rpc, request, await loadShares('two'))
    expect(health.today).not.toHaveBeenCalled()
    health.today.mockResolvedValueOnce({ steps: 860 })
    await answerPhone(rpc, request, on)
    expect(replies.at(-1)?.result).toMatchObject({ steps: 860 })
    let current = on
    health.today.mockImplementationOnce(async () => {
      current = { ...on, health: false }
      return { steps: 1000 }
    })
    await answerPhone(rpc, request, on, () => current)
    expect(replies.at(-1)).toEqual({ request_id: 'r', error: 'Apple Health sharing stopped.' })
  })

  it('limits Health reads to one category and one pairing', async () => {
    const enabled = await setShare('appleHealth', true, await loadShares('pair-a'), 'pair-a')
    const shares = await setShare('health_steps', true, enabled, 'pair-a')
    expect(await loadShares('pair-a')).toEqual(shares)
    expect(await loadShares('pair-b')).toEqual({ calendar: false, location: false })
    await offerPhone(rpc, shares)
    expect(rpc.mock.calls.at(-1)?.[1]).toMatchObject({ health_steps: true })
    const read = async (app: string, action = 'samples', args = {}) => {
      await answerPhone(rpc, { kind: 'phone', app, action, args, request_id: 'health' }, shares)
      return replies.at(-1)!
    }
    expect((await read('health_steps')).result).toMatchObject({ category: 'health_steps' })
    expect((await read('health_sleep')).error).toMatch(/does not share/)
    expect((await read('health_steps', 'delete')).error).toMatch(/read-only/)
    expect(
      (await read('health_steps', 'samples', { start: '2025-02-01', end: '2025-05-01' })).error
    ).toMatch(/31 days/)
  })

  it('answers calendar work on the phone', async () => {
    const listed = await ask('calendar', 'list', { from: '2026-12-08', to: '2026-12-08' })
    expect(listed.request_id).toBe('r1')
    expect((listed.result as { events: { title: string }[] }).events.map(e => e.title)).toEqual(['Dentist'])
    const calendars = (await ask('calendar', 'calendars')).result as { calendars: { id: string; primary: boolean }[] }
    expect(calendars.calendars.find(c => c.primary)?.id).toBe('home')
    const made = await ask('calendar', 'create', { start: '2026-12-09T09:00', title: 'Standup' })
    expect(made.result).toEqual({ calendar: 'home', id: 'new-1', link: '' })
    expect(native.created).toHaveLength(1)
    const guests = await ask('calendar', 'create', { attendees: ['ana@example.com'], start: '2026-12-09T09:00', title: 'x' })
    expect(guests.error).toMatch(/can't invite guests/)
    await ask('calendar', 'update', { id: 'e1', start: '2026-12-08T14:00' })
    expect(native.updated[0]).toMatchObject(['e1', { allDay: false }, { futureEvents: true }])
    expect((await ask('calendar', 'delete', { id: 'e1', title: 'Piano' })).error).toMatch(/"Dentist", not "Piano"/)
    expect((await ask('calendar', 'delete', { id: 'e1', title: 'dentist' })).result).toEqual({ deleted: true, title: 'Dentist' })
    expect((await ask('calendar', 'delete', { id: 'nope', title: 'x' })).error).toMatch(/no event with that id/)
    // A repeating event keeps its time: a new one would move every date.
    native.events.push({ calendarId: 'home', endDate: new Date(2026, 11, 9, 10).toISOString(), id: 'r1', recurrenceRule: { frequency: 'weekly' }, startDate: new Date(2026, 11, 9, 9).toISOString(), title: 'Standup' })
    native.updated.length = 0
    expect((await ask('calendar', 'update', { id: 'r1', start: '2026-12-16T10:00' })).error).toMatch(/repeats/)
    expect(native.updated).toHaveLength(0)
    expect((await ask('calendar', 'update', { id: 'r1', title: 'Team standup' })).result).toMatchObject({ id: 'r1' })
    expect(native.updated[0]).toMatchObject(['r1', { title: 'Team standup' }, { futureEvents: true }])
  })

  it('reads where the phone is, rounded, with its place', async () => {
    const here = (await ask('location', 'where')).result as Record<string, unknown>
    expect(here).toMatchObject({
      accuracy_m: 12,
      latitude: -36.84846,
      longitude: 174.76334,
      place: { city: 'Auckland', neighborhood: 'Ponsonby', street: '1 Queen St', time_zone: 'Pacific/Auckland' }
    })
  })

  it('refuses what the phone does not share now, whatever the daemon thought', async () => {
    await answerPhone(rpc, { action: 'where', app: 'location', kind: 'phone', request_id: 'r2' }, { calendar: true, location: false })
    expect(replies.at(-1)).toEqual({ error: 'This phone does not share where it is now.', request_id: 'r2' })
    await answerPhone(rpc, { action: 'list', app: 'calendar', kind: 'phone', request_id: 'r3' }, { calendar: false, location: true })
    expect(replies.at(-1)!.error).toMatch(/does not share its calendar/)
    await answerPhone(
      rpc,
      { action: 'search', app: 'mail', kind: 'phone', request_id: 'r4' },
      { calendar: true, location: true }
    )
    expect(replies.at(-1)!.error).toMatch(/does not offer that service/)
    // Work for a computer is not the phone's.
    rpc.mockClear()
    await answerPhone(rpc, { command: 'ls', kind: 'terminal', request_id: 'r5' }, { calendar: true, location: true })
    expect(rpc).not.toHaveBeenCalled()
  })
})
