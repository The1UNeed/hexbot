// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { VoiceStatus } from '../../../web/src/lib/voice'
import { VoicePlugin } from '../screens/VoicePlugin'

const asked = vi.hoisted(() => ({ confirm: vi.fn() }))

vi.mock('../ui/confirm', () => ({ confirm: asked.confirm }))
vi.mock('../ui/PluginIcon', () => ({ PluginIcon: () => null }))
vi.mock('../ui', async () => {
  const { createElement } = await import('react')
  type P = Record<string, unknown> & { children?: ReactNode }
  const press = (p: P, ...children: ReactNode[]) =>
    createElement(
      p.onPress ? 'button' : 'div',
      { 'data-testid': p.testID, disabled: p.disabled, onClick: p.onPress },
      ...children
    )
  return {
    Button: (p: P) => press(p, p.label as string),
    Group: ({ children }: P) => createElement('div', null, children),
    Row: (p: P) => press(p, p.title as string, ' ', p.subtitle as string, p.trailing as ReactNode)
  }
})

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

let status = NOT_INSTALLED
let answer: (method: string) => Promise<unknown>
const rpc = vi.fn((method: string) =>
  method === 'hexbot.voice.status' ? Promise.resolve(status) : answer(method)
)
const shown = vi.fn()
const opened = vi.fn()
// The daemon selected now; a question checks it is still the one it opened on.
let selected = 'a'
const sameSession = () => {
  const at = selected
  return () => selected === at
}
const ui = () =>
  createElement(VoicePlugin, {
    changes: 0,
    connected: true,
    onOpen: opened,
    onShown: shown,
    rpc: rpc as never,
    sameSession
  })

beforeEach(() => {
  vi.clearAllMocks()
  selected = 'a'
})
afterEach(cleanup)

it('installs Voice with no bots to choose, and the app shows the microphone at once', async () => {
  status = NOT_INSTALLED
  render(ui())
  answer = async () => INSTALLED
  fireEvent.click(await screen.findByTestId('plugin-voice-install'))
  await screen.findByTestId('plugin-voice-uninstall')
  expect(shown).toHaveBeenCalledWith(INSTALLED)
  fireEvent.click(screen.getByTestId('plugin-voice'))
  expect(opened).toHaveBeenCalled()
})

it('uninstalls only once the user agrees', async () => {
  status = INSTALLED
  render(ui())
  fireEvent.click(await screen.findByTestId('plugin-voice-uninstall'))
  expect(rpc).not.toHaveBeenCalledWith('hexbot.voice.uninstall')
  answer = async () => NOT_INSTALLED
  await act(async () => asked.confirm.mock.calls[0]![2]())
  await waitFor(() => expect(screen.getByTestId('plugin-voice-install')).toBeTruthy())
  expect(shown).toHaveBeenCalledWith(NOT_INSTALLED)
})

it('never uninstalls from a daemon switched to while the question was open', async () => {
  status = INSTALLED
  render(ui())
  fireEvent.click(await screen.findByTestId('plugin-voice-uninstall'))
  // A notification from another saved daemon opens it under the alert.
  selected = 'b'
  answer = async () => NOT_INSTALLED
  await act(async () => asked.confirm.mock.calls[0]![2]())
  expect(rpc.mock.calls.map(([method]) => method)).not.toContain('hexbot.voice.uninstall')
  expect(screen.getByTestId('plugin-voice-uninstall').textContent).toContain(
    'now connected to another daemon'
  )
})

it('shows nothing for a daemon from before Voice', async () => {
  rpc.mockRejectedValueOnce(new Error('unknown method: hexbot.voice.status'))
  render(ui())
  await waitFor(() => expect(rpc).toHaveBeenCalled())
  expect(screen.queryByTestId('plugin-voice')).toBeNull()
})
