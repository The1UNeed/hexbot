import { fireEvent, render, screen, within } from '@testing-library/react'
import { vi } from 'vitest'

import { setActiveRpc } from '../../lib/rpc'
import type { Bot, DaemonInfo, FoundEverywhere, Room } from '../../lib/types'
import { useBots } from '../../stores/bots'
import { useConnection } from '../../stores/connection'
import { useMe } from '../../stores/me'
import { useRooms } from '../../stores/rooms'
import { useSearch } from '../../stores/search'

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

const room = {
  archived_at: null,
  id: 'garden',
  last_activity_at: 0,
  members: [],
  name: 'Garden',
  pinned_at: null
} as unknown as Room

const found: FoundEverywhere = {
  files: [
    {
      at: 20,
      author: 'owl',
      bot: 'owl',
      id: '7',
      name: 'lease.pdf',
      path: '/out/lease.pdf',
      section_id: 'c1'
    }
  ],
  messages: [
    { at: 30, author: 'local', id: '4', room_id: 'garden', snippet: 'The lease ends in May' },
    { at: 10, author: null, bot: 'owl', id: '3', section_id: 'c1', snippet: 'Read my lease' }
  ],
  more: false,
  visuals: []
}

describe('searching everything', () => {
  const call = vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (method === 'hexbot.search') {
      return params.query === 'lease'
        ? found
        : { files: [], messages: [], more: false, visuals: [] }
    }

    return method === 'hexbot.bots.list'
      ? { bots: [bot('owl'), bot('hexbot', { primary: true })] }
      : {}
  })

  beforeEach(() => {
    navigate.mockClear()
    call.mockClear()
    useSearch.getState().reset()
    useMe.setState({ me: { display_name: 'Alex', id: 'local', role: 'admin' } })
    useRooms.setState({ byId: { garden: room }, eventsByRoom: {}, order: ['garden'] })
    useBots.setState({
      byName: { hexbot: bot('hexbot', { primary: true }), owl: bot('owl') },
      loaded: true,
      order: ['hexbot', 'owl']
    })
    useConnection.setState({
      daemon: { search: true } as DaemonInfo,
      status: 'connected'
    })
    setActiveRpc({ call } as never)
  })

  const type = (value: string) =>
    fireEvent.change(screen.getByLabelText(/^Search/), { target: { value } })

  it('finds messages and files in every chat and room, and opens one on its message', async () => {
    render(<RosterColumn />)
    type('lease')
    const results = await screen.findByTestId('found-everywhere')
    const files = await within(results).findByRole('button', { name: /lease\.pdf/ })
    expect(
      within(results).getByRole('button', { name: /Garden.*You: The lease ends/ })
    ).toBeVisible()

    fireEvent.click(files)
    expect(navigate).toHaveBeenLastCalledWith({
      params: { bot: 'owl', section: 'c1' },
      to: '/b/$bot/s/$section'
    })
    expect(useSearch.getState().jump).toMatchObject({ id: '7', place: 'c1' })

    fireEvent.click(within(results).getByRole('button', { name: /The lease ends/ }))
    expect(navigate).toHaveBeenLastCalledWith({ params: { room: 'garden' }, to: '/r/$room' })
    expect(useSearch.getState().jump).toMatchObject({ id: '4', place: 'garden' })
  })

  it('says so only once the daemon has found nothing', async () => {
    render(<RosterColumn />)
    type('zebra')
    expect(screen.getByText('Searching…')).toBeVisible()
    expect(await screen.findByText('Nothing matches “zebra”.')).toBeVisible()
  })

  it('lists names at once, moves through every result with the arrows and opens the one in focus', async () => {
    render(<RosterColumn />)
    useBots.setState(state => ({
      byName: { ...state.byName, owl: bot('owl', { display_name: 'Léase Owl' }) }
    }))
    type('lease')
    const name = await screen.findByRole('button', { name: /Léase Owl/ })
    expect(screen.getByText('Searching…')).toBeVisible()
    const file = await screen.findByRole('button', { name: /lease\.pdf/ })
    expect(screen.getByRole('status')).toHaveTextContent('3 found in chats and rooms')

    const box = screen.getByLabelText(/^Search/)
    fireEvent.keyDown(box, { key: 'ArrowUp' })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(useSearch.getState().jump).toMatchObject({ id: '7' })

    // A row that has the focus itself hands it on, and Enter stays the button's own.
    file.focus()
    fireEvent.keyDown(file, { key: 'ArrowDown' })
    expect(name).toHaveFocus()
    expect(fireEvent.keyDown(name, { key: 'Enter' })).toBe(true)
  })

  it('finds names only on a daemon that cannot search', () => {
    useConnection.setState({ daemon: {} as DaemonInfo })
    render(<RosterColumn />)
    type('zebra')
    expect(screen.getByText('No bots or rooms match “zebra”.')).toBeVisible()
    expect(call).not.toHaveBeenCalledWith('hexbot.search', expect.anything())
  })
})
