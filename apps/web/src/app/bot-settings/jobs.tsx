import { Link, useNavigate } from '@tanstack/react-router'
import { ArrowLeft, ChevronRight, Plus } from 'lucide-react'
import { useEffect, useState } from 'react'

import { Button } from '../../components/ui/button'
import { confirm } from '../../components/ui/confirm'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { Switch } from '../../components/ui/switch'
import { Textarea } from '../../components/ui/textarea'
import { jobsAct, jobsAddress, jobsSave } from '../../lib/api'
import { cn } from '../../lib/cn'
import {
  type Job,
  JOB_GITHUB,
  JOB_START_HINTS,
  type JobAddress,
  jobAddressHint,
  jobRequest,
  jobScheduleChange,
  type JobStart,
  jobStartFields,
  type JobStartFields,
  jobStarts,
  jobStartText,
  jobStateText,
  NEW_JOB_START
} from '../../lib/jobs'
import type { Bot } from '../../lib/types'
import { useConnection } from '../../stores/connection'
import { draftsActions } from '../../stores/drafts'
import { useJobs } from '../../stores/jobs'
import { knownChat, sectionsActions } from '../../stores/sections'
import { copyText } from '../conversation/thread-view'

import {
  cardClass,
  dividerClass,
  errorText,
  FieldRow,
  Group,
  Heading,
  Row,
  rowFieldClass
} from './shared'

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

/** What a bot does on its own: at a time, when something happens, or when called. */
export function JobsTab({ bot }: { bot: Bot }) {
  const jobs = useJobs(state => state.byBot[bot.name])
  const loadError = useJobs(state => state.errors[bot.name])
  const refresh = useJobs(state => state.refresh)
  // The job on screen: its id, or `new`.
  const [shown, setShown] = useState<null | string>(null)

  useEffect(() => {
    void refresh(bot.name)
  }, [bot.name, refresh])

  const job = jobs?.find(item => item.id === shown)

  if (shown === 'new' || job) {
    return (
      <JobPage
        bot={bot}
        job={job}
        key={shown}
        onDone={() => setShown(null)}
        onSaved={id => setShown(id)}
      />
    )
  }

  return (
    <div>
      <Heading
        description={`What ${bot.display_name} does on its own: at a time, when something happens in a plugin it has, or when another service calls it.`}
      >
        Scheduled jobs
      </Heading>
      <Group
        action={
          <Button onClick={() => setShown('new')} size="sm">
            <Plus size={14} /> New job
          </Button>
        }
        footer={`You can also ask ${bot.display_name} for a job in its chat.`}
        title="Jobs"
      >
        {jobs?.length ? (
          jobs.map(item => (
            <button
              className="hex-focus flex min-h-[52px] w-full items-center gap-4 px-4 py-2.5 text-left transition-colors hover:bg-foreground/[0.03]"
              key={item.id}
              onClick={() => setShown(item.id)}
              type="button"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate">{item.name}</span>
                <span className="mt-0.5 block truncate text-[length:var(--text-secondary)] text-muted">
                  {jobStartText(item.schedule)}
                </span>
              </span>
              <JobState job={item} />
              <ChevronRight aria-hidden className="shrink-0 text-muted" size={15} />
            </button>
          ))
        ) : (
          <Row title={jobs ? 'No jobs yet' : loadError ? 'Not loaded' : 'Loading…'} />
        )}
      </Group>
      {loadError ? (
        <p className="mt-6 text-[length:var(--text-secondary)] text-danger" role="alert">
          {loadError}
        </p>
      ) : null}
    </div>
  )
}

function JobState({ className, job }: { className?: string; job: Job }) {
  const failing = job.enabled && Boolean(job.trigger_error || job.last_status === 'error')

  return (
    <span
      className={cn(
        'max-w-[45%] truncate text-[length:var(--text-secondary)]',
        failing && job.state !== 'running' ? 'text-danger' : 'text-muted',
        className
      )}
    >
      {jobStateText(job, when)}
    </span>
  )
}

function JobPage({
  bot,
  job,
  onDone,
  onSaved
}: {
  bot: Bot
  /** Absent for a new one. */
  job?: Job
  onDone: () => void
  onSaved: (id: string) => void
}) {
  const navigate = useNavigate()
  const triggers = useConnection(state => state.daemon?.job_triggers === true)
  const [name, setName] = useState(job?.name ?? '')
  const [prompt, setPrompt] = useState(job?.prompt ?? '')
  const [notify, setNotify] = useState(job ? job.notify === true : true)

  const [start, setStart] = useState<JobStartFields>(() =>
    job ? jobStartFields(job.schedule) : NEW_JOB_START
  )

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<null | string>(null)

  const set = (patch: Partial<JobStartFields>) => setStart(fields => ({ ...fields, ...patch }))
  const change = jobScheduleChange(start, job?.schedule)

  // The bot sets this one up, and names it.
  const asking = start.start === 'ask'

  const changed =
    !job ||
    asking ||
    name !== job.name ||
    prompt !== job.prompt ||
    notify !== (job.notify === true) ||
    change.schedule !== undefined

  const complete = Boolean(prompt.trim() && (asking ? start.when : name).trim())

  const attempt = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)

    try {
      await action()
      await useJobs.getState().refresh(bot.name)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  const save = () =>
    attempt(async () => {
      const saved = await jobsSave(bot.name, {
        ...(job && { job_id: job.id }),
        name: name.trim(),
        notify,
        prompt: prompt.trim(),
        ...change
      })

      if (!job) {
        await useJobs.getState().refresh(bot.name)

        // A job called by others shows its address next; any other is done.
        if (saved.job.schedule.kind === 'webhook') {
          onSaved(saved.job.id)
        } else {
          onDone()
        }
      }
    })

  const ask = () =>
    attempt(async () => {
      const chat = knownChat(bot.name) ?? (await sectionsActions().chat(bot.name))

      if (!chat) {
        return
      }

      // Words already waiting in the composer stay, after the request.
      const text = jobRequest(start.when, prompt, job?.name)
      const typed = draftsActions().byId[chat.id]
      draftsActions().set(chat.id, typed ? `${text}\n\n${typed}` : text)
      await navigate({ params: { bot: bot.name, section: chat.id }, to: '/b/$bot/s/$section' })
    })

  const act = (action: Parameters<typeof jobsAct>[2]) =>
    attempt(() => jobsAct(bot.name, job!.id, action))

  const words = (label: string, placeholder: string) => (
    <FieldRow label="Only with">
      <Input
        aria-label={label}
        className={rowFieldClass}
        onChange={event => set({ filter: event.target.value })}
        placeholder={placeholder}
        value={start.filter}
      />
    </FieldRow>
  )

  return (
    <form
      className="grid gap-6"
      onSubmit={event => {
        event.preventDefault()

        if (!busy && changed && complete) {
          void (asking ? ask() : save())
        }
      }}
    >
      <div>
        <button
          className="hex-focus mb-3 flex items-center gap-1.5 rounded-full text-[length:var(--text-secondary)] text-muted hover:text-foreground"
          onClick={onDone}
          type="button"
        >
          <ArrowLeft size={14} /> Scheduled jobs
        </button>
        <h2 className="text-[length:var(--text-title)] font-semibold tracking-[-0.01em]">
          {job?.name ?? 'New job'}
        </h2>
        {job ? <JobState className="mt-1 block max-w-full whitespace-normal" job={job} /> : null}
      </div>

      <div className={cn(cardClass, dividerClass)}>
        {asking ? null : (
          <FieldRow label="Name">
            <Input
              aria-label="Job name"
              autoFocus={!job}
              className={rowFieldClass}
              onChange={event => setName(event.target.value)}
              placeholder="Morning digest"
              value={name}
            />
          </FieldRow>
        )}
        <FieldRow label="Instructions" top>
          <Textarea
            aria-label="Instructions"
            className={cn(rowFieldClass, 'min-h-28 py-2 leading-normal')}
            onChange={event => setPrompt(event.target.value)}
            placeholder={`What ${bot.display_name} does each time`}
            value={prompt}
          />
        </FieldRow>
      </div>

      <div>
        <div className={cn(cardClass, dividerClass)}>
          {triggers ? (
            <FieldRow label="Starts">
              <Select
                label="What starts the job"
                onValueChange={value => set({ start: value as JobStart })}
                options={jobStarts(job?.schedule)}
                value={start.start}
              />
            </FieldRow>
          ) : null}
          {start.start === 'time' ? (
            <FieldRow label="When">
              <Input
                aria-label="When"
                className={rowFieldClass}
                onChange={event => set({ time: event.target.value })}
                value={start.time}
              />
            </FieldRow>
          ) : null}
          {asking ? (
            <FieldRow label="Whenever" top>
              <Textarea
                aria-label="Whenever"
                className={rowFieldClass}
                onChange={event => set({ when: event.target.value })}
                placeholder="a page is added to the Launch database in Notion"
                value={start.when}
              />
            </FieldRow>
          ) : null}
          {start.start === 'mail' ? words('Words in the mail', 'from:sam invoice') : null}
          {start.start === 'calendar' ? (
            <>
              <FieldRow label="Minutes before">
                <Input
                  aria-label="Minutes before the event"
                  className={rowFieldClass}
                  inputMode="numeric"
                  onChange={event => set({ minutes: event.target.value.replace(/\D/g, '') })}
                  value={start.minutes}
                />
              </FieldRow>
              {words('Words in the event', 'title:standup')}
            </>
          ) : null}
          {start.start === 'github' ? (
            <>
              <FieldRow label="Repository">
                <Input
                  aria-label="GitHub repository"
                  className={rowFieldClass}
                  onChange={event => set({ repo: event.target.value })}
                  placeholder="owner/repository"
                  value={start.repo}
                />
              </FieldRow>
              <FieldRow label="What">
                <Select
                  label="What to look for on GitHub"
                  onValueChange={value =>
                    set({ only: value === 'all' ? '' : (value as JobStartFields['only']) })
                  }
                  options={JOB_GITHUB.map(({ label, value }) => ({ label, value: value || 'all' }))}
                  value={start.only || 'all'}
                />
              </FieldRow>
              {words('Words in the issue or pull request', 'title:crash')}
            </>
          ) : null}
        </div>
        <p className="mt-2 px-1 text-[length:var(--text-meta)] text-muted">
          {JOB_START_HINTS[start.start]}
        </p>
      </div>

      {job?.schedule.kind === 'webhook' && start.start === 'webhook' ? (
        <Address bot={bot.name} job={job.id} />
      ) : null}

      {asking ? null : (
        <Group>
          <Row
            control={
              <Switch
                aria-label="Tell me what came of it"
                checked={notify}
                onCheckedChange={setNotify}
              />
            }
            description={`Posts each run’s result in your chat with ${bot.display_name} and notifies your devices.`}
            title="Tell me what came of it"
          />
        </Group>
      )}

      {error ? (
        <p className="text-[length:var(--text-secondary)] text-danger" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        {job ? null : (
          <Button onClick={onDone} variant="ghost">
            Cancel
          </Button>
        )}
        <Button busy={busy} disabled={!changed || !complete} type="submit" variant="primary">
          {asking ? `Ask ${bot.display_name}` : job ? 'Save' : 'Create job'}
        </Button>
      </div>

      {job ? (
        <>
          <Group title="Last run">
            <Row
              control={
                <Button
                  disabled={busy || job.state === 'running'}
                  onClick={() => void act('run')}
                  size="sm"
                >
                  {job.state === 'running' ? 'Running' : 'Run now'}
                </Button>
              }
              title={job.last_run_at ? when(job.last_run_at) : 'Not run yet'}
            >
              {job.last_error || job.last_output ? (
                <p
                  className={cn(
                    'mt-1 max-h-60 overflow-auto text-[length:var(--text-secondary)] break-words whitespace-pre-wrap',
                    job.last_error ? 'text-danger' : 'text-muted'
                  )}
                >
                  {job.last_error || job.last_output}
                </p>
              ) : null}
            </Row>
          </Group>
          <Group>
            <Row
              control={
                <Button
                  disabled={busy}
                  onClick={() => void act(job.enabled ? 'pause' : 'resume')}
                  size="sm"
                >
                  {job.enabled ? 'Pause' : 'Resume'}
                </Button>
              }
              title={job.enabled ? 'Pause this job' : 'Paused'}
            />
            <Row
              control={
                <Button
                  disabled={busy}
                  onClick={() =>
                    void confirm({ title: `Delete ${job.name}?` }).then(yes =>
                      yes ? act('remove') : undefined
                    )
                  }
                  size="sm"
                  variant="danger"
                >
                  Delete
                </Button>
              }
              title="Delete this job"
            />
          </Group>
        </>
      ) : null}
    </form>
  )
}

/** Where other services call a job. It never shows in the chat: its bot does not know it. */
function Address({ bot, job }: { bot: string; job: string }) {
  const [address, setAddress] = useState<JobAddress | null>(null)
  const [error, setError] = useState<null | string>(null)
  const [copied, setCopied] = useState<null | string>(null)

  const load = async (renew = false) => {
    try {
      setError(null)
      setAddress(await jobsAddress(bot, job, renew))
      setCopied(null)
    } catch (cause) {
      setError(errorText(cause))
    }
  }

  useEffect(() => {
    let current = true
    void jobsAddress(bot, job).then(
      found => current && setAddress(found),
      cause => current && setError(errorText(cause))
    )

    return () => {
      current = false
    }
  }, [bot, job])

  return (
    <Group
      footer={
        address?.local_only ? (
          <>
            Only this computer can call it now. Turn on access from your network in{' '}
            <Link className="text-accent" params={{ tab: 'network' }} to="/settings/$tab">
              Settings, Devices
            </Link>{' '}
            to let other computers.
          </>
        ) : (
          jobAddressHint(address)
        )
      }
      title="Address"
    >
      {address?.urls.map(url => (
        <Row
          control={
            <Button
              onClick={() => {
                copyText(url)
                setCopied(url)
              }}
              size="sm"
            >
              {copied === url ? 'Copied' : 'Copy'}
            </Button>
          }
          key={url}
          title={
            <span className="font-mono text-[length:var(--text-secondary)] break-all">{url}</span>
          }
        />
      ))}
      <Row
        control={
          <Button
            onClick={() =>
              void confirm({
                detail: 'The old one stops working at once.',
                title: 'Make a new address?'
              }).then(yes => (yes ? load(true) : undefined))
            }
            size="sm"
          >
            New address
          </Button>
        }
        description={
          error ? (
            <span className="text-danger" role="alert">
              {error}
            </span>
          ) : (
            'If someone has it who should not.'
          )
        }
        title="Replace the address"
      />
    </Group>
  )
}
