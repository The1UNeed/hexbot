import { JsonRpcGatewayError } from '@hermes/shared'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider
} from '@tanstack/react-router'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

import { CONNECT_WAIT_MS, setActiveRpc } from '../../lib/rpc'
import type { Bot, DaemonInfo, Section } from '../../lib/types'
import { useChatSelection } from '../../lib/use-chat-selection'
import { Route as HomeRoute } from '../../routes/index'
import { useBots } from '../../stores/bots'
import { invalidateConnectionReads, useConnection } from '../../stores/connection'
import { fileCommentsActions } from '../../stores/file-comments'
import { useSections } from '../../stores/sections'
import { useTranscripts } from '../../stores/transcripts'
import { useUi } from '../../stores/ui'
import { useVisuals } from '../../stores/visuals'
import { ChatChooser } from '../chat-chooser'
import { WindowShortcut } from '../window-shortcut'

import { ConversationColumn } from './index'

const section = (id: string, extra: Partial<Section> = {}) =>
  ({
    id,
    bot: 'owl',
    title: id,
    peer_bot: null,
    archived_at: null,
    message_count: 2,
    live_session_id: id,
    ...extra
  }) as Section

const old = section('old')
const canonical = section('canonical')
const peer = section('peer', { peer_bot: 'yak' })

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
let modern = true

const reply = (method: string, input: Record<string, unknown> = {}) =>
  Promise.resolve(
    method === 'hexbot.info'
      ? { one_chat: modern }
      : method === 'hexbot.sections.list'
        ? { sections: [old, canonical, peer] }
        : method === 'hexbot.sections.create'
          ? { section: canonical }
          : method === 'hexbot.sections.unarchive'
            ? { section: section(String(input.id)) }
            : method === 'hexbot.sections.open'
              ? {
                  section: section(
                    String(input.id),
                    input.id === 'peer' ? { peer_bot: 'yak' } : {}
                  ),
                  messages: [{ role: 'assistant', text: `${input.id} history` }],
                  ...(input.id === 'peer'
                    ? { pending_clarify: { request_id: 'question', question: 'Which file?' } }
                    : {})
                }
              : method === 'file.attach'
                ? { attached: true, id: `upload-${String(input.session_id)}` }
                : { connectors: [] }
  )

const calls = (method: string) => call.mock.calls.filter(([name]) => name === method)

/** A roster click, as the roster makes it. */
let selectChat: ReturnType<typeof useChatSelection>['selectChat']

function Roster() {
  selectChat = useChatSelection().selectChat

  return null
}

async function mount(initial = '/b/owl/s/old', shortcut = false) {
  const root = createRootRoute({
    component: () => (
      <>
        <Roster />
        {shortcut && <WindowShortcut />}
        <ChatChooser />
        <Outlet />
      </>
    )
  })

  const home = createRoute({
    getParentRoute: () => root,
    path: '/',
    beforeLoad: HomeRoute.options.beforeLoad
  })

  const chat = createRoute({
    getParentRoute: () => root,
    path: '/b/$bot/s/$section',
    component: ConversationColumn
  })

  const room = createRoute({
    getParentRoute: () => root,
    path: '/r/$room',
    component: () => <p>Garden room</p>
  })

  const search = createRoute({
    getParentRoute: () => root,
    path: '/search',
    component: () => <p>Search page</p>
  })

  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ['/search', initial] }),
    routeTree: root.addChildren([home, chat, room, search])
  })

  await router.load()
  const view = render(<RouterProvider router={router} />)

  return { ...view, router }
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  modern = true
  useConnection.setState({
    target: { kind: 'local' },
    epoch: 'first',
    // The store's initial status; the drop test moves it.
    status: 'idle',
    daemon: { one_chat: true } as DaemonInfo
  })
  useBots.setState({ byName: { owl: { name: 'owl', display_name: 'Owl' } as Bot }, loaded: true })
  // Histories held from the previous test's daemon would show at once.
  useSections.getState().reset()
  useSections.setState({
    byId: { old, canonical },
    idsByBot: { owl: ['old', 'canonical'] },
    liveSessionId: {},
    choosing: null
  })
  useTranscripts.setState({ bySession: {} })
  useUi.setState({ lastSection: { bot: 'owl', section: 'old' } })
  call = vi.fn(reply)
  setActiveRpc({ call } as never)
})
afterEach(() => setActiveRpc(null))
it.each(['bookmark', 'startup', 'back', 'loaded'] as const)(
  'resolves a healthy survivor before opening or showing it: %s',
  async source => {
    if (source === 'loaded') {
      await useSections.getState().open('old')
    }

    call.mockClear()
    const view = await mount(source === 'startup' ? '/' : '/b/owl/s/old')
    expect(screen.queryByText('old history')).toBeNull()
    await waitFor(() => expect(view.router.state.location.pathname).toBe('/b/owl/s/canonical'))
    expect(await screen.findByText('canonical history')).toBeVisible()
    expect(calls('hexbot.sections.open').some(([, p]) => p.id === 'old')).toBe(false)

    if (source === 'back') {
      await act(async () => {
        await view.router.navigate({ to: '/r/$room', params: { room: 'garden' } })
        view.router.history.back()
      })
      expect(await screen.findByText('canonical history')).toBeVisible()
    }

    expect(calls('hexbot.sections.create').length).toBeLessThanOrEqual(3)
  }
)
it('keeps the open chat on screen through a dropped connection and a report reload', async () => {
  // A live ID unlike the section's own, as the daemon gives.
  call.mockImplementation(async (method: string, input: Record<string, unknown>) => {
    const answer = (await reply(method, input)) as { section?: Section }

    return method === 'hexbot.sections.open'
      ? {
          section: { ...answer.section, live_session_id: 'live-1' },
          messages: [{ role: 'assistant', row_id: 'kept', text: 'canonical history' }]
        }
      : answer
  })
  await mount('/b/owl/s/canonical')
  const shown = await screen.findByText('canonical history')
  await act(async () => useConnection.getState().setDaemon(null))
  expect(shown).toBeInTheDocument()
  await act(async () => useConnection.getState().setDaemon({ one_chat: true } as DaemonInfo))
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled())
  // A dream report: the chat is read again into the same transcript.
  const transcript = () => screen.getByText('canonical history').closest('[class*="52rem"]')
  const before = transcript()
  await act(async () => {
    useSections.getState().forgetLive('canonical')
    await useSections.getState().open('canonical')
  })
  expect(transcript()).toBe(before)
})
it.each([false, true])(
  'a drop longer than a connection wait keeps the chat; a reconnect that cannot read the daemon offers Retry, info fails=%s',
  async infoFails => {
    await mount('/b/owl/s/canonical')
    const shown = await screen.findByText('canonical history')
    vi.useFakeTimers({ shouldAdvanceTime: true })

    try {
      // ConnectionSupervisor.handleDrop: no client, no daemon, reconnecting.
      await act(async () => {
        setActiveRpc(null)
        useConnection.getState().setDaemon(null)
        useConnection.getState().setStatus('reconnecting')
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CONNECT_WAIT_MS + 1000)
      })
      expect(shown).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    } finally {
      vi.useRealTimers()
    }

    // The same daemon process answers: the client is set, then the status,
    // and hydration clears the daemon before hexbot.info answers.
    if (infoFails) {
      call.mockImplementation((method: string, input: Record<string, unknown>) =>
        method === 'hexbot.info'
          ? Promise.reject(new Error('Info unavailable'))
          : reply(method, input)
      )
    }

    await act(async () => {
      setActiveRpc({ call } as never)
      useConnection.getState().setStatus('connected')
    })

    if (infoFails) {
      expect(await screen.findByRole('button', { name: 'Retry' })).toBeVisible()

      return
    }

    await act(async () => useConnection.getState().setDaemon({ one_chat: true } as DaemonInfo))
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled())
  }
)
it('leaves an explicit peer thread and its question on that thread', async () => {
  const view = await mount('/b/owl/s/peer')
  expect(await screen.findByText('Which file?')).toBeVisible()
  expect(view.router.state.location.pathname).toBe('/b/owl/s/peer')
  expect(calls('hexbot.sections.create')).toHaveLength(0)
  expect(useSections.getState().liveSessionId.peer).toBe('peer')
})
it.each(['room', 'back', 'same-url', 'daemon', 'epoch', 'unmount'] as const)(
  'a late canonical lookup yields to %s',
  async action => {
    const held = deferred()
    call.mockImplementation((method: string, input: Record<string, unknown>) =>
      method === 'hexbot.sections.create' ? held.promise : reply(method, input)
    )
    const view = await mount()
    await waitFor(() => expect(calls('hexbot.sections.create')).toHaveLength(1))
    await act(async () => {
      if (action === 'room') {
        void view.router.navigate({ to: '/r/$room', params: { room: 'garden' } })
      }

      if (action === 'back') {
        view.router.history.back()
      }

      if (action === 'same-url') {
        view.router.history.push('/b/owl/s/old')
      }

      if (action === 'daemon') {
        useConnection.getState().setTarget({ kind: 'local', origin: 'http://other' })
      }

      if (action === 'epoch') {
        useConnection.getState().setEpoch('second')
      }

      if (action === 'unmount') {
        view.unmount()
      }

      held.resolve({ section: canonical })
    })

    if (['room', 'back', 'unmount'].includes(action)) {
      expect(calls('hexbot.sections.open')).toHaveLength(0)
    }

    if (action === 'room') {
      expect(view.router.state.location.pathname).toBe('/r/garden')
    }

    if (action === 'back') {
      expect(view.router.state.location.pathname).toBe('/search')
    }
  }
)
it.each(['info', 'list', 'open'] as const)(
  'keeps an honest Retry after a temporary %s failure',
  async boundary => {
    if (boundary === 'info') {
      useConnection.setState({ daemon: null })
    }

    if (boundary === 'list') {
      useSections.setState({ byId: {}, idsByBot: {} })
    }

    const method = `hexbot.${boundary === 'info' ? 'info' : `sections.${boundary}`}`
    let failed = false
    call.mockImplementation((name: string, input: Record<string, unknown>) => {
      if (name === method && !failed) {
        failed = true

        return Promise.reject(new Error('Temporary failure'))
      }

      return reply(name, input)
    })
    const view = await mount(boundary === 'open' ? '/b/owl/s/canonical' : '/b/owl/s/old')
    expect(await screen.findByRole('alert')).toHaveTextContent('Temporary failure')
    expect(view.router.state.location.pathname).toBe(
      boundary === 'open' ? '/b/owl/s/canonical' : '/b/owl/s/old'
    )

    if (boundary === 'info') {
      expect(calls('hexbot.sections.create')).toHaveLength(0)
    }

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('canonical history')).toBeVisible()
  }
)
it('offers the older-daemon chooser and cancel without adopting the bookmarked row', async () => {
  modern = false
  useConnection.setState({ daemon: { one_chat: false } as unknown as DaemonInfo })
  const view = await mount()
  expect(await screen.findByRole('dialog')).toBeVisible()
  expect(calls('hexbot.sections.unarchive')).toHaveLength(0)
  expect(calls('hexbot.sections.open')).toHaveLength(0)
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape', code: 'Escape' })
  expect(view.router.state.location.pathname).toBe('/b/owl/s/old')
  expect(calls('hexbot.sections.create')).toHaveLength(0)
  expect(calls('hexbot.sections.unarchive')).toHaveLength(0)
})
it('persists the older-daemon chosen chat before opening it', async () => {
  modern = false
  useConnection.setState({ daemon: { one_chat: false } as unknown as DaemonInfo })
  await mount()
  fireEvent.click(await screen.findByRole('button', { name: /canonical/ }))
  expect(await screen.findByText('canonical history')).toBeVisible()
  const methods = call.mock.calls.map(([method]) => method)
  expect(methods.indexOf('hexbot.sections.unarchive')).toBeLessThan(
    methods.indexOf('hexbot.sections.open')
  )
  expect(calls('hexbot.sections.unarchive')[0]![1]).toEqual({ id: 'canonical' })
})
it('does not bounce a route on a temporary open error with code 4001', async () => {
  call.mockImplementation((method: string, input: Record<string, unknown>) =>
    method === 'hexbot.sections.open'
      ? Promise.reject(new JsonRpcGatewayError('Pi session not found', { code: 4001 }))
      : reply(method, input)
  )
  const view = await mount('/b/owl/s/canonical')
  expect(await screen.findByRole('alert')).toHaveTextContent('Pi session not found')
  expect(view.router.state.location.pathname).toBe('/b/owl/s/canonical')
})

it('binds same-URL navigation to a new lookup, ignoring the old reply', async () => {
  const first = deferred()
  const second = deferred()
  let lookups = 0
  call.mockImplementation((method: string, input: Record<string, unknown>) =>
    method === 'hexbot.sections.create'
      ? ++lookups === 1
        ? first.promise
        : lookups === 2
          ? second.promise
          : reply(method, input)
      : reply(method, input)
  )
  const view = await mount()
  await waitFor(() => expect(lookups).toBe(1))
  await act(async () => {
    view.router.history.push('/b/owl/s/old')
  })
  await waitFor(() => expect(lookups).toBe(2))
  await act(async () => first.resolve({ section: canonical }))
  expect(view.router.state.location.pathname).toBe('/b/owl/s/old')
  expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull()
  expect(calls('hexbot.sections.open')).toHaveLength(0)
  await act(async () => second.resolve({ section: canonical }))
  expect(await screen.findByText('canonical history')).toBeVisible()
})

it('dismisses a route chooser when navigation supersedes its entry', async () => {
  modern = false
  useConnection.setState({ daemon: { one_chat: false } as unknown as DaemonInfo })
  const view = await mount()
  await screen.findByRole('dialog')
  const obsolete = useSections.getState().choosing!
  await act(async () => {
    await view.router.navigate({ to: '/r/$room', params: { room: 'garden' } })
    obsolete.pick(old)
  })
  expect(useSections.getState().choosing).toBeNull()
  expect(calls('hexbot.sections.unarchive')).toHaveLength(0)
  expect(view.router.state.location.pathname).toBe('/r/garden')
})

it.each(['empty', 'history', 'stopped', 'archived'] as const)(
  'peer routes expose transcript and pending answers without owner input: %s',
  async kind => {
    call.mockImplementation((method: string, input: Record<string, unknown> = {}) =>
      method === 'hexbot.sections.open'
        ? Promise.resolve({
            section: section('peer', {
              peer_bot: 'yak',
              archived_at: kind === 'archived' ? 1 : null,
              live_session_id: 'peer-live'
            }),
            messages:
              kind === 'empty'
                ? []
                : [
                    { role: 'user', text: 'Peer request' },
                    { role: 'assistant', text: 'Peer response' }
                  ],
            ...(kind === 'empty'
              ? {}
              : {
                  pending_clarify: { request_id: 'question', qid: 'file', question: 'Which file?' }
                })
          })
        : reply(method, input)
    )
    const view = await mount('/b/owl/s/peer')
    await waitFor(() => expect(useSections.getState().liveSessionId.peer).toBe('peer-live'))

    if (kind === 'stopped') {
      act(() => useTranscripts.getState().errorEvent('peer-live', 'Peer failed'))
      expect(await screen.findByText('Peer failed')).toBeVisible()
    }

    const ownerComposer = screen.queryByRole('textbox', { name: 'Message' })

    if (ownerComposer) {
      fireEvent.change(ownerComposer, { target: { value: 'Owner injection' } })
      fireEvent.keyDown(ownerComposer, { key: 'Enter' })
      await act(async () => {})
    }

    expect(calls('prompt.submit')).toHaveLength(0)
    expect(ownerComposer).toBeNull()
    expect(view.container.querySelector('input[type=file]')).toBeNull()
    expect(screen.queryByRole('button', { name: /attach|send|retry/i })).toBeNull()
    expect(
      screen.queryByRole('button', {
        name: /What can you help me|Tell me what you remember|Suggest three things/i
      })
    ).toBeNull()
    fireEvent.drop(view.container.firstElementChild!, {
      dataTransfer: { files: [new File(['private'], 'private.txt')] }
    })
    fireEvent.keyDown(document, { key: 'Enter', ctrlKey: true })

    if (kind !== 'empty') {
      fireEvent.change(screen.getByRole('textbox', { name: 'Your own answer' }), {
        target: { value: 'chosen.txt' }
      })
      fireEvent.click(screen.getByRole('button', { name: 'Done' }))
      await waitFor(() =>
        expect(call).toHaveBeenCalledWith(
          'clarify.respond',
          expect.objectContaining({
            session_id: 'peer-live',
            request_id: 'question',
            answer: 'chosen.txt'
          })
        )
      )
      act(() =>
        useTranscripts.getState().approvalRequest('peer-live', {
          request_id: 'approval',
          command: 'pwd',
          choices: ['once', 'deny']
        })
      )
      fireEvent.click(await screen.findByRole('button', { name: 'Allow once' }))
      await waitFor(() =>
        expect(call).toHaveBeenCalledWith(
          'approval.respond',
          expect.objectContaining({
            session_id: 'peer-live',
            request_id: 'approval',
            choice: 'once'
          })
        )
      )
    }

    expect(calls('prompt.submit')).toHaveLength(0)
    expect(calls('file.attach')).toHaveLength(0)
    expect(calls('hexbot.sections.create')).toHaveLength(0)
    expect(calls('hexbot.sections.unarchive')).toHaveLength(0)
  }
)

it('keeps every owner input closed while explicit peer metadata is unresolved', async () => {
  const held = deferred()
  call.mockImplementation((method: string, input: Record<string, unknown>) =>
    method === 'hexbot.sections.list' ? held.promise : reply(method, input)
  )
  const view = await mount('/b/owl/s/peer')
  await waitFor(() => expect(calls('hexbot.sections.list')).toHaveLength(1))
  expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull()
  expect(view.container.querySelector('input[type=file]')).toBeNull()
  expect(calls('prompt.submit')).toHaveLength(0)
  await act(async () => held.resolve({ sections: [peer] }))
  expect(await screen.findByText('Which file?')).toBeVisible()
  expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull()
})
it('retains legacy chat input, attachments and the failed draft for manual resend', async () => {
  call.mockImplementation((method: string, input: Record<string, unknown>) =>
    method === 'prompt.submit'
      ? Promise.reject(new JsonRpcGatewayError('Prompt rejected', { code: 5201 }))
      : reply(method, input)
  )
  const view = await mount('/b/owl/s/canonical')
  expect(await screen.findByText('canonical history')).toBeVisible()
  expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Add files, screenshots, skills or plugins' })).toBeEnabled()
  expect(view.container.querySelector('input[type=file]')).not.toBeNull()
  const composer = screen.getByRole('textbox', { name: 'Message' })
  fireEvent.change(composer, { target: { value: 'Healthy owner reply' } })
  fireEvent.keyDown(composer, { key: 'Enter' })
  await waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
  expect(await screen.findByTestId('stopped-card')).toHaveTextContent('Prompt rejected')
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  expect(composer).toHaveValue('Healthy owner reply')
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await waitFor(() => expect(calls('prompt.submit')).toHaveLength(2))
  expect(
    calls('prompt.submit').every(
      ([, params]) => params.session_id === 'canonical' && params.text === 'Healthy owner reply'
    )
  ).toBe(true)
})

const stagedChip = () => screen.queryByRole('button', { name: 'Remove plan.txt' })

async function stageOwnerFile(view: Awaited<ReturnType<typeof mount>>) {
  expect(await screen.findByText('canonical history')).toBeVisible()
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
    target: { value: 'Please read the attached plan' }
  })
  fireEvent.change(view.container.querySelector('input[type=file]')!, {
    target: { files: [new File(['plan body'], 'plan.txt', { type: 'text/plain' })] }
  })
  expect(stagedChip()).toBeVisible()
  // It uploads as it is attached; Send waits for it.
  await waitFor(() => expect(sendButton()).toBeEnabled())
  expect(calls('file.attach').map(([, params]) => params.session_id)).toEqual(['canonical'])
}

const sendButton = () => screen.getByRole('button', { name: 'Send' })

/** Later canonical lookups wait for the test; history reads name the current live ID. */
function holdLookups() {
  const state = {
    hold: false,
    live: 'canonical',
    lookups: [] as ReturnType<typeof deferred>[],
    bots: [] as unknown[],
    release() {
      state.hold = false
      state.lookups.forEach(lookup => lookup.resolve({ section: canonical }))
    }
  }

  call.mockImplementation((method: string, input: Record<string, unknown>) => {
    if (method === 'hexbot.sections.create' && state.hold) {
      const lookup = deferred()
      state.lookups.push(lookup)
      state.bots.push(input.bot)

      return lookup.promise
    }

    return method === 'hexbot.sections.open' && input.id === 'canonical'
      ? Promise.resolve({
          section: section('canonical', { live_session_id: state.live }),
          messages: [{ role: 'assistant', text: 'canonical history' }]
        })
      : reply(method, input)
  })

  return state
}

it.each(['connection drop', 'daemon restart'] as const)(
  'keeps staged files on the validated owner chat across a %s',
  async action => {
    const state = holdLookups()
    const view = await mount('/b/owl/s/canonical')
    await stageOwnerFile(view)
    state.hold = true

    if (action === 'connection drop') {
      // ConnectionSupervisor.handleDrop, then hydrate on the same daemon.
      await act(async () => useConnection.getState().setDaemon(null))
      await act(async () => useConnection.getState().setDaemon({ one_chat: true } as DaemonInfo))
    }

    if (action === 'daemon restart') {
      // adoptEpoch: the old process's live IDs are gone.
      state.live = 'canonical-restarted'
      await act(async () => {
        useSections.getState().clearLive()
        useConnection.getState().setEpoch('second')
      })
      await act(async () => useConnection.getState().setDaemon({ one_chat: true } as DaemonInfo))
    }

    await waitFor(() => expect(state.lookups.length).toBeGreaterThan(0))
    // You can type while the chat is checked again; Enter waits for it.
    const waiting = screen.getByRole('textbox', { name: 'Message' })
    expect(waiting).toBeEnabled()
    expect(waiting).toHaveValue('Please read the attached plan')
    expect(stagedChip()).toBeVisible()
    fireEvent.keyDown(waiting, { key: 'Enter' })
    await act(async () => {})
    expect(sendButton()).toBeDisabled()
    fireEvent.drop(view.container.firstElementChild!, {
      dataTransfer: { files: [new File(['late'], 'late.txt')] }
    })
    await act(async () => {})
    expect(screen.queryByText('late.txt')).toBeNull()
    expect(calls('file.attach')).toHaveLength(1)
    expect(calls('prompt.submit')).toHaveLength(0)

    // Once the chat opens, a restarted daemon is sent the file again, and
    // then the message can go with it.
    await act(async () => state.release())
    await waitFor(() => expect(sendButton()).toBeEnabled())
    expect(calls('file.attach').map(([, params]) => params.session_id)).toEqual(
      action === 'daemon restart' ? ['canonical', 'canonical-restarted'] : ['canonical']
    )
    expect(calls('prompt.submit')).toHaveLength(0)
    fireEvent.click(sendButton())
    await waitFor(() => expect(stagedChip()).toBeNull())
    expect(calls('prompt.submit')).toHaveLength(1)
    expect(calls('prompt.submit')[0]![1]).toEqual({
      session_id: state.live,
      text: 'Please read the attached plan'
    })
  }
)

it('opens a chat the daemon named on this connection at once, while it is checked again', async () => {
  const state = holdLookups()
  const view = await mount('/b/owl/s/canonical')
  await stageOwnerFile(view)
  state.hold = true
  await act(async () => {
    view.router.history.push('/b/owl/s/canonical')
  })
  await waitFor(() => expect(state.lookups).toHaveLength(1))
  expect(screen.getByText('canonical history')).toBeVisible()
  expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled()
  expect(stagedChip()).toBeVisible()

  // The daemon may still name another chat; the view moves there.
  await act(async () => state.lookups[0]!.resolve({ section: section('moved') }))
  await waitFor(() => expect(view.router.state.location.pathname).toBe('/b/owl/s/moved'))
})

it("keeps a known chat open when another bot's lookup overtakes its check", async () => {
  const state = holdLookups()
  const view = await mount('/b/owl/s/canonical')
  expect(await screen.findByText('canonical history')).toBeVisible()
  state.hold = true
  await act(async () => {
    view.router.history.push('/b/owl/s/canonical')
  })
  await waitFor(() => expect(state.lookups).toHaveLength(1))
  // A click on a bot not opened yet asks for its chat meanwhile.
  void useSections.getState().chat('yak')
  await act(async () => state.lookups[0]!.resolve({ section: section('moved') }))
  expect(screen.queryByText('Choose a chat to continue.')).toBeNull()
  // The check still counts: the daemon named another chat, so the view moves.
  await waitFor(() => expect(view.router.state.location.pathname).toBe('/b/owl/s/moved'))
})

it.each([
  ['opens', 'after'],
  ['fails', 'after'],
  ['opens', 'before']
] as const)(
  'a check that finds another chat lets a waiting bot click go first when it %s, clicked %s the check',
  async (outcome, clicked) => {
    const state = holdLookups()
    const view = await mount('/b/owl/s/canonical')
    expect(await screen.findByText('canonical history')).toBeVisible()
    state.hold = true
    let yak!: Promise<null | Section>

    if (clicked === 'before') {
      // A reconnect checks the chat again while the click waits.
      yak = selectChat('yak').catch(() => null)
      await waitFor(() => expect(state.bots).toContain('yak'))
      await act(async () => useConnection.getState().setStatus('reconnecting'))
      await act(async () => useConnection.getState().setStatus('connected'))
    } else {
      await act(async () => {
        view.router.history.push('/b/owl/s/canonical')
      })
      await waitFor(() => expect(state.bots).toContain('owl'))
      yak = selectChat('yak').catch(() => null)
    }

    await waitFor(() => expect(state.bots).toEqual(expect.arrayContaining(['owl', 'yak'])))
    const click = state.lookups[state.bots.indexOf('yak')]!
    // Owl's check names another chat while Yak's lookup still waits.
    await act(async () =>
      state.lookups.forEach((lookup, index) => {
        if (state.bots[index] === 'owl') {
          lookup.resolve({ section: section('moved') })
        }
      })
    )
    expect(view.router.state.location.pathname).toBe('/b/owl/s/canonical')
    await act(async () => {
      if (outcome === 'opens') {
        click.resolve({ section: section('yak-chat', { bot: 'yak' }) })
      } else {
        click.reject(new Error('lost'))
      }
    })
    const chat = await yak

    // The click navigates when it is ready; Owl's check never moves first.
    if (chat) {
      await act(async () => new Promise(resolve => setTimeout(resolve, 20)))
      expect(view.router.state.location.pathname).toBe('/b/owl/s/canonical')
      await act(async () => {
        await view.router.navigate({
          to: '/b/$bot/s/$section',
          params: { bot: 'yak', section: chat.id }
        })
      })
    }

    await waitFor(() =>
      expect(view.router.state.location.pathname).toBe(
        outcome === 'opens' ? '/b/yak/s/yak-chat' : '/b/owl/s/moved'
      )
    )
  }
)

it('keeps a known chat open when its check fails', async () => {
  const state = holdLookups()
  const view = await mount('/b/owl/s/canonical')
  expect(await screen.findByText('canonical history')).toBeVisible()
  state.hold = true
  await act(async () => {
    view.router.history.push('/b/owl/s/canonical')
  })
  await waitFor(() => expect(state.lookups).toHaveLength(1))
  await act(async () => state.lookups[0]!.reject(new Error('Hex Connect dropped')))
  expect(screen.queryByText('Hex Connect dropped')).toBeNull()
  expect(screen.getByText('canonical history')).toBeVisible()
  expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled()
})

it('a cancelled bot click does not hold a check that finds another chat', async () => {
  const state = holdLookups()
  const view = await mount('/b/owl/s/canonical')
  expect(await screen.findByText('canonical history')).toBeVisible()
  state.hold = true
  // Yak's lookup never answers; going back to Owl's known chat cancels it.
  void selectChat('yak').catch(() => null)
  await waitFor(() => expect(state.bots).toContain('yak'))
  await act(async () => {
    view.router.history.push('/b/owl/s/canonical')
  })
  await waitFor(() => expect(state.bots).toContain('owl'))
  await act(async () =>
    state.lookups[state.bots.indexOf('owl')]!.resolve({ section: section('moved') })
  )
  await waitFor(() => expect(view.router.state.location.pathname).toBe('/b/owl/s/moved'))
})

it('a lookup from before a daemon restart cannot send from the kept composer', async () => {
  const state = holdLookups()
  const view = await mount('/b/owl/s/canonical')
  await stageOwnerFile(view)
  state.hold = true
  const opened = calls('hexbot.sections.open').length
  await act(async () => useConnection.getState().setDaemon(null))
  await waitFor(() => expect(state.lookups).toHaveLength(1))
  state.live = 'canonical-restarted'
  await act(async () => {
    useSections.getState().clearLive()
    useConnection.getState().setEpoch('second')
  })
  await waitFor(() => expect(state.lookups.length).toBeGreaterThan(1))
  const stale = state.lookups.length
  await act(async () => useConnection.getState().setDaemon({ one_chat: true } as DaemonInfo))
  await waitFor(() => expect(state.lookups.length).toBeGreaterThan(stale))

  // Every lookup from an earlier daemon state answers first.
  await act(async () =>
    state.lookups.slice(0, -1).forEach(lookup => lookup.resolve({ section: canonical }))
  )
  const composer = screen.getByRole('textbox', { name: 'Message' })
  expect(composer).toBeEnabled()
  fireEvent.keyDown(composer, { key: 'Enter' })
  await act(async () => {})
  expect(calls('hexbot.sections.open')).toHaveLength(opened)
  expect(calls('file.attach')).toHaveLength(1)
  expect(calls('prompt.submit')).toHaveLength(0)

  // The current lookup opens the restarted chat: the file goes there, then the message.
  await act(async () => state.lookups.at(-1)!.resolve({ section: canonical }))
  await waitFor(() => expect(sendButton()).toBeEnabled())
  expect(calls('file.attach').map(([, params]) => params.session_id)).toEqual([
    'canonical',
    'canonical-restarted'
  ])
  fireEvent.click(sendButton())
  await waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
  expect(calls('prompt.submit')[0]![1]).toEqual({
    session_id: 'canonical-restarted',
    text: 'Please read the attached plan'
  })
})

it.each(['another daemon', 'another installation', 'a peer thread'] as const)(
  'does not carry staged files to %s',
  async action => {
    useConnection.setState({ daemon: { one_chat: true, install_id: 'first' } as DaemonInfo })
    const state = holdLookups()
    const view = await mount('/b/owl/s/canonical')
    await stageOwnerFile(view)
    state.hold = true
    const held = deferred()

    if (action === 'another daemon') {
      await act(async () =>
        useConnection.getState().setTarget({ kind: 'local', origin: 'http://other' })
      )
    }

    if (action === 'another installation') {
      // A reconnect may still be the same daemon until its info answers.
      await act(async () => useConnection.getState().setDaemon(null))
      expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled()
      expect(stagedChip()).toBeVisible()
      await act(async () =>
        useConnection.getState().setDaemon({ one_chat: true, install_id: 'second' } as DaemonInfo)
      )
    }

    if (action === 'a peer thread') {
      call.mockImplementation((method: string, input: Record<string, unknown>) =>
        method === 'hexbot.sections.list' ? held.promise : reply(method, input)
      )
      await act(async () => {
        await view.router.navigate({
          to: '/b/$bot/s/$section',
          params: { bot: 'owl', section: 'peer' }
        })
      })
    }

    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull()
    expect(stagedChip()).toBeNull()

    if (action === 'a peer thread') {
      await act(async () => held.resolve({ sections: [peer] }))
      expect(await screen.findByText('Which file?')).toBeVisible()
      expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull()
    } else {
      await waitFor(() => expect(state.lookups.length).toBeGreaterThan(0))
      await act(async () => state.release())
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled())
    }

    expect(stagedChip()).toBeNull()
    // Only the upload made on the first chat.
    expect(calls('file.attach')).toHaveLength(1)
    expect(calls('prompt.submit')).toHaveLength(0)
  }
)

it.each([
  'same',
  'untagged',
  'unidentified',
  'installation',
  'target',
  'epoch',
  'upgrade'
] as const)('revalidates an older pick after reconnect: %s', async action => {
  modern = false

  const info = {
    one_chat: false,
    ...(['untagged', 'unidentified'].includes(action) ? {} : { install_id: 'first' })
  } as unknown as DaemonInfo

  useConnection.setState({ daemon: info, epoch: action === 'unidentified' ? null : 'first' })
  const view = await mount()
  fireEvent.click(await screen.findByRole('button', { name: /old/ }))
  expect(await screen.findByText('old history')).toBeVisible()
  call.mockClear()
  const heldInfo = deferred()
  const heldCanonical = deferred()
  call.mockImplementation((method: string, input: Record<string, unknown>) =>
    method === 'hexbot.info'
      ? heldInfo.promise
      : method === 'hexbot.sections.create'
        ? heldCanonical.promise
        : reply(method, input)
  )
  await act(async () => {
    if (action === 'target') {
      useConnection.getState().setTarget({ kind: 'local', origin: 'http://other' })
    } else if (action === 'epoch') {
      useSections.getState().clearLive()
      useConnection.getState().setEpoch('second')
    } else {
      useConnection.getState().setDaemon(null)
    }
  })
  await waitFor(() => expect(calls('hexbot.info').length).toBeGreaterThan(0))
  const pendingInput = screen.queryByRole('textbox', { name: 'Message' })

  if (pendingInput) {
    expect(pendingInput).toBeEnabled()
    fireEvent.keyDown(pendingInput, { key: 'Enter' })
  }

  expect(calls('prompt.submit')).toHaveLength(0)
  expect(calls('hexbot.sections.open')).toHaveLength(0)

  const next = {
    ...info,
    ...(action === 'installation' ? { install_id: 'second' } : {}),
    one_chat: action === 'upgrade'
  } as DaemonInfo

  await act(async () => {
    modern = action === 'upgrade'
    useConnection.getState().setDaemon(next)
    heldInfo.resolve(next)
  })

  if (action === 'upgrade') {
    await waitFor(() => expect(calls('hexbot.sections.create').length).toBeGreaterThan(0))
    expect(calls('hexbot.sections.open')).toHaveLength(0)
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => heldCanonical.resolve({ section: canonical }))
    expect(await screen.findByText('canonical history')).toBeVisible()
    expect(view.router.state.location.pathname).toBe('/b/owl/s/canonical')
  } else if (action === 'same' || action === 'untagged') {
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(calls('hexbot.sections.unarchive').length).toBeGreaterThan(0)
    expect(view.router.state.location.pathname).toBe('/b/owl/s/old')
  } else {
    expect(await screen.findByRole('dialog')).toBeVisible()
    expect(calls('hexbot.sections.open')).toHaveLength(0)
    expect(calls('hexbot.sections.unarchive')).toHaveLength(0)
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(useSections.getState().choosing).toBeNull()

    return
  }

  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
    target: { value: 'Reconnected' }
  })
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Enter' })
  await waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
  expect(calls('prompt.submit')[0]![1].session_id).toBe(action === 'upgrade' ? 'canonical' : 'old')
})

it('shows a bot clicked in the roster opening, not the chat it leaves, until its chat opens', async () => {
  const yakChat = section('yak-chat', { bot: 'yak' })
  call.mockImplementation((method: string, input: Record<string, unknown>) =>
    method === 'hexbot.sections.create' && input.bot === 'yak'
      ? Promise.resolve({ section: yakChat })
      : method === 'hexbot.sections.list' && input.bot === 'yak'
        ? Promise.resolve({ sections: [yakChat] })
        : reply(method, input)
  )
  const view = await mount('/b/owl/s/canonical')
  const left = await screen.findByText('canonical history')

  // The roster asks the daemon for Yak's chat.
  await act(async () => useUi.getState().setOpeningBot('yak'))
  expect(screen.getByRole('status', { name: "Opening yak's chat" })).toBeInTheDocument()
  expect(left.closest('[inert]')).not.toBeNull()
  // The profile panel follows.
  expect(useUi.getState().openingShown).toBe('yak')

  // It comes to nothing: the chat it left is back as it was.
  await act(async () => useUi.getState().setOpeningBot(null))
  expect(screen.queryByRole('status', { name: "Opening yak's chat" })).toBeNull()
  expect(left.closest('[inert]')).toBeNull()
  expect(useUi.getState().openingShown).toBeNull()

  // Found: the roster lets go as it navigates, and the face stays until Yak's chat renders.
  await act(async () => useUi.getState().setOpeningBot('yak'))
  await act(async () => {
    const going = view.router.navigate({
      to: '/b/$bot/s/$section',
      params: { bot: 'yak', section: 'yak-chat' }
    })

    useUi.getState().setOpeningBot(null)
    await going
  })
  await waitFor(() => expect(view.router.state.location.pathname).toBe('/b/yak/s/yak-chat'))
  // The chat it left is never shown again on its way out.
  const leaving = screen.queryByText('canonical history')
  expect(leaving === null || leaving.closest('[inert]') !== null).toBe(true)
  await waitFor(() => expect(screen.queryByText('canonical history')).toBeNull())
  expect(useUi.getState().openingShown).toBeNull()
})

it('takes typing and Enter while the chat opens, and sends once it opens', async () => {
  const opening = deferred()
  call.mockImplementation((method: string, input: Record<string, unknown>) =>
    method === 'hexbot.sections.open' && input.id === 'canonical'
      ? opening.promise
      : reply(method, input)
  )
  await mount('/b/owl/s/canonical')
  await waitFor(() => expect(calls('hexbot.sections.open').length).toBeGreaterThan(0))
  const field = await screen.findByRole('textbox', { name: 'Message' })
  expect(field).toBeEnabled()
  fireEvent.change(field, { target: { value: 'Typed before it opened' } })
  expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  fireEvent.keyDown(field, { key: 'Enter' })
  await act(async () => {})
  expect(calls('prompt.submit')).toHaveLength(0)
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()

  await act(async () =>
    opening.resolve({
      section: section('canonical', { live_session_id: 'canonical' }),
      messages: [{ role: 'assistant', text: 'canonical history' }]
    })
  )
  await waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
  expect(calls('prompt.submit')[0]![1]).toEqual({
    session_id: 'canonical',
    text: 'Typed before it opened'
  })
})

it('sends a message typed while the chat is checked once a file added meanwhile is up', async () => {
  const state = holdLookups()
  const view = await mount('/b/owl/s/canonical')
  expect(await screen.findByText('canonical history')).toBeVisible()
  state.hold = true
  await act(async () => useConnection.getState().setDaemon(null))
  await act(async () => useConnection.getState().setDaemon({ one_chat: true } as DaemonInfo))
  await waitFor(() => expect(state.lookups.length).toBeGreaterThan(0))
  const field = screen.getByRole('textbox', { name: 'Message' })
  fireEvent.change(field, { target: { value: 'Please read the attached plan' } })
  // Sent while the chat is checked: it waits for the chat.
  fireEvent.keyDown(field, { key: 'Enter' })
  fireEvent.change(view.container.querySelector('input[type=file]')!, {
    target: { files: [new File(['plan body'], 'plan.txt', { type: 'text/plain' })] }
  })
  await act(async () => {})
  expect(calls('prompt.submit')).toHaveLength(0)
  // Once open, the file goes up and then the waiting message goes with it.
  await act(async () => state.release())
  await waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
  expect(calls('file.attach')).toHaveLength(1)
  // This daemon has no input ids, so the composer clears once the bot takes it.
  await waitFor(() => expect(stagedChip()).toBeNull())
})

it('opens a file again in the tab it already has', async () => {
  const view = await mount('/b/owl/s/canonical')
  expect(await screen.findByText('canonical history')).toBeVisible()
  fireEvent.change(view.container.querySelector('input[type=file]')!, {
    target: { files: [new File(['frames'], 'clip.mp4', { type: 'video/mp4' })] }
  })
  const preview = await screen.findByRole('button', { name: 'Preview clip.mp4' })
  fireEvent.click(preview)
  fireEvent.click(preview)
  expect(useVisuals.getState().tabs.filter(tab => tab.title === 'clip.mp4')).toHaveLength(1)
  // Taken out of the composer, its tab goes too.
  fireEvent.click(screen.getByRole('button', { name: 'Remove clip.mp4' }))
  expect(useVisuals.getState().tabs.filter(tab => tab.title === 'clip.mp4')).toHaveLength(0)
})

it.each(['resolve', 'reject'] as const)(
  'direct peer Close Chat yields to a newer navigation while the owner chat lookup is pending (%s)',
  async outcome => {
    const lookup = deferred()
    let holdCreate = false
    call.mockImplementation((method: string, input: Record<string, unknown> = {}) => {
      if (method === 'hexbot.sections.open' && input.id === 'peer') {
        return Promise.resolve({
          section: section('peer', { peer_bot: 'yak', live_session_id: 'peer-live' }),
          messages: [{ display_kind: 'hidden', role: 'user', text: '@yak: Check this' }]
        })
      }

      if (method === 'hexbot.sections.create' && holdCreate) {
        return lookup.promise
      }

      return reply(method, input)
    })

    const view = await mount('/b/owl/s/peer')
    expect(await screen.findByText('Check this')).toBeVisible()

    // Ensure no cached owner chat exists so Close Chat has to look it up over RPC.
    act(() => useSections.setState({ byId: {}, idsByBot: {} }))
    const createsBefore = calls('hexbot.sections.create').length
    holdCreate = true

    fireEvent.click(screen.getByRole('button', { name: 'Close Chat' }))
    await waitFor(() => expect(calls('hexbot.sections.create')).toHaveLength(createsBefore + 1))

    // User switches to a room while the owner-chat lookup is still in flight.
    await act(async () => {
      await view.router.navigate({ to: '/r/$room', params: { room: 'garden' } })
    })
    expect(view.router.state.location.pathname).toBe('/r/garden')

    // Settling the obsolete Close Chat lookup must not yank the user away from the room.
    await act(async () => {
      if (outcome === 'resolve') {
        lookup.resolve({ section: canonical })
      } else {
        lookup.reject(new Error('network lost'))
      }

      await Promise.resolve()
      await Promise.resolve()
    })
    expect(view.router.state.location.pathname).toBe('/r/garden')
  }
)

it('direct peer Close Chat does not navigate to / when superseded by a newer bot selection', async () => {
  const owlLookup = deferred()
  const yakLookup = deferred()
  const yakSection = section('yak-chat', { bot: 'yak' })
  let holdCreate = false

  call.mockImplementation((method: string, input: Record<string, unknown> = {}) => {
    if (method === 'hexbot.sections.open' && input.id === 'peer') {
      return Promise.resolve({
        section: section('peer', { peer_bot: 'yak', live_session_id: 'peer-live' }),
        messages: [{ display_kind: 'hidden', role: 'user', text: '@yak: Check this' }]
      })
    }

    if (method === 'hexbot.sections.create' && holdCreate) {
      return input.bot === 'owl' ? owlLookup.promise : yakLookup.promise
    }

    return reply(method, input)
  })

  const view = await mount('/b/owl/s/peer')
  expect(await screen.findByText('Check this')).toBeVisible()

  act(() => useSections.setState({ byId: {}, idsByBot: {} }))
  holdCreate = true

  fireEvent.click(screen.getByRole('button', { name: 'Close Chat' }))
  await waitFor(() =>
    expect(calls('hexbot.sections.create').some(([, input]) => input.bot === 'owl')).toBe(true)
  )

  // Before owl's Close Chat lookup finishes, the user selects another bot whose chat needs a lookup.
  let yakPromise!: Promise<Section | null>
  act(() => {
    yakPromise = selectChat('yak')
  })
  await waitFor(() =>
    expect(calls('hexbot.sections.create').some(([, input]) => input.bot === 'yak')).toBe(true)
  )

  // owl's superseded lookup returns null in sections.chat() and must NOT navigate to '/'.
  await act(async () => {
    owlLookup.resolve({ section: canonical })
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(view.router.state.location.pathname).toBe('/b/owl/s/peer')

  // The newer roster selection still completes cleanly.
  let chosen: null | Section = null
  await act(async () => {
    yakLookup.resolve({ section: yakSection })
    chosen = await yakPromise
  })
  expect((chosen as null | Section)?.id).toBe('yak-chat')
})

const shot = {
  app: 'Notes',
  title: 'Train options',
  image: 'data:image/png;base64,AQID'
}

function shortcut() {
  let trigger!: () => Promise<void>
  const captureWindow = vi.fn().mockResolvedValue(shot)
  const showChat = vi.fn()
  const pickScreen = vi.fn()

  vi.stubGlobal('hexbot', {
    pickScreen,
    screen: {
      captureWindow,
      showChat,
      onShortcut: (run: typeof trigger) => {
        trigger = run

        return () => {}
      }
    }
  })
  useBots.setState({ order: ['owl'] })
  useConnection.setState({ status: 'connected' })

  return { trigger: () => trigger(), captureWindow, showChat, pickScreen }
}

afterEach(() => vi.unstubAllGlobals())

it('captures before raising the app and keeps the window in the focused draft until Send', async () => {
  const { captureWindow, showChat, trigger, pickScreen } = shortcut()
  const daemon = { one_chat: true, transcript_identity: true } as DaemonInfo
  useConnection.setState({ daemon })
  call.mockImplementation(async (method, input) => {
    if (method === 'hexbot.info') {
      return daemon
    }

    if (method === 'image.attach_bytes') {
      return { id: 'window-image' }
    }

    return reply(method, input)
  })

  const view = await mount('/b/owl/s/canonical', true)
  await stageOwnerFile(view)
  const field = screen.getByRole('textbox', { name: 'Message' })
  captureWindow.mockRejectedValueOnce(new Error('No active window'))
  await act(trigger)
  expect(await screen.findByRole('dialog')).toBeVisible()
  captureWindow.mockClear()
  showChat.mockClear()
  await act(trigger)
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(captureWindow).toHaveBeenCalledWith('active')
  expect(captureWindow).toHaveBeenCalledBefore(showChat)
  expect(pickScreen).not.toHaveBeenCalled()
  expect(screen.getByText('Train options')).toBeVisible()
  expect(field).toHaveValue('Please read the attached plan')
  await waitFor(() => expect(field).toHaveFocus())
  expect(stagedChip()).toBeVisible()
  expect(calls('image.attach_bytes')).toHaveLength(0)
  expect(calls('attachments.part')).toHaveLength(1)
  expect(calls('prompt.submit')).toHaveLength(0)

  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
  expect(calls('image.attach_bytes')).toHaveLength(1)
  expect(calls('prompt.submit')[0]?.[1].attachments).toEqual(['upload-canonical', 'window-image'])
  expect(JSON.stringify(call.mock.calls)).not.toContain('Train options')
})

it('rolls back only the screenshots staged by a failed Send and keeps the draft editable', async () => {
  const { trigger } = shortcut()
  const view = await mount('/b/owl/s/canonical', true)
  await stageOwnerFile(view)
  let images = 0
  call.mockImplementation(async (method, input) => {
    if (method !== 'image.attach_bytes') {
      return reply(method, input)
    }

    if (++images === 2) {
      throw new Error('Second screenshot failed')
    }

    return { id: 'first-shot' }
  })
  await act(trigger)
  fireEvent.click(await screen.findByRole('button', { name: 'Preview Screenshot.png' }))
  expect(await screen.findByRole('button', { name: 'Close image' })).toBeVisible()
  await act(trigger)
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus())
  fireEvent.click(sendButton())
  await waitFor(() => expect(calls('attachments.remove')).toHaveLength(1))
  await waitFor(() => expect(sendButton()).toBeEnabled())
  expect(calls('attachments.remove')[0]?.[1]).toEqual({ session_id: 'canonical', id: 'first-shot' })
  expect(calls('prompt.submit')).toHaveLength(0)
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(
    'Please read the attached plan'
  )
  expect(stagedChip()).toBeVisible()
  expect(screen.getAllByRole('button', { name: 'Remove Screenshot.png' })).toHaveLength(2)
})

it('adds the recent window from + and removes it without uploading or opening the picker', async () => {
  const { captureWindow, pickScreen } = shortcut()
  await mount('/b/owl/s/canonical', true)
  const field = await screen.findByRole('textbox', { name: 'Message' })
  fireEvent.click(screen.getByRole('button', { name: /Add files, screenshots/ }))
  fireEvent.click(await screen.findByText('Attach recent window'))
  await screen.findByText('Train options')
  expect(captureWindow).toHaveBeenCalledWith('recent')
  expect(pickScreen).not.toHaveBeenCalled()
  await waitFor(() => expect(field).toHaveFocus())
  fireEvent.click(screen.getByRole('button', { name: 'Remove Screenshot.png' }))
  expect(screen.queryByTestId('draft-files')).toBeNull()
  expect(calls('attachments.part')).toHaveLength(0)
  expect(calls('prompt.submit')).toHaveLength(0)
})

it('keeps a shortcut capture out of an earlier message waiting for its chat to open', async () => {
  const { trigger } = shortcut()
  const state = holdLookups()
  await mount('/b/owl/s/canonical', true)
  await screen.findByText('canonical history')
  state.hold = true
  await act(async () => useConnection.getState().setDaemon(null))
  await act(async () => useConnection.getState().setDaemon({ one_chat: true } as DaemonInfo))
  await waitFor(() => expect(state.lookups.length).toBeGreaterThan(0))
  const field = screen.getByRole('textbox', { name: 'Message' })
  fireEvent.change(field, { target: { value: 'First message' } })
  fireEvent.keyDown(field, { key: 'Enter' })
  await act(trigger)
  const markup = new File(['edit'], 'marked.png', { type: 'image/png' })
  act(() => fileCommentsActions().attach('canonical', markup))
  expect(screen.getByRole('button', { name: 'Remove marked.png' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Remove marked.png' }))
  await act(async () => state.release())
  await screen.findByText('Train options')
  expect(calls('prompt.submit')).toHaveLength(1)
  expect(calls('prompt.submit')[0]?.[1].text).toBe('First message')
  expect(calls('image.attach_bytes')).toHaveLength(0)
  expect(calls('attachments.part')).toHaveLength(0)
  await waitFor(() => expect(field).toHaveFocus())
})

it('returns to the last bot draft from outside a chat, without sending', async () => {
  const { trigger } = shortcut()
  const view = await mount('/search', true)
  await act(trigger)
  expect(await screen.findByText('Train options')).toBeVisible()
  expect(view.router.state.location.pathname).toBe('/b/owl/s/canonical')
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus())
  expect(calls('prompt.submit')).toHaveLength(0)
})

it.each(['chat', 'daemon'])('discards a shortcut capture if the %s changes', async change => {
  const { trigger, captureWindow, showChat } = shortcut()
  const pending = deferred()
  captureWindow.mockReturnValueOnce(pending.promise)
  const view = await mount('/b/owl/s/canonical', true)
  await screen.findByRole('textbox', { name: 'Message' })
  const finished = trigger()
  await act(async () => {
    if (change === 'chat') {
      view.router.history.back()
    } else {
      useConnection.setState({ epoch: 'different' })
    }

    pending.resolve(shot)
    await finished
  })
  expect(showChat).not.toHaveBeenCalled()
  expect(screen.queryByTestId('draft-files')).toBeNull()
  expect(calls('prompt.submit')).toHaveLength(0)
})

function floatingBot() {
  let trigger!: () => Promise<void>
  let expand!: () => void

  const floating = {
    compose: vi.fn().mockResolvedValue({ text: 'Which train?', image: shot.image }),
    chat: vi.fn(),
    display: vi.fn(),
    onExpanded(callback: typeof expand) {
      expand = callback

      return () => {}
    },
    onOpen(callback: typeof trigger) {
      trigger = callback

      return () => {}
    },
    showChat: vi.fn()
  }

  vi.stubGlobal('hexbot', { floatingBot: floating })
  useUi.setState({
    floatingBot: true,
    lastSection: { bot: 'yak', section: 'other' },
    miniChat: null
  })
  useBots.setState({
    order: ['yak', 'owl'],
    byName: {
      yak: { name: 'yak', display_name: 'Yak' } as Bot,
      owl: {
        ...useBots.getState().byName.owl!,
        primary: true,
        face: { shape: 'hexagon', color: 'blue' }
      }
    }
  })
  useConnection.setState({ status: 'connected' })

  return { ...floating, trigger: () => trigger(), expand: () => expand() }
}

it('waits for Enter in the bar before opening the primary chat or uploading a screenshot', async () => {
  const badge = floatingBot()
  const pending = deferred()
  badge.compose.mockReturnValueOnce(pending.promise)
  const view = await mount('/r/garden', true)
  expect(badge.display).toHaveBeenLastCalledWith(
    expect.objectContaining({ name: 'Owl', style: { shape: 'hexagon', color: 'blue' } })
  )
  const finished = badge.trigger()
  expect(badge.compose).toHaveBeenCalledTimes(1)
  expect(view.router.state.location.pathname).toBe('/r/garden')
  expect(badge.chat).not.toHaveBeenCalled()
  expect(calls('image.attach_bytes')).toHaveLength(0)
  expect(calls('prompt.submit')).toHaveLength(0)
  await act(async () => {
    pending.resolve({ text: 'Which train?', image: shot.image })
    await finished
  })
  expect(badge.chat).toHaveBeenCalledWith('open')
  expect(badge.showChat).not.toHaveBeenCalled()
  expect(view.router.state.location.pathname).toBe('/b/owl/s/canonical')
  expect(useUi.getState().miniChat?.section).toBe('canonical')
  await waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
  expect(calls('prompt.submit')[0]?.[1]).toMatchObject({
    session_id: 'canonical',
    text: 'Which train?'
  })
  // This daemon returned no upload ID. Never send the local preview ID.
  expect(calls('prompt.submit')[0]?.[1].attachments).toBeUndefined()
  expect(calls('image.attach_bytes')).toHaveLength(1)
  expect(useUi.getState().miniMessages).toHaveLength(0)
  act(badge.expand)
  expect(useUi.getState().miniChat).toBeNull()
})

it.each([null, { text: '  ', image: shot.image }])(
  'leaves the current room alone on cancel or blank input (%j)',
  async result => {
    const badge = floatingBot()
    badge.compose.mockResolvedValueOnce(result)
    const view = await mount('/r/garden', true)
    await act(badge.trigger)
    expect(view.router.state.location.pathname).toBe('/r/garden')
    expect(badge.chat).not.toHaveBeenCalled()
    expect(calls('image.attach_bytes')).toHaveLength(0)
    expect(calls('prompt.submit')).toHaveLength(0)
  }
)

it('keeps the primary draft and its attachments when entering and expanding mini chat', async () => {
  const badge = floatingBot()
  const daemon = { one_chat: true, transcript_identity: true } as DaemonInfo
  useConnection.setState({ daemon })
  call.mockImplementation(async (method, input) =>
    method === 'hexbot.info'
      ? daemon
      : method === 'image.attach_bytes'
        ? { id: 'window-only' }
        : reply(method, input)
  )
  const view = await mount('/b/owl/s/canonical', true)
  await stageOwnerFile(view)
  await act(badge.trigger)
  await waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
  expect(calls('prompt.submit')[0]?.[1]).toMatchObject({
    text: 'Which train?',
    attachments: ['window-only']
  })
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(badge.chat).toHaveBeenLastCalledWith('close')
  act(badge.expand)
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(
    'Please read the attached plan'
  )
  expect(stagedChip()).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Remove Screenshot.png' })).toBeNull()
  expect(calls('image.attach_bytes')).toHaveLength(1)
})

it.each([true, false])(
  'isolates a floating question from a staged draft on an older daemon (image=%s)',
  async image => {
    const badge = floatingBot()
    const staged = new Set<string>()
    const delivered: string[][] = []

    if (!image) {
      badge.compose.mockResolvedValueOnce({ text: 'Which train?' })
    }

    call.mockImplementation(async (method, input) => {
      if (method === 'file.attach' || method === 'image.attach_bytes') {
        const id = method === 'file.attach' ? 'draft-file' : 'window-only'
        staged.add(id)

        return { id }
      }

      if (method === 'prompt.submit') {
        // Omitting the selection tells the daemon to take every staged upload.
        const sent = [...staged].filter(id => !input.attachments || input.attachments.includes(id))
        delivered.push(sent)
        sent.forEach(id => staged.delete(id))
      }

      return reply(method, input)
    })
    const view = await mount('/b/owl/s/canonical', true)
    await stageOwnerFile(view)
    await act(badge.trigger)
    await waitFor(() => expect(delivered).toHaveLength(1))
    expect(delivered[0]).toEqual(image ? ['window-only'] : [])
    expect(calls('prompt.submit')[0]?.[1].input_id).toBeUndefined()
    act(badge.expand)
    expect(stagedChip()).toBeVisible()
    await waitFor(() => expect(sendButton()).toBeEnabled())
    fireEvent.click(sendButton())
    await waitFor(() => expect(delivered[1]).toEqual(['draft-file']))
    expect(calls('prompt.submit')[1]?.[1].text).toBe('Please read the attached plan')
  }
)

it('keeps a staged draft private when the screenshot has no upload ID', async () => {
  const badge = floatingBot()
  const view = await mount('/b/owl/s/canonical', true)
  await stageOwnerFile(view)
  await act(badge.trigger)
  expect(await screen.findByText('Couldn’t send the screenshot')).toBeVisible()
  expect(calls('prompt.submit')).toHaveLength(0)
  act(badge.expand)
  expect(stagedChip()).toBeVisible()
  fireEvent.click(sendButton())
  await waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
  expect(calls('prompt.submit')[0]?.[1]).toMatchObject({
    text: 'Please read the attached plan',
    attachments: ['upload-canonical']
  })
})

it('restores another bot’s interrupted draft and files after the same daemon reconnects', async () => {
  const badge = floatingBot()
  const yak = section('yak-chat', { bot: 'yak' })
  call.mockImplementation(async (method, input) => {
    if (method === 'hexbot.sections.create' && input.bot === 'yak') {
      return { section: yak }
    }

    if (method === 'hexbot.sections.open' && input.id === yak.id) {
      return { section: yak, messages: [] }
    }

    return reply(method, input)
  })
  const view = await mount('/b/yak/s/yak-chat', true)
  const field = await screen.findByRole('textbox', { name: 'Message' })
  fireEvent.change(field, { target: { value: 'For Yak' } })
  fireEvent.change(view.container.querySelector('input[type=file]')!, {
    target: { files: [new File(['plan body'], 'plan.txt', { type: 'text/plain' })] }
  })
  await waitFor(() => expect(sendButton()).toBeEnabled())
  await act(badge.trigger)
  await waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
  expect(screen.queryByRole('button', { name: 'Remove plan.txt' })).toBeNull()
  act(badge.expand)
  await dropConnection()
  await act(async () => {
    setActiveRpc({ call } as never)
    useConnection.getState().setStatus('connected')
    useConnection.getState().setDaemon({ one_chat: true } as DaemonInfo)
  })
  await act(async () => view.router.history.back())
  expect(await screen.findByRole('button', { name: 'Remove plan.txt' })).toBeVisible()
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('For Yak')
  expect(screen.queryByText('Which train?')).toBeNull()
  expect(calls('file.attach').every(([, params]) => params.session_id === yak.id)).toBe(true)
})

it('sends just the typed message if the screenshot was removed in the bar', async () => {
  const badge = floatingBot()
  badge.compose.mockResolvedValueOnce({ text: 'Which train?' })
  await mount('/search', true)
  await act(badge.trigger)
  await waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
  expect(calls('prompt.submit')[0]?.[1]).toMatchObject({ text: 'Which train?' })
  expect(calls('image.attach_bytes')).toHaveLength(0)
  act(badge.expand)
})

it.each(['mini', 'expand during upload', 'expand after failure'])(
  'keeps a failed screenshot and question for explicit retry (%s)',
  async mode => {
    const badge = floatingBot()
    const upload = deferred()
    const daemon = { one_chat: true, transcript_identity: true } as DaemonInfo
    useConnection.setState({ daemon })
    call.mockImplementation(async (method, input) => {
      if (method === 'image.attach_bytes') {
        return calls(method).length === 1 ? upload.promise : { id: 'retried-screenshot' }
      }

      return method === 'hexbot.info' ? daemon : reply(method, input)
    })
    const view = await mount('/b/owl/s/canonical', true)
    await stageOwnerFile(view)
    await act(badge.trigger)
    await waitFor(() => expect(calls('image.attach_bytes')).toHaveLength(1))

    if (mode === 'expand during upload') {
      act(badge.expand)
    }

    await act(async () => upload.reject(new Error('Upload failed')))
    expect(await screen.findByText('Couldn’t send the screenshot')).toBeVisible()

    if (mode === 'expand after failure') {
      act(badge.expand)
    }

    expect(screen.getByText('Which train?')).toBeVisible()
    expect(localStorage.getItem('hexbot.ui')).not.toContain('Which train?')
    expect(localStorage.getItem('hexbot.ui')).not.toContain(shot.image)
    expect(calls('prompt.submit')).toHaveLength(0)
    expect(calls('image.attach_bytes')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
    expect(calls('image.attach_bytes')).toHaveLength(2)
    const parts = calls('attachments.part').slice(-2)
    expect(parts.map(([, part]) => part.data)).toEqual(['AQID', 'AQID'])
    expect(calls('prompt.submit')[0]?.[1]).toMatchObject({
      text: 'Which train?',
      attachments: ['retried-screenshot']
    })
    expect(screen.queryByText('Couldn’t send the screenshot')).toBeNull()
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(
      'Please read the attached plan'
    )
    expect(stagedChip()).toBeVisible()
    act(badge.expand)
  }
)

it.each([true, false])(
  'keeps a floating question rejected by an older daemon separate from the draft (image=%s)',
  async image => {
    const badge = floatingBot()

    if (!image) {
      badge.compose.mockResolvedValueOnce({ text: 'Which train?' })
    }

    call.mockImplementation(async (method, input) => {
      if (method === 'prompt.submit' && calls(method).length === 1) {
        throw new JsonRpcGatewayError('Prompt rejected', { code: 5201 })
      }

      return reply(method, input)
    })
    const view = await mount('/b/owl/s/canonical', true)
    const field = await screen.findByRole('textbox', { name: 'Message' })
    fireEvent.change(field, { target: { value: 'Save my draft' } })
    await act(badge.trigger)
    const retry = await screen.findByRole('button', { name: 'Try again' })
    expect(screen.getByText('Which train?')).toBeVisible()
    expect(field).toHaveValue('Save my draft')
    expect(calls('prompt.submit')).toHaveLength(1)
    expect(calls('image.attach_bytes')).toHaveLength(image ? 1 : 0)
    fireEvent.click(retry)
    await waitFor(() => expect(calls('prompt.submit')).toHaveLength(2))
    expect(calls('prompt.submit').map(([, input]) => input.text)).toEqual([
      'Which train?',
      'Which train?'
    ])
    const parts = calls('attachments.part').map(([, part]) => part.data)
    expect(parts).toEqual(image ? ['AQID', 'AQID'] : [])
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(screen.getAllByText('Which train?')).toHaveLength(1)
    expect(field).toHaveValue('Save my draft')
    expect(view.router.state.location.pathname).toBe('/b/owl/s/canonical')
    act(badge.expand)
  }
)

it.each(['accepted', 'rejected', 'unconfirmed'])(
  'settles a legacy floating question after navigation without sending twice (%s)',
  async outcome => {
    const badge = floatingBot()
    const submit = deferred()
    call.mockImplementation(async (method, input) => {
      if (method === 'image.attach_bytes') {
        return { id: 'staged-screenshot' }
      }

      return method === 'prompt.submit' ? submit.promise : reply(method, input)
    })
    const view = await mount('/search', true)
    await act(badge.trigger)
    await waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
    act(badge.expand)
    await act(async () => view.router.navigate({ to: '/r/$room', params: { room: 'garden' } }))
    await screen.findByText('Garden room')
    await act(async () => {
      if (outcome === 'accepted') {
        submit.resolve({ status: 'ok' })
      } else if (outcome === 'rejected') {
        submit.reject(new JsonRpcGatewayError('Prompt rejected', { code: 5201 }))
      } else {
        submit.reject(new Error('No response'))
      }
    })
    expect(screen.queryByText('Which train?')).toBeNull()
    await act(async () => view.router.history.back())
    await screen.findByRole('textbox', { name: 'Message' })

    if (outcome === 'accepted') {
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
      expect(useUi.getState().miniMessages).toHaveLength(0)
    } else {
      expect(await screen.findByRole('button', { name: 'Try again' })).toBeVisible()
      expect(screen.getByText('Which train?')).toBeVisible()

      if (outcome === 'unconfirmed') {
        expect(screen.getByText(/Delivery unconfirmed/)).toBeVisible()
      }
    }

    expect(calls('prompt.submit')).toHaveLength(1)
    expect(calls('image.attach_bytes')).toHaveLength(1)
    expect(calls('attachments.remove').map(([, input]) => input.id)).toEqual(
      outcome === 'rejected' ? ['staged-screenshot'] : []
    )
  }
)

it.each([false, true])(
  'keeps an unconfirmed screenshot out of a later message after navigation (file=%s)',
  async withFile => {
    const badge = floatingBot()
    call.mockImplementation(async (method, input) => {
      if (method === 'image.attach_bytes') {
        return { id: 'staged-screenshot' }
      }

      if (method === 'prompt.submit' && calls(method).length === 1) {
        throw new Error('No response')
      }

      return reply(method, input)
    })
    const view = await mount('/search', true)
    await act(badge.trigger)
    await screen.findByText(/Delivery unconfirmed/)
    act(badge.expand)
    await act(async () => view.router.navigate({ to: '/r/$room', params: { room: 'garden' } }))
    await screen.findByText('Garden room')
    await act(async () => view.router.history.back())
    const field = await screen.findByRole('textbox', { name: 'Message' })

    if (withFile) {
      await stageOwnerFile(view)
    } else {
      fireEvent.change(field, { target: { value: 'Unrelated text' } })
    }

    fireEvent.click(sendButton())
    await waitFor(() => expect(calls('prompt.submit')).toHaveLength(2))
    expect(calls('attachments.remove')).toHaveLength(0)
    expect(calls('image.attach_bytes')).toHaveLength(1)
    expect(calls('prompt.submit')[1]?.[1]).toEqual({
      session_id: 'canonical',
      text: withFile ? 'Please read the attached plan' : 'Unrelated text',
      attachments: withFile ? ['upload-canonical'] : []
    })
  }
)

it.each(['uploaded', 'rejected', 'returned early'])(
  'offers a manual retry after leaving during a floating screenshot upload (%s)',
  async outcome => {
    const badge = floatingBot()
    const upload = deferred()
    const daemon = { one_chat: true, transcript_identity: true } as DaemonInfo
    useConnection.setState({ daemon })
    call.mockImplementation(async (method, input) => {
      if (method === 'image.attach_bytes') {
        return calls(method).length === 1 ? upload.promise : { id: 'retried' }
      }

      return method === 'hexbot.info' ? daemon : reply(method, input)
    })
    const view = await mount('/b/owl/s/canonical', true)
    await screen.findByText('canonical history')
    await act(badge.trigger)
    await waitFor(() => expect(calls('image.attach_bytes')).toHaveLength(1))
    act(badge.expand)
    await act(async () => view.router.navigate({ to: '/r/$room', params: { room: 'garden' } }))
    expect(await screen.findByText('Garden room')).toBeVisible()

    const back = async () => {
      await act(async () => view.router.history.back())
      await screen.findByRole('textbox', { name: 'Message' })
    }

    if (outcome === 'returned early') {
      await back()
    }

    await act(async () => {
      if (outcome === 'rejected') {
        upload.reject(new Error('Upload failed'))
      } else {
        upload.resolve({ id: 'interrupted' })
      }
    })

    if (outcome !== 'returned early') {
      expect(screen.queryByText('Which train?')).toBeNull()
      await back()
    }

    const retry = await screen.findByRole('button', { name: 'Try again' })
    expect(screen.getByText('Which train?')).toBeVisible()
    expect(calls('prompt.submit')).toHaveLength(0)
    expect(calls('image.attach_bytes')).toHaveLength(1)
    expect(calls('attachments.remove').map(([, input]) => input.id)).toEqual(
      outcome === 'rejected' ? [] : ['interrupted']
    )
    fireEvent.click(retry)
    await waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
    expect(calls('prompt.submit')[0]?.[1]).toMatchObject({
      session_id: 'canonical',
      text: 'Which train?',
      attachments: ['retried']
    })
    expect(calls('image.attach_bytes')).toHaveLength(2)
    expect(useUi.getState().miniMessages).toHaveLength(0)
  }
)

async function dropConnection() {
  await act(async () => {
    invalidateConnectionReads()
    setActiveRpc(null)
    useConnection.getState().setDaemon(null)
    useConnection.getState().setStatus('reconnecting')
  })
}

it.each(['before', 'during', 'after'])(
  'keeps a floating question for manual retry when its upload settles %s a temporary disconnect',
  async timing => {
    const badge = floatingBot()
    const upload = deferred()
    const daemon = { install_id: 'home', one_chat: true, transcript_identity: true } as DaemonInfo
    useConnection.setState({ daemon })
    call.mockImplementation(async (method, input) => {
      if (method === 'image.attach_bytes') {
        return calls(method).length === 1 ? upload.promise : { id: 'retried' }
      }

      return method === 'hexbot.info' ? daemon : reply(method, input)
    })
    await mount('/search', true)
    await act(badge.trigger)
    await waitFor(() => expect(calls('image.attach_bytes')).toHaveLength(1))

    if (timing === 'before') {
      await act(async () => upload.reject(new Error('Upload failed')))
      expect(await screen.findByText('Couldn’t send the screenshot')).toBeVisible()
    }

    await dropConnection()
    act(badge.expand)
    expect(badge.display).toHaveBeenLastCalledWith(null)
    expect(screen.queryByText('Which train?')).toBeNull()

    if (timing === 'during') {
      await act(async () => upload.reject(new Error('Disconnected')))
    }

    // The new socket is connected before the daemon has identified itself.
    await act(async () => {
      setActiveRpc({ call } as never)
      useConnection.getState().setStatus('connected')
    })
    expect(screen.queryByText('Which train?')).toBeNull()
    await act(async () => useConnection.getState().setDaemon({ ...daemon }))

    if (timing === 'after') {
      // The old connection's upload finishes after the new one is ready.
      await act(async () => upload.resolve({ id: 'obsolete' }))
    }

    const retry = await screen.findByRole('button', { name: 'Try again' })
    expect(screen.getByText('Which train?')).toBeVisible()
    expect(calls('image.attach_bytes')).toHaveLength(1)
    expect(calls('prompt.submit')).toHaveLength(0)
    fireEvent.click(retry)
    await waitFor(() => expect(calls('prompt.submit')).toHaveLength(1))
    expect(calls('prompt.submit')[0]?.[1]).toMatchObject({
      session_id: 'canonical',
      text: 'Which train?',
      attachments: ['retried']
    })
    expect(calls('attachments.part').map(([, part]) => part.data)).toEqual(['AQID', 'AQID'])
    expect(useUi.getState().miniMessages).toHaveLength(0)
  }
)

it.each(['target', 'installation', 'revoked', 'primary bot', 'disabled', 'unidentified'])(
  'discards a failed floating question on access or identity changes while disconnected (%s)',
  async change => {
    const badge = floatingBot()
    const unidentified = change === 'unidentified'
    const daemon = { install_id: unidentified ? null : 'home', one_chat: true } as DaemonInfo
    useConnection.setState({ daemon, epoch: unidentified ? null : 'first' })
    call.mockImplementation(async (method, input) => {
      if (method === 'image.attach_bytes') {
        throw new Error('Upload failed')
      }

      return method === 'hexbot.info' ? daemon : reply(method, input)
    })
    await mount('/search', true)
    await act(badge.trigger)
    await screen.findByText('Couldn’t send the screenshot')
    await dropConnection()

    if (unidentified) {
      expect(useUi.getState().miniMessages).toHaveLength(0)

      return
    }

    expect(useUi.getState().miniMessages).toHaveLength(1)
    await act(async () => {
      if (change === 'target') {
        useConnection.setState({ target: { kind: 'local', origin: 'http://another' } })
      } else if (change === 'installation') {
        useConnection.getState().setDaemon({ ...daemon, install_id: 'other' })
      } else if (change === 'revoked') {
        useConnection.getState().setStatus('unauthorized')
      } else if (change === 'primary bot') {
        useBots.setState({ byName: { yak: { name: 'yak', primary: true } as Bot } })
      } else {
        useUi.getState().setFloatingBot(false)
      }
    })
    expect(useUi.getState().miniMessages).toHaveLength(0)
    expect(calls('prompt.submit')).toHaveLength(0)
  }
)

it('does not revive an in-flight floating question after the face is turned off and back on', async () => {
  const badge = floatingBot()
  const upload = deferred()
  call.mockImplementation(async (method, input) =>
    method === 'image.attach_bytes' ? upload.promise : reply(method, input)
  )
  await mount('/search', true)
  await act(badge.trigger)
  await waitFor(() => expect(calls('image.attach_bytes')).toHaveLength(1))
  act(() => useUi.getState().setFloatingBot(false))
  act(badge.expand)
  act(() => useUi.getState().setFloatingBot(true))
  await act(async () => upload.resolve({ id: 'cancelled' }))
  expect(useUi.getState().miniMessages).toHaveLength(0)
  expect(calls('prompt.submit')).toHaveLength(0)
  expect(calls('attachments.remove')[0]?.[1]).toEqual({ session_id: 'canonical', id: 'cancelled' })
})

it('keeps separate failed questions until dismissed and clears them on a daemon change', async () => {
  const badge = floatingBot()
  call.mockImplementation(async (method, input) => {
    if (method === 'image.attach_bytes') {
      throw new Error('Upload failed')
    }

    return reply(method, input)
  })
  await mount('/search', true)
  await act(badge.trigger)
  expect(await screen.findByText('Which train?')).toBeVisible()
  act(badge.expand)

  badge.compose.mockResolvedValueOnce({ text: 'Which platform?', image: shot.image })
  await act(badge.trigger)
  await screen.findByRole('button', { name: '1 more' })
  act(badge.expand)
  expect(screen.getByText('Which train?')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(screen.queryByText('Which train?')).toBeNull()
  expect(screen.getByText('Which platform?')).toBeVisible()

  act(() => useConnection.setState({ epoch: 'second' }))
  expect(screen.queryByText('Which platform?')).toBeNull()
  expect(useUi.getState().miniMessages).toHaveLength(0)
  expect(calls('image.attach_bytes')).toHaveLength(2)
  expect(calls('prompt.submit')).toHaveLength(0)
})

it.each(['off', 'lost primary', 'daemon', 'revoked'])(
  'drops a pending badge click after %s',
  async change => {
    const badge = floatingBot()
    const pending = deferred()
    badge.compose.mockReturnValueOnce(pending.promise)
    const view = await mount('/search', true)
    const finished = badge.trigger()
    await act(async () => {
      if (change === 'off') {
        useUi.getState().setFloatingBot(false)
      } else if (change === 'lost primary') {
        useBots.setState({ byName: { yak: useBots.getState().byName.yak! } })
      } else if (change === 'revoked') {
        useConnection.setState({ status: 'unauthorized' })
      } else {
        useConnection.setState({ epoch: 'second' })
      }

      pending.resolve({ text: 'Which train?', image: shot.image })
      await finished
    })

    if (change !== 'daemon') {
      expect(badge.display).toHaveBeenLastCalledWith(null)
    }

    expect(view.router.state.location.pathname).toBe('/search')
    expect(badge.chat).not.toHaveBeenCalled()
    expect(calls('prompt.submit')).toHaveLength(0)
  }
)
