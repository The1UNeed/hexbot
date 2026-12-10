import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type * as Api from '../../lib/api'
import type { HexbotRpcClient } from '../../lib/rpc'
import { setActiveRpc } from '../../lib/rpc'
import type { VoiceStatus } from '../../lib/voice'
import { useConnection } from '../../stores/connection'
import { useVoicePlugin, useVoiceSettings } from '../../stores/voice'

import { VoicePluginCard } from './voice-plugin'

const mocks = vi.hoisted(() => ({
  add: vi.fn(),
  confirm: vi.fn(),
  navigate: vi.fn(),
  status: vi.fn(),
  uninstall: vi.fn()
}))

vi.mock('../../lib/api', async original => ({
  ...(await original<typeof Api>()),
  voiceAdd: mocks.add,
  voiceStatus: mocks.status,
  voiceUninstall: mocks.uninstall
}))
vi.mock('../../components/ui/confirm', () => ({ confirm: mocks.confirm }))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }))

const NOT_INSTALLED: VoiceStatus = {
  download: null,
  installed: false,
  local: false,
  max_seconds: 300,
  models: [],
  provider: null,
  ready: false,
  server: {
    configured: false,
    fields: [],
    id: 'server',
    keys_url: null,
    label: 'Your server',
    model: null
  },
  services: [],
  supported: true
}

const INSTALLED: VoiceStatus = { ...NOT_INSTALLED, installed: true }

const card = () => within(screen.getByTestId('plugin-voice'))

beforeEach(() => {
  vi.resetAllMocks()
  useVoiceSettings.setState({ error: null, loaded: false, status: null })
  useVoicePlugin.setState({ installed: null, on: null })
})

afterEach(cleanup)

it('installs Voice for the user, with no bots to choose', async () => {
  mocks.status.mockResolvedValue(NOT_INSTALLED)
  render(<VoicePluginCard query="" />)
  await screen.findByTestId('plugin-voice')
  expect(card().getByText(/Speak your messages instead of typing them/)).toBeInTheDocument()

  mocks.add.mockResolvedValue(INSTALLED)
  fireEvent.click(card().getByRole('button', { name: 'Install' }))

  expect(
    await card().findByText('Installed. Choose where your words become text.')
  ).toBeInTheDocument()
  // Settings, Voice follows at once; the microphone waits until Voice is on.
  expect(useVoicePlugin.getState().installed).toBe(true)
  expect(useVoicePlugin.getState().on).toBe(false)

  fireEvent.click(card().getByRole('button', { name: 'Settings' }))
  expect(mocks.navigate).toHaveBeenCalledWith({ params: { tab: 'voice' }, to: '/settings/$tab' })
})

it('uninstalls only once the user agrees', async () => {
  mocks.status.mockResolvedValue(INSTALLED)
  render(<VoicePluginCard query="" />)
  await screen.findByTestId('plugin-voice')

  mocks.confirm.mockResolvedValueOnce(false)
  fireEvent.click(card().getByRole('button', { name: 'Uninstall' }))
  await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))
  expect(mocks.uninstall).not.toHaveBeenCalled()

  mocks.confirm.mockResolvedValueOnce(true)
  mocks.uninstall.mockResolvedValue(NOT_INSTALLED)
  fireEvent.click(card().getByRole('button', { name: 'Uninstall' }))

  expect(await card().findByRole('button', { name: 'Install' })).toBeInTheDocument()
  expect(useVoicePlugin.getState().installed).toBe(false)
})

it("never uninstalls from a daemon switched to while the question was open", async () => {
  setActiveRpc({ name: 'first daemon' } as unknown as HexbotRpcClient)
  mocks.status.mockResolvedValue(INSTALLED)
  render(<VoicePluginCard query="" />)
  await screen.findByTestId('plugin-voice')

  let agree: (yes: boolean) => void = () => {}
  mocks.confirm.mockReturnValueOnce(new Promise<boolean>(resolve => (agree = resolve)))
  fireEvent.click(card().getByRole('button', { name: 'Uninstall' }))
  await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))
  setActiveRpc({ name: 'second daemon' } as unknown as HexbotRpcClient)
  agree(true)

  expect(await card().findByText(/now connected to another daemon, so nothing was done/)).toBeInTheDocument()
  expect(mocks.uninstall).not.toHaveBeenCalled()
  setActiveRpc(null)
})

it('shows up in a search for what it does, and not for anything else', async () => {
  mocks.status.mockResolvedValue(NOT_INSTALLED)
  const view = render(<VoicePluginCard query="dictation" />)
  expect(await screen.findByTestId('plugin-voice')).toBeInTheDocument()

  view.rerender(<VoicePluginCard query="gmail" />)
  expect(screen.queryByTestId('plugin-voice')).toBeNull()
})

it("reads Voice again for another daemon while the last one's read is still out", async () => {
  let answerFirst: (status: VoiceStatus) => void = () => {}
  mocks.status
    .mockReturnValueOnce(new Promise<VoiceStatus>(resolve => (answerFirst = resolve)))
    .mockResolvedValueOnce(INSTALLED)
  const first = useVoicePlugin.getState().refresh()

  useConnection.setState({ epoch: 'another daemon' })
  await useVoicePlugin.getState().refresh()
  expect(mocks.status).toHaveBeenCalledTimes(2)
  expect(useVoicePlugin.getState().installed).toBe(true)

  // The first daemon's late answer changes nothing.
  answerFirst(NOT_INSTALLED)
  await first
  expect(useVoicePlugin.getState().installed).toBe(true)
})

it('reads again once the read out when Voice changed has answered', async () => {
  let answerFirst: (status: VoiceStatus) => void = () => {}
  mocks.status
    .mockReturnValueOnce(new Promise<VoiceStatus>(resolve => (answerFirst = resolve)))
    .mockResolvedValueOnce(INSTALLED)
  const first = useVoicePlugin.getState().refresh()

  // Another device installs Voice while the first read is out.
  void useVoicePlugin.getState().refresh()
  answerFirst(NOT_INSTALLED)
  await first
  await waitFor(() => expect(useVoicePlugin.getState().installed).toBe(true))
  expect(mocks.status).toHaveBeenCalledTimes(2)
})
