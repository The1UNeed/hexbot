import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type * as Api from '../../lib/api'
import type { VoiceField, VoiceProvider, VoiceStatus } from '../../lib/voice'
import { refreshVoiceIfLoaded, useVoiceSettings } from '../../stores/voice'

import { VoiceSettings } from './voice'

const api = vi.hoisted(() => ({
  add: vi.fn(),
  clear: vi.fn(),
  configure: vi.fn(),
  confirm: vi.fn(),
  install: vi.fn(),
  remove: vi.fn(),
  setup: vi.fn(),
  status: vi.fn(),
  test: vi.fn(),
  unload: vi.fn()
}))

vi.mock('../../lib/api', async original => ({
  ...(await original<typeof Api>()),
  voiceAdd: api.add,
  voiceClear: api.clear,
  voiceConfigure: api.configure,
  voiceInstall: api.install,
  voiceRemove: api.remove,
  voiceSetup: api.setup,
  voiceStatus: api.status,
  voiceTest: api.test,
  voiceUnload: api.unload
}))
vi.mock('../../components/ui/confirm', () => ({ confirm: api.confirm }))

const field = (key: string, label: string, extra: Partial<VoiceField> = {}): VoiceField => ({
  hint: null,
  key,
  label,
  optional: false,
  secret: false,
  set: false,
  value: null,
  ...extra
})

const service = (id: string, label: string, set = false): VoiceProvider => ({
  configured: set,
  fields: [field(`${id}_key`, 'API key', { hint: set ? '…1234' : null, secret: true, set })],
  id,
  keys_url: `https://${id}.test/keys`,
  label,
  model: `${label} model`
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
  server: {
    configured: false,
    fields: [
      field('url', 'Address'),
      field('model', 'Model'),
      field('key', 'API key', { optional: true, secret: true })
    ],
    id: 'server',
    keys_url: null,
    label: 'Your server',
    model: null
  },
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

const open = async (status: VoiceStatus) => {
  api.status.mockResolvedValue(status)
  render(<VoiceSettings />)
  await screen.findByRole('group', { name: 'In use' })
}

const inUse = () => screen.getByRole('group', { name: 'In use' })
const model = (id: string) => within(screen.getByTestId(`voice-model-${id}`))

beforeEach(() => {
  vi.resetAllMocks()
  useVoiceSettings.setState({ error: null, loaded: false, status: null })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it('says what is in use and where recordings go, and looking around changes nothing', async () => {
  await open(LOCAL)
  expect(inUse()).toHaveTextContent('Parakeet v3')
  expect(inUse()).toHaveTextContent("Recordings go to the daemon's computer and no further.")

  fireEvent.click(screen.getByRole('tab', { name: 'Cloud' }))
  fireEvent.click(screen.getByRole('button', { name: /^OpenAI/ }))
  fireEvent.click(screen.getByRole('tab', { name: 'Your server' }))
  fireEvent.click(screen.getByRole('tab', { name: 'Local' }))

  expect(api.setup).not.toHaveBeenCalled()
  expect(inUse()).toHaveTextContent('Parakeet v3')
})

it('uses the first model it downloads, and only downloads one while another works', async () => {
  api.setup.mockResolvedValue(LOCAL)
  await open(OFF)
  expect(inUse()).toHaveTextContent('Voice is off')
  expect(within(inUse()).queryByRole('button')).toBeNull()
  expect(model('parakeet').getByRole('radio')).toBeDisabled()
  expect(model('whisper').getByText('Not downloaded, 1.0 GB')).toBeVisible()

  fireEvent.click(model('parakeet').getByRole('button', { name: 'Download' }))
  await waitFor(() => expect(inUse()).toHaveTextContent('Parakeet v3'))
  expect(api.setup).toHaveBeenCalledWith('parakeet', {}, undefined)

  api.install.mockResolvedValue(LOCAL)
  fireEvent.click(model('whisper').getByRole('button', { name: 'Download' }))
  await waitFor(() => expect(api.install).toHaveBeenCalledWith('whisper', undefined))
  expect(api.setup).toHaveBeenCalledTimes(1)
})

it('follows a download through a lost answer, then lets it be picked', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })

  const at = (percent: number) => ({
    ...LOCAL,
    download: { error: null, model: 'whisper', percent }
  })

  await open(at(10))
  expect(model('whisper').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '10')
  expect(model('whisper').getByRole('button', { name: 'Cancel' })).toBeVisible()

  api.status.mockRejectedValueOnce(new Error('Not connected'))
  await act(() => vi.advanceTimersByTimeAsync(1000))
  api.status.mockResolvedValue(at(60))
  await act(() => vi.advanceTimersByTimeAsync(3000))
  expect(model('whisper').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '60')

  const both = { ...LOCAL, models: LOCAL.models.map(item => ({ ...item, installed: true })) }

  api.status.mockResolvedValue(both)
  await act(() => vi.advanceTimersByTimeAsync(1000))
  expect(model('whisper').queryByRole('progressbar')).toBeNull()
  expect(inUse()).toHaveTextContent('Parakeet v3')

  api.setup.mockResolvedValue({ ...both, provider: 'whisper' })
  fireEvent.click(model('whisper').getByRole('radio'))
  await waitFor(() => expect(inUse()).toHaveTextContent('Whisper'))
})

it('keeps what works and what was typed when a key fails its test', async () => {
  await open(LOCAL)
  fireEvent.click(screen.getByRole('tab', { name: 'Cloud' }))
  fireEvent.click(screen.getByRole('button', { name: /^OpenAI/ }))

  const use = screen.getByRole('button', { name: 'Use OpenAI' })

  expect(use).toBeDisabled()
  expect(screen.getByRole('link', { name: /Get a key from OpenAI/ })).toHaveAttribute(
    'href',
    'https://openai.test/keys'
  )
  fireEvent.change(screen.getByLabelText(/API key/), { target: { value: 'sk-wrong' } })
  api.setup.mockRejectedValueOnce(new Error('OpenAI refused the key (401).'))
  fireEvent.click(use)
  expect(await screen.findByRole('alert')).toHaveTextContent('OpenAI refused the key')
  expect(screen.getByLabelText(/API key/)).toHaveValue('sk-wrong')
  expect(inUse()).toHaveTextContent('Parakeet v3')

  // A key saved before needs no typing.
  fireEvent.click(screen.getByRole('button', { name: /^Groq/ }))
  expect(screen.getByLabelText(/API key/)).toHaveAttribute('placeholder', 'Saved …1234')
  api.setup.mockResolvedValue({ ...LOCAL, local: false, provider: 'groq' })
  fireEvent.click(screen.getByRole('button', { name: 'Use Groq' }))
  await waitFor(() => expect(inUse()).toHaveTextContent('Recordings go to Groq'))
})

it('marks only what is in use, never what is only open', async () => {
  await open(OFF)
  fireEvent.click(screen.getByRole('tab', { name: 'Cloud' }))

  const openai = screen.getByRole('button', { name: /^OpenAI/ })

  expect(openai).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(openai)
  expect(openai).toHaveAttribute('aria-expanded', 'true')
  expect(screen.queryByRole('radio')).toBeNull()
  expect(screen.queryByText('In use')).toBeNull()
  expect(screen.getByText(/ChatGPT plan doesn't cover Voice/)).toBeVisible()
  // One at a time, and closing it leaves none open.
  fireEvent.click(screen.getByRole('button', { name: /^Groq/ }))
  expect(openai).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByText(/ChatGPT plan/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /^Groq/ }))
  expect(screen.queryByLabelText(/API key/)).toBeNull()
})

it('says a saved key stays with its own server', async () => {
  await open({
    ...OFF,
    provider: 'server',
    ready: true,
    server: {
      ...OFF.server,
      configured: true,
      fields: [
        field('url', 'Address', { set: true, value: 'https://voice.test/v1' }),
        field('model', 'Model', { set: true, value: 'speech' }),
        field('key', 'API key', { hint: '…1234', optional: true, secret: true, set: true })
      ]
    }
  })
  // The kind in use is the one shown.
  expect(screen.getByRole('tab', { name: 'Your server' })).toHaveAttribute('aria-selected', 'true')
  expect(inUse()).toHaveTextContent('Recordings go to voice.test.')
  expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()

  fireEvent.change(screen.getByLabelText(/Address/), {
    target: { value: 'https://other.test/v1' }
  })
  expect(screen.getByText(/saved key won't be sent/)).toBeVisible()
  api.setup.mockResolvedValue(OFF)
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() =>
    expect(api.setup).toHaveBeenCalledWith('server', {
      key: '',
      model: 'speech',
      url: 'https://other.test/v1'
    })
  )
})

it('tests, turns off only after asking, and shows changes made elsewhere', async () => {
  await open(LOCAL)
  api.test.mockResolvedValueOnce({ ok: true })
  fireEvent.click(screen.getByRole('button', { name: 'Test' }))
  expect(await screen.findByText('Parakeet v3 works.')).toBeVisible()

  api.confirm.mockResolvedValueOnce(false)
  fireEvent.click(screen.getByRole('button', { name: 'Turn off' }))
  await act(async () => {})
  expect(api.clear).not.toHaveBeenCalled()

  api.confirm.mockResolvedValueOnce(true)
  api.clear.mockResolvedValue(OFF)
  fireEvent.click(screen.getByRole('button', { name: 'Turn off' }))
  await waitFor(() => expect(inUse()).toHaveTextContent('Voice is off'))

  api.status.mockResolvedValue(LOCAL)
  act(() => refreshVoiceIfLoaded())
  await waitFor(() => expect(inUse()).toHaveTextContent('Parakeet v3'))
})

it('explains an older daemon and a computer that cannot run the models', async () => {
  api.status.mockRejectedValue(new Error('unknown method: hexbot.voice.status'))
  render(<VoiceSettings />)
  expect(await screen.findByRole('alert')).toHaveTextContent('needs a newer daemon')
  cleanup()

  await open({ ...OFF, supported: false })
  expect(screen.getByRole('tab', { name: 'Cloud' })).toHaveAttribute('aria-selected', 'true')
  fireEvent.click(screen.getByRole('tab', { name: 'Local' }))
  expect(screen.getByText(/can't run these models/)).toBeVisible()
})

const runtime = (id: string, label: string, reason: null | string = null) => ({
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
  const tabs = screen.getByRole('tablist', { name: 'Runtime' })

  expect(
    within(tabs)
      .getAllByRole('tab')
      .map(tab => tab.textContent)
  ).toEqual(['ONNX Runtime', 'Neural EngineSuggested', 'MLX'])
  expect(within(tabs).getByRole('tab', { name: 'ONNX Runtime' })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  expect(screen.getByText('vLLM: Needs an NVIDIA graphics card.')).toBeInTheDocument()
  expect(screen.getByTestId('voice-model-parakeet')).toBeInTheDocument()

  fireEvent.click(within(tabs).getByRole('tab', { name: /Neural Engine/ }))
  expect(screen.queryByTestId('voice-model-parakeet')).toBeNull()

  api.install.mockResolvedValue(RUNTIMES)
  fireEvent.click(model('whisper').getByRole('button', { name: 'Download' }))
  await waitFor(() => expect(api.install).toHaveBeenCalledWith('whisper', 'neural_engine'))
})

it('keeps the model in memory as long as the user chooses', async () => {
  await open(RUNTIMES)
  const memory = screen.getByRole('radiogroup', { name: 'Keep the model in memory' })

  expect(within(memory).getByRole('radio', { name: 'Until each recording is done' })).toBeChecked()
  expect(inUse()).toHaveTextContent('Leaves memory after each recording.')

  api.configure.mockResolvedValue({ ...RUNTIMES, unload: 'idle' })
  fireEvent.click(within(memory).getByRole('radio', { name: 'Until it is unused for 30 minutes' }))
  await waitFor(() => expect(api.configure).toHaveBeenCalledWith('idle', 30))
  expect(await within(memory).findByRole('radio', { name: /unused for 30/ })).toBeChecked()

  api.configure.mockResolvedValue({ ...RUNTIMES, idle_minutes: 5, unload: 'idle' })
  fireEvent.change(within(memory).getByLabelText('Minutes unused'), { target: { value: '5' } })
  await waitFor(() => expect(api.configure).toHaveBeenLastCalledWith('idle', 5))
  expect(await screen.findByText(/Leaves memory after 5 minutes unused/)).toBeInTheDocument()

  api.configure.mockResolvedValue({ ...RUNTIMES, loaded: 'onnx/parakeet', unload: 'never' })
  fireEvent.click(within(memory).getByRole('radio', { name: 'Always' }))
  await waitFor(() => expect(api.configure).toHaveBeenLastCalledWith('never', undefined))
  expect(await screen.findByText(/In memory now\. Always in memory\./)).toBeInTheDocument()

  api.unload.mockResolvedValue({ ...RUNTIMES, loaded: null, unload: 'never' })
  fireEvent.click(screen.getByRole('button', { name: 'Free memory' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Free memory' })).toBeNull())
  expect(api.unload).toHaveBeenCalledTimes(1)
})

it('offers to install Voice when it is not installed, and then shows its settings', async () => {
  api.status.mockResolvedValue({ ...OFF, installed: false })
  render(<VoiceSettings />)
  expect(await screen.findByText("Voice isn't installed")).toBeInTheDocument()
  expect(screen.queryByRole('group', { name: 'In use' })).toBeNull()

  api.add.mockResolvedValue({ ...OFF, installed: true })
  fireEvent.click(screen.getByRole('button', { name: 'Install Voice' }))
  expect(await screen.findByRole('group', { name: 'In use' })).toBeInTheDocument()
  expect(api.add).toHaveBeenCalledTimes(1)
})
