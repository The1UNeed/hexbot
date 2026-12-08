import type * as Router from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type * as Api from '../../lib/api'
import { withSpoken } from '../../lib/voice'
import { useVoicePlugin } from '../../stores/voice'

import { ComposerShell } from './composer'
import { useVoice } from './voice'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  status: vi.fn(),
  transcribe: vi.fn()
}))

vi.mock('@tanstack/react-router', async original => ({
  ...(await original<typeof Router>()),
  useNavigate: () => mocks.navigate
}))

vi.mock('../../lib/api', async original => ({
  ...(await original<typeof Api>()),
  voiceStatus: mocks.status,
  voiceTranscribe: mocks.transcribe
}))

const READY = {
  download: null,
  local: true,
  max_seconds: 300,
  models: [{ id: 'parakeet', installed: true, label: 'Parakeet v3', size: 1 }],
  installed: true,
  provider: 'parakeet',
  ready: true,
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

const track = { stop: vi.fn() }
const stream = { getTracks: () => [track] }
const getUserMedia = vi.fn()

class FakeRecorder {
  static last: FakeRecorder
  mimeType = 'audio/webm'
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  state = 'inactive'
  constructor(readonly stream: unknown) {
    FakeRecorder.last = this
  }
  start() {
    this.state = 'recording'
  }
  stop() {
    this.state = 'inactive'
    this.ondataavailable?.({ data: new Blob(['sound']) })
    this.onstop?.()
  }
}

class FakeContext {
  decodeAudioData = async () => ({
    getChannelData: () => new Float32Array(16_000).fill(0.2),
    length: 16_000,
    numberOfChannels: 1
  })
}

function Chat({ scope = 'chat-a' }: { scope?: string }) {
  const [text, setText] = useState('Hi.')
  const voice = useVoice(scope, spoken => setText(withSpoken(text, spoken).text))

  return (
    <ComposerShell canSend onSend={() => {}} streaming={false} voice={voice}>
      <textarea aria-label="Message" onChange={event => setText(event.target.value)} value={text} />
    </ComposerShell>
  )
}

/** The microphone shows once the daemon says Voice is installed and on. */
async function show() {
  const view = render(<Chat />)

  await screen.findByRole('button', { name: 'Speak your message' })

  return view
}

const message = () => (screen.getByLabelText('Message') as HTMLTextAreaElement).value
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

async function record() {
  press('Speak your message')
  await screen.findByRole('button', { name: 'Done' })
}

beforeEach(async () => {
  vi.clearAllMocks()
  mocks.status.mockResolvedValue(READY)
  await useVoicePlugin.getState().refresh()
  mocks.transcribe.mockResolvedValue({ text: 'Hello there.' })
  getUserMedia.mockResolvedValue(stream)
  vi.stubGlobal('MediaRecorder', FakeRecorder)
  // jsdom draws nothing.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.stubGlobal('OfflineAudioContext', FakeContext)
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'mediaDevices')
})

it('sits just before Send and adds what was said without sending it', async () => {
  await show()

  const names = screen.getAllByRole('button').map(node => node.getAttribute('aria-label'))

  expect(names.slice(-2)).toEqual(['Speak your message', 'Send'])

  await record()
  expect(screen.getByRole('timer')).toHaveTextContent('0:00')
  press('Done')
  await waitFor(() => expect(message()).toBe('Hi. Hello there.'))

  expect(track.stop).toHaveBeenCalled()
  // A WAV, whatever the browser recorded.
  expect(atob(mocks.transcribe.mock.calls[0]![0] as string).slice(0, 4)).toBe('RIFF')
  expect(await screen.findByRole('button', { name: 'Speak your message' })).toBeEnabled()
})

it('turns the microphone off and sends nothing when cancelled', async () => {
  await show()
  await record()
  press('Cancel recording')

  expect(track.stop).toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'Speak your message' })).toBeEnabled()
  await act(async () => {})
  expect(mocks.transcribe).not.toHaveBeenCalled()
  expect(message()).toBe('Hi.')
})

it('takes over the composer, so nothing can be sent by mistake, and keeps the draft', async () => {
  await show()
  await record()

  expect(screen.queryByRole('button', { name: 'Send' })).toBeNull()
  expect(screen.getAllByRole('button').map(node => node.getAttribute('aria-label'))).toEqual([
    'Cancel recording',
    'Done'
  ])
  expect(screen.getByRole('button', { name: 'Done' })).toHaveFocus()
  expect(message()).toBe('Hi.')

  fireEvent.keyDown(screen.getByRole('button', { name: 'Done' }), { key: 'Escape' })
  expect(track.stop).toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  expect(message()).toBe('Hi.')
  expect(mocks.transcribe).not.toHaveBeenCalled()
})

it('says in words whether it hears anything when motion is reduced', async () => {
  let loud = 0

  vi.stubGlobal('matchMedia', (query: string) => ({
    addEventListener: () => {},
    matches: query.includes('reduced-motion'),
    removeEventListener: () => {}
  }))
  vi.stubGlobal(
    'AudioContext',
    class {
      close = async () => {}
      createAnalyser = () => ({
        fftSize: 0,
        getFloatTimeDomainData: (samples: Float32Array) => samples.fill(loud)
      })
      createMediaStreamSource = () => ({ connect: () => {} })
      resume = async () => {}
    }
  )
  await show()
  await record()
  expect(screen.getByText('Listening')).toBeVisible()
  expect(document.querySelector('canvas')).toBeNull()
  loud = 0.2
  expect(await screen.findByText('Hearing you')).toBeVisible()
})

it('stops at the longest recording by its sound, not a timer, and keeps all of it', async () => {
  const clock = vi.spyOn(Date, 'now')
  const began = 1_000_000

  clock.mockReturnValue(began)
  await show()
  await record()
  clock.mockReturnValue(began + 299_000)
  act(() => FakeRecorder.last.ondataavailable!({ data: new Blob(['sound']) }))
  expect(FakeRecorder.last.state).toBe('recording')
  clock.mockReturnValue(began + 300_000)
  act(() => FakeRecorder.last.ondataavailable!({ data: new Blob(['sound']) }))
  expect(FakeRecorder.last.state).toBe('inactive')
  await waitFor(() => expect(message()).toBe('Hi. Hello there.'))
  expect(mocks.transcribe).toHaveBeenCalledTimes(1)
  clock.mockRestore()
})

it('stops at the longest recording when its sound comes late, too', async () => {
  const clock = vi.spyOn(Date, 'now')

  clock.mockReturnValue(1_000_000)
  await show()
  await record()
  clock.mockReturnValue(1_300_000)
  // No sound arrives: the once-a-second timer ends it.
  await waitFor(() => expect(FakeRecorder.last.state).toBe('inactive'), { timeout: 3000 })
  clock.mockRestore()
  await waitFor(() => expect(message()).toBe('Hi. Hello there.'))
})

it('never puts words in another chat', async () => {
  let answer: (value: { text: string }) => void = () => {}

  mocks.transcribe.mockReturnValue(new Promise(resolve => (answer = resolve)))

  const view = await show()

  await record()
  press('Done')
  await screen.findByRole('button', { name: 'Cancel transcribing' })
  await waitFor(() => expect(mocks.transcribe).toHaveBeenCalled())
  view.rerender(<Chat scope="chat-b" />)
  await act(async () => answer({ text: 'For the first chat.' }))

  expect(message()).toBe('Hi.')
  expect(screen.getByRole('button', { name: 'Speak your message' })).toBeEnabled()
})

it('turns the microphone off when leaving while the browser asks', async () => {
  let allow: (value: unknown) => void = () => {}

  getUserMedia.mockReturnValue(new Promise(resolve => (allow = resolve)))

  const view = await show()

  press('Speak your message')
  await waitFor(() => expect(getUserMedia).toHaveBeenCalled())
  view.unmount()
  await act(async () => allow(stream))

  expect(track.stop).toHaveBeenCalled()
})

it('shows no microphone while Voice is not installed or turned off', async () => {
  render(<Chat />)
  await screen.findByRole('button', { name: 'Speak your message' })

  for (const status of [
    { ...READY, provider: null, ready: false },
    { ...READY, installed: false }
  ]) {
    mocks.status.mockResolvedValue(status)
    await act(() => useVoicePlugin.getState().refresh())
    expect(screen.queryByRole('button', { name: 'Speak your message' })).toBeNull()
  }

  // Turned on again, it comes back.
  mocks.status.mockResolvedValue(READY)
  await act(() => useVoicePlugin.getState().refresh())
  expect(screen.getByRole('button', { name: 'Speak your message' })).toBeInTheDocument()
})

it('opens the set-up when Voice was turned off since the microphone showed', async () => {
  await show()
  mocks.status.mockResolvedValue({ ...READY, provider: null, ready: false })
  press('Speak your message')

  await waitFor(() =>
    expect(mocks.navigate).toHaveBeenCalledWith({
      params: { tab: 'voice' },
      to: '/settings/$tab'
    })
  )
  expect(getUserMedia).not.toHaveBeenCalled()
})

it('says what went wrong and can be dismissed', async () => {
  const view = await show()

  getUserMedia.mockRejectedValueOnce(new DOMException('', 'NotAllowedError'))
  press('Speak your message')
  expect(await screen.findByRole('alert')).toHaveTextContent('may not use the microphone')
  press('Dismiss')
  expect(screen.queryByRole('alert')).toBeNull()

  // A daemon from before Voice.
  mocks.status.mockRejectedValueOnce(new Error('unknown method: hexbot.voice.status'))
  press('Speak your message')
  expect(await screen.findByRole('alert')).toHaveTextContent('newer daemon')

  // A page on plain HTTP has no microphone at all.
  Reflect.deleteProperty(navigator, 'mediaDevices')
  press('Speak your message')
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('over HTTPS'))

  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } })
  mocks.transcribe.mockRejectedValueOnce(new Error('OpenAI refused the key (401).'))
  await record()
  press('Done')
  expect(await screen.findByRole('alert')).toHaveTextContent('OpenAI refused the key')
  expect(message()).toBe('Hi.')
  view.unmount()
})
