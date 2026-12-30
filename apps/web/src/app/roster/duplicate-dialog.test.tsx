import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { vi } from 'vitest'

import { setActiveRpc } from '../../lib/rpc'
import type { Bot, DaemonInfo } from '../../lib/types'
import { useBots } from '../../stores/bots'
import { useConnection } from '../../stores/connection'
import { useMe } from '../../stores/me'

import { RosterColumn } from './index'

const navigate = vi.hoisted(() => vi.fn())

const router = vi.hoisted(() => ({
  history: { location: {}, subscribe: () => () => undefined },
  subscribe: () => () => undefined
}))

vi.mock('@tanstack/react-router', () => ({
  useRouter: () => router,
  useNavigate: () => navigate,
  useParams: () => ({})
}))

const bot = (name: string, patch: Partial<Bot> = {}) =>
  ({
    description: '',
    display_name: name[0]!.toUpperCase() + name.slice(1),
    last_activity_at: 0,
    name,
    pinned_at: null,
    sections_recent: [],
    status: 'idle',
    title: '',
    ...patch
  }) as Bot

describe('duplicating a bot', () => {
  const call = vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (method === 'hexbot.bots.duplicate') {
      return { bot: bot('owl-2', { display_name: params.name as string }), section: { id: 'c2' } }
    }

    return method === 'hexbot.bots.list'
      ? { bots: [bot('owl'), bot('hexbot', { primary: true }), bot('owl-2')] }
      : {}
  })

  beforeEach(() => {
    navigate.mockClear()
    call.mockClear()
    useMe.setState({ me: { display_name: 'Alex', id: 'local', role: 'admin' } })
    useBots.setState({
      byName: { hexbot: bot('hexbot', { primary: true }), owl: bot('owl') },
      loaded: true,
      order: ['hexbot', 'owl']
    })
    useConnection.setState({
      daemon: { duplicate_bots: true } as DaemonInfo,
      status: 'connected'
    })
    setActiveRpc({ call } as never)
  })

  it('duplicates a bot without its accounts unless told to, and never the primary bot', async () => {
    render(<RosterColumn />)
    fireEvent.contextMenu(screen.getByRole('button', { name: /Hexbot/ }))
    await screen.findByRole('menuitem', { name: 'Rename…' })
    expect(screen.queryByRole('menuitem', { name: 'Duplicate…' })).toBeNull()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })

    fireEvent.contextMenu(screen.getByRole('button', { name: /Owl/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Duplicate…' }))
    expect(await screen.findByLabelText('Name')).toHaveValue('Owl copy')
    expect(screen.getByRole('switch', { name: 'Copy plugin access' })).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }))

    await waitFor(() =>
      expect(navigate).toHaveBeenLastCalledWith({
        params: { bot: 'owl-2', section: 'c2' },
        to: '/b/$bot/s/$section'
      })
    )
    expect(call.mock.calls.find(([method]) => method === 'hexbot.bots.duplicate')?.[1]).toEqual({
      bot: 'owl',
      name: 'Owl copy',
      plugins: false
    })
  })
})
