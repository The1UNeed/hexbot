// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { VoiceField, VoiceStatus } from '../../../web/src/lib/voice'
import { VoiceSettings } from '../screens/VoiceSettings'

const asked = vi.hoisted(() => ({ confirm: vi.fn(), openURL: vi.fn() }))

vi.mock('react-native', async () => {
  const { createElement } = await import('react')
  return {
    Linking: { openURL: asked.openURL },
    StyleSheet: { create: (styles: unknown) => styles },
    View: ({ children }: { children?: ReactNode }) => createElement('div', null, children)
  }
})
vi.mock('../ui/confirm', () => ({ confirm: asked.confirm }))
vi.mock('../ui', async () => {
  const { createElement } = await import('react')
  type P = Record<string, unknown> & { children?: ReactNode }
  const box = ({ children }: P) => createElement('div', null, children)
  const press = (p: P, extra: Record<string, unknown>, ...children: ReactNode[]) =>
    createElement(
      p.onPress ? 'button' : 'div',
      { 'data-testid': p.testID, disabled: p.disabled, onClick: p.onPress, ...extra },
      ...children
    )
  return {
    Button: (p: P) => press(p, {}, p.label as string),
    ChoiceRow: (p: P) =>
      press(
        p,
        { 'aria-checked': p.selected, role: 'radio' },
        p.title as string,
        p.subtitle as string
      ),
    Field: (p: P) =>
      createElement(
        'label',
        null,
        createElement('input', {
          'data-testid': p.testID,
          onChange: (event: { target: { value: string } }) =>
            (p.onChangeText as (text: string) => void)(event.target.value),
          type: p.secureTextEntry ? 'password' : 'text',
          value: p.value as string
        }),
        p.hint as string
      ),
    Group: box,
    Row: (p: P) =>
      press(
        p,
        { 'aria-expanded': p.expanded },
        p.title as string,
        ' ',
        p.subtitle as string,
        ' ',
        p.meta as string,
        p.trailing as ReactNode
      ),
    Segmented: (p: {
      onChange: (key: string) => void
      options: { key: string; label: string }[]
      testID: string
    }) =>
      createElement(
        'div',
        null,
        p.options.map(option =>
          createElement(
            'button',
            {
              'data-testid': `${p.testID}-${option.key}`,
              key: option.key,
              onClick: () => p.onChange(option.key)
            },
            option.label
          )
        )
      ),
    Text: box
  }
})

const key = (id: string, set = false): VoiceField => ({
  hint: set ? '…1234' : null,
  key: id,
  label: 'API key',
  optional: false,
  secret: true,
  set,
  value: null
})
const service = (id: string, label: string, set = false) => ({
  configured: set,
  fields: [key(`${id}_key`, set)],
  id,
  keys_url: `https://${id}.test/keys`,
  label,
  model: null
})
const OFF: VoiceStatus = {
  download: null,
  local: false,
  max_seconds: 300,
  models: [
    { description: 'Fast.', id: 'parakeet', installed: false, label: 'Parakeet v3', size: 671e6 },
    { description: 'Slower.', id: 'whisper', installed: false, label: 'Whisper', size: 1037e6 }
  ],
  provider: null,
  ready: false,
  server: { ...service('server', 'Your server'), fields: [], keys_url: null },
  services: [service('openai', 'OpenAI'), service('groq', 'Groq', true)],
  supported: true
}
const LOCAL: VoiceStatus = {
  ...OFF,
  local: true,
  models: OFF.models.map(model => ({ ...model, installed: model.id === 'parakeet' })),
  provider: 'parakeet',
  ready: true
}

let status = OFF
let answer: (method: string, params?: Record<string, unknown>) => Promise<unknown>
const rpc = vi.fn((method: string, params?: Record<string, unknown>) =>
  method === 'hexbot.voice.status' ? Promise.resolve(status) : answer(method, params)
)
// The daemon selected now; a question checks it is still the one it opened on.
let selected = 'a'
const sameSession = () => {
  const at = selected
  return () => selected === at
}
const ui = (changes = 0) =>
  createElement(VoiceSettings, { changes, connected: true, rpc: rpc as never, sameSession })
const open = async (next: VoiceStatus) => {
  status = next
  const view = render(ui())
  await screen.findByTestId('voice-in-use')
  return view
}
const text = (id: string) => screen.getByTestId(id).textContent
const changesMade = () => rpc.mock.calls.filter(([method]) => method !== 'hexbot.voice.status')

beforeEach(() => {
  vi.clearAllMocks()
  selected = 'a'
  answer = async () => LOCAL
})
afterEach(cleanup)

it('uses the first model it downloads, and only downloads one while another works', async () => {
  await open(OFF)
  expect(text('voice-in-use')).toContain('Voice is off')
  expect(screen.queryByTestId('voice-turn-off')).toBeNull()
  fireEvent.click(screen.getByTestId('voice-model-action-parakeet'))
  await waitFor(() =>
    expect(text('voice-in-use')).toContain("the daemon's computer and no further")
  )
  fireEvent.click(screen.getByTestId('voice-model-action-whisper'))
  await waitFor(() => expect(changesMade()).toHaveLength(2))
  expect(changesMade().map(([method, params]) => [method, params])).toEqual([
    ['hexbot.voice.setup', { provider: 'parakeet' }],
    ['hexbot.voice.install', { model: 'whisper' }]
  ])
})

it('never puts a button inside a row that is one, and asks before deleting', async () => {
  await open(LOCAL)
  expect(document.querySelector('button button')).toBeNull()
  expect(screen.getByTestId('voice-model-parakeet').getAttribute('aria-checked')).toBe('true')
  fireEvent.click(screen.getByTestId('voice-model-delete-parakeet'))
  expect(changesMade()).toHaveLength(0)
  expect(asked.confirm.mock.calls[0]![1]).toContain('Voice stops working')
  answer = async () => OFF
  await act(async () => asked.confirm.mock.calls[0]![2]())
  expect(changesMade()[0]![0]).toBe('hexbot.voice.remove')
})

it('never deletes or turns off on a daemon switched to while the question was open', async () => {
  await open(LOCAL)
  fireEvent.click(screen.getByTestId('voice-model-delete-parakeet'))
  fireEvent.click(screen.getByTestId('voice-turn-off'))
  selected = 'b'
  await act(async () => asked.confirm.mock.calls[0]![2]())
  await act(async () => asked.confirm.mock.calls[1]![2]())
  expect(changesMade()).toHaveLength(0)
  expect(screen.getAllByText(/now connected to another daemon/).length).toBeGreaterThan(0)
})

it('changes nothing by looking, and keeps what works and what was typed when a key fails', async () => {
  await open(LOCAL)
  fireEvent.click(screen.getByTestId('voice-kind-cloud'))
  fireEvent.click(screen.getByTestId('voice-service-openai'))
  expect(changesMade()).toHaveLength(0)
  expect(screen.queryByText(/In use/)).toBeNull()
  // Its key opens right under it, and the others stay closed.
  const row = screen.getByTestId('voice-service-openai')
  expect(row.getAttribute('aria-expanded')).toBe('true')
  expect(row.parentElement!.querySelector('input')).toBe(
    screen.getByTestId('voice-field-openai_key')
  )
  expect(screen.getByTestId('voice-service-groq').getAttribute('aria-expanded')).toBe('false')
  expect(screen.getByText(/ChatGPT plan doesn't cover Voice/)).toBeTruthy()

  const use = screen.getByTestId('voice-use-openai') as HTMLButtonElement
  expect(use.disabled).toBe(true)
  fireEvent.change(screen.getByTestId('voice-field-openai_key'), { target: { value: 'sk-wrong' } })
  answer = async () => {
    throw new Error('OpenAI refused the key (401).')
  }
  fireEvent.click(use)
  expect(await screen.findByText('OpenAI refused the key (401).')).toBeTruthy()
  expect((screen.getByTestId('voice-field-openai_key') as HTMLInputElement).value).toBe('sk-wrong')
  expect(text('voice-in-use')).toContain('Parakeet v3')

  // Another service never gets what was typed for this one, and a saved key needs no typing.
  fireEvent.click(screen.getByTestId('voice-service-groq'))
  expect((screen.getByTestId('voice-field-groq_key') as HTMLInputElement).value).toBe('')
  expect((screen.getByTestId('voice-use-groq') as HTMLButtonElement).disabled).toBe(false)
})

it('shows changes made on another device', async () => {
  const view = await open(OFF)
  status = LOCAL
  view.rerender(ui(1))
  await waitFor(() => expect(text('voice-in-use')).toContain('Parakeet v3'))
})

const runtime = (id: string, label: string, reason: string | null = null) => ({
  available: !reason,
  description: `${label} runs it.`,
  id,
  installed: id === 'onnx',
  label,
  reason
})
const build = (id: string, installed = false) => ({
  download: installed ? 0 : 500e6,
  installed,
  reason: null,
  runtime: id,
  size: 500e6
})
const RUNTIMES: VoiceStatus = {
  ...LOCAL,
  idle_choices: [5, 15, 30, 60],
  idle_minutes: 30,
  installed: true,
  loaded: null,
  models: [
    { ...LOCAL.models[0]!, builds: [build('onnx', true), build('mlx')] },
    { ...LOCAL.models[1]!, builds: [build('onnx'), build('neural_engine')] }
  ],
  recommended: 'neural_engine',
  runtime: 'onnx',
  runtimes: [
    runtime('onnx', 'ONNX Runtime'),
    runtime('neural_engine', 'Neural Engine'),
    runtime('mlx', 'MLX'),
    runtime('vllm', 'vLLM', 'Needs an NVIDIA graphics card.')
  ],
  unload: 'after_use'
}

it('offers the runtimes this computer has, and each shows only the models built for it', async () => {
  await open(RUNTIMES)
  expect(screen.getByTestId('voice-runtime-onnx').getAttribute('aria-checked')).toBe('true')
  expect(text('voice-runtime-neural_engine')).toContain('Neural Engine (suggested)')
  expect(screen.queryByTestId('voice-runtime-vllm')).toBeNull()
  expect(screen.getByText('vLLM: Needs an NVIDIA graphics card.')).toBeTruthy()
  expect(screen.getByTestId('voice-model-parakeet')).toBeTruthy()

  fireEvent.click(screen.getByTestId('voice-runtime-neural_engine'))
  expect(screen.queryByTestId('voice-model-parakeet')).toBeNull()
  answer = async () => RUNTIMES
  fireEvent.click(screen.getByTestId('voice-model-action-whisper'))
  await waitFor(() => expect(changesMade()).toHaveLength(1))
  expect(changesMade()[0]!.slice(0, 2)).toEqual([
    'hexbot.voice.install',
    { model: 'whisper', runtime: 'neural_engine' }
  ])
})

it('keeps the model in memory as long as the user chooses, and frees it', async () => {
  await open(RUNTIMES)
  expect(text('voice-in-use')).toContain('Leaves memory after each recording.')
  expect(screen.getByTestId('voice-unload-after_use').getAttribute('aria-checked')).toBe('true')

  answer = async () => ({ ...RUNTIMES, unload: 'idle' })
  fireEvent.click(screen.getByTestId('voice-unload-idle'))
  fireEvent.click(await screen.findByTestId('voice-idle-minutes-5'))
  answer = async () => ({ ...RUNTIMES, loaded: 'onnx/parakeet', unload: 'never' })
  await waitFor(() => expect(changesMade()).toHaveLength(2))
  fireEvent.click(screen.getByTestId('voice-unload-never'))
  await waitFor(() => expect(text('voice-in-use')).toContain('In memory now. Always in memory.'))

  answer = async () => ({ ...RUNTIMES, unload: 'never' })
  fireEvent.click(screen.getByTestId('voice-free-memory'))
  await waitFor(() => expect(screen.queryByTestId('voice-free-memory')).toBeNull())
  expect(changesMade().map(([method, params]) => [method, params])).toEqual([
    ['hexbot.voice.configure', { idle_minutes: 30, unload: 'idle' }],
    ['hexbot.voice.configure', { idle_minutes: 5, unload: 'idle' }],
    ['hexbot.voice.configure', { unload: 'never' }],
    ['hexbot.voice.unload', {}]
  ])
})

it('offers to install Voice when it is not installed, and tells the app it is', async () => {
  status = { ...OFF, installed: false }
  const shown = vi.fn()
  render(
    createElement(VoiceSettings, {
      changes: 0,
      connected: true,
      onShown: shown,
      rpc: rpc as never,
      sameSession
    })
  )
  answer = async () => ({ ...OFF, installed: true })
  fireEvent.click(await screen.findByTestId('voice-install'))
  await screen.findByTestId('voice-in-use')
  expect(changesMade()[0]![0]).toBe('hexbot.voice.add')
  expect(shown).toHaveBeenCalledWith(expect.objectContaining({ installed: true }))
})
