import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import type { Job } from '../../lib/jobs'
import { setActiveRpc } from '../../lib/rpc'
import type { Bot, DaemonInfo, Section } from '../../lib/types'
import { useConnection } from '../../stores/connection'
import { useDrafts } from '../../stores/drafts'
import { useJobs } from '../../stores/jobs'
import { useSections } from '../../stores/sections'

import { JobsTab } from './jobs'

const navigate = vi.hoisted(() => vi.fn())

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="#network">{children}</a>,
  useNavigate: () => navigate
}))

const owl = { display_name: 'Owl', name: 'owl', primary: false } as Bot

describe('scheduled jobs', () => {
  let jobs: Job[]
  const sent: [string, Record<string, unknown>][] = []

  beforeEach(() => {
    jobs = []
    sent.length = 0
    useJobs.setState({ byBot: {}, errors: {} })
    useConnection.setState({ daemon: { job_triggers: true } as DaemonInfo })
    setActiveRpc({
      call: async (method: string, params: Record<string, unknown>) => {
        sent.push([method, params])

        if (method === 'hexbot.jobs.list') {
          return { jobs: [...jobs] }
        }

        if (method === 'hexbot.jobs.hook') {
          return {
            local_only: true,
            urls: [`http://127.0.0.1:9119/api/hooks/${params.renew ? 'new' : 'old'}`]
          }
        }

        const job = {
          ...params,
          enabled: true,
          id: 'j1',
          schedule: { display: 'webhook', kind: 'webhook' }
        } as unknown as Job

        jobs = [job]

        return { job }
      }
    } as never)
  })

  it('makes a job other services call, then shows its address', async () => {
    render(<JobsTab bot={owl} />)
    await screen.findByText('No jobs yet')
    fireEvent.click(screen.getByRole('button', { name: 'New job' }))
    fireEvent.change(screen.getByLabelText('Job name'), { target: { value: 'Orders' } })
    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Log it' } })
    fireEvent.click(screen.getByRole('combobox', { name: 'What starts the job' }))
    const called = await screen.findByRole('option', { name: 'A call from another service' })
    fireEvent.mouseMove(called)
    fireEvent.click(called)
    fireEvent.click(screen.getByRole('button', { name: 'Create job' }))

    await screen.findByText('http://127.0.0.1:9119/api/hooks/old')
    expect(sent.find(([method]) => method === 'hexbot.jobs.create')?.[1]).toEqual({
      bot: 'owl',
      name: 'Orders',
      notify: true,
      prompt: 'Log it',
      schedule: 'webhook'
    })
    expect(screen.getByText(/Only this computer can call it now/)).toBeVisible()
  })

  it('sends only what changed about when a job starts, and says why one cannot look', async () => {
    jobs = [
      {
        enabled: true,
        id: 'j1',
        name: 'Invoices',
        notify: false,
        prompt: 'File it',
        schedule: { display: 'on mail invoice', filter: 'invoice', kind: 'event', source: 'mail' },
        trigger_error: 'Gmail: sign in again.'
      }
    ]
    render(<JobsTab bot={owl} />)
    fireEvent.click(await screen.findByRole('button', { name: /Invoices/ }))
    expect(screen.getByText('Gmail: sign in again.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'File it all' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(sent.some(([method]) => method === 'hexbot.jobs.update')).toBe(true))
    expect(sent.find(([method]) => method === 'hexbot.jobs.update')?.[1]).toEqual({
      bot: 'owl',
      job_id: 'j1',
      name: 'Invoices',
      notify: false,
      prompt: 'File it all'
    })
  })

  it('puts anything else to the bot in its chat, and makes no job itself', async () => {
    useSections.setState({ chat: async () => ({ bot: 'owl', id: 'c1' }) as Section })
    render(<JobsTab bot={owl} />)
    fireEvent.click(await screen.findByRole('button', { name: 'New job' }))
    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Sum it up' } })
    fireEvent.click(screen.getByRole('combobox', { name: 'What starts the job' }))
    const other = await screen.findByRole('option', { name: 'Something else' })
    fireEvent.mouseMove(other)
    fireEvent.click(other)
    fireEvent.change(screen.getByLabelText('Whenever'), { target: { value: 'a page is added' } })
    fireEvent.click(screen.getByRole('button', { name: 'Ask Owl' }))

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({
        params: { bot: 'owl', section: 'c1' },
        to: '/b/$bot/s/$section'
      })
    )
    expect(useDrafts.getState().byId.c1).toContain('Whenever a page is added, do this: Sum it up')
    expect(sent.some(([method]) => method === 'hexbot.jobs.create')).toBe(false)
  })

  it('offers only times on a daemon that cannot start jobs any other way', async () => {
    useConnection.setState({ daemon: {} as DaemonInfo })
    render(<JobsTab bot={owl} />)
    fireEvent.click(await screen.findByRole('button', { name: 'New job' }))
    expect(screen.queryByRole('combobox', { name: 'What starts the job' })).toBeNull()
    expect(screen.getByLabelText('When')).toHaveValue('every day at 8:00')
  })
})
