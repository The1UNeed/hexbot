import { describe, expect, it } from 'vitest'

import {
  type Job,
  jobRequest,
  jobScheduleChange,
  jobScheduleText,
  jobStartFields,
  jobStarts,
  jobStartText,
  jobStateText,
  NEW_JOB_START
} from './jobs'

const job = (patch: Partial<Job> = {}): Job => ({
  enabled: true,
  id: 'j',
  name: 'Digest',
  prompt: 'Read',
  schedule: { display: 'every 2h', kind: 'interval' },
  ...patch
})

describe('jobs', () => {
  it('writes what starts a job as the daemon reads it', () => {
    const text = (patch: object) => jobScheduleText({ ...NEW_JOB_START, ...patch })
    expect(text({ time: ' every 2h ' })).toBe('every 2h')
    expect(text({ start: 'webhook' })).toBe('webhook')
    expect(text({ start: 'mail' })).toBe('on mail')
    expect(text({ filter: 'from:sam invoice', start: 'mail' })).toBe('on mail from:sam invoice')
    expect(text({ filter: 'standup', minutes: '', start: 'calendar' })).toBe(
      'on calendar 15m standup'
    )
    expect(text({ only: 'pulls', repo: 'https://github.com/owner/repo/', start: 'github' })).toBe(
      'on github owner/repo pulls'
    )
    expect(text({ filter: 'issues', repo: 'owner/repo', start: 'github' })).toBe(
      'on github owner/repo all issues'
    )
  })

  it('leaves what a bot watches as it is, and asks the bot for a new one', () => {
    const saved = {
      display: 'on change',
      kind: 'event',
      source: 'change',
      watch: { url: 'https://example.com', what: 'a page is added' }
    } as const

    expect(jobScheduleChange(jobStartFields(saved), saved)).toEqual({})
    expect(jobStartText(saved)).toBe('When a page is added')
    expect(jobStarts(saved).map(({ value }) => value)).toContain('change')
    expect(jobStarts().map(({ value }) => value)).not.toContain('change')
    expect(jobRequest(' a page is added. ', 'Read it')).toBe(
      'Whenever a page is added, do this: Read it\n\nSet this up as a job that starts when that happens.'
    )
  })

  it('sends a schedule only when it is new or changed', () => {
    const saved = { display: 'in 30m', kind: 'once' } as const
    expect(jobScheduleChange({ ...NEW_JOB_START, time: 'in 30m' })).toEqual({ schedule: 'in 30m' })
    expect(jobScheduleChange(jobStartFields(saved), saved)).toEqual({})

    // However the bot wrote it, an untouched form changes nothing.
    const event = {
      display: 'On calendar standup',
      filter: 'standup',
      kind: 'event',
      minutes: 15,
      source: 'calendar'
    } as const

    expect(jobScheduleChange(jobStartFields(event), event)).toEqual({})
    expect(jobScheduleChange({ ...jobStartFields(event), minutes: '5' }, event)).toEqual({
      schedule: 'on calendar 5m standup'
    })
  })

  it('says what starts a job and how it is doing', () => {
    expect(jobStartText({ kind: 'webhook' })).toBe('On a call to its address')
    expect(
      jobStartText({ filter: 'bug', kind: 'event', only: 'issues', repo: 'a/b', source: 'github' })
    ).toBe('New issues in a/b: bug')

    const when = (iso: string) => iso.slice(0, 10)
    expect(jobStateText(job({ next_run_at: '2026-01-02T00:00:00Z' }), when)).toBe('Next 2026-01-02')
    expect(jobStateText(job({ enabled: false }), when)).toBe('Paused')
    expect(jobStateText(job({ trigger_error: 'Sign in again' }), when)).toBe('Sign in again')
    expect(jobStateText(job({ last_error: 'timed out', last_status: 'error' }), when)).toBe(
      'Last run failed: timed out'
    )
  })
})
