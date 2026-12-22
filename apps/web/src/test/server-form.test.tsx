import { act, fireEvent, render, screen } from '@testing-library/react'

import { ServerForm } from '../components/server-form'
import { confirm } from '../components/ui/confirm'
import * as api from '../lib/api'
import { modelsSummary, parseWindow, serverSaveParams } from '../lib/servers'
import type { Provider } from '../lib/types'

vi.mock('../lib/api', () => ({
  providersServerRemove: vi.fn(() => Promise.resolve({ provider: 'studio' })),
  providersServerSave: vi.fn(),
  providersServerTest: vi.fn()
}))

vi.mock('../components/ui/confirm', () => ({ confirm: vi.fn(() => Promise.resolve(true)) }))

const saved: Provider = {
  auth_type: 'api_key',
  configured: true,
  id: 'studio',
  key_supported: false,
  label: 'Studio',
  models_source: 'live',
  server: {
    base_url: 'http://10.0.0.5:8000/v1',
    context_length: 131072,
    editable: true,
    has_key: true
  }
}

const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })

describe('OpenAI-compatible server form', () => {
  beforeEach(() => vi.clearAllMocks())

  it('tests, takes the address the daemon found, and adds the server', async () => {
    vi.mocked(api.providersServerTest).mockResolvedValue({
      base_url: 'http://127.0.0.1:11434/v1',
      models: ['llama3.3', 'qwen3:8b']
    })
    vi.mocked(api.providersServerSave).mockResolvedValue({
      base_url: 'http://127.0.0.1:11434/v1',
      models: ['llama3.3', 'qwen3:8b'],
      provider: 'ollama-2'
    })
    const onSaved = vi.fn()
    render(<ServerForm onSaved={onSaved} />)

    const add = screen.getByRole('button', { name: 'Add server' })
    expect(add).toBeDisabled()
    type('Server name', 'Ollama')
    type('Server address', 'http://127.0.0.1:11434')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Test' })))

    expect(api.providersServerTest).toHaveBeenCalledWith({ base_url: 'http://127.0.0.1:11434' })
    expect(screen.getByLabelText('Server address')).toHaveValue('http://127.0.0.1:11434/v1')
    expect(screen.getByRole('status')).toHaveTextContent('Found 2 models: llama3.3, qwen3:8b.')

    await act(async () => fireEvent.click(add))
    expect(api.providersServerSave).toHaveBeenCalledWith({
      base_url: 'http://127.0.0.1:11434/v1',
      context_length: null,
      name: 'Ollama'
    })
    expect(onSaved).toHaveBeenCalled()
    // Ready for another server.
    expect(screen.getByLabelText('Server name')).toHaveValue('')
  })

  it('shows what the daemon says when a server cannot be reached', async () => {
    vi.mocked(api.providersServerTest).mockRejectedValue(
      new Error('The server refused the API key.')
    )
    render(<ServerForm onSaved={vi.fn()} />)
    type('Server address', 'https://api.example.com/v1')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Test' })))

    expect(screen.getByRole('alert')).toHaveTextContent('The server refused the API key.')
  })

  it('trusts the certificate a server showed, for that address only', async () => {
    const refusal = Object.assign(new Error('Hexbot does not recognize the certificate.'), {
      data: { certificate: 'AB:CD' }
    })

    vi.mocked(api.providersServerTest).mockRejectedValueOnce(refusal).mockResolvedValue({
      base_url: 'https://10.0.0.5:8766/v1',
      models: ['m']
    })
    vi.mocked(api.providersServerSave).mockResolvedValue({
      base_url: 'https://10.0.0.5:8766/v1',
      models: ['m'],
      provider: 'studio'
    })
    render(<ServerForm onSaved={vi.fn()} server={saved} />)
    type('Server address', 'https://10.0.0.5:8766')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Test' })))
    expect(screen.getByText('AB:CD')).toBeVisible()

    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Trust this certificate' }))
    )
    expect(api.providersServerTest).toHaveBeenLastCalledWith({
      base_url: 'https://10.0.0.5:8766',
      certificate: 'AB:CD',
      id: 'studio'
    })
    expect(screen.getByRole('status')).toHaveTextContent('Found 1 model: m.')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save' })))
    expect(api.providersServerSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ certificate: 'AB:CD' })
    )

    const elsewhere = { address: 'https://10.0.0.5:8766/v1', fingerprint: 'AB:CD' }
    expect(
      serverSaveParams({
        address: 'https://10.0.0.6:8766/v1',
        certificate: elsewhere,
        forgetKey: false,
        key: '',
        name: 'n',
        window: ''
      })
    ).not.toHaveProperty('certificate')
  })

  it('keeps a saved key unless one is typed or forgotten', async () => {
    vi.mocked(api.providersServerSave).mockResolvedValue({
      base_url: 'http://10.0.0.5:8000/v1',
      models: ['m'],
      provider: 'studio'
    })
    render(<ServerForm onSaved={vi.fn()} server={saved} />)

    expect(screen.getByLabelText('Server name')).toHaveValue('Studio')
    expect(screen.getByLabelText('Context window')).toHaveValue('131072')
    expect(screen.getByLabelText('Server API key')).toHaveAttribute(
      'placeholder',
      'Saved. Type to replace'
    )
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save' })))
    expect(api.providersServerSave).toHaveBeenLastCalledWith({
      base_url: 'http://10.0.0.5:8000/v1',
      context_length: 131072,
      id: 'studio',
      name: 'Studio'
    })

    fireEvent.click(screen.getByRole('button', { name: 'Forget key' }))
    expect(screen.getByRole('status')).toHaveTextContent('The key is removed when you save.')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save' })))
    expect(api.providersServerSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ api_key: '', id: 'studio' })
    )
  })

  it('asks before removing a server', async () => {
    const onRemoved = vi.fn()
    render(<ServerForm onRemoved={onRemoved} onSaved={vi.fn()} server={saved} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Remove Studio' })))

    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Remove Studio?' }))
    expect(api.providersServerRemove).toHaveBeenCalledWith('studio')
    expect(onRemoved).toHaveBeenCalled()
  })

  it('reads a context window the way people type it', () => {
    expect(parseWindow('')).toBeNull()
    expect(parseWindow('131,072')).toBe(131072)
    expect(parseWindow('32 768')).toBe(32768)
    expect(parseWindow('512')).toBeUndefined()
    expect(parseWindow('128k')).toBeUndefined()
    expect(modelsSummary(['a', 'b', 'c', 'd', 'e', 'f'])).toBe('6 models: a, b, c, d, and 2 more.')
    expect(
      serverSaveParams({ address: ' x ', forgetKey: false, key: ' k ', name: ' n ', window: '' })
    ).toEqual({ api_key: 'k', base_url: 'x', context_length: null, name: 'n' })
  })
})
