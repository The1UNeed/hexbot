import { JsonRpcGatewayError } from '@hermes/shared'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'

import * as avatar from '../../components/ui/avatar'
import { authorizeCache, resetDeviceCacheForTests, writeCache } from '../../lib/device-cache'
import { restoreRoster } from '../../lib/roster-cache'
import { setActiveRpc } from '../../lib/rpc'
import type { Bot, DaemonInfo, Section } from '../../lib/types'
import { useBots } from '../../stores/bots'
import { useConnection } from '../../stores/connection'
import { useSections } from '../../stores/sections'
import { useTranscripts } from '../../stores/transcripts'
import { useUi } from '../../stores/ui'

import { ConversationColumn } from './index'

const navigate = vi.fn()
let params = { bot: 'owl', section: 'old' }
vi.mock('@tanstack/react-router', () => {
  const router = {
    matchRoutes: () => [{ params: params }],
    history: { location: {}, subscribe: () => () => {} },
    subscribe: () => () => {}
  }

  return {
    useRouter: () => router,
    useNavigate: () => navigate,
    useParams: () => params
  }
})

const section = (id: string, live: string | null = null) =>
  ({
    id,
    bot: 'owl',
    title: 'Trip',
    live_session_id: live,
    archived_at: null,
    message_count: 1,
    peer_bot: null
  }) as Section

const remembered = { bot: 'owl', section: 'old' }

const deferred = () => {
  let resolve!: (value: unknown) => void
  let reject!: (error: Error) => void

  const promise = new Promise((yes, no) => {
    resolve = yes
    reject = no
  })

  return { promise, resolve, reject }
}

let call: ReturnType<typeof vi.fn>

const reply = (method: string, input: { id?: string } = {}) =>
  Promise.resolve(
    method === 'hexbot.sections.open'
      ? { section: section(input.id ?? 'old', `live-${input.id}`), messages: [] }
      : method === 'hexbot.sections.create'
        ? { section: section(params.section) }
        : { connectors: [] }
  )

afterEach(() => vi.useRealTimers())
beforeEach(() => {
  params = { bot: 'owl', section: 'old' }
  navigate.mockReset()
  Element.prototype.scrollIntoView = vi.fn()
  useConnection.setState({
    target: { kind: 'local' },
    epoch: 'first',
    daemon: { one_chat: true } as DaemonInfo
  })
  useBots.setState({ byName: { owl: { name: 'owl', display_name: 'Owl' } as Bot }, loaded: true })
  useSections.setState({
    byId: { old: section('old') },
    idsByBot: { owl: ['old'] },
    liveSessionId: {},
    cachedMessages: {},
    choosing: null
  })
  useTranscripts.setState({ bySession: {} })
  useUi.setState({ lastSection: remembered })
  call = vi.fn(reply)
  setActiveRpc({ call } as never)
})

it.each([
  new JsonRpcGatewayError('Provider preparation failed', { code: 5200 }),
  new JsonRpcGatewayError('Pi session not found', { code: 4001 }),
  new Error('Network disconnected')
])('keeps the selected route and retries a temporary open failure: %s', async error => {
  let attempts = 0
  call.mockImplementation((method: string, input: { id?: string }) => {
    if (method === 'hexbot.sections.open' && attempts++ === 0) {
      return Promise.reject(error)
    }

    return reply(method, input)
  })
  render(<ConversationColumn />)
  expect(await screen.findByRole('alert')).toHaveTextContent(error.message)
  expect(useUi.getState().lastSection).toEqual(remembered)
  expect(call.mock.calls.filter(([method]) => method === 'hexbot.sections.create')).toHaveLength(1)
  expect(attempts).toBe(1)
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(useSections.getState().liveSessionId.old).toBe('live-old'))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(navigate).not.toHaveBeenCalled()
  expect(useUi.getState().lastSection).toEqual(remembered)
  expect(attempts).toBe(2)
})
it('keeps what a chat shows when its read fails, with a small card to retry', async () => {
  let attempts = 0
  const first = deferred()
  call.mockImplementation((method: string, input: { id?: string }) => {
    if (method === 'hexbot.sections.open' && attempts++ === 0) {
      return first.promise
    }

    return method === 'hexbot.sections.open'
      ? Promise.resolve({
          section: section('old', 'live-old'),
          messages: [
            { role: 'user', text: 'Older question' },
            { role: 'assistant', text: 'Newest answer' }
          ]
        })
      : reply(method, input)
  })
  useSections.setState({
    cachedMessages: {
      old: [
        {
          attachments: [],
          createdAt: 0,
          id: 'cached',
          role: 'assistant',
          streaming: false,
          text: 'Newest answer',
          toolCalls: []
        }
      ]
    }
  })
  render(<ConversationColumn />)
  expect(await screen.findByText('Newest answer')).toBeInTheDocument()
  // The first page fills in after the first frame, keeping the reading position.
  await act(() => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve))))
  const viewport = document.querySelector<HTMLElement>('.hex-fade-mask')!
  Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 2000 })
  viewport.scrollTop = 0
  await act(async () => first.reject(new Error('Request timed out after 120s')))
  const card = await screen.findByTestId('missing-messages')
  // Read at the bottom, the card under the messages comes into view.
  await waitFor(() => expect(viewport.scrollTop).toBe(2000))
  expect(card).toHaveTextContent("This chat didn't finish loading")
  expect(card).toHaveTextContent('Request timed out after 120s')
  expect(screen.getByText('Newest answer')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('Older question')).toBeInTheDocument()
  expect(screen.queryByTestId('missing-messages')).toBeNull()
  expect(attempts).toBe(2)
})
it('drops the card once another read loads the chat, even with the same live session', async () => {
  let attempts = 0
  call.mockImplementation((method: string, input: { id?: string }) =>
    method === 'hexbot.sections.open' && attempts++ === 0
      ? Promise.reject(new Error('Request timed out after 120s'))
      : method === 'hexbot.sections.open'
        ? Promise.resolve({
            section: section('old', 'live-old'),
            messages: [{ role: 'assistant', text: 'Newest answer' }]
          })
        : reply(method, input)
  )
  // Loaded before the read failed: the read that succeeds names the same session.
  useSections.setState({
    liveSessionId: { old: 'live-old' },
    cachedMessages: {
      old: [
        {
          attachments: [],
          createdAt: 0,
          id: 'cached',
          role: 'assistant',
          streaming: false,
          text: 'Newest answer',
          toolCalls: []
        }
      ]
    }
  })
  render(<ConversationColumn />)
  expect(await screen.findByTestId('missing-messages')).toBeInTheDocument()
  // Such as the reopen a send makes when the chat is not live.
  await act(async () => void (await useSections.getState().open('old')))
  expect(screen.queryByTestId('missing-messages')).toBeNull()
  expect(screen.getByText('Newest answer')).toBeInTheDocument()
})
it('never stacks answered cards from older messages above the one just sent', async () => {
  const start = 2_000_000_000_000

  // One a minute: more than a chat shows at once, and the last is the one just sent.
  const messages = Array.from({ length: 80 }, (_, index) => ({
    attachments: [],
    createdAt: index === 79 ? start + index * 60_000 : 0,
    id: `message ${index}`,
    role: 'user' as const,
    sentAt: start + index * 60_000,
    streaming: false,
    text: `message ${index}`,
    toolCalls: []
  }))

  const card = (requestId: string, minute: number, decision?: 'once') => ({
    choices: ['once' as const, 'deny' as const],
    decision,
    receivedAt: start + minute * 60_000 + 1,
    requestId,
    sessionId: 'live-old',
    title: requestId
  })

  useTranscripts.getState().open('live-old', 'old', messages)
  useTranscripts.setState(({ bySession }) => ({
    bySession: {
      'live-old': {
        ...bySession['live-old']!,
        approvals: [
          card('waiting step', 1),
          card('older step', 2, 'once'),
          card('recent step', 77, 'once')
        ]
      }
    }
  }))
  render(<ConversationColumn />)
  // The first page is in, and the oldest messages are not.
  expect(await screen.findByText('message 20')).toBeInTheDocument()
  expect(screen.queryByText('message 19')).toBeNull()
  // A card you must answer never hides.
  expect(screen.getByText('waiting step')).toBeInTheDocument()
  expect(screen.queryByText('older step')).toBeNull()

  const recent = screen.getByText('recent step')

  const follows = (text: string) =>
    Boolean(
      recent.compareDocumentPosition(screen.getByText(text)) & Node.DOCUMENT_POSITION_FOLLOWING
    )

  expect([follows('message 77'), follows('message 78')]).toEqual([false, true])
})
it('redirects a genuinely deleted old ID to the canonical chat', async () => {
  call.mockImplementation((method: string, input: { id?: string }) => {
    if (method === 'hexbot.sections.open') {
      return Promise.reject(new JsonRpcGatewayError('section not found', { code: 4204 }))
    }

    if (method === 'hexbot.sections.create') {
      return Promise.resolve({ section: section('canonical') })
    }

    return reply(method, input)
  })
  render(<ConversationColumn />)
  await waitFor(() =>
    expect(navigate).toHaveBeenCalledWith({
      to: '/b/$bot/s/$section',
      params: { bot: 'owl', section: 'canonical' },
      replace: true
    })
  )
})
it('offers Retry when a missing reply resolves to the same catalog ID', async () => {
  call.mockImplementation((method: string, input: { id?: string }) =>
    method === 'hexbot.sections.open'
      ? Promise.reject(new JsonRpcGatewayError('section not found', { code: 4204 }))
      : reply(method, input)
  )
  render(<ConversationColumn />)
  expect(await screen.findByRole('button', { name: 'Retry' })).toBeVisible()
  expect(screen.queryByText('This chat is no longer available')).toBeNull()
  expect(useUi.getState().lastSection).toEqual(remembered)
  expect(navigate).not.toHaveBeenCalled()
})
it.each(['navigate', 'daemon', 'unmount'] as const)(
  'ignores a late missing-section failure after %s',
  async action => {
    const old = deferred()
    let held = false
    call.mockImplementation((method: string, input: { id?: string }) => {
      if (method === 'hexbot.sections.open' && input.id === 'old' && !held) {
        held = true

        return old.promise
      }

      return reply(method, input)
    })
    const view = render(<ConversationColumn />)
    await waitFor(() => expect(held).toBe(true))

    const canonicalCalls = call.mock.calls.filter(
      ([method]) => method === 'hexbot.sections.create'
    ).length

    if (action === 'navigate') {
      params = { bot: 'owl', section: 'new' }
      view.rerender(<ConversationColumn />)
    }

    if (action === 'daemon') {
      act(() =>
        useConnection.setState({ target: { kind: 'local', origin: 'http://another-daemon' } })
      )
    }

    if (action === 'unmount') {
      view.unmount()
    }

    await act(async () => {
      old.reject(new JsonRpcGatewayError('section not found', { code: 4204 }))
    })
    expect(call.mock.calls.filter(([method]) => method === 'hexbot.sections.create')).toHaveLength(
      canonicalCalls + (action === 'daemon' ? 1 : 0)
    )
    expect(navigate).not.toHaveBeenCalled()
    expect(useUi.getState().lastSection).toEqual(remembered)
  }
)
it('ignores late canonical resolution after navigation', async () => {
  const canonical = deferred()
  call.mockImplementation((method: string, input: { id?: string }) => {
    if (method === 'hexbot.sections.open' && input.id === 'old') {
      return Promise.reject(new JsonRpcGatewayError('section not found', { code: 4204 }))
    }

    if (method === 'hexbot.sections.create') {
      return canonical.promise
    }

    return reply(method, input)
  })
  const view = render(<ConversationColumn />)
  await waitFor(() => expect(call).toHaveBeenCalledWith('hexbot.sections.create', { bot: 'owl' }))
  params = { bot: 'owl', section: 'new' }
  view.rerender(<ConversationColumn />)
  await act(async () => {
    canonical.resolve({ section: section('canonical') })
  })
  expect(navigate).not.toHaveBeenCalled()
  expect(useUi.getState().lastSection).toEqual(remembered)
})

it('keeps a deep-linked bot and remembered chat while an incomplete cached roster awaits the network', async () => {
  await resetDeviceCacheForTests()
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('IDBKeyRange', IDBKeyRange)
  const scope = 'local:http://cache.test'
  const held = deferred()
  call.mockImplementation((method: string, input: { id?: string }) =>
    method === 'hexbot.bots.list' ? held.promise : reply(method, input)
  )
  useConnection.setState({
    target: { kind: 'local', origin: 'http://cache.test' },
    daemon: { install_id: 'daemon', one_chat: true } as DaemonInfo
  })
  useBots.getState().reset()

  try {
    await authorizeCache(scope, 'daemon', () => true)
    await writeCache(scope, 'roster', {
      daemon: 'daemon',
      bots: [{ name: 'other', display_name: 'Other' }],
      sections: [],
      rooms: [],
      me: null
    })
    const listing = useBots.getState().refresh()
    await restoreRoster(scope)
    render(<ConversationColumn />)
    await waitFor(() => expect(useSections.getState().liveSessionId.old).toBe('live-old'))
    expect(screen.queryByText('This bot no longer exists')).toBeNull()
    expect(useUi.getState().lastSection).toEqual(remembered)
    await act(async () => {
      held.resolve({ bots: [{ name: 'owl', display_name: 'Owl' }] })
      await listing
    })
    expect(screen.queryByText('This bot no longer exists')).toBeNull()
    expect(useBots.getState().byName.owl).toBeDefined()
  } finally {
    await resetDeviceCacheForTests()
    vi.unstubAllGlobals()
  }
})
it('shows the bot loading, not an empty chat, until the history arrives', async () => {
  const held = deferred()
  call.mockImplementation((method: string, input: { id?: string }) =>
    method === 'hexbot.sections.open' ? held.promise : reply(method, input)
  )
  render(<ConversationColumn />)
  expect(await screen.findByRole('status', { name: "Opening Owl's chat" })).toBeInTheDocument()
  await waitFor(() =>
    expect(call.mock.calls.some(([method]) => method === 'hexbot.sections.open')).toBe(true)
  )
  expect(screen.getByRole('status', { name: "Opening Owl's chat" })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /What can you help me/i })).toBeNull()
  await act(async () => {
    held.resolve({
      section: section('old', 'live-old'),
      messages: [{ role: 'assistant', text: 'Owl history' }]
    })
  })
  expect(await screen.findByText('Owl history')).toBeInTheDocument()
  expect(screen.queryByRole('status', { name: "Opening Owl's chat" })).toBeNull()
})
it('keeps loading over an empty saved history until the read finds what arrived since', async () => {
  const held = deferred()
  call.mockImplementation((method: string, input: { id?: string }) =>
    method === 'hexbot.sections.open' ? held.promise : reply(method, input)
  )
  useSections.setState({ cachedMessages: { old: [] } })
  render(<ConversationColumn />)
  await waitFor(() =>
    expect(call.mock.calls.some(([method]) => method === 'hexbot.sections.open')).toBe(true)
  )
  expect(screen.getByRole('status', { name: "Opening Owl's chat" })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /What can you help me/i })).toBeNull()
  await act(async () => {
    held.resolve({
      section: section('old', 'live-old'),
      messages: [{ role: 'assistant', text: 'Sent from the phone' }]
    })
  })
  expect(await screen.findByText('Sent from the phone')).toBeInTheDocument()
})
it('shows an empty chat once its history is read', async () => {
  call.mockImplementation((method: string, input: { id?: string }) =>
    method === 'hexbot.sections.open'
      ? Promise.resolve({ section: section('old'), messages: [] })
      : reply(method, input)
  )
  render(<ConversationColumn />)
  expect(await screen.findByRole('button', { name: /What can you help me/i })).toBeInTheDocument()
  expect(screen.queryByRole('status', { name: "Opening Owl's chat" })).toBeNull()
})
it('shows the summary on reopen and during a live turn, then goes back to the reply', async () => {
  const context = { compact_at: 255616, compacting: true, seq: 2, tokens: 147964, window: 272000 }
  call.mockImplementation((method: string, input: { id?: string }) =>
    method === 'hexbot.sections.open'
      ? Promise.resolve({ section: section('old', 'live-old'), busy: true, context, messages: [] })
      : reply(method, input)
  )
  render(<ConversationColumn />)
  const summary = 'Owl is summarising older messages'
  expect(await screen.findByRole('status', { name: summary })).toBeVisible()
  const actions = useTranscripts.getState()
  act(() => actions.messageStart('live-old'))
  expect(screen.getByTestId('thinking')).toHaveTextContent('Summarising older messages…')
  act(() => actions.sessionContext('live-old', { ...context, compacting: false, seq: 3 }))
  expect(screen.getByTestId('thinking')).toHaveTextContent('Thinking…')
  act(() => actions.sessionContext('live-old', { ...context, seq: 4 }))
  expect(screen.getByRole('status', { name: summary })).toBeVisible()
  act(() => actions.messageComplete('live-old', { text: 'Done' }))
  expect(screen.queryByTestId('thinking')).toBeNull()
})
it('shows a busy chat before its first bubble and clears it before the sidebar refreshes', async () => {
  call.mockImplementation((method: string, input: { id?: string }) =>
    method === 'hexbot.sections.open'
      ? Promise.resolve({ section: section('old', 'live-old'), busy: true, messages: [] })
      : reply(method, input)
  )
  render(<ConversationColumn />)
  expect(await screen.findByRole('status', { name: 'Owl is working' })).toBeVisible()
  expect(screen.queryByRole('heading', { name: 'Owl' })).toBeNull()
  act(() => {
    useBots.setState({
      byName: {
        owl: {
          ...useBots.getState().byName.owl,
          status: 'working',
          status_detail: { section_id: 'old' }
        } as Bot
      }
    })
    useTranscripts.getState().messageStart('live-old')
  })
  expect(screen.getByTestId('thinking')).toHaveTextContent('Thinking…')
  act(() => useTranscripts.getState().messageComplete('live-old', { text: 'Done' }))
  expect(screen.getByText('Done')).toBeVisible()
  expect(screen.queryByTestId('thinking')).toBeNull()
})
it("shows a failure with nowhere else to show, such as a dream's, in an empty chat", async () => {
  useBots.setState({
    byName: {
      owl: {
        name: 'owl',
        display_name: 'Owl',
        status: 'stopped',
        status_detail: {
          action: { kind: 'retry' },
          in_chat: true,
          room_id: null,
          section_id: 'dream-1',
          session_id: 'live-dream',
          since: 1_757_600_000,
          text: 'fetch failed'
        }
      } as Bot
    }
  })
  call.mockImplementation((method: string, input: { id?: string }) =>
    method === 'hexbot.sections.open'
      ? Promise.resolve({ section: section('old', 'live-old'), messages: [] })
      : reply(method, input)
  )
  render(<ConversationColumn />)
  expect(await screen.findByTestId('stopped-card')).toHaveTextContent("Owl couldn't reach its provider")
  // The card floats above the composer; the empty chat keeps its welcome.
  expect(await screen.findByRole('heading', { name: 'Owl' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(screen.queryByTestId('stopped-card')).toBeNull()
  expect(call).toHaveBeenCalledWith('hexbot.bots.clear_status', { name: 'owl' })
})
it('a slower read of a chat left since does not put the next one back to loading', async () => {
  const held = deferred()
  call.mockImplementation((method: string, input: { id?: string }) =>
    method === 'hexbot.sections.open'
      ? input.id === 'old'
        ? held.promise
        : Promise.resolve({ section: section(input.id ?? '', `live-${input.id}`), messages: [] })
      : reply(method, input)
  )
  useSections.setState(state => ({
    byId: { ...state.byId, next: section('next') },
    idsByBot: { owl: ['old', 'next'] }
  }))
  const view = render(<ConversationColumn />)
  await waitFor(() =>
    expect(
      call.mock.calls.some(
        ([method, input]) => method === 'hexbot.sections.open' && input.id === 'old'
      )
    ).toBe(true)
  )
  params = { bot: 'owl', section: 'next' }
  view.rerender(<ConversationColumn />)
  expect(await screen.findByRole('button', { name: /What can you help me/i })).toBeInTheDocument()
  await act(async () => {
    held.resolve({ section: section('old', 'live-old'), messages: [] })
  })
  expect(screen.getByRole('button', { name: /What can you help me/i })).toBeInTheDocument()
  expect(screen.queryByRole('status', { name: "Opening Owl's chat" })).toBeNull()
})

it('renders only the streaming row on each delta, keeping finished rows and Markdown still', async () => {
  call.mockImplementation((method: string, input: { id?: string }) =>
    method === 'hexbot.sections.open'
      ? Promise.resolve({
          section: section('old', 'live-old'),
          messages: Array.from({ length: 60 }, (_, i) => ({
            row_id: `r${i}`,
            role: 'assistant',
            text: `Finished ${i}`
          }))
        })
      : reply(method, input)
  )
  render(<ConversationColumn />)
  await screen.findByText('Finished 59')
  await waitFor(() => expect(useSections.getState().liveSessionId.old).toBe('live-old'))
  const rowRender = vi.spyOn(avatar, 'useFaceColor')
  act(() => useTranscripts.getState().messageStart('live-old'))
  rowRender.mockClear()
  const before = useTranscripts.getState().bySession['live-old']!.messages

  for (let i = 0; i < 5; i++) {
    act(() => useTranscripts.getState().messageDelta('live-old', 'token'))
    expect(screen.getByText('token'.repeat(i + 1))).toBeVisible()
  }

  expect(rowRender).toHaveBeenCalledTimes(5)
  expect(useTranscripts.getState().bySession['live-old']!.messages[0]).toBe(before[0])
  rowRender.mockRestore()
  act(() => useTranscripts.getState().messageInterim('live-old', '', true))
  act(() => useTranscripts.getState().messageDelta('live-old', 'Final words'))
  expect(screen.getAllByText('token'.repeat(5))).toHaveLength(1)
  expect(screen.getByText('Final words')).toBeVisible()
  act(() => useTranscripts.getState().messageComplete('live-old', { text: 'Final words.' }))
  expect(screen.queryByText('Final words')).toBeNull()
  expect(screen.getAllByText('Final words.')).toHaveLength(1)
})

function historyViewport(message: HTMLElement) {
  const viewport = message.closest('.overflow-y-auto') as HTMLDivElement
  const rows = () => [...viewport.querySelectorAll('[data-search-id]')]
  const first = rows()[0]!
  Object.defineProperty(first, 'offsetTop', { get: () => rows().indexOf(first) * 20 })
  Object.defineProperty(viewport, 'scrollHeight', {
    configurable: true,
    get: () => rows().length * 20
  })
  Object.defineProperty(viewport, 'clientHeight', { value: 400 })

  return viewport
}

it('reveals one page per upward scroll and resets the window on navigation', async () => {
  call.mockImplementation((method: string, input: { id?: string }) =>
    method === 'hexbot.sections.open'
      ? Promise.resolve({
          section: section(input.id!, `live-${input.id}`),
          messages: Array.from({ length: 190 }, (_, i) => ({
            row_id: `r${i}`,
            role: 'assistant',
            text: `${input.id} ${i}`
          }))
        })
      : reply(method, input)
  )
  // Frames wait for the test, so the first one is seen before the page fills in.
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })

  const firstFrame = async (text: string) => {
    await screen.findByText(text)
    // The newest few draw first, so switching paints at once; the page follows.
    expect(screen.getAllByTestId('bot-message')).toHaveLength(10)
    act(() => void vi.advanceTimersToNextFrame())
    await waitFor(() => expect(screen.getAllByTestId('bot-message')).toHaveLength(60))
  }

  const view = render(<ConversationColumn />)
  await firstFrame('old 189')
  const viewport = historyViewport(screen.getByText('old 189'))
  fireEvent.scroll(viewport, { target: { scrollTop: 300 } })
  expect(screen.getAllByTestId('bot-message')).toHaveLength(60)
  fireEvent.scroll(viewport, { target: { scrollTop: 50 } })
  expect(screen.getAllByTestId('bot-message')).toHaveLength(120)
  expect(viewport.scrollTop).toBe(1250)
  fireEvent.scroll(viewport)
  expect(screen.getAllByTestId('bot-message')).toHaveLength(120)
  // At the hard edge there is no scroll event for a pull or Page Up.
  viewport.scrollTop = 0
  fireEvent.touchStart(viewport, { touches: [{ clientY: 50 }] })
  fireEvent.touchMove(viewport, { touches: [{ clientY: 95 }] })
  expect(screen.getAllByTestId('bot-message')).toHaveLength(180)
  viewport.scrollTop = 0
  fireEvent.keyDown(viewport, { key: 'PageUp' })
  expect(screen.getAllByTestId('bot-message')).toHaveLength(190)
  params = { bot: 'owl', section: 'new' }
  useSections.setState({ byId: { new: section('new') } })
  view.rerender(<ConversationColumn />)
  await firstFrame('new 189')
})

it('reads one earlier page at a time and keeps the latest scroll position while it loads', async () => {
  const page = deferred()
  const reads = () => call.mock.calls.filter(([method]) => method === 'hexbot.sections.history')
  useConnection.setState({
    daemon: { one_chat: true, install_id: 'paged', history_pages: true } as DaemonInfo
  })
  call.mockImplementation((method: string, input: { id?: string }) => {
    if (method === 'hexbot.sections.history') {
      return page.promise
    }

    return method === 'hexbot.sections.open'
      ? Promise.resolve({
          section: section('old', 'live-old'),
          history_before: 'page-1',
          messages: Array.from({ length: 60 }, (_, i) => ({
            role: 'assistant',
            row_id: `r${i}`,
            text: `Recent ${i}`
          }))
        })
      : reply(method, input)
  })
  render(<ConversationColumn />)

  const viewport = historyViewport(await screen.findByText('Recent 0'))
  expect(reads()).toHaveLength(0)
  fireEvent.scroll(viewport, { target: { scrollTop: 50 } })
  expect(await screen.findByText('Loading earlier messages…')).toBeVisible()
  expect(reads()[0]?.[1]).toMatchObject({ history_before: 'page-1', history_bytes: 192 * 1024 })
  fireEvent.scroll(viewport, { target: { scrollTop: 0 } })
  fireEvent.wheel(viewport, { deltaY: -10 })
  fireEvent.scroll(viewport, { target: { scrollTop: 200 } })
  // A reply grew by 120px below the reader, in addition to the 20px prepended above.
  Object.defineProperty(viewport, 'scrollHeight', { value: 1340 })
  await act(async () => {
    page.resolve({ messages: [{ role: 'assistant', row_id: 'first', text: 'First message' }] })
  })
  expect(screen.getByText('First message')).toBeVisible()
  expect(viewport.scrollTop).toBe(220)
  expect(screen.queryByText('Loading earlier messages…')).toBeNull()
  fireEvent.scroll(viewport, { target: { scrollTop: 0 } })
  expect(reads()).toHaveLength(1)
})
