import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider
} from '@tanstack/react-router'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

import type * as Api from '../lib/api'
import type * as Connection from '../lib/connection'
import { OPEN_SECTION_EVENT } from '../lib/notify'
import type { Bot, ConnectionTarget } from '../lib/types'
import { useBots } from '../stores/bots'
import { useConnection } from '../stores/connection'
import { useSections } from '../stores/sections'
import { useUi } from '../stores/ui'
import { useUpdates } from '../stores/updates'

import { Route as RootRoute } from './__root'
import { Route as ConnectRoute } from './connect'
import { Route as OnboardingRoute } from './onboarding'

import { Route as HomeRoute } from './index'

const supervisor = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }))
const checkRecovery = vi.hoisted(() => vi.fn(async () => ({ checked: [], resolved: 0 })))
vi.mock('../lib/api', async original => ({
  ...(await original<typeof Api>()),
  providersCheckRecovery: checkRecovery
}))
vi.mock('../lib/connection', async original => ({
  ...(await original<typeof Connection>()),
  getSupervisor: () => supervisor
}))
vi.mock('../app/chat-chooser', () => ({ ChatChooser: () => null }))

const remembered = { bot: 'owl', section: 'remembered' }
const appPage = vi.fn(() => <p>Conversation content</p>)

beforeAll(async () => {
  await import('../app/onboarding')
})

beforeEach(() => {
  localStorage.clear()
  delete window.hexbot
  vi.clearAllMocks()
  useUi.setState({ lastSection: remembered })
  useConnection.setState({
    target: null,
    status: 'idle',
    daemon: null,
    epoch: null,
    error: null,
    proofError: null
  })
  useUpdates.setState({ app: null })
})
afterEach(() => {
  delete window.hexbot
})

function surface(edition: 'browser' | 'client' | 'full') {
  if (edition !== 'browser') {
    window.hexbot = {
      edition,
      platform: 'darwin',
      daemon: { start: vi.fn(async () => ({ port: 9119 })) },
      updater: { onStatus: () => () => undefined, state: async () => null }
    } as unknown as Window['hexbot']
  }
}

async function mount(path: string) {
  const root = createRootRoute({ component: RootRoute.options.component as never })

  const home = createRoute({
    getParentRoute: () => root,
    path: '/',
    beforeLoad: HomeRoute.options.beforeLoad
  })

  const onboarding = createRoute({
    getParentRoute: () => root,
    path: '/onboarding',
    component: OnboardingRoute.options.component as never
  })

  const connect = createRoute({
    getParentRoute: () => root,
    path: '/connect',
    component: ConnectRoute.options.component as never
  })

  const pages = ['/b/$bot/s/$section', '/r/$room', '/settings/$tab'].map(path =>
    createRoute({ getParentRoute: () => root, path, component: appPage })
  )

  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    routeTree: root.addChildren([home, onboarding, connect, ...pages])
  })

  await router.load()
  render(<RouterProvider router={router} />)

  return router
}

describe.each(['browser', 'client', 'full'] as const)('%s without a saved connection', edition => {
  beforeEach(() => surface(edition))

  it.each(['/', '/b/owl/s/remembered', '/r/garden', '/settings/providers'])(
    'recovers from %s without mounting a disconnected app page',
    async path => {
      const router = await mount(path)

      if (edition === 'full') {
        expect(await screen.findByRole('button', { name: 'Get started' })).toBeVisible()
      } else {
        expect(
          await screen.findByRole('button', { name: 'Sign in with Hex Connect' })
        ).toBeVisible()
      }

      expect(router.state.location.pathname).toBe(edition === 'full' ? '/onboarding' : '/connect')
      expect(appPage).not.toHaveBeenCalled()
      expect(supervisor.start).not.toHaveBeenCalled()
      expect(useUi.getState().lastSection).toEqual(remembered)
    }
  )

  it('leaves pairing links on the connect screen', async () => {
    const router = await mount('/connect?host=studio&port=9119&code=PAIR')

    expect(await screen.findByRole('button', { name: 'Sign in with Hex Connect' })).toBeVisible()
    expect(router.state.location.searchStr).toBe('?host=studio&port=9119&code=PAIR')
  })
})

it.each<ConnectionTarget>([
  { kind: 'local' },
  { kind: 'remote', host: 'studio', port: 9119, deviceToken: 'token', tls: false }
])('restores the remembered chat when the target is %j', async target => {
  surface('full')
  useConnection.setState({ target })
  const router = await mount('/')

  expect(await screen.findByText('Conversation content')).toBeVisible()
  expect(router.state.location.pathname).toBe('/b/owl/s/remembered')
  await waitFor(() => expect(supervisor.start).toHaveBeenCalledWith(target))
})

it('keeps local daemon setup available in Full after recovering a remembered chat', async () => {
  surface('full')
  await mount('/')
  fireEvent.click(await screen.findByRole('button', { name: 'Get started' }))
  fireEvent.click(screen.getByRole('button', { name: 'Next' }))
  fireEvent.click(screen.getByRole('button', { name: 'Next' }))

  expect(await screen.findByRole('button', { name: 'On this computer' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'On another device' })).toBeVisible()
  expect(useUi.getState().lastSection).toEqual(remembered)
})

it('returns a revoked Full app to pairing instead of local setup', async () => {
  surface('full')
  useConnection.setState({ status: 'unauthorized' })
  const router = await mount('/b/owl/s/remembered')

  expect(await screen.findByRole('button', { name: 'Sign in with Hex Connect' })).toBeVisible()
  expect(router.state.location.pathname).toBe('/connect')
  expect(appPage).not.toHaveBeenCalled()
})

it('recovers when the connection target is cleared while a chat is open', async () => {
  useConnection.setState({ target: { kind: 'local' } })
  const router = await mount('/b/owl/s/remembered')
  await screen.findByText('Conversation content')
  await act(async () => useConnection.getState().clearTarget())

  expect(await screen.findByRole('button', { name: 'Sign in with Hex Connect' })).toBeVisible()
  expect(router.state.location.pathname).toBe('/connect')
  expect(screen.queryByText('Conversation content')).not.toBeInTheDocument()
})

it('opens a waiting peer thread in ThreadView from a notification click while in a chat, and routes from settings', async () => {
  useConnection.setState({ target: { kind: 'local' } })
  useUi.setState({ thread: null })
  useBots.setState({
    byName: {
      writer: {
        display_name: 'Writer',
        name: 'writer',
        status: 'needs_you',
        status_detail: {
          action: null,
          peer_bot: 'scout',
          room_id: null,
          section_id: 'th-notify',
          session_id: 'live-notify',
          since: 1,
          text: 'Waiting for you'
        }
      } as unknown as Bot
    }
  })

  const router = await mount('/b/owl/s/remembered')
  await screen.findByText('Conversation content')

  act(() => {
    window.dispatchEvent(new CustomEvent(OPEN_SECTION_EVENT, { detail: 'th-notify' }))
  })
  expect(useUi.getState().thread).toEqual({
    bot: 'writer',
    peer: 'scout',
    sectionId: 'th-notify'
  })
  expect(router.state.location.pathname).toBe('/b/owl/s/remembered')

  // Clicking a notification for the covered ordinary chat closes the thread overlay.
  useSections.setState({
    byId: {
      remembered: { bot: 'owl', id: 'remembered', peer_bot: null } as never
    }
  })
  act(() => {
    window.dispatchEvent(new CustomEvent(OPEN_SECTION_EVENT, { detail: 'remembered' }))
  })
  expect(useUi.getState().thread).toBeNull()
  expect(router.state.location.pathname).toBe('/b/owl/s/remembered')

  // From Settings, a notification navigates out of Settings to the peer thread route.
  useUi.setState({ thread: null })
  await act(async () => {
    await router.navigate({ params: { tab: 'providers' }, to: '/settings/$tab' })
  })
  act(() => {
    window.dispatchEvent(new CustomEvent(OPEN_SECTION_EVENT, { detail: 'th-notify' }))
  })
  await waitFor(() => expect(router.state.location.pathname).toBe('/b/writer/s/th-notify'))

  // A room's notification, or one for a bot's conversation in it, opens the room.
  act(() => {
    window.dispatchEvent(new CustomEvent(OPEN_SECTION_EVENT, { detail: 'room:garden' }))
  })
  await waitFor(() => expect(router.state.location.pathname).toBe('/r/garden'))
  useUi.setState({ thread: { bot: 'writer', peer: 'scout', sectionId: 'th-notify' } })
  act(() => {
    window.dispatchEvent(new CustomEvent(OPEN_SECTION_EVENT, { detail: 'room:plans:live-1' }))
  })
  await waitFor(() => expect(router.state.location.pathname).toBe('/r/plans'))
  expect(useUi.getState().thread).toBeNull()
})

it('checks provider recovery on connect and window focus only when a bot is stopped', async () => {
  useConnection.setState({ status: 'connected', target: { kind: 'local' } })
  useBots.setState({
    byName: {
      owl: { display_name: 'Owl', name: 'owl', status: 'idle' } as Bot
    },
    loaded: true
  })

  await mount('/b/owl/s/remembered')
  await screen.findByText('Conversation content')
  expect(checkRecovery).not.toHaveBeenCalled()

  // A stopped bot triggers an on-connect check once bots are loaded, coalescing rapid focus events.
  act(() => {
    useBots.setState({
      byName: {
        owl: { display_name: 'Owl', name: 'owl', status: 'stopped' } as Bot
      },
      loaded: false
    })
  })
  act(() => {
    useBots.setState({ loaded: true })
  })
  await waitFor(() => expect(checkRecovery).toHaveBeenCalledTimes(1))

  act(() => {
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
  })
  expect(checkRecovery).toHaveBeenCalledTimes(1)
})
