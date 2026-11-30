// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { useVoice, VoiceBar, VoiceButton } from '../screens/VoiceButton.native'
import type { VoiceHandlers, VoiceTarget } from '../screens/VoiceButton'

const native = vi.hoisted(() => ({
  /** What the app is, and who hears about it, as React Native's AppState. */
  app: { currentState: 'active', listeners: new Set<(state: string) => void>() },
  audioMode: vi.fn(),
  dismiss: vi.fn(),
  onBuffer: null as ((buffer: unknown) => void) | null,
  permission: vi.fn(),
  reduce: false,
  stream: { start: vi.fn(), stop: vi.fn() }
}))

vi.mock('expo-audio', () => ({
  requestRecordingPermissionsAsync: native.permission,
  setAudioModeAsync: native.audioMode,
  useAudioStream: (options: { onBuffer: (buffer: unknown) => void }) => {
    native.onBuffer = options.onBuffer
    return { isStreaming: false, stream: native.stream }
  }
}))
vi.mock('react-native', async () => {
  const { createElement } = await import('react')
  return {
    AccessibilityInfo: {
      addEventListener: () => ({ remove: () => {} }),
      isReduceMotionEnabled: async () => native.reduce
    },
    ActivityIndicator: () => null,
    Keyboard: { dismiss: native.dismiss },
    AppState: {
      addEventListener: (_: string, listener: (state: string) => void) => {
        native.app.listeners.add(listener)
        return { remove: () => native.app.listeners.delete(listener) }
      },
      get currentState() {
        return native.app.currentState
      }
    },
    Pressable: (p: { accessibilityLabel: string; children?: ReactNode; onPress: () => void }) =>
      createElement('button', { 'aria-label': p.accessibilityLabel, onClick: p.onPress }, p.children),
    StyleSheet: { create: (styles: unknown) => styles },
    View: ({ children }: { children?: ReactNode }) => createElement('div', null, children)
  }
})
vi.mock('../ui', async () => {
  const { createElement } = await import('react')
  return {
    IconButton: (p: { accessibilityLabel: string; onPress: () => void }) =>
      createElement('button', { 'aria-label': p.accessibilityLabel, onClick: p.onPress }),
    Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
    useTheme: () => ({})
  }
})

const READY = {
  download: null,
  local: true,
  max_seconds: 300,
  models: [],
  provider: 'parakeet',
  ready: true,
  supported: true
}
const replies: Record<string, (params?: Record<string, unknown>) => Promise<unknown>> = {}
const rpc = vi.fn((method: string, params?: Record<string, unknown>, _timeout?: number) =>
  replies[method]!(params)
)
const props = {
  onError: vi.fn(),
  onSetUp: vi.fn(),
  onText: vi.fn(),
  rpc: rpc as unknown as VoiceTarget['rpc'],
  scope: 'daemon:chat-a'
}
function Composer(all: VoiceHandlers & VoiceTarget) {
  const voice = useVoice(all, all)!
  return createElement(voice.phase === 'idle' ? VoiceButton : VoiceBar, { voice })
}
const ui = (extra: Partial<VoiceTarget> = {}) => createElement(Composer, { ...props, ...extra })
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const transcribed = () => rpc.mock.calls.filter(([method]) => method === 'hexbot.voice.transcribe')

const become = (state: string) => {
  native.app.currentState = state
  for (const listener of [...native.app.listeners]) listener(state)
}

async function record() {
  press('Speak your message')
  await screen.findByRole('button', { name: 'Done' })
  native.onBuffer!({ channels: 1, data: new Float32Array(16_000).fill(0.2).buffer, sampleRate: 16_000 })
}

beforeEach(() => {
  vi.clearAllMocks()
  native.reduce = false
  native.app.currentState = 'active'
  native.app.listeners.clear()
  native.audioMode.mockResolvedValue(undefined)
  native.permission.mockResolvedValue({ granted: true })
  native.stream.start.mockResolvedValue(undefined)
  replies['hexbot.voice.status'] = async () => READY
  replies['hexbot.voice.transcribe'] = async () => ({ text: 'Hello there.' })
})
afterEach(cleanup)

it('sends what it heard, waits long enough, and turns the microphone off', async () => {
  render(ui())
  await record()
  press('Done')
  await waitFor(() => expect(props.onText).toHaveBeenCalledWith('Hello there.'))
  const [, params, timeout] = transcribed()[0]!
  expect(atob(params!.audio as string)).toHaveLength(44 + 32_000)
  // Far past the app's usual 30 seconds.
  expect(timeout).toBeGreaterThan(10 * 60_000)
  expect(native.stream.stop).toHaveBeenCalled()
  expect(native.audioMode).toHaveBeenLastCalledWith({ allowsRecording: false, playsInSilentMode: true })
})

it('turns the microphone off and sends nothing once the app is in the background', async () => {
  render(ui())
  await record()
  // The system's own question only makes the app inactive.
  act(() => become('inactive'))
  expect(native.stream.stop).not.toHaveBeenCalled()
  act(() => become('background'))
  expect(native.stream.stop).toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'Speak your message' })).toBeTruthy()
  expect(transcribed()).toHaveLength(0)
})

it('never puts words in another chat', async () => {
  let answer: (value: unknown) => void = () => {}
  replies['hexbot.voice.transcribe'] = () => new Promise(resolve => (answer = resolve))
  const view = render(ui())
  await record()
  press('Done')
  await waitFor(() => expect(transcribed()).toHaveLength(1))
  view.rerender(ui({ scope: 'daemon:chat-b' }))
  await act(async () => answer({ text: 'For the first chat.' }))
  expect(props.onText).not.toHaveBeenCalled()
})

it('leaves the microphone off when cancelled while it starts', async () => {
  let started: () => void = () => {}
  native.stream.start.mockReturnValue(new Promise<void>(resolve => (started = resolve)))
  render(ui())
  press('Speak your message')
  await waitFor(() => expect(native.stream.start).toHaveBeenCalled())
  press('Cancel recording')
  native.stream.stop.mockClear()
  // It comes on after the first stop, so it is turned off again.
  await act(async () => started())
  expect(native.stream.stop).toHaveBeenCalledOnce()
  expect(native.audioMode).toHaveBeenLastCalledWith({ allowsRecording: false, playsInSilentMode: true })
  expect(screen.getByRole('button', { name: 'Speak your message' })).toBeTruthy()
})

it('says why it cannot record, and opens the set-up before asking for the microphone', async () => {
  render(ui())
  replies['hexbot.voice.status'] = async () => ({ ...READY, provider: null, ready: false })
  press('Speak your message')
  await waitFor(() => expect(props.onSetUp).toHaveBeenCalled())
  expect(native.permission).not.toHaveBeenCalled()

  replies['hexbot.voice.status'] = async () => READY
  native.permission.mockResolvedValue({ granted: false })
  press('Speak your message')
  await waitFor(() =>
    expect(props.onError).toHaveBeenLastCalledWith(expect.stringContaining('may not use the microphone'))
  )
  expect(native.stream.start).not.toHaveBeenCalled()

  replies['hexbot.voice.status'] = async () => {
    throw new Error('unknown method: hexbot.voice.status')
  }
  press('Speak your message')
  await waitFor(() =>
    expect(props.onError).toHaveBeenLastCalledWith(expect.stringContaining('older than this app'))
  )
})

it('puts the keyboard away, and says in words that it hears you when motion is reduced', async () => {
  native.reduce = true
  render(ui())
  press('Speak your message')
  await screen.findByRole('button', { name: 'Done' })
  expect(native.dismiss).toHaveBeenCalled()
  expect(await screen.findByText('Listening')).toBeTruthy()
  native.onBuffer!({ channels: 1, data: new Float32Array(1024).fill(0.2).buffer, sampleRate: 16_000 })
  expect(await screen.findByText('Hearing you')).toBeTruthy()
})

it('stops at the longest recording by its sound, and keeps all of it', async () => {
  replies['hexbot.voice.status'] = async () => ({ ...READY, max_seconds: 2 })
  render(ui())
  // One second, then one and a half: past the end, and none of it is cut.
  await record()
  expect(transcribed()).toHaveLength(0)
  native.onBuffer!({ channels: 1, data: new Float32Array(24_000).fill(0.2).buffer, sampleRate: 16_000 })
  await waitFor(() => expect(props.onText).toHaveBeenCalledWith('Hello there.'))
  expect(native.stream.stop).toHaveBeenCalled()
  expect(atob(transcribed()[0]![1]!.audio as string)).toHaveLength(44 + 80_000)
})

it("records after Android's permission question, which puts the app in the background", async () => {
  let allow: (value: unknown) => void = () => {}
  native.permission.mockReturnValue(new Promise(resolve => (allow = resolve)))
  render(ui())
  press('Speak your message')
  await waitFor(() => expect(native.permission).toHaveBeenCalled())
  act(() => become('background'))
  await act(async () => allow({ granted: true }))
  // Never before the app is in front again.
  expect(native.stream.start).not.toHaveBeenCalled()
  await act(async () => become('active'))
  await screen.findByRole('button', { name: 'Done' })
  expect(native.stream.start).toHaveBeenCalledOnce()
  // Leaving after that still turns it off.
  act(() => become('background'))
  expect(native.stream.stop).toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'Speak your message' })).toBeTruthy()
})
