// Mac apps: what bots do in Calendar, Reminders, Contacts, Notes, Mail and
// Messages on a Mac, and where the Mac is (Location). One script, run as JavaScript for Automation with
// `osascript -l JavaScript -e <this file>`, by the daemon on its own Mac
// (src/apple.rs) and by the desktop app on a user's Mac
// (apps/desktop/src/main/computer.ts). The request comes on stdin as JSON,
// {app, action, args}; the answer is one line of JSON on stdout,
// {ok: true, result} or {ok: false, error}.
//
// Calendar and Reminders go through EventKit and Contacts through the
// Contacts framework, which macOS asks the user about once for the app that
// runs this. Notes and Mail are driven through their own scripting, which
// macOS asks about once per app (Automation). Messages are read from
// ~/Library/Messages/chat.db, which needs Full Disk Access, and sent through
// Messages only when the user presses Send on a draft card.
//
// Nothing here sends an email or a message unless the action is `deliver`,
// which only the daemon's draft card asks for, after the user's click.
'use strict'
ObjC.import('Foundation')

const MAX_EVENTS = 100
const MAX_TASKS = 100
const NOTE_CAP = 2000
const TEXT_CAP = 60000

class Refused extends Error {}

function fail(message) {
  throw new Refused(message)
}

// --- Plumbing ----------------------------------------------------------------

function stdin() {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  return $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js
}

/** Runs the main run loop until `done()` is true or `seconds` pass. */
function waitFor(done, seconds) {
  const until = Date.now() + seconds * 1000
  while (!done() && Date.now() < until) {
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05))
  }
  return done()
}

function text(value) {
  return value === undefined || value === null ? '' : String(value)
}

function capped(value, cap = NOTE_CAP) {
  const t = text(value).trim()
  return t.length > cap ? `${t.slice(0, cap)} […]` : t
}

function str(ns) {
  if (ns === undefined || ns === null) return ''
  try {
    const js = ns.js
    return js === undefined || js === null ? '' : String(js)
  } catch {
    return ''
  }
}

function array(ns) {
  const out = []
  if (!ns) return out
  const count = Number(ns.count) || 0
  for (let i = 0; i < count; i++) out.push(ns.objectAtIndex(i))
  return out
}

function nsArray(items) {
  const out = $.NSMutableArray.array
  for (const item of items) out.addObject(item)
  return out
}

const pad = n => String(n).padStart(2, '0')

// --- Times -------------------------------------------------------------------
// Bots write times as the calendar tool does everywhere: a date for a whole
// day, a local time without an offset, or an instant with one. A local time
// is this Mac's own, or the zone named.

function zone(name) {
  if (!name) return $.NSTimeZone.localTimeZone
  const found = $.NSTimeZone.timeZoneWithName(name)
  if (!found || found.isNil()) fail('time_zone must be a zone name like Pacific/Auckland')
  return found
}

function gregorian(tz) {
  const cal = $.NSCalendar.calendarWithIdentifier($.NSCalendarIdentifierGregorian)
  cal.timeZone = tz
  return cal
}

function parseWhen(value, field) {
  const t = text(value).trim()
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t)
  if (m) return { day: [+m[1], +m[2], +m[3]] }
  m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/.exec(t)
  if (m) return { local: [+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] || 0)] }
  const at = Date.parse(t)
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(t) && !Number.isNaN(at)) return { instant: new Date(at) }
  fail(
    `${field} must be a date like 2026-11-12 or a time like 2026-11-12T09:00, with an offset such as +13:00 if it isn't this Mac's own time.`
  )
}

function nsDate(date) {
  return $.NSDate.dateWithTimeIntervalSince1970(date.getTime() / 1000)
}

function jsDate(ns) {
  if (!ns || ns.isNil()) return null
  return new Date(Number(ns.timeIntervalSince1970) * 1000)
}

/** A written time as the instant it is, in `tz` when it has no offset. */
function instantOf(when, tz) {
  if (when.instant) return when.instant
  const parts = when.day ? [...when.day, 0, 0, 0] : when.local
  const comps = $.NSDateComponents.alloc.init
  comps.year = parts[0]
  comps.month = parts[1]
  comps.day = parts[2]
  comps.hour = parts[3]
  comps.minute = parts[4]
  comps.second = parts[5]
  const date = gregorian(tz).dateFromComponents(comps)
  if (!date || date.isNil()) fail('That date does not exist.')
  return jsDate(date)
}

/** `date` as a local time in `tz`, like 2026-11-12T09:00:00. */
function localText(date, tz) {
  const c = gregorian(tz).componentsInTimeZoneFromDate(tz, nsDate(date))
  return `${c.year}-${pad(c.month)}-${pad(c.day)}T${pad(c.hour)}:${pad(c.minute)}:${pad(c.second)}`
}

function dayText(date, tz) {
  return localText(date, tz).slice(0, 10)
}

function addDays(parts, days) {
  const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + days))
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]
}

function zoneName(tz) {
  return str(tz.name)
}

// --- EventKit ----------------------------------------------------------------

const EVENT = 0
const REMINDER = 1

function eventStore(entity) {
  ObjC.import('EventKit')
  const what = entity === EVENT ? 'calendars' : 'reminders'
  const setting = entity === EVENT ? 'Calendars' : 'Reminders'
  let status = Number($.EKEventStore.authorizationStatusForEntityType(entity))
  const store = $.EKEventStore.alloc.init
  if (status === 0) {
    let answered = false
    const handler = () => {
      answered = true
    }
    const full =
      entity === EVENT
        ? 'requestFullAccessToEventsWithCompletion:'
        : 'requestFullAccessToRemindersWithCompletion:'
    if (store.respondsToSelector(full)) {
      if (entity === EVENT) store.requestFullAccessToEventsWithCompletion(handler)
      else store.requestFullAccessToRemindersWithCompletion(handler)
    } else {
      store.requestAccessToEntityTypeCompletion(entity, handler)
    }
    waitFor(() => answered, 120)
    status = Number($.EKEventStore.authorizationStatusForEntityType(entity))
  }
  // 3: full access (authorized before macOS 14).
  if (status !== 3) {
    fail(
      `This Mac doesn't let Hexbot see its ${what}. The user allows Hexbot in System Settings, Privacy & Security, ${setting}, with full access.`
    )
  }
  return store
}

function saveError(error, what) {
  const message = error && !error.isNil() ? str(error.localizedDescription) : ''
  fail(`The ${what} wasn't saved${message ? `: ${message}` : '.'}`)
}

function calendarJson(store, cal, entity) {
  const fallback =
    entity === EVENT ? store.defaultCalendarForNewEvents : store.defaultCalendarForNewReminders
  const id = str(cal.calendarIdentifier)
  const base = {
    id,
    name: str(cal.title),
    account: str(cal.source.title),
    can_edit: Boolean(cal.allowsContentModifications)
  }
  const isDefault = Boolean(fallback && !fallback.isNil() && str(fallback.calendarIdentifier) === id)
  return entity === EVENT ? { ...base, primary: isDefault } : { ...base, default: isDefault }
}

function findCalendar(store, id, entity) {
  if (!id || id === 'primary' || id === 'default') {
    const cal =
      entity === EVENT ? store.defaultCalendarForNewEvents : store.defaultCalendarForNewReminders
    if (!cal || cal.isNil()) fail(`This Mac has no default ${entity === EVENT ? 'calendar' : 'list'}.`)
    return cal
  }
  const cal = store.calendarWithIdentifier(id)
  if (!cal || cal.isNil()) {
    fail(entity === EVENT ? 'This Mac has no such calendar. calendars lists them.' : 'This Mac has no such list. lists lists them.')
  }
  return cal
}

// --- Calendar ----------------------------------------------------------------

const RESPONSES = { 2: 'accepted', 3: 'declined', 4: 'maybe' }

function eventJson(e, tz) {
  const allDay = Boolean(e.allDay)
  const start = jsDate(e.startDate)
  const end = jsDate(e.endDate)
  const attendees = array(e.attendees).map(a => ({
    email: str(a.URL.resourceSpecifier).replace(/^\/\//, ''),
    name: str(a.name),
    response: RESPONSES[Number(a.participantStatus)] || 'no answer',
    you: Boolean(a.isCurrentUser)
  }))
  return {
    id: str(e.eventIdentifier),
    calendar: str(e.calendar.calendarIdentifier),
    calendar_name: str(e.calendar.title),
    title: str(e.title) || '(No title)',
    start: allDay ? dayText(start, tz) : localText(start, tz),
    // EventKit's all-day end is the last day's 23:59:59; ours is that day.
    end: allDay ? dayText(new Date(end.getTime() - 1000), tz) : localText(end, tz),
    all_day: allDay,
    location: str(e.location),
    description: capped(str(e.notes)),
    attendees,
    organizer:
      e.organizer && !e.organizer.isNil() ? str(e.organizer.URL.resourceSpecifier).replace(/^\/\//, '') : '',
    link: e.URL && !e.URL.isNil() ? str(e.URL.absoluteString) : '',
    meeting_link: '',
    repeats: Boolean(e.hasRecurrenceRules)
  }
}

function mentions(event, query) {
  const q = text(query).trim().toLowerCase()
  if (!q) return true
  const fields = [event.title, event.location, event.description, event.organizer]
  for (const a of event.attendees) fields.push(`${a.email} ${a.name}`)
  return fields.some(f => text(f).toLowerCase().includes(q))
}

function span(args, tz) {
  const from = args.from ? parseWhen(args.from, 'from') : { instant: new Date() }
  let to
  if (args.to) {
    to = parseWhen(args.to, 'to')
    // A day named as the end is included whole.
    if (to.day) to = { day: addDays(to.day, 1) }
  } else if (from.instant) {
    to = { instant: new Date(from.instant.getTime() + 7 * 86400000) }
  } else if (from.day) {
    to = { day: addDays(from.day, 7) }
  } else {
    to = { local: [...addDays(from.local, 7), ...from.local.slice(3)] }
  }
  const start = instantOf(from, tz)
  const end = instantOf(to, tz)
  if (end <= start) fail('to must be after from')
  if (end - start > 400 * 86400000) fail('Ask for a year of events at most.')
  return [start, end]
}

const calendarApp = {
  calendars() {
    const store = eventStore(EVENT)
    const tz = $.NSTimeZone.localTimeZone
    return {
      time_zone: zoneName(tz),
      calendars: array(store.calendarsForEntityType(EVENT)).map(c => ({
        ...calendarJson(store, c, EVENT),
        shown: true,
        time_zone: zoneName(tz)
      }))
    }
  },

  list(args) {
    const store = eventStore(EVENT)
    const tz = $.NSTimeZone.localTimeZone
    const [start, end] = span(args, tz)
    const max = Math.min(Math.max(Number(args.max) || 25, 1), MAX_EVENTS)
    const cals = args.calendar
      ? [findCalendar(store, args.calendar, EVENT)]
      : array(store.calendarsForEntityType(EVENT))
    if (!cals.length) return { time_zone: zoneName(tz), events: [], more: false }
    const predicate = store.predicateForEventsWithStartDateEndDateCalendars(
      nsDate(start),
      nsDate(end),
      nsArray(cals)
    )
    const events = array(store.eventsMatchingPredicate(predicate))
      .map(e => eventJson(e, tz))
      .filter(e => mentions(e, args.query))
      .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))
    return {
      time_zone: zoneName(tz),
      events: events.slice(0, max),
      more: events.length > max
    }
  },

  create(args) {
    if (!text(args.title).trim()) fail('An event needs a title.')
    if (!args.start) fail('An event needs a start.')
    if (Array.isArray(args.attendees) && args.attendees.length) {
      fail("Calendar on a Mac can't invite guests. Leave attendees out, or use the user's Google or Outlook calendar.")
    }
    const store = eventStore(EVENT)
    const e = $.EKEvent.eventWithEventStore(store)
    e.calendar = findCalendar(store, args.calendar, EVENT)
    apply(e, args, null)
    const error = $()
    if (!store.saveEventSpanCommitError(e, 0, true, error)) saveError(error, 'event')
    return { id: str(e.eventIdentifier), link: '' }
  },

  update(args) {
    if (Array.isArray(args.attendees)) {
      fail("Calendar on a Mac can't change guests. Leave attendees out.")
    }
    const store = eventStore(EVENT)
    const e = findEvent(store, args.id)
    // The id is the series: a new time would move every date of it.
    if ((args.start || args.end) && e.hasRecurrenceRules) {
      fail("That event repeats, and a new time would move every date of it. Change a repeating event's time in Calendar; its title, place and notes can change here.")
    }
    apply(e, args, e)
    const error = $()
    // A repeating event changes in every occurrence.
    if (!store.saveEventSpanCommitError(e, 1, true, error)) saveError(error, 'event')
    return { id: str(e.eventIdentifier), link: '' }
  },

  delete(args) {
    const store = eventStore(EVENT)
    const e = findEvent(store, args.id)
    const actual = str(e.title)
    if (actual.trim().toLowerCase() !== text(args.title).trim().toLowerCase()) {
      fail(`That id is the event "${actual}", not "${text(args.title).trim()}". Pass its title to delete it.`)
    }
    const error = $()
    if (!store.removeEventSpanCommitError(e, 1, true, error)) saveError(error, 'event')
    return { deleted: true, title: actual }
  }
}

function findEvent(store, id) {
  if (!id) fail('id must be an event id from list')
  const e = store.eventWithIdentifier(id)
  if (!e || e.isNil()) fail('This Mac has no event with that id. list shows them.')
  return e
}

/** Sets the fields a bot named on `e`; `was` is the event as it is, for a move. */
function apply(e, args, was) {
  const tz = zone(args.time_zone)
  if (args.title !== undefined && args.title !== null) e.title = text(args.title)
  if (args.location !== undefined && args.location !== null) e.location = text(args.location)
  if (args.description !== undefined && args.description !== null) e.notes = text(args.description)
  if (!args.start) {
    if (args.end) fail('Pass start with end.')
    return
  }
  const start = parseWhen(args.start, 'start')
  let end = args.end ? parseWhen(args.end, 'end') : null
  const kinds = w => (w.day ? 'day' : w.local ? 'local' : 'instant')
  if (end && (kinds(start) === 'day') !== (kinds(end) === 'day')) {
    fail('start and end must be written the same way: both dates, or both times.')
  }
  if (start.day) {
    const last = end ? end.day : null
    let days = last ? Math.round((Date.UTC(...toUtc(last)) - Date.UTC(...toUtc(start.day))) / 86400000) : null
    if (days === null && was && Boolean(was.allDay)) {
      // A move keeps the event as many days long.
      days = Math.max(Math.round((jsDate(was.endDate) - jsDate(was.startDate)) / 86400000) - 1, 0)
    }
    if (days === null) days = 0
    if (days < 0) fail('end must be after start')
    e.allDay = true
    e.startDate = nsDate(instantOf(start, tz))
    // The last second of the last day, whatever length a clock change gives it.
    e.endDate = nsDate(new Date(instantOf({ day: addDays(start.day, days + 1) }, tz).getTime() - 1000))
  } else {
    const from = instantOf(start, tz)
    let to
    if (end) to = instantOf(end, tz)
    else if (was && !was.allDay) to = new Date(from.getTime() + (jsDate(was.endDate) - jsDate(was.startDate)))
    else to = new Date(from.getTime() + 3600000)
    if (to <= from) fail('end must be after start')
    e.allDay = false
    e.startDate = nsDate(from)
    e.endDate = nsDate(to)
  }
  if (args.time_zone) e.timeZone = tz
}

function toUtc(parts) {
  return [parts[0], parts[1] - 1, parts[2]]
}

// --- Reminders ---------------------------------------------------------------

function fetchReminders(store, predicate) {
  let found = null
  let done = false
  store.fetchRemindersMatchingPredicateCompletion(predicate, reminders => {
    found = reminders
    done = true
  })
  if (!waitFor(() => done, 60)) fail('Reminders took too long to answer.')
  return array(found)
}

function dueText(comps) {
  if (!comps || comps.isNil()) return ''
  const year = Number(comps.year)
  const month = Number(comps.month)
  const day = Number(comps.day)
  // NSDateComponentUndefined is NSIntegerMax.
  if (!(year > 0 && year < 10000 && month > 0 && month < 13 && day > 0 && day < 32)) return ''
  return `${year}-${pad(month)}-${pad(day)}`
}

function reminderJson(r) {
  return {
    id: str(r.calendarItemIdentifier),
    list: str(r.calendar.calendarIdentifier),
    list_name: str(r.calendar.title),
    title: str(r.title),
    notes: capped(str(r.notes), 4000),
    due: dueText(r.dueDateComponents),
    done: Boolean(r.completed)
  }
}

function findReminder(store, id) {
  if (!id) fail('id must be a task id from list')
  const r = store.calendarItemWithIdentifier(id)
  if (!r || r.isNil() || !r.isKindOfClass($.EKReminder)) fail('This Mac has no reminder with that id. list shows them.')
  return r
}

function setDue(r, due) {
  if (due === undefined || due === null) return
  if (text(due) === '') {
    r.dueDateComponents = $()
    return
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(text(due))
  if (!m) fail('due must be a date like 2026-11-12')
  const comps = $.NSDateComponents.alloc.init
  comps.year = +m[1]
  comps.month = +m[2]
  comps.day = +m[3]
  r.dueDateComponents = comps
}

const remindersApp = {
  lists() {
    const store = eventStore(REMINDER)
    const lists = array(store.calendarsForEntityType(REMINDER)).map(c => calendarJson(store, c, REMINDER))
    lists.sort((a, b) => Number(b.default) - Number(a.default))
    return { lists }
  },

  list(args) {
    const store = eventStore(REMINDER)
    const max = Math.min(Math.max(Number(args.max) || 50, 1), MAX_TASKS)
    const cals = args.list
      ? [findCalendar(store, args.list, REMINDER)]
      : array(store.calendarsForEntityType(REMINDER))
    if (!cals.length) return { tasks: [], more: false }
    const predicate = args.done
      ? store.predicateForRemindersInCalendars(nsArray(cals))
      : store.predicateForIncompleteRemindersWithDueDateStartingEndingCalendars($(), $(), nsArray(cals))
    const tasks = fetchReminders(store, predicate).map(reminderJson)
    // Soonest due first; undated after.
    tasks.sort((a, b) => (a.due || '9999') .localeCompare(b.due || '9999') || Number(a.done) - Number(b.done))
    return { tasks: tasks.slice(0, max), more: tasks.length > max }
  },

  add(args) {
    if (!text(args.title).trim()) fail('A task needs a title.')
    const store = eventStore(REMINDER)
    const r = $.EKReminder.reminderWithEventStore(store)
    r.calendar = findCalendar(store, args.list, REMINDER)
    r.title = text(args.title)
    if (args.notes) r.notes = text(args.notes)
    setDue(r, args.due)
    const error = $()
    if (!store.saveReminderCommitError(r, true, error)) saveError(error, 'reminder')
    return reminderJson(r)
  },

  update(args) {
    const store = eventStore(REMINDER)
    const r = findReminder(store, args.id)
    let changed = false
    if (args.title !== undefined && args.title !== null) {
      r.title = text(args.title)
      changed = true
    }
    if (args.notes !== undefined && args.notes !== null) {
      r.notes = text(args.notes)
      changed = true
    }
    if (args.due !== undefined && args.due !== null) {
      setDue(r, args.due)
      changed = true
    }
    if (typeof args.done === 'boolean') {
      r.completed = args.done
      changed = true
    }
    if (!changed) fail('Name what to change.')
    const error = $()
    if (!store.saveReminderCommitError(r, true, error)) saveError(error, 'reminder')
    return { ...reminderJson(r), updated: true }
  },

  delete(args) {
    const store = eventStore(REMINDER)
    const r = findReminder(store, args.id)
    const actual = str(r.title)
    if (actual.trim().toLowerCase() !== text(args.title).trim().toLowerCase()) {
      fail(`That id is the task "${actual}", not "${text(args.title).trim()}". Pass its title to delete it.`)
    }
    const error = $()
    if (!store.removeReminderCommitError(r, true, error)) saveError(error, 'reminder')
    return { deleted: true, title: actual }
  }
}

// --- Contacts ----------------------------------------------------------------

function contactStore() {
  ObjC.import('Contacts')
  let status = Number($.CNContactStore.authorizationStatusForEntityType(0))
  const store = $.CNContactStore.alloc.init
  if (status === 0) {
    let answered = false
    store.requestAccessForEntityTypeCompletionHandler(0, () => {
      answered = true
    })
    waitFor(() => answered, 120)
    status = Number($.CNContactStore.authorizationStatusForEntityType(0))
  }
  // 3: authorized; 4: limited to the contacts the user chose.
  if (status !== 3 && status !== 4) {
    fail("This Mac doesn't let Hexbot see its contacts. The user allows Hexbot in System Settings, Privacy & Security, Contacts.")
  }
  return store
}

function contactKeys(full) {
  const keys = [
    $.CNContactIdentifierKey,
    $.CNContactGivenNameKey,
    $.CNContactFamilyNameKey,
    $.CNContactNicknameKey,
    $.CNContactOrganizationNameKey,
    $.CNContactEmailAddressesKey,
    $.CNContactPhoneNumbersKey
  ]
  if (full) {
    keys.push(
      $.CNContactMiddleNameKey,
      $.CNContactJobTitleKey,
      $.CNContactDepartmentNameKey,
      $.CNContactPostalAddressesKey,
      $.CNContactUrlAddressesKey,
      $.CNContactBirthdayKey,
      $.CNContactSocialProfilesKey
    )
  }
  return nsArray(keys)
}

function label(labeled) {
  const raw = labeled.label
  if (!raw || raw.isNil()) return ''
  return str($.CNLabeledValue.localizedStringForLabel(raw))
}

function contactJson(c, full) {
  const name = [str(c.givenName), full ? str(c.middleName) : '', str(c.familyName)].filter(Boolean).join(' ')
  const out = {
    id: str(c.identifier),
    name: name || str(c.organizationName) || '(No name)',
    nickname: str(c.nickname),
    organization: str(c.organizationName),
    emails: array(c.emailAddresses).map(v => ({ label: label(v), address: str(v.value) })),
    phones: array(c.phoneNumbers).map(v => ({ label: label(v), number: str(v.value.stringValue) }))
  }
  if (!full) return out
  out.job_title = str(c.jobTitle)
  out.department = str(c.departmentName)
  out.addresses = array(c.postalAddresses).map(v => {
    const a = v.value
    return {
      label: label(v),
      address: [str(a.street), str(a.city), str(a.state), str(a.postalCode), str(a.country)]
        .filter(Boolean)
        .join(', ')
    }
  })
  out.links = array(c.urlAddresses).map(v => ({ label: label(v), url: str(v.value) }))
  out.social = array(c.socialProfiles).map(v => ({
    service: str(v.value.service),
    user: str(v.value.username)
  }))
  const b = c.birthday
  out.birthday = b && !b.isNil() ? dueText(b) || (Number(b.month) < 13 ? `--${pad(b.month)}-${pad(b.day)}` : '') : ''
  return out
}

const contactsApp = {
  search(args) {
    const store = contactStore()
    const query = text(args.query).trim()
    const max = Math.min(Math.max(Number(args.max) || 20, 1), 50)
    const keys = contactKeys(false)
    const error = $()
    let found
    if (!query) {
      found = []
      const request = $.CNContactFetchRequest.alloc.initWithKeysToFetch(keys)
      request.sortOrder = 1
      store.enumerateContactsWithFetchRequestErrorUsingBlock(request, error, (contact, stop) => {
        found.push(contact)
        if (found.length >= max + 1) stop[0] = true
      })
    } else {
      let predicate
      if (query.includes('@')) predicate = $.CNContact.predicateForContactsMatchingEmailAddress(query)
      else if (/^[+\d][\d\s().-]{4,}$/.test(query)) {
        predicate = $.CNContact.predicateForContactsMatchingPhoneNumber(
          $.CNPhoneNumber.phoneNumberWithStringValue(query)
        )
      } else predicate = $.CNContact.predicateForContactsMatchingName(query)
      found = array(store.unifiedContactsMatchingPredicateKeysToFetchError(predicate, keys, error))
    }
    const contacts = found.map(c => contactJson(c, false))
    return { contacts: contacts.slice(0, max), more: contacts.length > max }
  },

  read(args) {
    if (!args.id) fail('id must be a contact id from search')
    const store = contactStore()
    const error = $()
    const c = store.unifiedContactWithIdentifierKeysToFetchError(args.id, contactKeys(true), error)
    if (!c || c.isNil()) fail('This Mac has no contact with that id. search finds them.')
    return contactJson(c, true)
  }
}

// --- Apps driven by their own scripting ---------------------------------------

/** Runs `work` against a scriptable app, turning macOS's refusal into words. */
function scripted(name, work) {
  try {
    return work(Application(name))
  } catch (error) {
    if (error instanceof Refused) throw error
    const message = text(error && error.message)
    if (/-1743|not allowed|Not authori[sz]ed/i.test(message)) {
      fail(
        `This Mac doesn't let Hexbot use ${name}. The user allows Hexbot to control ${name} in System Settings, Privacy & Security, Automation.`
      )
    }
    if (/-600|isn.t running|Application can.t be found/i.test(message)) {
      fail(`${name} isn't available on this Mac.`)
    }
    fail(`${name} answered: ${message || 'an error'}`)
  }
}

function escapeHtml(value) {
  return text(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Plain text as the HTML Notes keeps: one div a line. */
function notesHtml(value) {
  return text(value)
    .split('\n')
    .map(line => `<div>${line ? escapeHtml(line) : '<br>'}</div>`)
    .join('')
}

function iso(date) {
  if (!date) return ''
  const d = date instanceof Date ? date : new Date(date)
  return Number.isNaN(d.getTime()) ? '' : localText(d, $.NSTimeZone.localTimeZone)
}

function windowed(value, args) {
  const offset = Math.max(Number(args.offset) || 0, 0)
  const piece = value.slice(offset, offset + TEXT_CAP)
  const out = { text: piece }
  if (offset + TEXT_CAP < value.length) out.next_offset = offset + TEXT_CAP
  return out
}

// --- Notes -------------------------------------------------------------------

function noteById(Notes, id) {
  if (!id) fail('id must be a note id from search')
  const note = Notes.notes.byId(id)
  try {
    note.name()
  } catch {
    fail('This Mac has no note with that id. search finds them.')
  }
  return note
}

const notesApp = {
  search(args) {
    return scripted('Notes', Notes => {
      const query = text(args.query).trim()
      const max = Math.min(Math.max(Number(args.max) || 20, 1), 50)
      const scope = query
        ? Notes.notes.whose({ _or: [{ name: { _contains: query } }, { plaintext: { _contains: query } }] })
        : Notes.notes
      const ids = scope.id()
      const names = scope.name()
      const changed = scope.modificationDate()
      const rows = ids.map((id, i) => ({ id, title: names[i], changed: changed[i] }))
      rows.sort((a, b) => b.changed - a.changed)
      return {
        notes: rows.slice(0, max).map(r => ({ id: r.id, title: r.title, changed: iso(r.changed) })),
        more: rows.length > max
      }
    })
  },

  read(args) {
    return scripted('Notes', Notes => {
      const note = noteById(Notes, args.id)
      if (note.passwordProtected()) fail('That note is locked. The user opens it in Notes.')
      let folder = ''
      try {
        folder = note.container().name()
      } catch {
        // A note in no folder.
      }
      return {
        id: note.id(),
        title: note.name(),
        folder,
        changed: iso(note.modificationDate()),
        ...windowed(text(note.plaintext()), args)
      }
    })
  },

  create(args) {
    const title = text(args.title).trim()
    if (!title) fail('A note needs a title.')
    return scripted('Notes', Notes => {
      const account = Notes.defaultAccount()
      let folder = account.defaultFolder()
      if (args.folder) {
        const named = account.folders.whose({ name: text(args.folder) })
        if (!named.length) fail(`This Mac's Notes has no folder called ${text(args.folder)}.`)
        folder = named[0]
      }
      const note = Notes.Note({ body: `<div><h1>${escapeHtml(title)}</h1></div>${notesHtml(args.content)}` })
      folder.notes.push(note)
      return { id: note.id(), title: note.name(), created: true }
    })
  },

  append(args) {
    if (!text(args.content).trim()) fail('Pass the content to add.')
    return scripted('Notes', Notes => {
      const note = noteById(Notes, args.id)
      if (note.passwordProtected()) fail('That note is locked. The user opens it in Notes.')
      note.body = note.body() + notesHtml(args.content)
      return { id: note.id(), title: note.name(), appended: true }
    })
  }
}

// --- Mail --------------------------------------------------------------------

/** Mail's search words: from:, to:, subject:, is:unread, is:read, plain words. */
function mailQuery(query) {
  const words = text(query).match(/(?:[^\s"]+:)?"[^"]*"|\S+/g) || []
  const filter = { from: [], subject: [], words: [], unread: null }
  for (const raw of words) {
    const m = /^([a-z]+):(.*)$/i.exec(raw)
    const value = (m ? m[2] : raw).replace(/^"|"$/g, '').toLowerCase()
    if (!value) continue
    if (m && m[1].toLowerCase() === 'from') filter.from.push(value)
    else if (m && m[1].toLowerCase() === 'subject') filter.subject.push(value)
    else if (m && m[1].toLowerCase() === 'is' && value === 'unread') filter.unread = true
    else if (m && m[1].toLowerCase() === 'is' && value === 'read') filter.unread = false
    else filter.words.push(value)
  }
  return filter
}

function messageByMessageId(Mail, id) {
  if (!id) fail('id must be a message id from search')
  for (const box of [Mail.inbox, Mail.sentMailbox]) {
    const found = box.messages.whose({ messageId: id })
    if (found.length) return found[0]
  }
  fail('This Mac has no such message in its inbox. search finds them.')
}

function people(list) {
  try {
    return list
      .address()
      .filter(Boolean)
      .join(', ')
  } catch {
    return ''
  }
}

const mailApp = {
  search(args) {
    return scripted('Mail', Mail => {
      const max = Math.min(Math.max(Number(args.max) || 10, 1), 20)
      const filter = mailQuery(args.query)
      const scope = Mail.inbox.messages
      // One request for each field, then filtered here: much faster than
      // asking Mail message by message.
      const ids = scope.messageId()
      const subjects = scope.subject()
      const senders = scope.sender()
      const dates = scope.dateReceived()
      const read = scope.readStatus()
      const rows = []
      for (let i = 0; i < ids.length; i++) {
        const subject = text(subjects[i])
        const sender = text(senders[i])
        const lower = `${subject} ${sender}`.toLowerCase()
        if (filter.unread !== null && filter.unread === Boolean(read[i])) continue
        if (!filter.from.every(f => sender.toLowerCase().includes(f))) continue
        if (!filter.subject.every(f => subject.toLowerCase().includes(f))) continue
        if (!filter.words.every(f => lower.includes(f))) continue
        rows.push({ id: ids[i], subject, from: sender, date: dates[i], unread: !read[i] })
      }
      rows.sort((a, b) => b.date - a.date)
      return {
        messages: rows.slice(0, max).map(r => ({
          id: r.id,
          subject: r.subject,
          from: r.from,
          date: iso(r.date),
          unread: r.unread
        })),
        more: rows.length > max
      }
    })
  },

  read(args) {
    return scripted('Mail', Mail => {
      const m = messageByMessageId(Mail, args.id)
      let attachments = []
      try {
        attachments = m.mailAttachments.name()
      } catch {
        // Mail keeps no list for this message.
      }
      return {
        id: m.messageId(),
        subject: m.subject(),
        from: m.sender(),
        to: people(m.toRecipients),
        cc: people(m.ccRecipients),
        date: iso(m.dateReceived()),
        attachments,
        ...windowed(text(m.content()), args)
      }
    })
  },

  /** The subject of the message a draft answers. */
  original(args) {
    return scripted('Mail', Mail => {
      const m = messageByMessageId(Mail, args.id)
      return { subject: m.subject(), from: m.sender() }
    })
  },

  /** Sends or saves a draft the user pressed Send or Save on. */
  deliver(args) {
    return scripted('Mail', Mail => {
      const draft = args.draft || {}
      const message = Mail.OutgoingMessage({
        subject: text(draft.subject),
        content: text(draft.body),
        visible: false
      })
      Mail.outgoingMessages.push(message)
      for (const [field, list] of [
        ['toRecipients', draft.to],
        ['ccRecipients', draft.cc],
        ['bccRecipients', draft.bcc]
      ]) {
        for (const address of list || []) {
          const m = /<([^>]+)>/.exec(address)
          message[field].push(Mail.Recipient({ address: m ? m[1] : text(address).trim() }))
        }
      }
      if (args.send) {
        message.send()
        return { sent: true, id: '' }
      }
      Mail.save(message)
      return { saved: true, id: '' }
    })
  }
}

// --- Messages ----------------------------------------------------------------

const CHAT_DB = `${str($.NSHomeDirectory())}/Library/Messages/chat.db`
/** Messages' times count from 2001 in nanoseconds (seconds before macOS 10.13). */
const APPLE_EPOCH = 978307200

function shellQuote(value) {
  return `'${text(value).replace(/'/g, "'\\''")}'`
}

function sqlText(value) {
  return `'${text(value).replace(/'/g, "''")}'`
}

function sql(query) {
  const app = Application.currentApplication()
  app.includeStandardAdditions = true
  let out
  try {
    out = app.doShellScript(`/usr/bin/sqlite3 -readonly -json ${shellQuote(CHAT_DB)} ${shellQuote(query)}`)
  } catch (error) {
    const message = text(error && error.message)
    if (/authori[sz]|unable to open|not permitted|operation not permitted/i.test(message)) {
      fail(
        "This Mac doesn't let Hexbot read Messages. The user turns on Full Disk Access for Hexbot in System Settings, Privacy & Security, Full Disk Access."
      )
    }
    fail(`Messages couldn't be read: ${message}`)
  }
  return out.trim() ? JSON.parse(out) : []
}

function appleDate(value) {
  const n = Number(value) || 0
  const seconds = n > 1e12 ? n / 1e9 : n
  return iso(new Date((seconds + APPLE_EPOCH) * 1000))
}

/** The text Messages keeps in attributedBody when `text` is empty. */
function attributed(hex) {
  if (!hex) return ''
  const bytes = []
  for (let i = 0; i + 1 < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16))
  const marker = [0x4e, 0x53, 0x53, 0x74, 0x72, 0x69, 0x6e, 0x67] // NSString
  let at = -1
  for (let i = 0; i + marker.length <= bytes.length && at < 0; i++) {
    if (marker.every((b, j) => bytes[i + j] === b)) at = i + marker.length
  }
  if (at < 0) return ''
  let plus = -1
  for (let i = at; i < Math.min(at + 12, bytes.length); i++) {
    if (bytes[i] === 0x2b) {
      plus = i
      break
    }
  }
  if (plus < 0) return ''
  let length = bytes[plus + 1]
  let start = plus + 2
  if (length === 0x81) {
    length = bytes[plus + 2] | (bytes[plus + 3] << 8)
    start = plus + 4
  } else if (length === 0x82) {
    length = bytes[plus + 2] | (bytes[plus + 3] << 8) | (bytes[plus + 4] << 16) | (bytes[plus + 5] << 24)
    start = plus + 6
  }
  const slice = bytes.slice(start, start + length)
  try {
    return decodeURIComponent(slice.map(b => `%${b.toString(16).padStart(2, '0')}`).join(''))
  } catch {
    return ''
  }
}

function messageRow(row) {
  const body = text(row.text) || attributed(row.body)
  return {
    id: String(row.id),
    from: row.is_from_me ? 'me' : text(row.handle),
    text: capped(body, 4000) + (row.attachments ? (body ? ' ' : '') + '[attachment]' : ''),
    date: appleDate(row.date)
  }
}

function chatName(row, handles) {
  return text(row.display_name) || handles.join(', ') || text(row.chat_identifier)
}

function chatGuid(value) {
  const id = text(value)
  if (!id || id.length > 300) fail('chat must be a chat id from chats')
  return id
}

const messagesApp = {
  chats(args) {
    const max = Math.min(Math.max(Number(args.max) || 20, 1), 50)
    const rows = sql(
      `SELECT c.ROWID AS row, c.guid, c.display_name, c.chat_identifier, c.service_name AS service, MAX(m.date) AS last
       FROM chat c JOIN chat_message_join j ON j.chat_id = c.ROWID JOIN message m ON m.ROWID = j.message_id
       GROUP BY c.ROWID ORDER BY last DESC LIMIT ${max + 1}`
    )
    const handles = rows.length
      ? sql(
          `SELECT j.chat_id AS row, h.id FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id
           WHERE j.chat_id IN (${rows.map(r => Number(r.row)).join(',')})`
        )
      : []
    const chats = rows.map(r => {
      const people = handles.filter(h => h.row === r.row).map(h => text(h.id))
      return {
        id: text(r.guid),
        name: chatName(r, people),
        people,
        service: text(r.service),
        last: appleDate(r.last)
      }
    })
    return { chats: chats.slice(0, max), more: chats.length > max }
  },

  read(args) {
    const chat = chatGuid(args.chat)
    const max = Math.min(Math.max(Number(args.max) || 30, 1), 100)
    const rows = sql(
      `SELECT m.ROWID AS id, m.text, hex(m.attributedBody) AS body, m.is_from_me, m.date, h.id AS handle,
              m.cache_has_attachments AS attachments
       FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID
       JOIN chat c ON c.ROWID = j.chat_id LEFT JOIN handle h ON h.ROWID = m.handle_id
       WHERE c.guid = ${sqlText(chat)} AND m.associated_message_type = 0
       ORDER BY m.date DESC LIMIT ${max}`
    )
    return { chat, messages: rows.map(messageRow).reverse() }
  },

  search(args) {
    const query = text(args.query).trim()
    if (!query) fail('Pass the words to look for.')
    if (query.length > 200) fail('query is too long')
    const max = Math.min(Math.max(Number(args.max) || 20, 1), 50)
    const rows = sql(
      `SELECT m.ROWID AS id, m.text, hex(m.attributedBody) AS body, m.is_from_me, m.date, h.id AS handle,
              m.cache_has_attachments AS attachments, c.guid AS chat, c.display_name, c.chat_identifier
       FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID
       JOIN chat c ON c.ROWID = j.chat_id LEFT JOIN handle h ON h.ROWID = m.handle_id
       WHERE (m.text LIKE ${sqlText(`%${query.replace(/[%_\\]/g, '\\$&')}%`)} ESCAPE '\\'
              OR instr(lower(CAST(m.attributedBody AS TEXT)), lower(${sqlText(query)})) > 0)
         AND m.associated_message_type = 0
       ORDER BY m.date DESC LIMIT ${max + 1}`
    )
    const messages = rows.map(r => ({
      ...messageRow(r),
      chat: text(r.chat),
      chat_name: text(r.display_name) || text(r.chat_identifier)
    }))
    return { messages: messages.slice(0, max), more: messages.length > max }
  },

  /** Who a draft goes to, checked before the card shows. */
  recipient(args) {
    const chat = chatGuid(args.chat)
    const rows = sql(
      `SELECT c.ROWID AS row, c.guid, c.display_name, c.chat_identifier, c.service_name AS service
       FROM chat c WHERE c.guid = ${sqlText(chat)} LIMIT 1`
    )
    if (!rows.length) fail('This Mac has no such chat. chats lists them.')
    const people = sql(
      `SELECT h.id FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id WHERE j.chat_id = ${Number(rows[0].row)}`
    ).map(h => text(h.id))
    return { chat, name: chatName(rows[0], people), people, service: text(rows[0].service) }
  },

  /** Sends a message the user pressed Send on. */
  deliver(args) {
    const chat = chatGuid(args.chat)
    const body = text(args.text)
    if (!body.trim()) fail('The message is empty.')
    return scripted('Messages', Messages => {
      const found = Messages.chats.whose({ id: chat })
      let target = found.length ? found[0] : null
      if (!target) {
        // Newer macOS names a chat "any;-;+1555..." where chat.db says
        // "iMessage;-;+1555...": the same chat after the service.
        const tail = chat.slice(chat.indexOf(';') + 1)
        const ids = Messages.chats.id()
        const at = ids.findIndex(id => String(id).slice(String(id).indexOf(';') + 1) === tail)
        if (at >= 0) target = Messages.chats[at]
      }
      if (!target) fail('Messages has no such chat on this Mac any more.')
      Messages.send(body, { to: target })
      return { sent: true }
    })
  }
}

// --- Location ----------------------------------------------------------------
// Where this Mac is now, when the user asks a bot: one fix, never a watch.

const located = { location: null, error: '', changed: false }

function locationManager() {
  ObjC.import('CoreLocation')
  if (!$.CLLocationManager.locationServicesEnabled) {
    fail('Location Services are off on this Mac. The user turns them on in System Settings, Privacy & Security, Location Services.')
  }
  ObjC.registerSubclass({
    name: 'HexbotLocationDelegate',
    protocols: ['CLLocationManagerDelegate'],
    methods: {
      'locationManager:didUpdateLocations:': {
        types: ['void', ['id', 'id']],
        implementation: (_manager, locations) => {
          located.location = locations.lastObject
        }
      },
      'locationManager:didFailWithError:': {
        types: ['void', ['id', 'id']],
        implementation: (_manager, error) => {
          // kCLErrorLocationUnknown: still looking.
          if (Number(error.code) !== 0) located.error = str(error.localizedDescription)
        }
      },
      'locationManagerDidChangeAuthorization:': {
        types: ['void', ['id']],
        implementation: () => {
          located.changed = true
        }
      }
    }
  })
  const manager = $.CLLocationManager.alloc.init
  manager.delegate = $.HexbotLocationDelegate.alloc.init
  return manager
}

function placeJson(placemark) {
  if (!placemark || placemark.isNil()) return null
  const street = [str(placemark.subThoroughfare), str(placemark.thoroughfare)].filter(Boolean).join(' ')
  return {
    name: str(placemark.name),
    street,
    neighborhood: str(placemark.subLocality),
    city: str(placemark.locality),
    region: str(placemark.administrativeArea),
    postcode: str(placemark.postalCode),
    country: str(placemark.country),
    time_zone: placemark.timeZone && !placemark.timeZone.isNil() ? zoneName(placemark.timeZone) : ''
  }
}

const locationApp = {
  where() {
    const manager = locationManager()
    // 0: not asked yet; 3 (always) and 4 (when in use): allowed.
    if (Number(manager.authorizationStatus) === 0) {
      manager.requestWhenInUseAuthorization
      waitFor(() => located.changed && Number(manager.authorizationStatus) !== 0, 120)
    }
    const status = Number(manager.authorizationStatus)
    if (status !== 3 && status !== 4) {
      fail("This Mac doesn't let Hexbot know where it is. The user allows Hexbot in System Settings, Privacy & Security, Location Services.")
    }
    // A fix from the last two minutes is still where the Mac is.
    const cached = manager.location
    if (cached && !cached.isNil() && Date.now() - jsDate(cached.timestamp) < 120000) {
      located.location = cached
    } else {
      manager.desiredAccuracy = $.kCLLocationAccuracyHundredMeters
      manager.requestLocation
      waitFor(() => located.location || located.error, 30)
    }
    const fix = located.location
    if (!fix) fail(located.error ? `This Mac couldn't find where it is: ${located.error}` : "This Mac couldn't find where it is in time.")
    let place = null
    let geocoded = false
    $.CLGeocoder.alloc.init.reverseGeocodeLocationCompletionHandler(fix, (placemarks, error) => {
      if (placemarks && !placemarks.isNil() && Number(placemarks.count) > 0) place = placeJson(placemarks.firstObject)
      geocoded = true
    })
    waitFor(() => geocoded, 15)
    const coordinate = fix.coordinate
    return {
      latitude: Number(coordinate.latitude),
      longitude: Number(coordinate.longitude),
      accuracy_m: Math.round(Number(fix.horizontalAccuracy)),
      at: iso(jsDate(fix.timestamp)),
      place
    }
  }
}

// --- Entry -------------------------------------------------------------------

const APPS = {
  calendar: calendarApp,
  reminders: remindersApp,
  contacts: contactsApp,
  notes: notesApp,
  mail: mailApp,
  messages: messagesApp,
  location: locationApp
}

// eslint-disable-next-line no-unused-vars
function run(argv) {
  let request
  try {
    request = JSON.parse(argv && argv.length ? argv[0] : stdin())
  } catch {
    return JSON.stringify({ ok: false, error: 'The request was not JSON.' })
  }
  const app = APPS[request && request.app]
  const action = app && Object.prototype.hasOwnProperty.call(app, request.action) ? app[request.action] : null
  if (!action) return JSON.stringify({ ok: false, error: 'Unknown Mac app or action.' })
  try {
    return JSON.stringify({ ok: true, result: action(request.args || {}) })
  } catch (error) {
    return JSON.stringify({ ok: false, error: text(error && error.message) || 'The Mac app failed.' })
  }
}
