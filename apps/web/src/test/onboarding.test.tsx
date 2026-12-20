import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider
} from '@tanstack/react-router'
import type * as Router from '@tanstack/react-router'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentType } from 'react'

import { ChatChooser } from '../app/chat-chooser'
import {
  AboutStep,
  ChoiceStep,
  compileAboutYou,
  ComputersStep,
  createHexBot,
  initialOnboardingStep,
  installPercent,
  InstallStep,
  JobsStep,
  MeetStep,
  ToolsStep,
  WelcomeStep
} from '../app/onboarding'
import { HEXBOT_ACT_NAMES } from '../components/ui/hexbot-act'
import { HexbotMark } from '../components/ui/wordmark'
import { landingSection } from '../lib/landing-section'
import { setActiveRpc } from '../lib/rpc'
import type { Bot } from '../lib/types'
import { Route } from '../routes/onboarding'
import { useBots } from '../stores/bots'
import { useConnection } from '../stores/connection'

const ui = vi.hoisted(() => ({
  lastSection: null as { bot: string; section: string } | null,
  setLastSection: vi.fn()
}))

const navigate = vi.hoisted(() => vi.fn())

vi.mock('../stores/ui', () => ({ uiActions: () => ui }))

vi.mock('@tanstack/react-router', async importOriginal => ({
  ...(await importOriginal<typeof Router>()),
  useNavigate: () => navigate
}))

async function renderPage(chooser = false) {
  const OnboardingPage = Route.options.component as ComponentType

  const root = createRootRoute({
    component: () => (
      <>
        <OnboardingPage />
        {chooser ? <ChatChooser /> : null}
      </>
    )
  })

  const page = createRoute({ getParentRoute: () => root, path: '/onboarding' })

  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ['/onboarding'] }),
    routeTree: root.addChildren([page])
  })

  await router.load()

  return render(<RouterProvider router={router} />)
}

describe('onboarding', () => {
  it.each([
    [{ connected: false, hasLocalRuntime: true, isElectron: true }, 'choice'],
    [{ connected: false, hasLocalRuntime: false, isElectron: true }, 'connect'],
    [{ connected: true, hasLocalRuntime: true, isElectron: true }, 'deciding'],
    [{ connected: false, hasLocalRuntime: false, isElectron: false }, 'deciding'],
    [{ connected: true, hasLocalRuntime: false, isElectron: false }, 'deciding']
  ] as const)('selects the initial step for %o', (input, expected) => {
    expect(initialOnboardingStep(input)).toBe(expected)
  })

  it('lands in the chat the daemon names for the bot the user was with', async () => {
    const bot = (name: string, sections: string[]) =>
      ({ name, sections_recent: sections.map(id => ({ id })) }) as unknown as Bot

    const call = vi.fn((method: string, params?: { bot?: string }) =>
      Promise.resolve(
        method === 'hexbot.info' ? { one_chat: true } : { section: { id: `chat-${params?.bot}` } }
      )
    )

    setActiveRpc({ call } as never)

    expect(await landingSection([])).toBeNull()

    // The section remembered here may be gone since the upgrade, or set aside by recovery.
    ui.lastSection = { bot: 'scout', section: 's-old' }
    expect(await landingSection([bot('bea', ['s-2']), bot('scout', [])])).toEqual({
      bot: 'scout',
      section: 'chat-scout'
    })
    expect(call).toHaveBeenCalledWith('hexbot.sections.create', { bot: 'scout' })

    // A bot talked to before, not its recent list: one recovery set aside is never its chat.
    ui.lastSection = { bot: 'gone', section: 's-x' }
    expect(await landingSection([bot('quiet', []), bot('bea', ['s-2'])])).toEqual({
      bot: 'bea',
      section: 'chat-bea'
    })

    expect(await landingSection([bot('quiet', [])])).toEqual({
      bot: 'quiet',
      section: 'chat-quiet'
    })
    expect(call).toHaveBeenCalledWith('hexbot.sections.create', { bot: 'quiet' })
    ui.lastSection = null
  })

  it('keeps the section the user was in on an older daemon, which names no chat', async () => {
    const call = vi.fn((_method: string) => Promise.resolve({ version: '0.1.6' }))
    setActiveRpc({ call } as never)
    ui.lastSection = { bot: 'scout', section: 's-picked' }

    expect(
      await landingSection([{ name: 'scout', sections_recent: [] } as unknown as Bot])
    ).toEqual({ bot: 'scout', section: 's-picked' })
    // Not asked again which section, and none made.
    expect(call.mock.calls.map(([method]) => method)).toEqual(['hexbot.info'])
    ui.lastSection = null
  })

  it('offers Continue, not provider setup, when no section is picked on an older daemon', async () => {
    const ada = { display_name: 'Ada', name: 'ada', sections_recent: [{ id: 'trip' }] } as never

    const said = (id: string, updated_at: number) => ({
      archived_at: null,
      bot: 'ada',
      id,
      message_count: 4,
      peer_bot: null,
      preview: '',
      title: id,
      updated_at
    })

    const call = vi.fn((method: string) =>
      Promise.resolve(
        {
          'hexbot.bots.list': { bots: [ada] },
          'hexbot.memory.user.get': { cap: 2000, text: 'Name: Alex', updated_at: 1 },
          'hexbot.sections.list': { sections: [said('Night notes', 9), said('Trip', 5)] },
          'hexbot.sections.unarchive': { section: said('Trip', 20) }
        }[method] ?? {}
      )
    )

    setActiveRpc({ call } as never)
    navigate.mockClear()
    ui.setLastSection.mockClear()
    useConnection.setState({ daemon: { version: '0.1.6' } as never, status: 'connected' })
    useBots.setState({ byName: { ada }, loaded: true, order: ['ada'] } as never)

    try {
      await renderPage(true)

      fireEvent.keyDown(await screen.findByRole('dialog'), { key: 'Escape' })

      expect(await screen.findByRole('heading', { name: 'Continue with Ada' })).toBeVisible()
      expect(screen.queryByText('Connect a provider')).toBeNull()
      expect(navigate).not.toHaveBeenCalled()
      expect(call).not.toHaveBeenCalledWith('hexbot.sections.create', expect.anything())
      expect(call).not.toHaveBeenCalledWith('hexbot.sections.unarchive', expect.anything())

      // Continue asks again, and opens what is picked.
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
      fireEvent.click(await screen.findByRole('button', { name: /Trip/ }))

      await waitFor(() =>
        expect(navigate).toHaveBeenCalledWith({
          params: { bot: 'ada', section: 'Trip' },
          to: '/b/$bot/s/$section'
        })
      )
      expect(ui.setLastSection).toHaveBeenCalledWith({ bot: 'ada', section: 'Trip' })
      expect(call).toHaveBeenCalledWith('hexbot.sections.unarchive', { id: 'Trip' })
      expect(call).not.toHaveBeenCalledWith('hexbot.sections.create', expect.anything())
    } finally {
      useConnection.setState({ daemon: null, status: 'idle' } as never)
      useBots.setState({ byName: {}, loaded: false, order: [] } as never)
    }
  })

  it('keeps a failed canonical chat on Continue and retries without opening the saved section', async () => {
    const bot = { display_name: 'Scout', name: 'scout', sections_recent: [] } as never
    const create = vi.fn().mockRejectedValueOnce(new Error('Chat unavailable'))

    const call = vi.fn((method: string) => {
      if (method === 'hexbot.sections.create') {
        return create()
      }

      return Promise.resolve(
        {
          'hexbot.bots.list': { bots: [bot] },
          'hexbot.memory.user.get': { cap: 2000, text: 'Name: Alex', updated_at: 1 }
        }[method] ?? {}
      )
    })

    setActiveRpc({ call } as never)
    navigate.mockClear()
    ui.setLastSection.mockClear()
    ui.lastSection = { bot: 'scout', section: 'quarantined' }
    useConnection.setState({ daemon: { one_chat: true } as never, status: 'connected' })
    useBots.setState({ byName: { scout: bot }, loaded: true, order: ['scout'] } as never)

    try {
      await renderPage()

      expect(await screen.findByRole('heading', { name: 'Continue with Scout' })).toBeVisible()
      expect(screen.getByRole('alert')).toHaveTextContent('Chat unavailable')
      expect(screen.queryByText('Connect a provider')).toBeNull()
      expect(navigate).not.toHaveBeenCalled()
      expect(ui.setLastSection).not.toHaveBeenCalled()

      let resolve!: (value: { section: { id: string } }) => void
      create.mockImplementationOnce(() => new Promise(done => (resolve = done)))
      const button = screen.getByRole('button', { name: 'Continue' })
      fireEvent.click(button)
      expect(button).toBeDisabled()
      await waitFor(() => expect(create).toHaveBeenCalledTimes(2))
      await act(async () => resolve({ section: { id: 'canonical' } }))

      expect(navigate).toHaveBeenCalledWith({
        params: { bot: 'scout', section: 'canonical' },
        to: '/b/$bot/s/$section'
      })
      expect(ui.setLastSection).toHaveBeenCalledWith({ bot: 'scout', section: 'canonical' })
      expect(call).not.toHaveBeenCalledWith('hexbot.sections.list', expect.anything())
    } finally {
      ui.lastSection = null
      useConnection.setState({ daemon: null, status: 'idle' } as never)
      useBots.setState({ byName: {}, loaded: false, order: [] } as never)
    }
  })

  it('compiles the init page answers into About you, skipping blanks', () => {
    expect(compileAboutYou({ name: ' Alex ', preferences: 'Short answers.', work: '' })).toBe(
      'Name: Alex\nHow to talk to me: Short answers.'
    )
    expect(compileAboutYou({ name: '', preferences: '', work: '' })).toBe('')
  })

  it('asks for a name and preferences and saves them as About you', async () => {
    const call = vi.fn(() => Promise.resolve({ cap: 2000, text: '', updated_at: 1 }))
    setActiveRpc({ call } as never)
    const onContinue = vi.fn()
    render(<AboutStep onContinue={onContinue} onError={vi.fn()} />)

    const submit = screen.getByRole('button', { name: 'Continue' })
    expect(submit).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Your name'), { target: { value: 'Alex' } })
    fireEvent.change(screen.getByLabelText('What you do'), {
      target: { value: 'I run a small design studio.' }
    })
    fireEvent.change(screen.getByLabelText(/How your bots should talk to you/), {
      target: { value: 'Short, direct answers.' }
    })
    expect(submit).toBeEnabled()
    fireEvent.click(submit)

    await waitFor(() => expect(onContinue).toHaveBeenCalledOnce())
    expect(call).toHaveBeenCalledWith('hexbot.memory.user.set', {
      text: 'Name: Alex\nWhat I do: I run a small design studio.\nHow to talk to me: Short, direct answers.'
    })
  })

  it('saves the name first, and keeps About you unsaved if that fails', async () => {
    const call = vi.fn((method: string) =>
      method === 'hexbot.users.me.set'
        ? Promise.reject(new Error('connection lost'))
        : Promise.resolve({ cap: 2000, text: '', updated_at: 1 })
    )

    setActiveRpc({ call } as never)
    const onContinue = vi.fn()
    const onError = vi.fn()
    render(<AboutStep onContinue={onContinue} onError={onError} />)

    expect(screen.getByLabelText('Your name')).toHaveAttribute('maxLength', '64')
    fireEvent.change(screen.getByLabelText('Your name'), { target: { value: 'Alex' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))

    await waitFor(() => expect(onError).toHaveBeenCalledOnce())
    expect(onContinue).not.toHaveBeenCalled()
    expect(call).not.toHaveBeenCalledWith('hexbot.memory.user.set', expect.anything())
  })

  it('saves legacy About you when the daemon has no rename method', async () => {
    const call = vi.fn((method: string) =>
      method === 'hexbot.users.me.set'
        ? Promise.reject({ code: -32601, message: 'Unknown method' })
        : Promise.resolve({ cap: 2000, text: 'Name: Alex', updated_at: 1 })
    )

    setActiveRpc({ call } as never)
    const onContinue = vi.fn()
    const onError = vi.fn()
    render(<AboutStep onContinue={onContinue} onError={onError} />)
    fireEvent.change(screen.getByLabelText('Your name'), { target: { value: 'Alex' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(onContinue).toHaveBeenCalledOnce())
    expect(call).toHaveBeenCalledWith('hexbot.memory.user.set', { text: 'Name: Alex' })
    expect(onError).not.toHaveBeenCalled()
  })

  it('records a skip so the init page is not asked again', async () => {
    const call = vi.fn(() => Promise.resolve({ cap: 2000, text: '', updated_at: 1 }))
    setActiveRpc({ call } as never)
    const onContinue = vi.fn()
    render(<AboutStep onContinue={onContinue} onError={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Skip' }))
    await waitFor(() => expect(onContinue).toHaveBeenCalledOnce())
    expect(call).toHaveBeenCalledWith('hexbot.memory.user.set', { text: '' })
  })

  it('opens on a welcome screen with one way forward', () => {
    const onStart = vi.fn()
    render(<WelcomeStep onStart={onStart} />)

    expect(screen.getByText('Hexbot')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Get started/ }))
    expect(onStart).toHaveBeenCalledOnce()
  })

  it('walks the tour with Next and Back', () => {
    const next = vi.fn()
    const back = vi.fn()
    const { unmount } = render(<MeetStep back={back} next={next} />)

    expect(screen.getByRole('heading', { name: 'Meet Hexbot' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(next).toHaveBeenCalledOnce()
    unmount()

    render(<JobsStep back={back} next={next} />)
    expect(screen.getByText('Release notes')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(back).toHaveBeenCalledOnce()
  })

  it('offers this computer, another device, and a way back', () => {
    const [back, onConnect, onLocal] = [vi.fn(), vi.fn(), vi.fn()]
    render(<ChoiceStep back={back} onConnect={onConnect} onLocal={onLocal} />)

    fireEvent.click(screen.getByRole('button', { name: 'On this computer' }))
    fireEvent.click(screen.getByRole('button', { name: 'On another device' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(onLocal).toHaveBeenCalledOnce()
    expect(onConnect).toHaveBeenCalledOnce()
    expect(back).toHaveBeenCalledOnce()
  })

  it('shows the install stage, its act, the live line, and a percentage', () => {
    const uv = { message: 'downloading uv 0.12.16 aarch64-apple-darwin', stage: 'uv' }
    const { rerender } = render(<InstallStep progress={[uv]} />)

    expect(screen.getByRole('status')).toHaveTextContent('Fetching the installer')
    expect(screen.getAllByText(/downloading uv 0\.12\.16/).length).toBeGreaterThan(0)
    expect(document.querySelector('[data-act]')).toHaveAttribute('data-act', 'catch')

    const before = Number(screen.getByRole('progressbar').getAttribute('aria-valuenow'))
    rerender(
      <InstallStep progress={[uv, { message: 'Installing voice tools', stage: 'dependencies' }]} />
    )
    expect(screen.getByRole('status')).toHaveTextContent('Installing voice tools')
    expect(document.querySelector('[data-act]')).toHaveAttribute('data-act', 'type')
    expect(Number(screen.getByRole('progressbar').getAttribute('aria-valuenow'))).toBeGreaterThan(
      before
    )
  })

  it('works through the acts of a long stage', () => {
    vi.useFakeTimers()
    render(<InstallStep progress={[{ message: 'resolving', stage: 'dependencies' }]} />)

    const seen = new Set<string>()

    for (let turn = 0; turn < 11; turn += 1) {
      seen.add(document.querySelector('[data-act]')!.getAttribute('data-act')!)
      act(() => void vi.advanceTimersByTime(6000))
    }

    expect(seen.size).toBe(11)
    vi.useRealTimers()
  })

  it('has at least twenty acts, and each one renders', () => {
    expect(HEXBOT_ACT_NAMES.length).toBeGreaterThanOrEqual(20)

    for (const name of HEXBOT_ACT_NAMES) {
      const { container, unmount } = render(<HexbotMark act={name} />)

      expect(container.querySelector(`[data-act="${name}"]`)?.childElementCount).toBeGreaterThan(0)
      unmount()
    }
  })

  it('moves the install percentage forward and never back', () => {
    const line = (stage: string, percent?: number) => ({ message: stage, percent, stage })

    expect(installPercent([])).toBe(0)
    expect(installPercent([line('runtime', 50)])).toBe(10)
    expect(installPercent([line('runtime'), line('uv', 50)])).toBe(23)
    expect(installPercent([line('uv', 50), line('python')])).toBeGreaterThanOrEqual(5)
    expect(installPercent([line('dependencies'), line('error')])).toBeGreaterThanOrEqual(30)
    expect(installPercent([line('done', 100)])).toBe(95)

    // A first launch as the desktop reports it: stages in order, some with a
    // percent, some only with log lines.
    const progress = [
      line('runtime', 30),
      line('runtime', 90),
      line('uv'),
      line('uv', 50),
      line('python'),
      line('python'),
      line('python'),
      line('dependencies', 10),
      line('dependencies', 80),
      line('done', 100)
    ]

    const values = progress.map((_, index) => installPercent(progress.slice(0, index + 1)))
    expect(values).toEqual([6, 18, 20, 23, 26, 27, 27, 64, 88, 95])
  })

  it('creates HexBot, and an ordinary bot of that name on an older daemon', async () => {
    const created = { bot: { name: 'hexbot' }, section: { id: 'general' } }

    const call = vi.fn((method: string) =>
      method === 'hexbot.bots.create_primary'
        ? Promise.reject(Object.assign(new Error('unknown method'), { code: -32601 }))
        : Promise.resolve(created)
    )

    setActiveRpc({ call } as never)
    expect(await createHexBot('openai/gpt-5', null)).toEqual(created)
    expect(call).toHaveBeenCalledWith('hexbot.bots.create_primary', {
      model: 'gpt-5',
      provider: 'openai'
    })
    expect(call).toHaveBeenCalledWith('hexbot.bots.create', {
      display_name: 'HexBot',
      model: 'gpt-5',
      name: 'hexbot',
      provider: 'openai'
    })

    const face = { color: 'orange', shape: 'pill' }
    const picked = vi.fn(() => Promise.resolve(created))
    setActiveRpc({ call: picked } as never)
    await createHexBot(null, 'data:image/png;base64,iVBORw0KGgo=', face)
    expect(picked).toHaveBeenCalledWith('hexbot.bots.create_primary', {
      avatar: 'data:image/png;base64,iVBORw0KGgo=',
      face
    })

    const failing = vi.fn(() => Promise.reject(new Error('The daemon is stopping.')))
    setActiveRpc({ call: failing } as never)
    await expect(createHexBot(null, null)).rejects.toThrow('The daemon is stopping.')
    expect(failing).toHaveBeenCalledOnce()
  })

  it('opens HexBot when an earlier create went through, and says why when it cannot', async () => {
    const general = { id: 'general', bot: 'helper', message_count: 0 }
    const hexbot = { name: 'helper', primary: true }
    const taken = Object.assign(new Error('There is already a primary bot.'), { code: 4214 })

    // The daemon names HexBot's chat; its list could hold one recovery set aside.
    const answer = (bots: object[]) =>
      vi.fn((method: string) =>
        method === 'hexbot.bots.list'
          ? Promise.resolve({ bots })
          : method === 'hexbot.sections.create'
            ? Promise.resolve({ section: general })
            : Promise.reject(taken)
      )

    useConnection.setState({ daemon: { one_chat: true } as never })
    setActiveRpc({ call: answer([{ name: 'owl' }, hexbot]) } as never)
    expect(await createHexBot(null, null)).toEqual({ bot: hexbot, section: general })

    setActiveRpc({ call: answer([]) } as never)
    await expect(createHexBot(null, null)).rejects.toBe(taken)

    // An older daemon has no create_primary and refuses a second bot called hexbot.
    const exists = Object.assign(new Error('bot already exists: hexbot'), { code: 4208 })
    const kept = { id: 'general', bot: 'hexbot', message_count: 2 }

    const older = (bots: object[], sections: object[]) =>
      vi.fn((method: string) =>
        method === 'hexbot.bots.list'
          ? Promise.resolve({ bots })
          : method === 'hexbot.sections.list'
            ? Promise.resolve({ sections })
            : method === 'hexbot.sections.unarchive'
              ? Promise.resolve({ section: kept })
              : Promise.reject(
                  method === 'hexbot.bots.create_primary'
                    ? Object.assign(new Error('unknown method'), { code: -32601 })
                    : exists
                )
      )

    const plain = { name: 'hexbot' }
    useConnection.setState({ daemon: { one_chat: false } as never })
    setActiveRpc({ call: older([plain], [kept]) } as never)
    expect(await createHexBot(null, null)).toEqual({ bot: plain, section: kept })

    setActiveRpc({ call: older([], []) } as never)
    await expect(createHexBot(null, null)).rejects.toBe(exists)
    useConnection.setState({ daemon: null })
  })

  it('sets up web search before the first bot, and lets you skip', async () => {
    const tool = (patch: object) => ({
      description: 'Search the web and read pages.',
      enabled_bots: [],
      enabled_for_bot: null,
      fields: [
        {
          advanced: false,
          help: '',
          hint: null,
          key: 'TAVILY_API_KEY',
          label: 'Tavily API key',
          provider: 'tavily',
          secret: true,
          set: false,
          url: null
        }
      ],
      group: 'search',
      icon: 'glyph:search',
      id: 'web_search',
      last_error: null,
      name: 'Web search',
      provider: null,
      providers: [{ configured: false, id: 'tavily', label: 'Tavily' }],
      scope: 'daemon',
      state: 'not_set_up',
      state_text: 'Not set up',
      ...patch
    })

    const call = vi.fn((method: string) =>
      Promise.resolve(
        method === 'hexbot.connectors.list'
          ? {
              connectors: [
                tool({}),
                tool({ group: 'work', id: 'notion', name: 'Notion' }),
                tool({ group: 'social_home', id: 'x_search', name: 'X search' }),
                tool({
                  account: { email: null, provider: 'google', service: 'gmail', signed_in: false },
                  family: 'google',
                  group: 'work',
                  id: 'gmail',
                  name: 'Gmail'
                })
              ]
            }
          : {
              connector: tool({ state: 'ready', state_text: 'Key saved · Tavily' }),
              test: { message: 'Key saved.', ok: true }
            }
      )
    )

    setActiveRpc({ call } as never)

    const onContinue = vi.fn()
    render(<ToolsStep onContinue={onContinue} onError={vi.fn()} />)

    // Web search is open already; every connector that needs an account is offered.
    const key = await screen.findByLabelText('Tavily API key')
    expect(screen.getByText('X search')).toBeVisible()
    expect(screen.getByText('Notion')).toBeVisible()
    // Google signs in from Settings, Plugins, not here.
    expect(screen.queryByText('Gmail')).toBeNull()
    expect(screen.getByRole('button', { name: 'Skip for now' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Save and test' })).toBeDisabled()

    fireEvent.change(key, { target: { value: ' tvly-1 ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save and test' }))
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('hexbot.connectors.setup', {
        id: 'web_search',
        provider: 'tavily',
        values: { TAVILY_API_KEY: 'tvly-1' }
      })
    )
    expect(await screen.findByText('Key saved · Tavily')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(onContinue).toHaveBeenCalledOnce()
  })

  it('picks a free web search with nothing to type', async () => {
    const search = {
      description: 'Search the web and read pages.',
      enabled_bots: [],
      enabled_for_bot: null,
      fields: [
        {
          advanced: true,
          help: '',
          hint: null,
          key: 'SEARXNG_URL',
          label: 'Your own SearXNG URL (optional)',
          optional: true,
          provider: 'searxng',
          secret: false,
          set: false,
          url: null
        }
      ],
      group: 'search',
      icon: 'glyph:search',
      id: 'web_search',
      last_error: null,
      name: 'Web search',
      provider: 'searxng',
      providers: [
        {
          configured: false,
          description: "Free, no key. Hexbot runs it in Docker on the daemon's computer.",
          id: 'searxng',
          label: 'SearXNG'
        },
        {
          configured: false,
          description: 'Free, no key. Searches Wikipedia only.',
          id: 'wikipedia',
          label: 'Wikipedia'
        }
      ],
      scope: 'daemon',
      state: 'ready',
      state_text: 'Ready · SearXNG'
    }

    const call = vi.fn((method: string) =>
      Promise.resolve(
        method === 'hexbot.connectors.list'
          ? { connectors: [search] }
          : {
              connector: { ...search, provider: 'wikipedia', state_text: 'Connected · Wikipedia' },
              test: { message: 'Connected.', ok: true }
            }
      )
    )

    setActiveRpc({ call } as never)
    render(<ToolsStep onContinue={vi.fn()} onError={vi.fn()} />)

    // Ready out of the box, and nothing to save until the provider changes.
    expect(await screen.findByText(/Hexbot runs it in Docker/)).toBeVisible()
    expect(screen.getByText('Ready · SearXNG')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Save and test' })).toBeDisabled()

    fireEvent.click(screen.getByRole('combobox', { name: 'Provider' }))
    const wikipedia = await screen.findByRole('option', { name: 'Wikipedia' })
    // Base UI commits only a highlighted item, as a pointer over it would be.
    fireEvent.mouseMove(wikipedia)
    fireEvent.click(wikipedia)
    expect(await screen.findByText('Free, no key. Searches Wikipedia only.')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Save and test' }))
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('hexbot.connectors.setup', {
        id: 'web_search',
        provider: 'wikipedia',
        values: {}
      })
    )
    expect(await screen.findByText('Connected · Wikipedia')).toBeVisible()
  })

  it('tests a SuperGrok sign-in the model step already saved', async () => {
    const xSearch = {
      description: 'Search posts and profiles on X.',
      enabled_bots: [],
      enabled_for_bot: null,
      fields: [],
      group: 'social_home',
      icon: 'brand:x',
      id: 'x_search',
      last_error: null,
      name: 'X search',
      provider: 'supergrok',
      providers: [
        {
          configured: true,
          description: 'Sign in with your subscription.',
          id: 'supergrok',
          label: 'SuperGrok or X Premium+',
          sign_in: 'xai-oauth'
        }
      ],
      scope: 'daemon',
      state: 'ready',
      state_text: 'Signed in · SuperGrok or X Premium+'
    }

    const call = vi.fn((method: string) =>
      Promise.resolve(
        method === 'hexbot.connectors.list'
          ? { connectors: [xSearch] }
          : {
              connector: { ...xSearch, state_text: 'Connected · SuperGrok or X Premium+' },
              test: { message: 'Connected.', ok: true }
            }
      )
    )

    setActiveRpc({ call } as never)
    render(<ToolsStep onContinue={vi.fn()} onError={vi.fn()} />)

    fireEvent.click(await screen.findByTestId('onboarding-tool-item-x_search'))
    // Signed in is not yet tested: xAI may still refuse the sign-in.
    const save = await screen.findByRole('button', { name: 'Save and test' })
    expect(save).toBeEnabled()
    fireEvent.click(save)
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('hexbot.connectors.setup', {
        id: 'x_search',
        provider: 'supergrok',
        values: {}
      })
    )
    expect(await screen.findByText('Connected · SuperGrok or X Premium+')).toBeVisible()
  })
  it('suggests Computer Use on when their own computer can run, and saves the choice', async () => {
    const call = vi.fn((method: string) =>
      Promise.resolve(
        method === 'hexbot.connectors.list'
          ? { connectors: [] }
          : method === 'hexbot.computers.list'
            ? {
                computers: [
                  {
                    apps: {},
                    available: true,
                    desktop: { available: true, bots: [] },
                    id: 'vm',
                    kind: 'vm',
                    name: "The bots' computer",
                    on: true,
                    online: true,
                    os: 'Linux',
                    terminal: { available: true, bots: [] }
                  }
                ]
              }
            : {}
      )
    )

    setActiveRpc({ call } as never)
    const onContinue = vi.fn()
    render(<ToolsStep onContinue={onContinue} onError={vi.fn()} />)

    const toggle = await screen.findByRole('switch', { name: 'Computer Use' })
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText('Suggested')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()

    // Turning Computer Use off with nothing else ready flips Continue to Skip for now
    // and still records the explicit no on the daemon.
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }))
    await waitFor(() => expect(onContinue).toHaveBeenCalledWith(false))
    expect(call).toHaveBeenCalledWith('hexbot.computers.defaults', { computer_use: false })
  })

  it('starts Computer Use off when their own computer cannot run, and still lets you turn it on', async () => {
    const call = vi.fn((method: string) =>
      Promise.resolve(
        method === 'hexbot.connectors.list'
          ? { connectors: [] }
          : method === 'hexbot.computers.list'
            ? {
                computers: [
                  {
                    apps: {},
                    available: false,
                    desktop: { available: false, bots: [] },
                    id: 'vm',
                    kind: 'vm',
                    name: "The bots' computer",
                    on: true,
                    online: false,
                    os: 'Linux',
                    terminal: { available: false, bots: [] }
                  }
                ]
              }
            : {}
      )
    )

    setActiveRpc({ call } as never)
    const onContinue = vi.fn()
    render(<ToolsStep onContinue={onContinue} onError={vi.fn()} />)

    const toggle = await screen.findByRole('switch', { name: 'Computer Use' })
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(onContinue).toHaveBeenCalledWith(true))
    expect(call).toHaveBeenCalledWith('hexbot.computers.defaults', { computer_use: true })
  })

  it('hides Computer Use on a daemon from before computers', async () => {
    const call = vi.fn((method: string) =>
      method === 'hexbot.computers.list'
        ? Promise.reject(Object.assign(new Error('unknown method'), { code: -32601 }))
        : Promise.resolve({ connectors: [] })
    )

    setActiveRpc({ call } as never)
    const onContinue = vi.fn()
    const onError = vi.fn()
    render(<ToolsStep onContinue={onContinue} onError={onError} />)

    await waitFor(() => expect(call).toHaveBeenCalledWith('hexbot.computers.list', {}))
    expect(screen.queryByRole('switch', { name: 'Computer Use' })).toBeNull()
    expect(onError).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }))
    expect(onContinue).toHaveBeenCalledWith(undefined)
    expect(call).not.toHaveBeenCalledWith('hexbot.computers.defaults', expect.anything())
  })
})

describe('ComputersStep', () => {
  const list = (vmAvailable: boolean) => ({
    computers: [
      {
        apps: {},
        available: vmAvailable,
        desktop: { available: vmAvailable, bots: [] },
        id: 'vm',
        kind: 'vm',
        name: "The bots' computer",
        on: true,
        online: vmAvailable,
        os: 'Linux',
        terminal: { available: vmAvailable, bots: [] }
      },
      {
        apps: {},
        available: true,
        desktop: { available: true, bots: [], on: false },
        id: 'host',
        kind: 'host',
        name: 'studio',
        on: true,
        online: true,
        os: 'macOS',
        terminal: { available: true, bots: [], sandboxed: true }
      }
    ]
  })

  it('suggests their own computer and never chooses this one for the user', async () => {
    const call = vi.fn((method: string) =>
      Promise.resolve(method === 'hexbot.computers.list' ? list(true) : {})
    )

    setActiveRpc({ call } as never)
    const onContinue = vi.fn()
    render(<ComputersStep computerUse onContinue={onContinue} onError={vi.fn()} />)
    expect(await screen.findAllByText('Suggested')).toHaveLength(1)
    expect(screen.getByRole('switch', { name: "The bots' computer" })).toHaveAttribute(
      'aria-checked',
      'true'
    )
    expect(screen.getByRole('switch', { name: 'studio, where Hexbot runs' })).toHaveAttribute(
      'aria-checked',
      'false'
    )
    // Computer Use itself moved to Suggested plugins; this computer's screen
    // is offered here once bots work on it.
    expect(screen.queryByRole('switch', { name: 'Computer Use' })).toBeNull()
    expect(screen.queryByRole('switch', { name: 'Computer Use on studio' })).toBeNull()
    // The row's words flip its switch, and flip it back.
    const terminal = screen.getByRole('switch', { name: 'studio, where Hexbot runs' })
    fireEvent.click(screen.getByText(/change files outside their working folder on studio/))
    expect(terminal).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('switch', { name: 'Computer Use on studio' })).toHaveAttribute(
      'aria-checked',
      'false'
    )
    fireEvent.click(screen.getByText(/change files outside their working folder on studio/))
    expect(terminal).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(screen.getByTestId('onboarding-computers-continue'))
    await waitFor(() => expect(onContinue).toHaveBeenCalledOnce())
    expect(call).toHaveBeenCalledWith('hexbot.computers.set', { computer: 'vm', on: true })
    expect(call).toHaveBeenCalledWith('hexbot.computer.start', {})
    expect(call).toHaveBeenCalledWith('hexbot.computers.defaults', { host_terminal: false })
    expect(call).not.toHaveBeenCalledWith(
      'hexbot.computers.set',
      expect.objectContaining({ computer: 'host' })
    )
  })

  it('keeps the host choice from installation even with Cua installed', async () => {
    const setup = list(true)
    setup.computers[0]!.on = false
    Object.assign(setup.computers[1]!, { default_terminal: true })

    const call = vi.fn((method: string) =>
      Promise.resolve(method === 'hexbot.computers.list' ? setup : {})
    )

    setActiveRpc({ call } as never)
    const done = vi.fn()
    render(<ComputersStep computerUse={false} onContinue={done} onError={vi.fn()} />)
    expect(
      await screen.findByRole('switch', { name: 'studio, where Hexbot runs' })
    ).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByTestId('onboarding-computers-continue'))
    await waitFor(() => expect(done).toHaveBeenCalledOnce())
    expect(call).not.toHaveBeenCalledWith('hexbot.computer.start', {})
    expect(call).toHaveBeenCalledWith('hexbot.computers.defaults', { host_terminal: true })
  })

  it('saves a no for this computer even when their own computer cannot run', async () => {
    const call = vi.fn((method: string) =>
      Promise.resolve(method === 'hexbot.computers.list' ? list(false) : {})
    )

    setActiveRpc({ call } as never)
    render(<ComputersStep computerUse={false} onContinue={vi.fn()} onError={vi.fn()} />)
    expect(await screen.findByText(/Needs Cua and QEMU on studio/)).toBeVisible()
    expect(screen.getByText(/bots chat and use your plugins only/)).toBeVisible()
    fireEvent.click(screen.getByTestId('onboarding-computers-continue'))
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('hexbot.computers.defaults', { host_terminal: false })
    )
    // Without Cua there was no choice to save: the bots' computer is left
    // as it was, ready once Cua is installed.
    expect(call).not.toHaveBeenCalledWith(
      'hexbot.computers.set',
      expect.objectContaining({ computer: 'vm' })
    )
  })

  it("shares this computer's screen only when Computer Use and this computer are both on", async () => {
    const call = vi.fn((method: string) =>
      Promise.resolve(method === 'hexbot.computers.list' ? list(true) : {})
    )

    setActiveRpc({ call } as never)

    const first = render(
      <ComputersStep computerUse={false} onContinue={vi.fn()} onError={vi.fn()} />
    )

    fireEvent.click(await screen.findByRole('switch', { name: 'studio, where Hexbot runs' }))
    expect(screen.queryByRole('switch', { name: 'Computer Use on studio' })).toBeNull()
    first.unmount()

    render(<ComputersStep computerUse onContinue={vi.fn()} onError={vi.fn()} />)
    fireEvent.click(await screen.findByRole('switch', { name: 'studio, where Hexbot runs' }))
    fireEvent.click(screen.getByRole('switch', { name: 'Computer Use on studio' }))
    fireEvent.click(screen.getByTestId('onboarding-computers-continue'))
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('hexbot.computers.set', { computer: 'host', desktop: true })
    )
    expect(call).toHaveBeenCalledWith('hexbot.computers.defaults', { host_terminal: true })
  })
})
