import { act, render, waitFor } from '@testing-library/react'

import { resetShownUnread } from '../../lib/app-badge'
import { setActiveRpc } from '../../lib/rpc'
import type { Room } from '../../lib/types'
import { useBots } from '../../stores/bots'
import { useMe } from '../../stores/me'
import { useRooms } from '../../stores/rooms'
import { useTranscripts } from '../../stores/transcripts'
import { useUi } from '../../stores/ui'

import { RosterColumn } from './index'

const router = vi.hoisted(() => ({
  history: { location: {}, subscribe: () => () => undefined },
  subscribe: () => () => undefined
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ room: 'lab' }),
  useRouter: () => router
}))

it('counts the open room on the icon while a thread covers it', async () => {
  resetShownUnread()
  document.title = 'Hexbot'

  const room = {
    id: 'lab',
    members: [{ last_read_seq: 0, member_id: 'local', member_kind: 'human' }],
    name: 'Lab',
    owner_id: 'local',
    unread_count: 2
  } as Room

  useMe.setState({ me: { display_name: 'Alex', id: 'local' } })
  useBots.setState({ byName: {}, loaded: true, order: [] })
  useTranscripts.setState({ bySession: {} })
  useRooms.setState({ byId: { lab: room }, eventsByRoom: {}, liveTurnsByRoom: {}, order: ['lab'] })
  setActiveRpc({ call: vi.fn(() => Promise.resolve({ connectors: [] })) } as never)

  render(<RosterColumn />)

  // On screen, the room reads what lands: nothing on the icon.
  await waitFor(() => expect(document.title).toBe('Hexbot'))

  // Behind a thread between bots it is not read, so it counts.
  act(() => useUi.setState({ thread: { bot: 'owl', peer: 'fox' } }))
  await waitFor(() => expect(document.title).toBe('(2) Hexbot'))

  act(() => useUi.setState({ thread: null }))
  await waitFor(() => expect(document.title).toBe('Hexbot'))
})
