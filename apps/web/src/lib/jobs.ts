/**
 * A bot's scheduled jobs, as the desktop and mobile apps show and edit them.
 * A job starts at a time, when something happens in a plugin its bot has, or on
 * a call to its own address. The daemon reads these as one line of text
 * (`parse_schedule` in dreaming.rs). What to look at for anything else is the
 * bot's to find out, so `ask` puts it to the bot in its chat, which makes a
 * `change` job. Pure, so both apps share it.
 */

export type JobStart = 'ask' | 'calendar' | 'change' | 'github' | 'mail' | 'time' | 'webhook'

/** The daemon's stored schedule. */
export interface JobSchedule {
  display?: string
  filter?: string
  kind: 'cron' | 'event' | 'interval' | 'once' | 'webhook'
  minutes?: number
  only?: 'issues' | 'pulls'
  repo?: string
  source?: 'calendar' | 'change' | 'github' | 'mail'
  /** For a change: what the job waits for, and the page or plugin read Hexbot looks at. */
  watch?: { connector?: string; server?: string; url?: string; what: string }
}

export interface Job {
  /** Set on a list of every bot's jobs. */
  bot?: string
  enabled: boolean
  id: string
  last_error?: null | string
  last_output?: null | string
  last_run_at?: null | string
  last_status?: 'error' | 'skipped' | 'success' | null
  name: string
  next_run_at?: null | string
  notify?: boolean
  prompt: string
  schedule: JobSchedule
  state?: 'completed' | 'paused' | 'running' | 'scheduled'
  /** Why its mail, calendar or repository could not be looked at. */
  trigger_error?: string
}

/** `hexbot.jobs.hook`: where other services call a job. */
export interface JobAddress {
  /** True while the daemon listens on its own computer only. */
  local_only: boolean
  urls: string[]
}

/** The fields of the form, whatever starts the job. */
export interface JobStartFields {
  /** Words that must appear, for mail, calendar and GitHub. */
  filter: string
  /** Minutes before a calendar event starts. */
  minutes: string
  only: '' | 'issues' | 'pulls'
  repo: string
  start: JobStart
  /** The schedule in words, for a time. */
  time: string
  /** What should start it, in your words, for `ask`. */
  when: string
}

const JOB_STARTS: { label: string; value: JobStart }[] = [
  { label: 'At a time', value: 'time' },
  { label: 'New mail', value: 'mail' },
  { label: 'A calendar event', value: 'calendar' },
  { label: 'A new GitHub issue or pull request', value: 'github' },
  { label: 'A call from another service', value: 'webhook' },
  { label: 'Something else', value: 'ask' }
]

/** What the form offers; a change only for a job that has one, since the bot sets it up. */
export const jobStarts = (saved?: JobSchedule) =>
  saved?.source === 'change'
    ? [{ label: `When ${saved.watch?.what ?? 'something changes'}`, value: 'change' as const }, ...JOB_STARTS]
    : JOB_STARTS

/** What GitHub finds, as the form lists it. */
export const JOB_GITHUB: { label: string; value: JobStartFields['only'] }[] = [
  { label: 'Issues and pull requests', value: '' },
  { label: 'Issues', value: 'issues' },
  { label: 'Pull requests', value: 'pulls' }
]

/** The line under the start choice. */
export const JOB_START_HINTS: Record<JobStart, string> = {
  ask: 'Anything a web page or one of the bot’s plugins shows. The bot works out what to watch and sets the job up in your chat.',
  calendar: 'Starts within a minute, from the calendar this bot has in Plugins.',
  change: 'Hexbot looks every minute and wakes the bot only when something changes.',
  github: 'Starts within a minute, from the GitHub account this bot has in Plugins.',
  mail: 'Starts within a minute, from the Gmail, Outlook or IMAP mail this bot has in Plugins.',
  time: 'For example every 2h, every day at 8:00, monday 9am, or a five-field cron schedule.',
  webhook: 'Starts at once. The job gets its own address, and anyone who has it can start the job.'
}

export const NEW_JOB_START: JobStartFields = {
  filter: '',
  minutes: '15',
  only: '',
  repo: '',
  start: 'time',
  time: 'every day at 8:00',
  when: ''
}

/** The form for a saved schedule. */
export function jobStartFields(schedule: JobSchedule | undefined): JobStartFields {
  if (schedule?.kind === 'webhook') {
    return { ...NEW_JOB_START, start: 'webhook' }
  }

  if (schedule?.kind === 'event' && schedule.source) {
    return {
      ...NEW_JOB_START,
      filter: schedule.filter ?? '',
      minutes: String(schedule.minutes ?? NEW_JOB_START.minutes),
      only: schedule.only ?? '',
      repo: schedule.repo ?? '',
      start: schedule.source
    }
  }

  return { ...NEW_JOB_START, time: schedule?.display ?? NEW_JOB_START.time }
}

/** The line the daemon reads for the form. */
export function jobScheduleText(fields: JobStartFields): string {
  const line = (...parts: string[]) =>
    parts
      .map(part => part.trim())
      .filter(Boolean)
      .join(' ')

  switch (fields.start) {
    case 'calendar':
      return line(
        'on calendar',
        `${fields.minutes.replace(/\D/g, '') || NEW_JOB_START.minutes}m`,
        fields.filter
      )

    case 'github':
      return line(
        'on github',
        repository(fields.repo),
        // Words that start like a choice would be read as one.
        fields.only || (/^\s*(issues|pulls|all)\b/i.test(fields.filter) ? 'all' : ''),
        fields.filter
      )

    case 'mail':
      return line('on mail', fields.filter)

    case 'webhook':
      return 'webhook'

    case 'change':
      return 'on change'

    default:
      return fields.time.trim()
  }
}

/** `owner/repository`, also from the address of its page on GitHub. */
function repository(typed: string): string {
  return typed
    .trim()
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '')
    .replace(/(\.git)?\/?$/, '')
}

/**
 * The schedule a job save sends. An edit sends it only when it changed: the
 * daemon reads a relative schedule such as "in 30m" from now, so sending it
 * again would move the job. So saving the same text does not re-arm a one-time
 * job that already ran; change its schedule to run it again.
 */
export function jobScheduleChange(
  fields: JobStartFields,
  saved?: JobSchedule
): { schedule?: string } {
  const text = jobScheduleText(fields)

  return saved && text === jobScheduleText(jobStartFields(saved)) ? {} : { schedule: text }
}

/** Who can call the address, where it is shown. */
export const jobAddressHint = (address: JobAddress | null) =>
  `Send a POST request; the job reads what is in it. ${
    address?.urls.some(url => url.startsWith('https:'))
      ? 'Services on the internet use the https address, through Hex Connect.'
      : 'It works on your network and over Tailscale. With Hex Connect, services on the internet can call it too.'
  }`

/** What you say to the bot for a job that starts on something else. */
export function jobRequest(when: string, prompt: string, name?: string): string {
  const job = name
    ? `Change your scheduled job “${name}” so it starts when that happens.`
    : 'Set this up as a job that starts when that happens.'

  return `Whenever ${when.trim().replace(/[.\s]+$/, '')}, do this: ${prompt.trim()}\n\n${job}`
}

/** What starts the job, in a few words. */
export function jobStartText(schedule: JobSchedule | undefined): string {
  if (schedule?.kind === 'webhook') {
    return 'On a call to its address'
  }

  if (schedule?.source === 'change') {
    return `When ${schedule.watch?.what ?? 'something changes'}`
  }

  if (schedule?.kind !== 'event') {
    return schedule?.display ?? ''
  }

  const words = schedule.filter ? `: ${schedule.filter}` : ''

  if (schedule.source === 'github') {
    const what =
      schedule.only === 'issues'
        ? 'issues'
        : schedule.only === 'pulls'
          ? 'pull requests'
          : 'issues and pull requests'

    return `New ${what} in ${schedule.repo}${words}`
  }

  return schedule.source === 'calendar'
    ? `${schedule.minutes ?? 15} minutes before a calendar event${words}`
    : `New mail${words}`
}

/** One line on how the job is doing: running, paused, failed, or when it runs next. */
export function jobStateText(job: Job, when: (iso: string) => string): string {
  if (job.state === 'running') {
    return 'Running now'
  }

  if (job.state === 'completed') {
    return 'Finished'
  }

  if (!job.enabled) {
    return 'Paused'
  }

  if (job.trigger_error) {
    return job.trigger_error
  }

  if (job.last_status === 'error') {
    return `Last run failed: ${job.last_error || 'unknown error'}`
  }

  return job.next_run_at
    ? `Next ${when(job.next_run_at)}`
    : job.last_run_at
      ? `Last ran ${when(job.last_run_at)}`
      : job.schedule.kind === 'event' || job.schedule.kind === 'webhook'
        ? 'Waiting for it to happen'
        : 'Not run yet'
}
