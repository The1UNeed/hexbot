import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, vi } from 'vitest'

import {
  approvalRulesAdd,
  approvalRulesList,
  approvalRulesRemove,
  connectRegisterPoll,
  connectRegisterStart,
  connectStatus,
  daemonInfo,
  modelsList,
  pairingCode,
  providerModels,
  providersList,
  providersServerTest,
  updateRequest
} from '../../lib/api'
import type { UpdateState } from '../../lib/bridge'
import { pairWithDaemon } from '../../lib/connection'
import type { DaemonInfo } from '../../lib/types'
import { useApprovalRules } from '../../stores/approval-rules'
import { useBots } from '../../stores/bots'
import { useConnection } from '../../stores/connection'
import { useMe } from '../../stores/me'
import { useSettings } from '../../stores/settings'
import { useUpdates } from '../../stores/updates'

import {
  AboutSettings,
  AppearanceSettings,
  ApprovalsSettings,
  ConnectSettings,
  MemorySettings,
  NetworkSettings,
  ProvidersSettings,
  UpdatesSettings
} from './index'

vi.mock('../../lib/api', async importOriginal => ({
  ...(await importOriginal()),
  approvalRulesAdd: vi.fn(),
  approvalRulesList: vi.fn().mockResolvedValue({ rules: [] }),
  approvalRulesRemove: vi.fn().mockResolvedValue({ removed: true }),
  daemonInfo: vi.fn().mockResolvedValue({ approval_rules: true, version: '0.1.5-alpha.1' }),
  modelsList: vi.fn(),
  providerModels: vi.fn().mockResolvedValue([]),
  providersList: vi.fn().mockRejectedValue(new Error('offline')),
  providersServerTest: vi.fn(),
  connectStatus: vi.fn(),
  connectRegisterStart: vi.fn(),
  connectRegisterPoll: vi.fn(),
  pairingCode: vi
    .fn()
    .mockResolvedValue({ code: '123456', expires_at: Date.now() + 600_000, link: 'hexbot://pair' }),
  updateRequest: vi.fn(),
  updateStatus: vi.fn().mockResolvedValue({ status: 'idle' })
}))

vi.mock('../../lib/connection', async importOriginal => ({
  ...(await importOriginal()),
  pairWithDaemon: vi.fn().mockResolvedValue({ deviceToken: '', deviceId: '', daemonName: 'local' })
}))

vi.mock('qrcode', () => ({ default: { toCanvas: vi.fn().mockResolvedValue(undefined) } }))

vi.mock('../../stores/ui', () => ({
  useUi: (selector: (state: object) => unknown) =>
    selector({
      setTheme: (theme: string) => {
        if (theme === 'system') {
          document.documentElement.removeAttribute('data-theme')
        } else {
          document.documentElement.setAttribute('data-theme', theme)
        }
      },
      theme: 'system'
    })
}))

describe('settings', () => {
  beforeEach(() => {
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      clear: () => values.clear(),
      getItem: (key: string) => values.get(key) ?? null,
      key: () => null,
      length: 0,
      removeItem: (key: string) => values.delete(key),
      setItem: (key: string, value: string) => values.set(key, value)
    })
    useSettings.setState({
      devices: [],
      models: { all: [], curated: [] },
      network: null,
      providers: [],
      settings: null
    })
    useConnection.setState({ status: 'connected', target: null })
    useMe.setState({ me: { display_name: 'Alex', id: 'local' } })
    document.documentElement.removeAttribute('data-theme')
    vi.clearAllMocks()
  })

  // The card under a group label, so a test can ask which group a row is in.
  const group = (title: string) =>
    screen.getByText(title, { selector: 'p' }).parentElement!.nextElementSibling as HTMLElement

  it('offers the selected default model’s reasoning levels and fast mode for new bots', async () => {
    const patch = vi.fn().mockResolvedValue(undefined)
    vi.mocked(providerModels).mockResolvedValueOnce([
      {
        id: 'gpt',
        label: 'GPT',
        provider: 'openai-codex',
        fast: true,
        reasoning_levels: ['low', 'high']
      },
      { id: 'small', label: 'Small', provider: 'openai-codex', reasoning_levels: [] }
    ])
    useSettings.setState({
      providers: [
        {
          auth_type: 'oauth',
          configured: true,
          id: 'openai-codex',
          label: 'ChatGPT',
          models_source: 'api'
        }
      ],
      patch,
      refresh: vi.fn().mockResolvedValue(undefined),
      refreshProviders: vi.fn().mockResolvedValue(undefined),
      settings: {
        approval_mode: 'smart',
        billing_notice_ack: false,
        default_fast: false,
        default_model: 'openai-codex/gpt',
        default_reasoning_effort: null,
        dream_enabled: true,
        dream_time: '03:00',
        lan_enabled: false,
        service_installed: false,
        workspace_dir: ''
      }
    })
    render(<ProvidersSettings />)
    const reasoning = await screen.findByRole('combobox', { name: 'Reasoning' })
    expect(reasoning).toHaveTextContent('High')
    fireEvent.click(reasoning)
    const low = await screen.findByRole('option', { name: 'Low' })
    expect(screen.getAllByRole('option')).toHaveLength(2)
    fireEvent.mouseMove(low)
    fireEvent.click(low)
    expect(patch).toHaveBeenCalledWith({ default_reasoning_effort: 'low' }, 'openai-codex/gpt')
    const fast = screen.getByRole('switch', { name: 'Fast mode' })
    fireEvent.click(fast)
    expect(patch).toHaveBeenLastCalledWith({ default_fast: true }, 'openai-codex/gpt')
    act(() =>
      useSettings.setState(state => ({
        settings: { ...state.settings!, default_model: 'openai-codex/small' }
      }))
    )
    expect(screen.queryByRole('switch', { name: 'Fast mode' })).toBeNull()
    expect(screen.queryByRole('combobox', { name: 'Reasoning' })).toBeNull()
  })

  it('adds and tests a provider key', async () => {
    // Saving marks the provider configured, as the daemon does; the row moves
    // to Connected and keeps its editor open, its pending test and its result.
    // Removing the key moves it back and keeps a replacement already typed.
    const clearProviderKey = vi.fn(async (id: string) => {
      useSettings.setState(state => ({
        providers: state.providers.map(item =>
          item.id === id ? { ...item, configured: false } : item
        )
      }))
    })

    const setProviderKey = vi.fn(async () => {
      useSettings.setState(state => ({
        providers: state.providers.map(item => ({ ...item, configured: true }))
      }))
    })

    useSettings.setState({
      providers: [
        {
          auth_type: 'key',
          configured: false,
          id: 'openai',
          label: 'OpenAI',
          models_source: 'api'
        },
        { auth_type: 'key', configured: true, id: 'groq', label: 'Groq', models_source: 'api' }
      ],
      clearProviderKey,
      refreshProviders: vi.fn().mockResolvedValue(undefined),
      setProviderKey
    })
    let models!: (value: Awaited<ReturnType<typeof modelsList>>) => void
    vi.mocked(modelsList).mockReturnValue(new Promise(resolve => (models = resolve)))
    render(<ProvidersSettings />)
    expect(within(group('More providers')).getByText('OpenAI')).toBeVisible()
    // The key field is behind the row's "Add key" so the list stays one line per provider.
    fireEvent.click(screen.getByRole('button', { name: 'Add key' }))
    fireEvent.change(screen.getByLabelText('OpenAI API key'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Test' }))
    await waitFor(() => expect(setProviderKey).toHaveBeenCalledWith('openai', 'secret'))
    await waitFor(() => expect(within(group('Your providers')).getByText('OpenAI')).toBeVisible())
    expect(screen.getByRole('button', { name: /Test/ })).toBeDisabled()
    act(() => models({ all: [{ id: 'gpt', label: 'GPT', provider: 'openai' }], curated: [] }))
    expect(await screen.findByText('1 models available.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Test' })).toBeEnabled()
    expect(screen.getByLabelText('OpenAI API key')).toBeVisible()
    expect(screen.queryByText('More providers')).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('OpenAI API key'), { target: { value: 'next' } })
    fireEvent.click(screen.getByRole('button', { name: 'Remove OpenAI key' }))
    await waitFor(() => expect(within(group('More providers')).getByText('OpenAI')).toBeVisible())
    expect(screen.getByLabelText('OpenAI API key')).toHaveValue('next')
  })

  it('moves a subscription to Connected when it signs in, and back when it signs out', async () => {
    const clearProviderKey = vi.fn(async () => {
      useSettings.setState(state => ({
        providers: state.providers.map(item => ({ ...item, configured: false }))
      }))
    })

    useSettings.setState({
      clearProviderKey,
      providers: [
        {
          auth_type: 'oauth',
          configured: false,
          id: 'codex',
          label: 'OpenAI Codex',
          models_source: 'api'
        },
        {
          auth_type: 'key',
          configured: true,
          id: 'openrouter',
          label: 'OpenRouter',
          models_source: 'api'
        }
      ],
      refreshProviders: vi.fn().mockResolvedValue(undefined)
    })
    render(<ProvidersSettings />)
    expect(within(group('More providers')).getByText('OpenAI Codex')).toBeVisible()
    // Signing in finishes elsewhere (the browser flow); the store refreshes.
    act(() => {
      useSettings.setState(state => ({
        providers: state.providers.map(item => ({ ...item, configured: true }))
      }))
    })
    expect(within(group('Your providers')).getByText('OpenAI Codex')).toBeVisible()
    expect(screen.queryByText('More providers')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('OpenAI Codex'))
    fireEvent.click(screen.getByRole('button', { name: 'Sign out of OpenAI Codex' }))
    await waitFor(() =>
      expect(within(group('All providers')).getByText('OpenAI Codex')).toBeVisible()
    )
  })

  it('says whether a saved server answers and keeps offering another', async () => {
    vi.mocked(providersServerTest).mockRejectedValue(new Error('connection failed'))
    useSettings.setState({
      providers: [
        {
          auth_type: 'api_key',
          configured: false,
          id: 'custom',
          key_supported: false,
          label: 'OpenAI-compatible server',
          models_source: 'registry'
        },
        {
          auth_type: 'api_key',
          configured: true,
          id: 'ollama-2',
          key_supported: false,
          label: 'Ollama',
          models_source: 'live',
          server: {
            base_url: 'http://127.0.0.1:11434/v1',
            context_length: null,
            editable: true,
            has_key: false
          }
        },
        { auth_type: 'key', configured: false, id: 'groq', label: 'Groq', models_source: 'api' }
      ],
      refreshProviders: vi.fn().mockResolvedValue(undefined)
    })
    render(<ProvidersSettings />)
    expect(within(group('Your providers')).getByText('Ollama')).toBeVisible()
    expect(within(group('Your providers')).getByText('http://127.0.0.1:11434/v1')).toBeVisible()
    expect(await screen.findByText("Can't connect")).toBeVisible()
    // The add row leads the providers still to add, and search finds it by server.
    const rest = within(group('More providers')).getAllByRole('button', { expanded: false })
    expect(rest[0]).toHaveTextContent('OpenAI-compatible server')
    fireEvent.change(screen.getByLabelText('Search providers'), { target: { value: 'vllm' } })
    expect(screen.getByText('OpenAI-compatible server')).toBeVisible()
    expect(screen.queryByText('Groq')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(screen.getByTestId('server-form')).toBeVisible()
    // A saved server opens on its own form.
    fireEvent.change(screen.getByLabelText('Search providers'), { target: { value: '' } })
    fireEvent.click(screen.getByText('Ollama'))
    expect(screen.getByTestId('server-form-ollama-2')).toBeVisible()
  })

  it('shows LAN off and explains the reconnect when enabled', async () => {
    const setLanEnabled = vi.fn().mockResolvedValue(undefined)
    useSettings.setState({
      network: { addresses: [], bind_host: '127.0.0.1', lan_enabled: false, port: 8000 },
      refreshDevices: vi.fn().mockResolvedValue(undefined),
      refreshNetwork: vi.fn().mockResolvedValue(undefined),
      setLanEnabled
    })
    const { rerender } = render(<NetworkSettings />)
    expect(screen.queryByText('Addresses')).not.toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Allow other devices on this network'))
    expect(setLanEnabled).toHaveBeenCalledWith(true)
    expect(
      await screen.findByText(
        'Reconnecting to the daemon at its new address. Running bot turns continue.'
      )
    ).toBeVisible()
    useSettings.setState({
      network: { addresses: ['192.168.1.2'], bind_host: '0.0.0.0', lan_enabled: true, port: 8000 }
    })
    rerender(<NetworkSettings />)
    expect(screen.getByText('Addresses')).toBeVisible()
    expect(screen.getByText('192.168.1.2:8000')).toBeVisible()
  })

  it('pairs the local browser before enabling LAN and refreshes after reconnect', async () => {
    const setLanEnabled = vi.fn().mockResolvedValue(undefined)
    const refreshNetwork = vi.fn().mockResolvedValue(undefined)
    useConnection.setState({ status: 'connected', target: { kind: 'local' } })
    useSettings.setState({
      network: { addresses: [], bind_host: '127.0.0.1', lan_enabled: false, port: 9119 },
      refreshDevices: vi.fn().mockResolvedValue(undefined),
      refreshNetwork,
      setLanEnabled
    })
    render(<NetworkSettings />)
    fireEvent.click(screen.getByLabelText('Allow other devices on this network'))
    await waitFor(() => expect(setLanEnabled).toHaveBeenCalledWith(true))
    expect(pairWithDaemon).toHaveBeenCalled()
    expect(vi.mocked(pairWithDaemon).mock.invocationCallOrder[0]).toBeLessThan(
      setLanEnabled.mock.invocationCallOrder[0]!
    )
    vi.mocked(pairingCode).mockClear()
    act(() => {
      useConnection.setState({ status: 'reconnecting' })
      useSettings.setState({
        network: { addresses: [], bind_host: '0.0.0.0', lan_enabled: true, port: 9119 }
      })
    })
    expect(pairingCode).not.toHaveBeenCalled()
    act(() => {
      useConnection.setState({ status: 'connected' })
    })
    await waitFor(() =>
      expect(screen.getByLabelText('Allow other devices on this network')).toBeEnabled()
    )
    expect(pairingCode).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Create link' }))
    await waitFor(() => expect(pairingCode).toHaveBeenCalledTimes(1))
    expect(refreshNetwork).toHaveBeenCalledTimes(2)
  })

  it('creates a copyable link on demand and retries after a failure', async () => {
    useSettings.setState({
      network: { addresses: ['192.168.1.2'], bind_host: '0.0.0.0', lan_enabled: true, port: 9119 },
      refreshDevices: vi.fn().mockResolvedValue(undefined),
      refreshNetwork: vi.fn().mockResolvedValue(undefined)
    })
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    vi.mocked(pairingCode).mockRejectedValueOnce(new Error('Connection lost'))
    render(<NetworkSettings />)
    expect(pairingCode).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Create link' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Connection lost')
    fireEvent.click(screen.getByRole('button', { name: 'Create link' }))
    expect(await screen.findByLabelText('Pairing link')).toHaveValue('hexbot://pair')
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('hexbot://pair'))
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeVisible()
  })

  it('shows clients with LAN off and revokes only other devices', async () => {
    const revokeDevice = vi.fn().mockResolvedValue(undefined)
    useSettings.setState({
      network: { addresses: [], bind_host: '127.0.0.1', lan_enabled: false, port: 9119 },
      refreshDevices: vi.fn().mockResolvedValue(undefined),
      refreshNetwork: vi.fn().mockResolvedValue(undefined),
      revokeDevice,
      devices: [
        {
          id: 'self',
          name: 'Hexbot Desktop',
          platform: 'Desktop',
          current: true,
          created_at: 1,
          last_seen_at: 1
        },
        {
          id: 'other',
          name: 'Laptop',
          platform: 'Browser',
          current: false,
          created_at: 1,
          last_seen_at: 1
        }
      ]
    })
    render(<NetworkSettings />)
    expect(screen.getByText('This device')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Create link' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Revoke others' }))
    await waitFor(() => expect(revokeDevice).toHaveBeenCalledExactlyOnceWith('other'))
  })

  it('maps Auto approvals to smart and offers Bypass', () => {
    const patch = vi.fn().mockResolvedValue(undefined)
    useSettings.setState({
      patch,
      refresh: vi.fn().mockResolvedValue(undefined),
      settings: {
        approval_mode: 'manual',
        billing_notice_ack: false,
        dream_enabled: true,
        dream_time: '03:00',
        lan_enabled: false,
        service_installed: false,
        workspace_dir: ''
      }
    })
    render(<ApprovalsSettings />)
    fireEvent.click(screen.getByRole('radio', { name: /^Auto/ }))
    expect(patch).toHaveBeenCalledWith({ approval_mode: 'smart' })
    fireEvent.click(screen.getByRole('radio', { name: /^Bypass/ }))
    expect(patch).toHaveBeenCalledWith({ approval_mode: 'off' })
    expect(screen.queryByText(/approver model/i)).toBeNull()
    // A daemon from before the review model offers no picker for it.
    expect(screen.queryByRole('combobox', { name: 'Review model' })).toBeNull()
  })

  it("picks the model that reviews Auto steps, or each bot's own", async () => {
    const patch = vi.fn().mockResolvedValue(undefined)
    vi.mocked(providerModels).mockResolvedValueOnce([
      { id: 'small', label: 'Small', provider: 'openai' }
    ])
    // The page loads the connected providers itself; nothing else has yet.
    vi.mocked(providersList).mockResolvedValueOnce({
      providers: [
        {
          auth_type: 'api_key',
          configured: true,
          id: 'openai',
          label: 'OpenAI',
          models_source: 'static'
        }
      ]
    })
    useSettings.setState({
      patch,
      providers: [],
      refreshProviders: useSettings.getInitialState().refreshProviders,
      refresh: vi.fn().mockResolvedValue(undefined),
      settings: {
        approval_mode: 'smart',
        billing_notice_ack: false,
        dream_enabled: true,
        dream_time: '03:00',
        lan_enabled: false,
        review_model: null,
        service_installed: false,
        workspace_dir: ''
      }
    })
    const { unmount } = render(<ApprovalsSettings />)
    const picker = screen.getByRole('combobox', { name: 'Review model' })
    expect(picker).toHaveTextContent("Each bot's own model")
    fireEvent.click(picker)
    const small = await screen.findByRole('option', { name: 'OpenAI · Small' })
    // Base UI commits only a highlighted item, as a pointer over it would be.
    fireEvent.mouseMove(small)
    fireEvent.click(small)
    expect(patch).toHaveBeenCalledWith({ review_model: 'openai/small' })
    unmount()
    // A saved model shows before its provider's models load, and can be cleared.
    useSettings.setState(state => ({
      providers: [],
      settings: { ...state.settings!, review_model: 'openai/small' }
    }))
    render(<ApprovalsSettings />)
    const saved = screen.getByRole('combobox', { name: 'Review model' })
    expect(saved).toHaveTextContent('openai/small')
    fireEvent.click(saved)
    const own = await screen.findByRole('option', { name: "Each bot's own model" })
    fireEvent.mouseMove(own)
    fireEvent.click(own)
    expect(patch).toHaveBeenLastCalledWith({ review_model: null })
  })

  it('lists, adds, and removes Allow automatically and Ask first rules', async () => {
    useApprovalRules.getState().reset()
    vi.mocked(approvalRulesList).mockResolvedValueOnce({
      rules: [
        {
          created_at: 1,
          id: 'r-card',
          kind: 'allow',
          source: 'card',
          text: 'Allow pushing feature branches to GitHub'
        }
      ]
    })
    vi.mocked(approvalRulesAdd).mockResolvedValueOnce({
      rule: {
        created_at: 2,
        id: 'r-ask',
        kind: 'ask',
        source: 'manual',
        text: 'Before pushing to main'
      }
    })
    useSettings.setState({
      patch: vi.fn().mockResolvedValue(undefined),
      refresh: vi.fn().mockResolvedValue(undefined),
      settings: {
        approval_mode: 'smart',
        billing_notice_ack: false,
        dream_enabled: true,
        dream_time: '03:00',
        lan_enabled: false,
        review_model: null,
        service_installed: false,
        workspace_dir: ''
      }
    })

    render(<ApprovalsSettings />)
    expect(await screen.findByText('Allow pushing feature branches to GitHub')).toBeVisible()
    expect(screen.getByText('Saved from Always allow')).toBeVisible()

    const askInput = screen.getByLabelText('Add ask first rule')
    fireEvent.change(askInput, { target: { value: 'Before pushing to main' } })
    fireEvent.submit(askInput.closest('form')!)

    await waitFor(() =>
      expect(approvalRulesAdd).toHaveBeenCalledWith('ask', 'Before pushing to main')
    )
    expect(await screen.findByText('Before pushing to main')).toBeVisible()

    fireEvent.click(
      screen.getByRole('button', { name: 'Remove rule Allow pushing feature branches to GitHub' })
    )
    await waitFor(() => expect(approvalRulesRemove).toHaveBeenCalledWith('r-card'))
    expect(screen.queryByText('Allow pushing feature branches to GitHub')).toBeNull()
  })

  it.each([
    ['member', 'smart', false],
    ['member', 'off', true],
    ['admin', 'smart', true],
    [undefined, 'smart', true]
  ] as const)(
    'global approvals for role %s, mode %s offer Bypass: %s',
    (role, approval_mode, bypass) => {
      useMe.setState({ me: { display_name: 'Alex', id: 'local', role } })
      useSettings.setState({
        refresh: vi.fn().mockResolvedValue(undefined),
        settings: {
          approval_mode,
          billing_notice_ack: false,
          dream_enabled: true,
          dream_time: '03:00',
          lan_enabled: false,
          service_installed: false,
          workspace_dir: ''
        }
      })
      render(<ApprovalsSettings />)
      expect(screen.queryByRole('radio', { name: /^Bypass/ }) !== null).toBe(bypass)

      if (approval_mode === 'off') {
        expect(screen.getByRole('radio', { name: /^Bypass/ })).toBeChecked()
      }
    }
  )

  it('warns when the daemon has no OS sandbox, and only then', async () => {
    useSettings.setState({ refresh: vi.fn().mockResolvedValue(undefined) })
    vi.mocked(daemonInfo).mockResolvedValueOnce({
      approvals: 'sandbox',
      sandbox: null,
      version: '0.1.5'
    } as DaemonInfo)
    const { unmount } = render(<ApprovalsSettings />)
    expect(await screen.findByRole('status')).toHaveTextContent(
      'No OS sandbox is available, so Manual and Auto ask before every shell command and code run on this computer. Install bubblewrap on the computer running the daemon, then restart the daemon to restore isolation.'
    )
    unmount()
    vi.mocked(daemonInfo).mockResolvedValueOnce({
      approvals: 'sandbox',
      interactive_approvals: true,
      sandbox: 'bubblewrap',
      version: '0.1.5'
    } as DaemonInfo)
    const second = render(<ApprovalsSettings />)
    await act(async () => {
      await vi.mocked(daemonInfo).mock.results.at(-1)?.value
    })
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByText(/Ordinary file changes and internet access/)).toBeVisible()
    second.unmount()
    vi.mocked(daemonInfo).mockResolvedValueOnce({
      approvals: 'sandbox',
      sandbox: 'sandbox-exec'
    } as DaemonInfo)
    const previous = render(<ApprovalsSettings />)
    expect(await screen.findByRole('status')).toHaveTextContent(/older than the app/)
    expect(screen.getByText(/Ask before file changes/)).toBeVisible()
    previous.unmount()
    // A daemon from before sandboxed approvals is told apart from one without a sandbox.
    vi.mocked(daemonInfo).mockResolvedValueOnce({
      sandbox: 'sandbox-exec',
      version: '0.1.4'
    } as DaemonInfo)
    render(<ApprovalsSettings />)
    expect(await screen.findByRole('status')).toHaveTextContent(/older than the app/)
  })

  it('shows the Windows notice when the daemon runs on Windows without a sandbox', async () => {
    useSettings.setState({ refresh: vi.fn().mockResolvedValue(undefined) })
    vi.mocked(daemonInfo).mockResolvedValueOnce({
      approvals: 'sandbox',
      platform: 'windows',
      sandbox: null,
      version: '0.1.5'
    } as DaemonInfo)
    render(<ApprovalsSettings />)
    const notice = await screen.findByRole('status')
    expect(notice).toHaveTextContent(
      "The Windows sandbox is unavailable, so Auto and Manual refuse local commands, code runs, and file tools, including approved full access; scheduled scripts, local Computer Use (this computer and the bots' computer), and Vault fills do not run in any mode. Bypass has no sandbox or credential protection."
    )
    expect(notice).not.toHaveTextContent(/bubblewrap/i)
  })

  it('applies a selected theme to the document', () => {
    render(<AppearanceSettings />)
    fireEvent.click(screen.getByRole('radio', { name: 'dark' }))
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark')
  })

  it('registers Connect and polls until approval', async () => {
    vi.mocked(connectStatus)
      .mockResolvedValueOnce({
        registered: false,
        daemon_id: null,
        slug: null,
        tunnel_hostname: null,
        tunnel_running: false,
        last_heartbeat_at: null,
        last_error: null
      })
      .mockResolvedValueOnce({
        registered: true,
        daemon_id: 'd1',
        slug: 'home',
        tunnel_hostname: 'home.connect.hexbot.app',
        tunnel_running: true,
        last_heartbeat_at: 1,
        last_error: null
      })
    vi.mocked(connectRegisterStart).mockResolvedValue({
      device_code: 'device',
      user_code: 'ABCD',
      verify_url: 'https://hexbot.app/verify',
      interval: 0
    })
    vi.mocked(connectRegisterPoll).mockResolvedValue({ status: 'approved' })
    render(<ConnectSettings />)
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in and register' }))
    expect(await screen.findByText('ABCD')).toBeVisible()
    await waitFor(() => expect(connectRegisterPoll).toHaveBeenCalledWith('device'), {
      timeout: 2500
    })
    expect(await screen.findByText('home.connect.hexbot.app')).toBeVisible()
  })

  it('shows an identity conflict even while the registered tunnel is running', async () => {
    const conflict =
      'Hex Connect has a different key for this daemon. Disconnect and connect again.'

    vi.mocked(connectStatus).mockResolvedValue({
      registered: true,
      daemon_id: 'd1',
      slug: 'home',
      tunnel_hostname: 'home.connect.hexbot.app',
      tunnel_running: true,
      last_heartbeat_at: 1,
      last_error: null,
      identity_error: conflict
    })
    render(<ConnectSettings />)
    expect(await screen.findByText(conflict)).toBeVisible()
    expect(screen.getByText('Running')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeVisible()
  })

  it('says why Connect is not connected after the daemon was revoked', async () => {
    vi.mocked(connectStatus).mockResolvedValue({
      registered: false,
      daemon_id: null,
      slug: null,
      tunnel_hostname: null,
      tunnel_running: false,
      last_heartbeat_at: null,
      last_error: 'Removed in Hex Connect'
    })
    render(<ConnectSettings />)
    expect(
      await screen.findByText('Removed in Hex Connect. Sign in to register it again.')
    ).toBeVisible()
    expect(screen.getByRole('button', { name: 'Sign in and register' })).toBeVisible()
  })

  it('does not explain other errors as a revocation', async () => {
    vi.mocked(connectStatus).mockResolvedValue({
      registered: false,
      daemon_id: null,
      slug: null,
      tunnel_hostname: null,
      tunnel_running: false,
      last_heartbeat_at: null,
      last_error: 'Hex Connect service unreachable'
    })
    render(<ConnectSettings />)
    expect(await screen.findByRole('button', { name: 'Sign in and register' })).toBeVisible()
    expect(screen.getByText('Sign in to get an address for this daemon.')).toBeVisible()
    expect(screen.queryByText(/Removed in Hex Connect/)).toBeNull()
  })

  it('walks an app update from check to restart', async () => {
    const idle: UpdateState = {
      availableVersion: null,
      channel: 'nightly',
      checkedAt: null,
      currentVersion: '0.1.5-nightly.20260914.6',
      downloadedVersion: null,
      errorContext: null,
      message: null,
      percent: null,
      status: 'idle'
    }

    const available: UpdateState = {
      ...idle,
      availableVersion: '0.1.5-nightly.20260916.9',
      checkedAt: '2026-09-17T09:00:00.000Z',
      status: 'available'
    }

    const downloaded: UpdateState = {
      ...available,
      downloadedVersion: '0.1.5-nightly.20260916.9',
      percent: 100,
      status: 'downloaded'
    }

    const check = vi.fn(async () => {
      useUpdates.getState().setApp(available)

      return available
    })

    const download = vi.fn(async () => {
      useUpdates.getState().setApp(downloaded)

      return downloaded
    })

    const install = vi.fn().mockResolvedValue(downloaded)
    Object.defineProperty(window, 'hexbot', {
      configurable: true,
      value: {
        updater: {
          channel: vi.fn().mockResolvedValue('nightly'),
          check,
          download,
          install,
          onStatus: () => () => undefined,
          setChannel: vi.fn().mockResolvedValue(idle),
          state: vi.fn(async () => useUpdates.getState().app!)
        },
        version: '0.1.5-nightly.20260914.6'
      }
    })
    useUpdates.setState({ app: idle, daemon: null })
    useConnection.setState({
      daemon: {
        addresses: [],
        auth_required: false,
        daemon_name: 'studio',
        hermes_version: null,
        home: '/home/me/.hexbot',
        install_id: 'i1',
        lan_enabled: false,
        platform: 'darwin',
        update_capability: 'desktop',
        version: '0.1.5-nightly.20260914.6'
      }
    })

    try {
      render(<UpdatesSettings />)
      expect(screen.getByText('Not checked yet.')).toBeVisible()
      expect(screen.getByText('The daemon is up to date with this app.')).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Check now' }))
      expect(
        await screen.findByText('Version 0.1.5-nightly.20260916.9 is available.')
      ).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Update' }))
      await waitFor(() => expect(download).toHaveBeenCalledTimes(1))
      const question = 'Are you sure you want to update to version 0.1.5-nightly.20260916.9?'
      expect(screen.queryByText(question)).toBeNull()
      fireEvent.click(await screen.findByRole('button', { name: 'Restart and install' }))
      expect(await screen.findByText(question)).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'No' }))
      await waitFor(() => expect(screen.queryByText(question)).toBeNull())
      expect(install).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Restart and install' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Yes' }))
      await waitFor(() => expect(install).toHaveBeenCalledTimes(1))
      expect(download).toHaveBeenCalledTimes(1)
    } finally {
      delete (window as { hexbot?: unknown }).hexbot
      useUpdates.setState({ app: null, daemon: null })
      useConnection.setState({ daemon: null })
    }
  })

  it('offers to update a daemon that is behind the app', async () => {
    Object.defineProperty(window, 'hexbot', {
      configurable: true,
      value: {
        updater: {
          channel: vi.fn(),
          check: vi.fn(),
          download: vi.fn(),
          install: vi.fn(),
          onStatus: () => () => undefined,
          setChannel: vi.fn(),
          state: vi.fn()
        },
        version: '0.1.5-nightly.20260916.9'
      }
    })
    useUpdates.setState({ app: null, daemon: null })
    useConnection.setState({
      daemon: {
        addresses: [],
        auth_required: false,
        daemon_name: 'studio',
        hermes_version: null,
        home: '/home/me/.hexbot',
        install_id: 'i1',
        lan_enabled: false,
        platform: 'darwin',
        update_capability: 'service',
        version: '0.1.5-nightly.20260914.6'
      }
    })
    vi.mocked(updateRequest).mockResolvedValue({
      accepted: true,
      method: 'service',
      version: '0.1.5-nightly.20260916.9'
    })

    try {
      render(<UpdatesSettings />)
      fireEvent.click(screen.getByRole('button', { name: 'Update daemon' }))
      await waitFor(() => expect(updateRequest).toHaveBeenCalledWith('0.1.5-nightly.20260916.9'))
      expect(await screen.findByText('Asking the daemon…')).toBeVisible()
      useConnection.setState({
        daemon: { ...useConnection.getState().daemon!, update_capability: null }
      })
      act(() => useUpdates.getState().setDaemon(null))
      expect(
        await screen.findByText(
          /This daemon cannot update itself; update Hexbot on studio by hand./
        )
      ).toBeVisible()
    } finally {
      delete (window as { hexbot?: unknown }).hexbot
      useUpdates.setState({ app: null, daemon: null })
      useConnection.setState({ daemon: null })
    }
  })

  it('renames you from the Memory page', () => {
    const rename = vi.fn().mockResolvedValue(undefined)
    useSettings.setState({ refresh: vi.fn().mockResolvedValue(undefined) })
    useMe.setState({ me: { can_rename: true, display_name: 'Admin', id: 'local' }, rename })
    render(<MemorySettings />)
    const name = screen.getByLabelText('Your name')
    fireEvent.blur(name, { target: { value: 'Admin' } })
    expect(rename).not.toHaveBeenCalled()
    fireEvent.change(name, { target: { value: '   ' } })
    fireEvent.blur(name)
    expect(name).toHaveValue('Admin')
    expect(rename).not.toHaveBeenCalled()
    fireEvent.change(name, { target: { value: '  Alex ' } })
    fireEvent.blur(name)
    expect(rename).toHaveBeenCalledWith('Alex')
  })

  it('sets the default soul and memory limits and tells the bots', async () => {
    const patch = vi.fn().mockResolvedValue(undefined)
    const refreshBots = vi.fn().mockResolvedValue(undefined)
    useBots.setState({ refresh: refreshBots })
    useSettings.setState({
      patch,
      refresh: vi.fn().mockResolvedValue(undefined),
      settings: { memory_char_limit: 2200, soul_char_limit: 4000 } as never
    })
    useMe.setState({ me: { display_name: 'Admin', id: 'local' } })
    render(<MemorySettings />)
    const soul = screen.getByLabelText('Soul limit')
    expect(soul).toHaveValue('4000')
    expect(screen.getByLabelText('Memory limit')).toHaveValue('2200')
    // A default can't be emptied; the field goes back to the number.
    fireEvent.change(soul, { target: { value: '' } })
    fireEvent.blur(soul)
    expect(soul).toHaveValue('4000')
    fireEvent.change(soul, { target: { value: '6000' } })
    fireEvent.blur(soul)
    await waitFor(() => expect(refreshBots).toHaveBeenCalled())
    expect(patch).toHaveBeenCalledTimes(1)
    expect(patch).toHaveBeenCalledWith({ soul_char_limit: 6000 })
  })

  it('leaves the limits out on daemons that have none', () => {
    useSettings.setState({
      refresh: vi.fn().mockResolvedValue(undefined),
      settings: { dream_enabled: true, dream_time: '03:00' } as never
    })
    useMe.setState({ me: { display_name: 'Admin', id: 'local' } })
    render(<MemorySettings />)
    expect(screen.queryByLabelText('Soul limit')).toBeNull()
  })

  it('hides the name editor on older daemons', () => {
    useMe.setState({ me: { display_name: 'Admin', id: 'local' } })
    render(<MemorySettings />)
    expect(screen.queryByLabelText('Your name')).toBeNull()
  })

  it('lists open source licenses with GitHub links and returns to About', async () => {
    render(<AboutSettings />)
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Licenses' }))
    expect(screen.getByRole('heading', { name: 'Licenses' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'Pi, MIT' })).toHaveAttribute(
      'href',
      'https://github.com/earendil-works/pi'
    )
    fireEvent.click(screen.getByRole('button', { name: 'About' }))
    expect(screen.getByRole('heading', { name: 'About' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Website' })).toBeVisible()
  })
})

it('refreshes delayed identity and tunnel errors, clears recovery, and stops on unmount', async () => {
  vi.useFakeTimers()

  const healthy = {
    registered: true,
    daemon_id: 'd1',
    slug: 'home',
    tunnel_hostname: 'home.connect.hexbot.app',
    tunnel_running: true,
    last_heartbeat_at: 1,
    last_error: null,
    identity_error: null
  }

  const conflict = 'Hex Connect has a different key for this daemon. Disconnect and connect again.'
  vi.mocked(connectStatus).mockResolvedValue(healthy)
  const view = render(<ConnectSettings />)

  try {
    await act(async () => {})
    expect(screen.queryByText(conflict)).toBeNull()
    vi.mocked(connectStatus).mockResolvedValue({
      ...healthy,
      last_error: 'cloudflared exited: exit status: 1',
      identity_error: conflict
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(screen.getByText(conflict)).toBeVisible()
    expect(screen.getByText('The tunnel is not connected.')).toBeVisible()
    expect(screen.queryByText('cloudflared exited: exit status: 1')).toBeNull()
    vi.mocked(connectStatus).mockResolvedValue(healthy)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(screen.queryByText(conflict)).toBeNull()
    expect(screen.queryByText('The tunnel is not connected.')).toBeNull()
    view.unmount()
    const calls = vi.mocked(connectStatus).mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000)
    })
    expect(connectStatus).toHaveBeenCalledTimes(calls)
  } finally {
    view.unmount()
    vi.useRealTimers()
  }
})
