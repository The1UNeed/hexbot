import { JsonRpcGatewayError } from '@hermes/shared'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, vi } from 'vitest'

import { confirm } from '../../components/ui/confirm'
import {
  computersForget,
  computersGrant,
  computersList,
  computersRemoveApp,
  computersSet,
  computerStatus,
  computerStep,
  grantDeviceService,
  preferDevice,
  setDeviceSharing
} from '../../lib/api'
import type { Bot, Computer, ComputerStatus } from '../../lib/types'
import { useBots } from '../../stores/bots'
import { useComputer } from '../../stores/computer'
import { useComputers } from '../../stores/computers'
import { useConnection } from '../../stores/connection'

import { ComputerSettings } from './computer'

vi.mock('../../lib/api', async importOriginal => ({
  ...(await importOriginal()),
  computerConfigure: vi.fn(),
  computerStatus: vi.fn(),
  computerStep: vi.fn(),
  grantDeviceService: vi.fn().mockResolvedValue({ ok: true }),
  preferDevice: vi.fn().mockResolvedValue({ ok: true }),
  setDeviceSharing: vi.fn().mockResolvedValue({ ok: true }),
  computersForget: vi.fn().mockResolvedValue({ ok: true }),
  computersGrant: vi.fn().mockResolvedValue({ ok: true }),
  computersList: vi.fn(),
  computersRemoveApp: vi.fn().mockResolvedValue({ ok: true }),
  computersSet: vi.fn()
}))

vi.mock('../../components/ui/confirm', () => ({ confirm: vi.fn().mockResolvedValue(true) }))

const status = (change: Partial<ComputerStatus> = {}): ComputerStatus => ({
  activity: null,
  actor: null,
  available: true,
  control: 'bot',
  cursors: [],
  error: null,
  size: 'small',
  sizes: [
    { cpu: 2, memory_gb: 4, name: 'small' },
    { cpu: 4, memory_gb: 8, name: 'medium' }
  ],
  state: 'stopped',
  ...change
})

const cap = (bots: string[], available = true) => ({ available, bots })

const computers = (
  change: Partial<Record<'device' | 'host' | 'vm', Partial<Computer>>> = {}
): Computer[] => [
  {
    apps: {},
    available: true,
    desktop: cap(['owl']),
    id: 'vm',
    kind: 'vm',
    name: "The bots' computer",
    on: true,
    online: true,
    os: 'Linux',
    terminal: cap(['owl']),
    ...change.vm
  },
  {
    apps: { owl: ['Safari'] },
    available: true,
    desktop: { ...cap([]), on: false, ready: false },
    id: 'host',
    kind: 'host',
    name: 'studio',
    on: true,
    online: true,
    os: 'macOS',
    terminal: { ...cap([]), sandboxed: true },
    ...change.host
  },
  {
    apps: {},
    available: false,
    desktop: cap([], false),
    id: 'device:mac',
    kind: 'device',
    name: 'MacBook',
    on: true,
    online: false,
    os: 'macOS',
    terminal: cap(['owl'], false),
    ...change.device
  }
]

const owl = { display_name: 'Owl', name: 'owl' } as Bot

describe('Settings, Devices', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useComputer.setState({ error: null, status: null })
    useComputers.setState({
      answered: null,
      computers: null,
      devices: null,
      services: [],
      error: null,
      listFailed: null,
      notices: [],
      older: false
    })
    useBots.setState({ byName: { owl }, order: ['owl'] })
    vi.mocked(computerStatus).mockResolvedValue(status())
    vi.mocked(computerStep).mockResolvedValue(status({ state: 'starting' }))
    vi.mocked(computersList).mockResolvedValue({ computers: computers() })
    vi.mocked(computersSet).mockResolvedValue({ computers: computers() })
  })

  it('keeps a phone in the directory without granting a terminal, and protects this connection', async () => {
    const base = {
      created_at: 1,
      last_seen_at: null,
      platform: 'ios',
      current: true,
      name: 'My phone',
      id: 'ios'
    }

    vi.mocked(computersList).mockResolvedValue({
      computers: computers(),
      devices: [
        {
          ...base,
          connections: [
            { route: 'LAN', latency_ms: 6 },
            { route: 'Hex Connect', latency_ms: null }
          ]
        },
        { ...base, id: 'other', current: false, name: 'Other phone' }
      ],
      services: [
        {
          service: 'location',
          preferred: false,
          computer: 'device:ios',
          name: 'Location',
          bots: [],
          available: true,
          all_devices: []
        }
      ]
    })
    render(<ComputerSettings />)
    fireEvent.click(await screen.findByRole('button', { name: 'Map' }))
    expect(screen.getByText('LAN · 6 ms')).toBeInTheDocument()
    expect(screen.getByText('Hex Connect')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'List' }))
    fireEvent.change(screen.getByLabelText('Find a device'), { target: { value: 'location' } })
    expect(screen.queryByRole('button', { name: 'Other phone' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'My phone' }))
    expect(screen.queryByRole('switch', { name: /works on/ })).toBeNull()
    const prefer = screen.getByRole('switch', { name: 'Prefer My phone for Location' })
    fireEvent.click(prefer)
    await waitFor(() => expect(preferDevice).toHaveBeenCalledWith('device:ios', 'location', true))
    expect(grantDeviceService).not.toHaveBeenCalled()
    await waitFor(() => expect(prefer).toBeEnabled())
    fireEvent.click(screen.getByRole('switch', { name: 'Owl can use Location on My phone' }))
    await waitFor(() =>
      expect(grantDeviceService).toHaveBeenCalledWith('device:ios', 'location', 'owl', true)
    )
    fireEvent.click(screen.getByRole('button', { name: 'Connection' }))
    expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull()
  })

  it('keeps older offline sign-ins searchable and revocable without hiding live or configured clients', async () => {
    const client = {
      current: false,
      name: 'Hexbot on iPhone',
      platform: 'connect',
      created_at: 1,
      last_seen_at: 2
    }

    vi.mocked(computersList).mockResolvedValue({
      computers: computers(),
      devices: [
        { ...client, id: 'older' },
        { ...client, id: 'other', current: true },
        { ...client, id: 'live', connections: [{ route: 'LAN', latency_ms: 5 }] },
        { ...client, id: 'paused', access: { paused: true, blocked: [], full: [] } },
        { ...client, id: 'web', name: 'Chrome on macOS', installation_id: null },
        { ...client, id: 'safari', name: 'Safari on iPad', installation_id: null },
        {
          ...client,
          id: 'named',
          name: 'Study Mac',
          platform: 'browser',
          installation_id: 'mac-old'
        },
        { ...client, id: 'mac-old', name: 'Old name', installation_id: 'mac-old', last_seen_at: 1 },
        { ...client, id: 'linux', name: 'Hexbot on linux' }
      ]
    })
    render(<ComputerSettings />)
    const other = await screen.findByRole('button', { name: 'Other sign-ins (4)' })
    expect(screen.getAllByRole('button', { name: client.name })).toHaveLength(3)
    expect(screen.getByText('Hexbot on Linux')).toBeVisible()
    expect(screen.getByText('Study Mac')).toBeVisible()
    expect(screen.queryByText('Old name')).toBeNull()
    expect(screen.queryByText('Chrome on macOS')).toBeNull()
    expect(screen.queryByText('Safari on iPad')).toBeNull()
    fireEvent.click(other)
    fireEvent.click(screen.getByRole('button', { name: /Chrome on macOS.*Last seen/ }))
    expect(screen.getByRole('button', { name: 'Revoke' })).toBeEnabled()
    fireEvent.change(screen.getByLabelText('Find a device'), { target: { value: 'iPhone' } })
    expect(screen.getAllByRole('button', { name: client.name })).toHaveLength(4)
  })

  it('restores sharing on the selected device and shows which bots inherit access', async () => {
    vi.mocked(computersList).mockResolvedValue({
      computers: computers({
        host: { access: { blocked: [], full: ['owl'], paused: true } }
      }),
      devices: []
    })
    render(<ComputerSettings />)
    fireEvent.click(await screen.findByRole('button', { name: 'studio' }))
    const toggle = screen.getByRole('switch', { name: 'Allow bots to use studio' })
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(toggle)
    await waitFor(() => expect(setDeviceSharing).toHaveBeenCalledWith('host', true))
    fireEvent.click(screen.getByRole('button', { name: 'Bot access' }))
    expect(screen.getByText('All current and future services')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Find a bot'), { target: { value: 'fox' } })
    expect(screen.getByText('No bots found')).toBeInTheDocument()
  })

  it('allows a saved grant to be revoked while its source is offline', async () => {
    vi.mocked(computersList).mockResolvedValue({
      computers: computers(),
      devices: [
        {
          created_at: 1,
          last_seen_at: null,
          current: false,
          id: 'mac',
          name: 'MacBook',
          platform: 'desktop'
        }
      ],
      services: [
        {
          service: 'apple_notes',
          computer: 'device:mac',
          name: 'Apple Notes',
          bots: ['owl'],
          available: false,
          all_devices: []
        }
      ]
    })
    render(<ComputerSettings />)
    fireEvent.click(await screen.findByRole('button', { name: 'MacBook' }))
    const grant = screen.getByRole('switch', { name: 'Owl can use Apple Notes on MacBook' })
    expect(grant).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(grant)
    await waitFor(() =>
      expect(grantDeviceService).toHaveBeenCalledWith('device:mac', 'apple_notes', 'owl', false)
    )
    fireEvent.click(screen.getByRole('button', { name: 'Connection' }))
    expect(screen.getByRole('button', { name: 'Revoke' })).toBeInTheDocument()
  })

  it('lists every computer with its bots, and keeps the bots computer controls', async () => {
    render(<ComputerSettings />)
    expect(await screen.findByText('MacBook')).toBeInTheDocument()
    expect(screen.getByText('studio')).toBeInTheDocument()
    expect(screen.getByText('Offline')).toBeInTheDocument()
    expect(await screen.findByTestId('computer-state')).toHaveTextContent('Off')
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }))
    await waitFor(() => expect(computerStep).toHaveBeenCalledWith('start'))
    expect(screen.getByRole('switch', { name: "Owl works on The bots' computer" })).toHaveAttribute(
      'aria-checked',
      'true'
    )
  })

  it('gives and takes a computer from a bot', async () => {
    render(<ComputerSettings />)
    fireEvent.click(await screen.findByRole('switch', { name: 'Owl works on studio' }))
    await waitFor(() =>
      expect(computersGrant).toHaveBeenCalledWith('host', 'terminal', 'owl', true)
    )
    // One switch per bot: the computer as one of its environments. Its
    // screen comes with the Computer Use plugin, never a switch here.
    expect(screen.queryByRole('switch', { name: /Desktop on/ })).toBeNull()
    fireEvent.click(screen.getByRole('switch', { name: "Owl works on The bots' computer" }))
    await waitFor(() => expect(computersGrant).toHaveBeenCalledWith('vm', 'terminal', 'owl', false))
  })

  it('shares this desktop, takes back an always allowed app, and forgets a computer', async () => {
    render(<ComputerSettings />)
    fireEvent.click(
      await screen.findByRole('switch', { name: "Let Computer Use reach studio's screen" })
    )
    await waitFor(() => expect(computersSet).toHaveBeenCalledWith('host', { desktop: true }))
    fireEvent.click(screen.getByRole('button', { name: 'Stop always allowing Safari' }))
    await waitFor(() => expect(computersRemoveApp).toHaveBeenCalledWith('host', 'owl', 'Safari'))
    fireEvent.click(screen.getByRole('button', { name: 'Forget…' }))
    await waitFor(() => expect(computersForget).toHaveBeenCalledWith('device:mac'))
  })

  it('names the computer above each of the user computers bot grid and its allowed apps', async () => {
    vi.mocked(computersList).mockResolvedValue({
      computers: computers({ device: { apps: { owl: ['Notes'] } } })
    })
    render(<ComputerSettings />)
    expect(await screen.findByText('Bots on MacBook')).toBeInTheDocument()
    expect(screen.getByText('Always allowed apps on MacBook')).toBeInTheDocument()
  })

  it('keeps the desktop switch while sharing is on and Cua is not ready, so it can be turned off', async () => {
    const allow = vi.fn(async () => ({
      desktop: false,
      desktopNote: 'Cua is not running.',
      desktopReady: false,
      name: 'mac',
      os: 'macOS',
      terminal: false
    }))

    ;(window as unknown as { hexbot: unknown }).hexbot = {
      computer: {
        allow,
        state: async () => ({
          desktop: true,
          desktopNote: 'Cua is not running.',
          desktopReady: false,
          name: 'mac',
          os: 'macOS',
          terminal: false
        })
      }
    }
    useConnection.setState({
      target: { deviceToken: 't', host: 'studio', kind: 'remote', port: 9119, tls: false }
    })

    try {
      render(<ComputerSettings />)

      const desktop = await screen.findByRole('switch', {
        name: "Let Computer Use reach this computer's screen"
      })

      expect(desktop).toHaveAttribute('aria-checked', 'true')
      fireEvent.click(desktop)
      await waitFor(() => expect(allow).toHaveBeenCalledWith({ desktop: false }))
    } finally {
      delete (window as unknown as { hexbot?: unknown }).hexbot
      useConnection.setState({ target: null })
    }
  })

  it('grants a paired screen independently and keeps offline grants revocable', async () => {
    vi.mocked(computersList)
      .mockResolvedValueOnce({
        computers: computers({
          device: {
            desktop: { ...cap([]), assigned: [] },
            terminal: cap([], false),
            online: true
          }
        })
      })
      .mockResolvedValue({
        computers: computers({
          device: {
            desktop: { ...cap([], false), assigned: ['owl'] },
            terminal: cap([], false)
          }
        })
      })
    render(<ComputerSettings />)
    const name = 'Owl can use the screen on MacBook'
    fireEvent.click(await screen.findByRole('switch', { name }))
    await waitFor(() =>
      expect(computersGrant).toHaveBeenCalledWith('device:mac', 'screen', 'owl', true)
    )
    await waitFor(() => expect(screen.getByRole('switch', { name })).toBeChecked())
    fireEvent.click(screen.getByRole('switch', { name }))
    await waitFor(() =>
      expect(computersGrant).toHaveBeenLastCalledWith('device:mac', 'screen', 'owl', false)
    )
  })

  it('asks before also turning on Computer Use for a screen', async () => {
    vi.mocked(computersList).mockResolvedValue({
      computers: computers({ device: { desktop: { ...cap([]), assigned: [], computer_use: [] } } })
    })
    vi.mocked(confirm).mockResolvedValueOnce(false)
    render(<ComputerSettings />)
    const toggle = await screen.findByRole('switch', { name: 'Owl can use the screen on MacBook' })
    await act(async () => {
      fireEvent.click(toggle)
    })
    expect(confirm).toHaveBeenCalledOnce()
    expect(computersGrant).not.toHaveBeenCalled()
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(computersGrant).toHaveBeenCalledWith('device:mac', 'screen', 'owl', true, true)
    )
  })

  it('refreshes missing Mac permissions when returning from System Settings', async () => {
    const note = 'Allow Hexbot Computer Use in Accessibility on this Mac.'

    const share = {
      desktop: true,
      desktopNote: note,
      desktopReady: false,
      name: 'Mac',
      os: 'macOS',
      terminal: false
    }

    const state = vi.fn().mockResolvedValue(share)

    ;(window as unknown as { hexbot: unknown }).hexbot = { computer: { state } }
    useConnection.setState({
      target: { deviceToken: 't', host: 'studio', kind: 'remote', port: 9119, tls: false }
    })

    try {
      render(<ComputerSettings />)
      expect(await screen.findByText(note)).toBeInTheDocument()
      state.mockResolvedValue({ ...share, desktopNote: null, desktopReady: true })
      fireEvent.focus(window)
      await waitFor(() => expect(screen.queryByText(note)).not.toBeInTheDocument())
      expect(
        screen.getByRole('switch', { name: "Let Computer Use reach this computer's screen" })
      ).toHaveAttribute('aria-checked', 'true')
    } finally {
      delete (window as unknown as { hexbot?: unknown }).hexbot
      useConnection.setState({ target: null })
    }
  })

  it('offers Computer Use without terminal access', async () => {
    const off = {
      desktop: false,
      desktopNote: null,
      desktopReady: true,
      name: 'mac',
      os: 'macOS',
      terminal: false
    }

    const allow = vi.fn(async (change: Partial<typeof off>) => ({ ...off, ...change }))

    ;(window as unknown as { hexbot: unknown }).hexbot = {
      computer: { allow, state: async () => off }
    }
    useConnection.setState({
      target: { deviceToken: 't', host: 'studio', kind: 'remote', port: 9119, tls: false }
    })

    try {
      render(<ComputerSettings />)

      const screenSwitch = await screen.findByRole('switch', {
        name: "Let Computer Use reach this computer's screen"
      })

      expect(screenSwitch).toBeEnabled()
      fireEvent.click(screenSwitch)
      await waitFor(() => expect(allow).toHaveBeenCalledWith({ desktop: true }))
      await waitFor(() => expect(screenSwitch).toHaveAttribute('aria-checked', 'true'))
      expect(screen.getByRole('switch', { name: 'Share terminal' })).toHaveAttribute(
        'aria-checked',
        'false'
      )
    } finally {
      delete (window as unknown as { hexbot?: unknown }).hexbot
      useConnection.setState({ target: null })
    }
  })

  it('turns the bots computer off', async () => {
    render(<ComputerSettings />)
    fireEvent.click(await screen.findByRole('switch', { name: "Use the bots' computer" }))
    await waitFor(() => expect(computersSet).toHaveBeenCalledWith('vm', { on: false }))
  })

  it('says how to set the bots computer up when Cua is missing', async () => {
    vi.mocked(computerStatus).mockResolvedValue(status({ available: false }))
    render(<ComputerSettings />)
    expect(await screen.findByText('uv tool install cua')).toBeInTheDocument()
  })

  it('keeps what to do when a forgotten computer did not confirm, through refreshes', async () => {
    vi.mocked(computersForget).mockResolvedValueOnce({
      note: "MacBook didn't confirm that bots stopped there.",
      ok: true,
      released: false
    })
    render(<ComputerSettings />)
    fireEvent.click(await screen.findByRole('button', { name: 'Forget…' }))
    expect(await screen.findByText(/didn't confirm/)).toBeInTheDocument()
    await useComputers.getState().refresh()
    expect(screen.getByText(/didn't confirm/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))
    await waitFor(() => expect(screen.queryByText(/didn't confirm/)).not.toBeInTheDocument())
  })

  it("shows no switch from before a reconnect until this connection's list answers", async () => {
    render(<ComputerSettings />)
    expect(await screen.findByRole('switch', { name: 'Owl works on studio' })).toBeInTheDocument()

    // Back after a while away: the grants may have changed meanwhile.
    let answer: (value: { computers: Computer[] }) => void = () => {}

    vi.mocked(computersList).mockReturnValue(
      new Promise(resolve => {
        answer = resolve
      })
    )
    act(() => useConnection.setState(state => ({ connects: state.connects + 1 })))
    await waitFor(() =>
      expect(screen.queryByRole('switch', { name: 'Owl works on studio' })).toBeNull()
    )
    expect(screen.getByLabelText('Loading computers')).toBeInTheDocument()

    await act(async () => answer({ computers: computers() }))
    expect(await screen.findByRole('switch', { name: 'Owl works on studio' })).toBeInTheDocument()
  })

  it("says why when a reconnect's list fails, and reads it again on Try again", async () => {
    render(<ComputerSettings />)
    expect(await screen.findByRole('switch', { name: 'Owl works on studio' })).toBeInTheDocument()

    vi.mocked(computersList).mockRejectedValueOnce(new Error('The daemon is busy'))
    act(() => useConnection.setState(state => ({ connects: state.connects + 1 })))
    expect(await screen.findByRole('alert')).toHaveTextContent('The daemon is busy')
    expect(screen.queryByRole('switch', { name: 'Owl works on studio' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('switch', { name: 'Owl works on studio' })).toBeInTheDocument()
  })

  it("keeps the bots' computer controls on a daemon from before computers", async () => {
    vi.mocked(computersList).mockRejectedValue(
      new JsonRpcGatewayError('unknown method: hexbot.computers.list', { code: -32601 })
    )
    render(<ComputerSettings />)
    expect(await screen.findByTestId('computer-state')).toHaveTextContent('Off')
    expect(screen.getByText(/needs a newer Hexbot on the daemon's computer/)).toBeInTheDocument()
    expect(screen.queryByLabelText('Loading computers')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it("keeps each computer's unread notice through other Forgets, each until its own OK", async () => {
    const macbook = "MacBook didn't confirm that bots stopped there."
    const studio = "studio didn't confirm that bots stopped there."

    vi.mocked(computersForget)
      .mockResolvedValueOnce({ note: macbook, ok: true, released: false })
      .mockResolvedValueOnce({ ok: true, released: true })
      .mockResolvedValueOnce({ note: studio, ok: true, released: false })
    render(<ComputerSettings />)
    await screen.findByText('MacBook')
    await act(() => useComputers.getState().forget('device:mac'))
    // Another computer forgotten cleanly leaves the unread one.
    await act(() => useComputers.getState().forget('device:old'))
    expect(screen.getByText(macbook)).toBeInTheDocument()
    await act(() => useComputers.getState().forget('device:studio'))
    expect(screen.getByText(macbook)).toBeInTheDocument()
    expect(screen.getByText(studio)).toBeInTheDocument()

    fireEvent.click(screen.getAllByRole('button', { name: 'OK' })[0]!)
    await waitFor(() => expect(screen.queryByText(macbook)).toBeNull())
    expect(screen.getByText(studio)).toBeInTheDocument()
  })

  it("shares this Mac's apps from any app, and says what a paired Mac shares", async () => {
    vi.mocked(computersList).mockResolvedValue({
      computers: computers({
        device: { mac_apps: { available: true, here: false, on: ['mail', 'notes'] } },
        host: { mac_apps: { available: true, here: true, on: ['calendar'] } }
      })
    })
    render(<ComputerSettings />)
    expect(await screen.findByText('Mac apps on studio')).toBeInTheDocument()
    expect(
      screen.getByRole('switch', { name: 'Share Calendar on studio with bots' })
    ).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('switch', { name: 'Share Mail on studio with bots' }))
    await waitFor(() =>
      expect(computersSet).toHaveBeenCalledWith('host', { mac_apps: ['calendar', 'mail'] })
    )
    fireEvent.click(screen.getByRole('switch', { name: 'Share Calendar on studio with bots' }))
    await waitFor(() => expect(computersSet).toHaveBeenLastCalledWith('host', { mac_apps: [] }))
    // A paired Mac's apps are set only on that Mac.
    expect(
      screen.getByText('Shares Notes and Mail with bots. Change it in Hexbot on that Mac.')
    ).toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: /on MacBook with bots/ })).toBeNull()
  })

  it('shows no Mac apps for a daemon off a Mac', async () => {
    render(<ComputerSettings />)
    expect(await screen.findByText('studio')).toBeInTheDocument()
    expect(screen.queryByText(/Mac apps on/)).toBeNull()
  })
})
