import { ChevronDown, ChevronLeft, Copy, ExternalLink, Plus, Scale, Search } from 'lucide-react'
import QRCode from 'qrcode'
import { useEffect, useRef, useState } from 'react'

import { isSubscription, ProviderPanel, supportsApiKey } from '../../components/provider-panel'
import { ServerForm } from '../../components/server-form'
import { Button } from '../../components/ui/button'
import { Chip } from '../../components/ui/chip'
import { Input } from '../../components/ui/input'
import { ScrollArea } from '../../components/ui/scroll-area'
import { Select } from '../../components/ui/select'
import { settingsPageClass } from '../../components/ui/settings-shell'
import { SkeletonLines } from '../../components/ui/skeleton'
import { Switch } from '../../components/ui/switch'
import {
  connectDisconnect,
  connectRegisterPoll,
  connectRegisterStart,
  connectStatus,
  daemonInfo,
  modelsList,
  pairingCode,
  providersServerTest,
  updateStatus,
  userMemoryGet,
  userMemorySet
} from '../../lib/api'
import { approvalModes } from '../../lib/approval-modes'
import {
  defaultDeviceName,
  getBridge,
  updateAction,
  type UpdateChannel,
  type UpdateState
} from '../../lib/bridge'
import { cn } from '../../lib/cn'
import { connectStatusMessage } from '../../lib/connect-status'
import { connectBaseUrl } from '../../lib/connect-url'
import { pairWithDaemon, targetOrigin } from '../../lib/connection'
import { type HexbotOSRow, watchHexbotOS } from '../../lib/hexbotos'
import { rpcCall } from '../../lib/rpc'
import {
  PROVIDERS_SAVED_TITLE,
  SERVER_DESCRIPTION,
  SERVER_PROVIDER,
  SERVER_STATUS_LABELS,
  SERVER_TITLE,
  type ServerStatus,
  serverSubtitle
} from '../../lib/servers'
import type { DaemonInfo, PairingCode, Provider, Settings } from '../../lib/types'
import { daemonBehind } from '../../lib/version-skew'
import { useApprovalRules } from '../../stores/approval-rules'
import { useBots } from '../../stores/bots'
import { useConnection } from '../../stores/connection'
import { useMe } from '../../stores/me'
import { useSettings } from '../../stores/settings'
import { type ThemePreference, useUi } from '../../stores/ui'
import {
  type DaemonUpdate,
  dismissDaemonUpdate,
  updateDaemon,
  useUpdates
} from '../../stores/updates'
import { MemoryEditor } from '../bot-settings/memory'
import {
  ChoiceRow,
  DEFAULT_MEMORY_LIMIT,
  DEFAULT_SOUL_LIMIT,
  dividerClass,
  Group,
  Heading,
  LimitRow,
  Row
} from '../bot-settings/shared'
import { ConfirmUpdate, installTarget } from '../confirm-update'
import { UpdateEverythingGroup } from '../update-everything'

import { ComputerSettings } from './computer'
import { DefaultModelOptions, loadModelChoices, type ModelChoice } from './default-model'
import { DiagnosticsSettings } from './diagnostics'
import { ExperimentalSettings } from './experimental'
import { OPEN_SOURCE } from './licenses'
import { NotificationsSettings } from './notifications'
import { PluginsSettings } from './plugins'
import { PrivacySettings } from './privacy'
import { UsageSettings } from './usage'
import { VaultSettings } from './vault'
import { VoiceSettings } from './voice'

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** A short notice under a heading: a warning, or progress the user should know about. */
function Notice({
  children,
  role,
  tone = 'warning'
}: {
  children: React.ReactNode
  role?: 'alert' | 'status'
  tone?: 'danger' | 'warning'
}) {
  return (
    <p
      className={cn(
        'mb-5 rounded-[12px] px-4 py-3 text-[length:var(--text-secondary)]',
        tone === 'danger' ? 'bg-danger/10 text-danger' : 'bg-warning/10 text-warning'
      )}
      role={role}
    >
      {children}
    </p>
  )
}

function ErrorLine({ children }: { children: React.ReactNode }) {
  return (
    <p className="mt-3 text-[length:var(--text-secondary)] text-danger" role="alert">
      {children}
    </p>
  )
}

/** Complete settings body; the file route owns the surrounding window and navigation. */
export function SettingsPanel({ tab }: { tab: string }): React.JSX.Element {
  // The plugins table needs the room its columns take.
  const table = useUi(state => state.accessTable) && tab === 'plugins'

  return (
    <section
      aria-label={`${tab} settings`}
      // Diagnostics holds tables and charts; it takes the column's full measure.
      className={cn(
        settingsPageClass,
        (tab === 'computer' || tab === 'network') && 'max-w-[860px]',
        tab === 'diagnostics' && 'max-w-[820px]',
        // The table measures itself, so its own queries follow the page and not the window.
        table && '@container max-w-[860px]'
      )}
    >
      {tab === 'providers' && <ProvidersSettings />}
      {tab === 'plugins' && <PluginsSettings />}
      {tab === 'vault' && <VaultSettings />}
      {tab === 'computer' || tab === 'network' ? (
        <ComputerSettings pairing={<NetworkSettings />} startPairing={tab === 'network'} />
      ) : null}
      {tab === 'connect' && <ConnectSettings />}
      {tab === 'memory' && <MemorySettings />}
      {tab === 'usage' && <UsageSettings />}
      {tab === 'approvals' && <ApprovalsSettings />}
      {tab === 'voice' && <VoiceSettings />}
      {tab === 'notifications' && <NotificationsSettings />}
      {tab === 'appearance' && <AppearanceSettings />}
      {tab === 'updates' && <UpdatesSettings />}
      {tab === 'privacy' && <PrivacySettings />}
      {tab === 'about' && <AboutSettings />}
      {tab === 'diagnostics' && <DiagnosticsSettings />}
      {tab === 'experimental' && <ExperimentalSettings />}
    </section>
  )
}

export function MemorySettings() {
  const settings = useSettings(state => state.settings)
  const refresh = useSettings(state => state.refresh)
  const patch = useSettings(state => state.patch)
  const me = useMe(state => state.me)
  const [nameDraft, setNameDraft] = useState(me?.display_name ?? '')
  useEffect(() => setNameDraft(me?.display_name ?? ''), [me?.display_name])
  const [about, setAbout] = useState<Awaited<ReturnType<typeof userMemoryGet>> | null>(null)
  const [aboutError, setAboutError] = useState<string | null>(null)
  const [nameError, setNameError] = useState<string | null>(null)
  const [limitError, setLimitError] = useState<string | null>(null)
  useEffect(() => {
    void refresh()
    void userMemoryGet()
      .then(setAbout)
      .catch(cause => setAboutError(errorText(cause)))
  }, [refresh])

  // Bots report the limits in effect, so a new default reaches them at once.
  const setLimit = async (key: 'memory_char_limit' | 'soul_char_limit', limit: null | number) => {
    if (limit === null) {
      return
    }

    setLimitError(null)

    try {
      await patch({ [key]: limit })
      await useBots.getState().refresh()
    } catch (cause) {
      setLimitError(errorText(cause))
    }
  }

  const rename = (value: string) => {
    const name = value.trim()

    if (!name || name === me?.display_name) {
      return
    }

    setNameError(null)
    void useMe
      .getState()
      .rename(name)
      .catch(cause => setNameError(errorText(cause)))
  }

  return (
    <>
      <Heading description="About you goes to every bot you own. Each bot keeps its own memory in its settings.">
        Memory
      </Heading>
      <div className="space-y-8">
        {me?.can_rename ? (
          <div>
            <Group title="You">
              <Row
                control={
                  <Input
                    aria-label="Your name"
                    className="w-48"
                    maxLength={64}
                    onBlur={event => {
                      const value = event.target.value.trim() || me.display_name
                      setNameDraft(value)
                      rename(value)
                    }}
                    onChange={event => setNameDraft(event.target.value)}
                    onKeyDown={event => event.key === 'Enter' && event.currentTarget.blur()}
                    value={nameDraft}
                  />
                }
                description="Shown on your messages in rooms."
                title="Name"
              />
            </Group>
            {nameError ? <ErrorLine>{nameError}</ErrorLine> : null}
          </div>
        ) : null}
        <div>
          <p className="mb-2 px-1 text-[length:var(--text-meta)] font-medium text-muted">
            About you
          </p>
          {aboutError ? (
            <p className="text-danger" role="alert">
              {aboutError}
            </p>
          ) : about ? (
            <MemoryEditor
              cap={about.cap}
              label="About you"
              onSave={async text => setAbout(await userMemorySet(text))}
              placeholder="Your name, what you do, and how you like to be spoken to."

              value={about.text}
            />
          ) : (
            <SkeletonLines label="Loading memory" />
          )}
          <p className="mt-2 px-1 text-[length:var(--text-meta)] text-muted">
            Your name, what you do, and how you like to be spoken to. Only you write this.
          </p>
        </div>
        {settings && typeof settings.soul_char_limit === 'number' ? (
          <div>
            <Group
              footer="Both sit in every message a bot sends to its model, so longer ones cost more. A bot can have its own in its settings."
              title="Limits"
            >
              <LimitRow
                description="The most characters a bot's soul can hold."
                label="Soul limit"
                onSave={limit => setLimit('soul_char_limit', limit)}
                title="Soul"
                value={settings.soul_char_limit ?? DEFAULT_SOUL_LIMIT}
              />
              <LimitRow
                description="The most characters a bot's memory can hold."
                label="Memory limit"
                onSave={limit => setLimit('memory_char_limit', limit)}
                title="Memory"
                value={settings.memory_char_limit ?? DEFAULT_MEMORY_LIMIT}
              />
            </Group>
            {limitError ? <ErrorLine>{limitError}</ErrorLine> : null}
          </div>
        ) : null}
        <Group title="Dreaming">
          <Row
            control={
              <Switch
                aria-label="Enable dreaming globally"
                checked={settings?.dream_enabled ?? false}
                onCheckedChange={checked => void patch({ dream_enabled: checked })}
              />
            }
            description="Each day, every bot with dreaming on folds its conversations into its memory."
            title="Dreaming"
          />
          <Row
            control={
              <Input
                aria-label="Daily dream time"
                className="w-32"
                defaultValue={settings?.dream_time ?? '03:00'}
                onBlur={event => void patch({ dream_time: event.target.value })}
                type="time"
              />
            }
            description="When the daily pass runs, in the daemon's time zone."
            title="Dream time"
          />
        </Group>
      </div>
    </>
  )
}

/** The daemon's `last_error` after the owner revoked it on the Connect dashboard (services.rs). */
const REVOKED_REASON = 'Removed in Hex Connect'

export function ConnectSettings() {
  const [status, setStatus] = useState<Awaited<ReturnType<typeof connectStatus>> | null>(null)

  const [registration, setRegistration] = useState<Awaited<
    ReturnType<typeof connectRegisterStart>
  > | null>(null)

  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [statusError, setStatusError] = useState<string | null>(null)
  useEffect(() => {
    let stopped = false
    let timer: number | undefined

    const refresh = async () => {
      try {
        const next = await connectStatus()

        if (!stopped) {
          setStatus(next)
          setStatusError(null)
        }
      } catch {
        if (!stopped) {
          setStatusError('The daemon could not be reached.')
        }
      } finally {
        if (!stopped) {
          timer = window.setTimeout(() => void refresh(), 5000)
        }
      }
    }

    void refresh()

    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [])
  useEffect(() => {
    if (!registration) {
      return
    }

    let stopped = false

    const poll = async () => {
      try {
        const result = await connectRegisterPoll(registration.device_code)

        if (stopped) {
          return
        }

        if (result.status === 'approved') {
          setRegistration(null)
          setStatus(await connectStatus())
          setBusy(false)

          return
        }

        window.setTimeout(() => void poll(), Math.max(1, registration.interval) * 1000)
      } catch (cause) {
        if (!stopped) {
          setError(errorText(cause))
          setBusy(false)
        }
      }
    }

    const timer = window.setTimeout(() => void poll(), Math.max(1, registration.interval) * 1000)

    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [registration])
  const open = (url: string) => (getBridge() ? getBridge()?.openExternal(url) : undefined)

  const external = (url: string, text: string) => (
    <a
      className="text-accent hover:underline"
      href={url}
      onClick={event => {
        if (getBridge()) {
          event.preventDefault()
          void open(url)
        }
      }}
      rel="noreferrer"
      target="_blank"
    >
      {text}
    </a>
  )

  return (
    <>
      <Heading description="Reach this daemon from outside your network. Chat traffic never passes through Connect.">
        Hex Connect
      </Heading>
      {status?.registered ? (
        <Group
          footer={
            <>
              Open the address in any browser and sign in with Hex Connect. Manage this daemon and
              your signed-in apps at{' '}
              {external(
                `${connectBaseUrl()}/connect`,
                connectBaseUrl().replace(/^https?:\/\//, '')
              )}
              .
            </>
          }
          title="This daemon"
        >
          <Row
            control={external(`https://${status.tunnel_hostname}`, status.tunnel_hostname ?? '')}
            title="Address"
          />
          <Row
            control={
              <span className="text-[length:var(--text-secondary)] text-muted">
                {status.tunnel_running ? 'Running' : 'Stopped'}
              </span>
            }
            title="Tunnel"
          />
          <Row
            control={
              <Button
                onClick={() =>
                  void connectDisconnect().then(() => setStatus({ ...status, registered: false }))
                }
                size="sm"
                variant="danger"
              >
                Disconnect
              </Button>
            }
            description="Removes this daemon from your Hex Connect account."
            title="Disconnect"
          />
        </Group>
      ) : registration ? (
        <Group title="Sign in">
          <div className="px-4 py-5 text-center">
            <p className="text-[length:var(--text-secondary)] text-muted">
              Open the verification page and enter this code.
            </p>
            <p className="mt-3 font-mono text-[28px] tracking-[0.2em]">{registration.user_code}</p>
            <div className="mt-4">
              {getBridge() ? (
                <Button onClick={() => void open(registration.verify_url)} variant="primary">
                  Open verification page
                </Button>
              ) : (
                <a className="text-accent underline" href={registration.verify_url}>
                  {registration.verify_url}
                </a>
              )}
            </div>
            <p className="mt-4 text-[length:var(--text-secondary)] text-muted">
              Waiting for approval…
            </p>
          </div>
        </Group>
      ) : (
        <Group>
          <Row
            control={
              <Button
                busy={busy}
                onClick={() => {
                  setBusy(true)
                  void connectRegisterStart()
                    .then(setRegistration)
                    .catch(cause => {
                      setError(errorText(cause))
                      setBusy(false)
                    })
                }}
                variant="primary"
              >
                Sign in and register
              </Button>
            }
            description={
              status?.last_error === REVOKED_REASON
                ? `${REVOKED_REASON}. Sign in to register it again.`
                : 'Sign in to get an address for this daemon.'
            }
            title="Not connected"
          />
        </Group>
      )}
      {error || statusError ? <ErrorLine>{error ?? statusError}</ErrorLine> : null}
      {status?.registered && status.last_error ? (
        <ErrorLine>{connectStatusMessage(status.last_error)}</ErrorLine>
      ) : null}
      {status?.registered && status.identity_error ? (
        <ErrorLine>{connectStatusMessage(status.identity_error, true)}</ErrorLine>
      ) : null}
    </>
  )
}

type ProviderRowState = { busy: boolean; draft: string; open: boolean; result: null | string }

const idleRow: ProviderRowState = { busy: false, draft: '', open: false, result: null }

export function ProvidersSettings(): React.JSX.Element {
  const providers = useSettings(state => state.providers)
  const refresh = useSettings(state => state.refreshProviders)
  const setKey = useSettings(state => state.setProviderKey)
  const clearKey = useSettings(state => state.clearProviderKey)
  const [query, setQuery] = useState('')
  useEffect(() => {
    void refresh()
  }, [refresh])

  const needle = query.trim().toLowerCase()

  // The server row also answers to the servers it names, such as Ollama.
  const visible = providers.filter(
    provider =>
      !needle ||
      `${provider.label} ${provider.id} ${provider.id === SERVER_PROVIDER ? SERVER_DESCRIPTION : ''}`
        .toLowerCase()
        .includes(needle)
  )

  // A row moves to Your providers as soon as it connects. Its open editor, typed key,
  // pending request and last result live here, so they survive the move.
  const [rows, setRows] = useState<Record<string, ProviderRowState>>({})

  const rowState = (id: string) => rows[id] ?? idleRow

  const updateRow = (id: string, patch: Partial<ProviderRowState>) =>
    setRows(current => ({ ...current, [id]: { ...(current[id] ?? idleRow), ...patch } }))

  // Adding a server never connects the row that offers it, so it stays on
  // top of the providers still to add.
  const adds = (provider: Provider) => provider.id === SERVER_PROVIDER
  const connected = visible.filter(provider => provider.configured === true && !adds(provider))

  const rest = [
    ...visible.filter(adds),
    ...visible.filter(provider => provider.configured !== true && !adds(provider))
  ]

  const row = (provider: Provider) =>
    adds(provider) ? (
      <AddServerRow
        key={provider.id}
        open={rowState(provider.id).open}
        refresh={refresh}
        setOpen={open => updateRow(provider.id, { open })}
      />
    ) : provider.server ? (
      <ServerRow
        key={provider.id}
        open={rowState(provider.id).open}
        provider={provider}
        refresh={refresh}
        setOpen={open => updateRow(provider.id, { open })}
      />
    ) : isSubscription(provider) ? (
      <SubscriptionRow
        clearKey={clearKey}
        key={provider.id}
        open={rowState(provider.id).open}
        provider={provider}
        refresh={refresh}
        setOpen={open => updateRow(provider.id, { open })}
      />
    ) : (
      <ProviderRow
        clearKey={clearKey}
        key={provider.id}
        provider={provider}
        setKey={setKey}
        state={rowState(provider.id)}
        update={patch => updateRow(provider.id, patch)}
      />
    )

  return (
    <>
      <Heading description="The model providers your bots can use. Usage is billed by them; Hexbot includes no credits.">
        Providers
      </Heading>
      <div className="space-y-8">
        <label className="relative block">
          <Search
            className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-muted"
            size={15}
          />
          <Input
            aria-label="Search providers"
            className="rounded-full pl-9"
            onChange={event => setQuery(event.target.value)}
            placeholder="Search providers"
            value={query}
          />
        </label>
        {connected.length ? (
          <Group title={PROVIDERS_SAVED_TITLE}>{connected.map(row)}</Group>
        ) : null}
        {!needle ? <DefaultModels /> : null}
        {rest.length ? (
          <Group title={connected.length ? 'More providers' : 'All providers'}>
            {rest.map(row)}
          </Group>
        ) : null}
        {!visible.length ? (
          <p className="px-1 text-[length:var(--text-secondary)] text-muted">
            No provider matches that.
          </p>
        ) : null}
      </div>
    </>
  )
}

/** One provider in the list: the name and state, a control, and details on click. */
function ExpandableRow({
  children,
  control,
  description,
  expanded,
  onToggle,
  title
}: {
  children: React.ReactNode
  control?: React.ReactNode
  description: React.ReactNode
  expanded: boolean
  onToggle: () => void
  title: string
}) {
  return (
    <div>
      <div className="flex min-h-[52px] items-center gap-4 px-4 py-2.5">
        <button
          aria-expanded={expanded}
          className="min-w-0 flex-1 text-left outline-none"
          onClick={onToggle}
          type="button"
        >
          <span className="block text-[length:var(--text-body)]">{title}</span>
          <span className="mt-0.5 block text-[length:var(--text-secondary)] text-muted">
            {description}
          </span>
        </button>
        {control}
        <ChevronDown
          aria-hidden
          className={cn(
            'shrink-0 text-muted transition-transform duration-[var(--hex-motion-fast)]',
            expanded && 'rotate-180'
          )}
          size={15}
        />
      </div>
      {expanded ? <div className="hex-fade px-4 pt-1 pb-4">{children}</div> : null}
    </div>
  )
}

function SubscriptionRow({
  clearKey,
  open,
  provider,
  refresh,
  setOpen
}: {
  clearKey: (provider: string) => Promise<void>
  open: boolean
  provider: Provider
  refresh: () => Promise<void>
  setOpen: (open: boolean) => void
}) {
  return (
    <ExpandableRow
      control={
        provider.configured ? (
          <Chip tone="success">Signed in</Chip>
        ) : (
          <Button onClick={() => setOpen(true)} size="sm">
            Sign in
          </Button>
        )
      }
      description={
        provider.configured ? 'Subscription' : 'Subscription, sign in through your browser'
      }
      expanded={open}
      onToggle={() => setOpen(!open)}
      title={provider.label}
    >
      {provider.configured ? (
        <Button
          aria-label={`Sign out of ${provider.label}`}
          onClick={() => void clearKey(provider.id)}
          size="sm"
          variant="ghost"
        >
          Sign out
        </Button>
      ) : (
        <ProviderPanel onConfigured={refresh} provider={provider} />
      )}
    </ExpandableRow>
  )
}

/** The row that adds an OpenAI-compatible server, such as Ollama on this network. */
function AddServerRow({
  open,
  refresh,
  setOpen
}: {
  open: boolean
  refresh: () => Promise<void>
  setOpen: (open: boolean) => void
}) {
  return (
    <ExpandableRow
      control={
        open ? null : (
          <Button onClick={() => setOpen(true)} size="sm">
            Add
          </Button>
        )
      }
      description={SERVER_DESCRIPTION}
      expanded={open}
      onToggle={() => setOpen(!open)}
      title={SERVER_TITLE}
    >
      <ServerForm
        onSaved={async () => {
          setOpen(false)
          await refresh()
        }}
      />
    </ExpandableRow>
  )
}

const SERVER_STATUS_TONES = {
  checking: 'neutral',
  connected: 'success',
  unreachable: 'danger'
} as const

/**
 * A server the user added: whether it answers now, its address, and the form
 * to change or remove it.
 */
function ServerRow({
  open,
  provider,
  refresh,
  setOpen
}: {
  open: boolean
  provider: Provider
  refresh: () => Promise<void>
  setOpen: (open: boolean) => void
}) {
  const refreshSettings = useSettings(state => state.refresh)
  const { id, server } = provider
  const address = server?.editable ? server.base_url : null
  const [status, setStatus] = useState<ServerStatus>('checking')
  // Counts saves, as one that changes nothing here still reached the server.
  const [saves, setSaves] = useState(0)

  useEffect(() => {
    if (!address) {
      return
    }

    let current = true
    setStatus('checking')
    providersServerTest({ base_url: address, id }).then(
      () => current && setStatus('connected'),
      () => current && setStatus('unreachable')
    )

    return () => {
      current = false
    }
  }, [address, id, saves])

  return (
    <ExpandableRow
      control={
        address ? (
          <Chip tone={SERVER_STATUS_TONES[status]}>{SERVER_STATUS_LABELS[status]}</Chip>
        ) : (
          <Chip>Saved</Chip>
        )
      }
      description={serverSubtitle(provider)}
      expanded={open}
      onToggle={() => setOpen(!open)}
      title={provider.label}
    >
      {provider.server?.editable ? (
        <ServerForm
          onRemoved={async () => {
            await refresh()
            // The daemon drops a default or fallback model that ran on it.
            await refreshSettings()
          }}
          onSaved={async () => {
            await refresh()
            setSaves(count => count + 1)
          }}
          server={provider}
        />
      ) : (
        <p className="text-[length:var(--text-secondary)] text-muted">
          Set in the daemon&apos;s config.yaml. Change it there, then refresh this page.
        </p>
      )}
    </ExpandableRow>
  )
}

/** Every model on a connected provider, as `provider/model` choices. */
function useModelChoices() {
  const providers = useSettings(state => state.providers)
  const [choices, setChoices] = useState<ModelChoice[]>([])
  useEffect(() => {
    let current = true
    const configured = providers.filter(item => item.configured === true)
    void loadModelChoices(configured).then(list => current && setChoices(list))

    return () => {
      current = false
    }
  }, [providers])

  return choices
}

function DefaultModels() {
  const settings = useSettings(state => state.settings)
  const refresh = useSettings(state => state.refresh)
  const save = useSettings(state => state.patch)
  const [error, setError] = useState<null | string>(null)
  const choices = useModelChoices()
  useEffect(() => {
    void refresh()
  }, [refresh])

  const patch = async (changes: Partial<Settings>, expectedModel?: string) => {
    setError(null)

    try {
      await save(changes, expectedModel)
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  return (
    <Group
      footer={
        error ? (
          <span className="text-danger" role="alert">
            {error}
          </span>
        ) : (
          'New bots start with these settings. All bots can use the fallback if their provider fails.'
        )
      }
      title="Defaults"
    >
      <Row
        control={
          <div className="w-[min(260px,42vw)]">
            <Select
              label="Default model"
              onValueChange={value =>
                void patch({ default_model: value === '__none__' ? null : value })
              }
              options={[{ label: 'No default', value: '__none__' }, ...choices]}
              value={settings?.default_model ?? '__none__'}
            />
          </div>
        }
        title="Default model"
      />
      <DefaultModelOptions
        model={choices.find(item => item.value === settings?.default_model)?.model}
        onChange={changes => void patch(changes, settings?.default_model ?? undefined)}
        settings={settings}
      />
      <Row
        control={
          <div className="w-[min(260px,42vw)]">
            <Select
              label="Fallback model"
              onValueChange={value =>
                void patch({ fallback_model: value === '__none__' ? null : value })
              }
              options={[
                { label: 'None', value: '__none__' },
                ...choices.filter(item => item.value !== settings?.default_model)
              ]}
              placeholder="None"
              value={settings?.fallback_model ?? '__none__'}
            />
          </div>
        }
        title="Fallback"
      />
    </Group>
  )
}

function ProviderRow({
  clearKey,
  provider,
  setKey,
  state,
  update
}: {
  clearKey: (provider: string) => Promise<void>
  provider: Provider
  setKey: (provider: string, key: string) => Promise<void>
  state: ProviderRowState
  update: (patch: Partial<ProviderRowState>) => void
}) {
  const { busy, draft: key, open, result } = state
  const setDraft = (value: string) => update({ draft: value })
  const setBusy = (value: boolean) => update({ busy: value })
  const setOpen = (value: boolean) => update({ open: value })
  const setResult = (value: null | string) => update({ result: value })

  const save = async () => {
    setBusy(true)
    setResult(null)

    try {
      await setKey(provider.id, key)
      setDraft('')
      setResult('Key saved.')
    } catch (error) {
      setResult(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  const test = async () => {
    setBusy(true)
    setResult(null)

    try {
      if (key) {
        await setKey(provider.id, key)
      }

      const models = await modelsList(provider.id)
      setResult(`${models.all.length} models available.`)
      setDraft('')
    } catch (error) {
      setResult(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  if (!supportsApiKey(provider)) {
    return (
      <ExpandableRow
        description="Configured on the daemon"
        expanded={open}
        onToggle={() => setOpen(!open)}
        title={provider.label}
      >
        <ProviderPanel onConfigured={() => Promise.resolve()} provider={provider} />
      </ExpandableRow>
    )
  }

  return (
    <ExpandableRow
      control={
        provider.configured ? (
          <Chip tone="success">Connected</Chip>
        ) : (
          <Button onClick={() => setOpen(true)} size="sm">
            Add key
          </Button>
        )
      }
      description={provider.configured ? 'API key saved' : 'Needs an API key'}
      expanded={open}
      onToggle={() => setOpen(!open)}
      title={provider.label}
    >
      <form
        className="flex flex-wrap gap-2"
        onSubmit={event => {
          event.preventDefault()
          void save()
        }}
      >
        <Input
          aria-label={`${provider.label} API key`}
          autoFocus
          className="min-w-56 flex-1 font-mono text-[length:var(--text-secondary)]"
          onChange={event => setDraft(event.target.value)}
          placeholder={provider.configured ? 'Replace the saved key' : 'API key'}
          type="password"
          value={key}
        />
        <Button busy={busy} disabled={!key} type="submit" variant="primary">
          Save
        </Button>
        <Button busy={busy} onClick={() => void test()}>
          Test
        </Button>
      </form>
      <div className="mt-2 flex min-h-5 items-center justify-between gap-3">
        {result ? (
          <p className="text-[length:var(--text-secondary)] text-muted" role="status">
            {result}
          </p>
        ) : (
          <span />
        )}
        {provider.configured ? (
          <Button
            aria-label={`Remove ${provider.label} key`}
            onClick={() => void clearKey(provider.id)}
            size="sm"
            variant="ghost"
          >
            Remove key
          </Button>
        ) : null}
      </div>
    </ExpandableRow>
  )
}

export function NetworkSettings(): React.JSX.Element {
  const network = useSettings(state => state.network)
  const devices = useSettings(state => state.devices)
  const refreshNetwork = useSettings(state => state.refreshNetwork)
  const refreshDevices = useSettings(state => state.refreshDevices)
  const setLan = useSettings(state => state.setLanEnabled)
  const revoke = useSettings(state => state.revokeDevice)
  const [code, setCode] = useState<PairingCode | null>(null)
  const [creating, setCreating] = useState(false)
  const [revoking, setRevoking] = useState(false)
  const [copied, setCopied] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [reconnecting, setReconnecting] = useState(false)
  const connectionStatus = useConnection(state => state.status)
  const target = useConnection(state => state.target)
  const sawDisconnect = useRef(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!reconnecting) {
      return
    }

    if (connectionStatus !== 'connected') {
      sawDisconnect.current = true
    } else if (sawDisconnect.current) {
      setReconnecting(false)
      sawDisconnect.current = false
      setCode(null)
      void Promise.all([refreshNetwork(), refreshDevices()]).catch(cause =>
        setError(errorText(cause))
      )
    }
  }, [connectionStatus, refreshDevices, refreshNetwork, reconnecting])
  useEffect(() => {
    void Promise.all([refreshNetwork(), refreshDevices()]).catch(cause =>
      setError(errorText(cause))
    )
  }, [refreshDevices, refreshNetwork])
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)

    return () => window.clearInterval(timer)
  }, [])

  const seconds = code
    ? Math.max(
        0,
        Math.ceil((code.expires_at * (code.expires_at < 10_000_000_000 ? 1000 : 1) - now) / 1000)
      )
    : 0

  const createLink = async () => {
    setCreating(true)
    setError(null)
    setCopied(false)
    setCode(null)

    try {
      setCode(await pairingCode())
      setNow(Date.now())
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setCreating(false)
    }
  }

  const copyLink = async () => {
    if (!code || seconds === 0) {
      return
    }

    setError(null)

    try {
      await navigator.clipboard.writeText(code.link)
      setCopied(true)
    } catch {
      setError('Could not copy the link. Select the link below and copy it manually.')
    }
  }

  const revokeClients = async (ids: string[]) => {
    setRevoking(true)
    setError(null)

    try {
      await Promise.all(ids.map(id => revoke(id)))
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setRevoking(false)
    }
  }

  const toggle = async (enabled: boolean) => {
    setError(null)
    setReconnecting(true)

    try {
      // Preserve this browser's access before the listener begins requiring
      // authentication. The existing pairing endpoint sets an HttpOnly cookie.
      if (enabled && !getBridge() && target?.kind === 'local') {
        const origin = new URL(targetOrigin(target))
        const pairing = await pairingCode()
        await pairWithDaemon(
          origin.hostname,
          Number(origin.port || 80),
          pairing.code,
          defaultDeviceName()
        )
      }

      await setLan(enabled)
    } catch (cause) {
      setReconnecting(false)
      setError(errorText(cause))
    }
  }

  return (
    <>
      <Heading description="Pair a phone, browser or computer over your local network. Pairing alone shares nothing with bots.">
        Pair a device
      </Heading>
      {reconnecting ? (
        <Notice role="status">
          Reconnecting to the daemon at its new address. Running bot turns continue.
        </Notice>
      ) : null}
      {error ? (
        <Notice role="alert" tone="danger">
          {error}
        </Notice>
      ) : null}
      <div className="space-y-8">
        <Group>
          <Row
            control={
              <Switch
                aria-label="Allow other devices on this network"
                checked={network?.lan_enabled ?? false}
                disabled={reconnecting}
                onCheckedChange={checked => void toggle(checked)}
              />
            }
            description="Direct LAN HTTP does not encrypt sign-ins or chat. Use Tailscale or HTTPS on untrusted networks."
            title="Allow other devices on this network"
          />
          {network?.lan_enabled ? (
            <Row
              control={
                <ul className="text-right font-mono text-[length:var(--text-secondary)] text-muted">
                  {network.addresses.map(address => (
                    <li key={address}>
                      {address}:{network.port}
                    </li>
                  ))}
                </ul>
              }
              title="Addresses"
            />
          ) : null}
        </Group>
        <Group
          action={
            <div className="flex gap-1.5">
              <Button
                className="text-danger hover:text-danger"
                disabled={revoking || !devices.some(device => !device.current)}
                onClick={() =>
                  void revokeClients(
                    devices.filter(device => !device.current).map(device => device.id)
                  )
                }
                size="sm"
                variant="ghost"
              >
                Revoke others
              </Button>
              <Button
                busy={creating}
                disabled={!network?.lan_enabled || reconnecting || connectionStatus !== 'connected'}
                icon={<Plus size={14} />}
                onClick={() => void createLink()}
                size="sm"
                variant="primary"
              >
                Create link
              </Button>
            </div>
          }
          footer={
            network?.lan_enabled
              ? undefined
              : 'Turn on network access above to create a link for another client.'
          }
          title="Paired clients"
        >
          {devices.map(device => (
            <Row
              control={
                device.current ? (
                  <Chip>This device</Chip>
                ) : (
                  <Button
                    disabled={revoking}
                    onClick={() => void revokeClients([device.id])}
                    size="sm"
                    variant="ghost"
                  >
                    Revoke
                  </Button>
                )
              }
              description={`${device.platform} · Last seen ${formatDate(device.last_seen_at)}`}
              key={device.id}
              title={
                <span className="flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className={cn(
                      'size-2 shrink-0 rounded-full',
                      device.current ? 'bg-success' : 'bg-foreground/20'
                    )}
                  />
                  <span className="break-words">{device.name}</span>
                </span>
              }
            />
          ))}
          {devices.length === 0 ? (
            <Row title={<span className="text-muted">No paired devices yet.</span>} />
          ) : null}
        </Group>
        {code && network?.lan_enabled && !reconnecting ? (
          <Group title="Pair another client">
            <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-4">
              <div>
                <p className="font-mono text-[28px] tracking-[0.2em]">{code.code}</p>
                <p className="mt-1 text-[length:var(--text-secondary)] text-muted" role="status">
                  {seconds > 0
                    ? `Single-use link. Expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
                    : 'This link has expired. Create a new link to pair a device.'}
                </p>
              </div>
              {seconds > 0 ? <PairingQr link={code.link} /> : null}
            </div>
            <div className="flex flex-wrap gap-2 px-4 py-3">
              <Input
                aria-label="Pairing link"
                className="min-w-0 flex-1 font-mono text-[length:var(--text-secondary)]"
                onFocus={event => event.target.select()}
                readOnly
                value={code.link}
              />
              <Button
                disabled={seconds === 0}
                icon={<Copy size={14} />}
                onClick={() => void copyLink()}
              >
                {copied ? 'Copied' : 'Copy link'}
              </Button>
            </div>
          </Group>
        ) : null}
      </div>
    </>
  )
}

function PairingQr({ link }: { link: string }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    if (canvas.current) {
      void QRCode.toCanvas(canvas.current, link, { margin: 1, width: 132 })
    }
  }, [link])

  return <canvas aria-label="Pairing QR code" className="rounded-[10px]" ref={canvas} />
}

function formatDate(value: null | number): string {
  return value ? new Date(value * (value < 10_000_000_000 ? 1000 : 1)).toLocaleString() : 'never'
}

/** The review model choice that means no model of its own. */
const OWN_MODEL = '__own__'

function ApprovalRulesSection({
  kind,
  placeholder,
  title,
  footer
}: {
  footer: string
  kind: 'allow' | 'ask'
  placeholder: string
  title: string
}): React.JSX.Element {
  const rules = useApprovalRules(state => state.rules)
  const add = useApprovalRules(state => state.add)
  const remove = useApprovalRules(state => state.remove)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<null | string>(null)

  const items = rules.filter(rule => rule.kind === kind)

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    const trimmed = draft.trim()

    if (!trimmed || saving) {
      return
    }

    setSaving(true)
    setError(null)

    try {
      await add(kind, trimmed)
      setDraft('')
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div>
      <Group footer={footer} title={title}>
        {items.map(rule => (
          <Row
            control={
              <Button
                aria-label={`Remove rule ${rule.text}`}
                className="rounded-full text-muted hover:bg-danger/10 hover:text-danger"
                onClick={() => {
                  setError(null)
                  void remove(rule.id).catch(caught => setError(errorText(caught)))
                }}
                size="sm"
                variant="ghost"
              >
                Remove
              </Button>
            }
            description={
              rule.source === 'card' ? (
                <span className="text-[length:var(--text-meta)]">Saved from Always allow</span>
              ) : undefined
            }
            key={rule.id}
            title={rule.text}
          />
        ))}
        <form
          className="flex min-h-[50px] items-center gap-2.5 px-4 py-2 transition-colors duration-[var(--hex-motion-fast)] first:rounded-t-2xl last:rounded-b-2xl focus-within:bg-foreground/[0.025]"
          onSubmit={event => void submit(event)}
        >
          <Plus aria-hidden className="shrink-0 text-muted/80" size={15} />
          <input
            aria-label={`Add ${title.toLowerCase()} rule`}
            className="min-w-0 flex-1 bg-transparent py-1 text-[length:var(--text-body)] text-foreground outline-none placeholder:text-muted/75"
            onChange={event => setDraft(event.target.value)}
            placeholder={placeholder}
            value={draft}
          />
          <Button
            className="rounded-full"
            disabled={!draft.trim() || saving}
            size="sm"
            type="submit"
            variant={draft.trim() ? 'primary' : 'secondary'}
          >
            Add
          </Button>
        </form>
      </Group>
      {error ? <ErrorLine>{error}</ErrorLine> : null}
    </div>
  )
}

export function ApprovalsSettings(): React.JSX.Element {
  const role = useMe(state => state.me?.role)
  const settings = useSettings(state => state.settings)
  const refresh = useSettings(state => state.refresh)
  const patch = useSettings(state => state.patch)
  const [info, setInfo] = useState<DaemonInfo | undefined>(undefined)
  const refreshProviders = useSettings(state => state.refreshProviders)
  const refreshRules = useApprovalRules(state => state.refresh)
  const rulesSupported = useApprovalRules(state => state.supported)
  const choices = useModelChoices()
  const reviewModel = settings?.review_model ?? OWN_MODEL
  const target = useConnection(state => state.target)
  const epoch = useConnection(state => state.epoch)
  const connects = useConnection(state => state.connects)
  useEffect(() => {
    void refresh()
    // The review model picker lists the connected providers' models. Without
    // them it still shows the saved choice.
    void refreshProviders().catch(() => {})
    void refreshRules().catch(() => {})
    // Without daemon info, as from an older daemon, there is nothing to warn about.
    void daemonInfo()
      .then(setInfo)
      .catch(() => {})

    return () => useApprovalRules.setState({ loaded: false })
  }, [refresh, refreshProviders, refreshRules, target, epoch, connects])

  return (
    <>
      <Heading description="Choose when Hexbot asks before a bot acts. Bots and rooms can override it.">
        Approvals
      </Heading>
      {info && !info.interactive_approvals && info.sandbox !== null ? (
        <Notice role="status">
          This daemon is older than the app and still uses its previous approval rules. Update the
          daemon for routine file and network access in chats and rooms.
        </Notice>
      ) : null}
      {info?.approvals === 'sandbox' && info.sandbox === null ? (
        <Notice role="status">
          {info.platform === 'windows'
            ? "The Windows sandbox is unavailable, so Auto and Manual refuse local commands, code runs, and file tools, including approved full access; scheduled scripts, local Computer Use (this computer and the bots' computer), and Vault fills do not run in any mode. Bypass has no sandbox or credential protection."
            : 'No OS sandbox is available, so Manual and Auto ask before every shell command and code run on this computer. Install bubblewrap on the computer running the daemon, then restart the daemon to restore isolation.'}
        </Notice>
      ) : null}
      <div className="space-y-8">
        <Group title="Mode">
          <div aria-label="Approval mode" className={dividerClass} role="radiogroup">
            {approvalModes(role, settings?.approval_mode, info?.interactive_approvals).map(mode => (
              <ChoiceRow
                checked={settings?.approval_mode === mode.value}
                description={mode.description}
                key={mode.value}
                onSelect={() => void patch({ approval_mode: mode.value })}
                title={mode.label}
              />
            ))}
          </div>
        </Group>
        {/* A daemon from before the review model has no such setting. */}
        {settings && 'review_model' in settings ? (
          <Group
            footer="In Auto, this model checks actions that need review for every bot."
            title="Review"
          >
            <Row
              control={
                <div className="w-[min(260px,42vw)]">
                  <Select
                    label="Review model"
                    onValueChange={value =>
                      void patch({ review_model: value === OWN_MODEL ? null : value })
                    }
                    options={[
                      { label: "Each bot's own model", value: OWN_MODEL },
                      ...choices,
                      // The saved model stays listed while its provider's models load.
                      ...(choices.some(item => item.value === reviewModel) ||
                      reviewModel === OWN_MODEL
                        ? []
                        : [{ label: reviewModel, value: reviewModel }])
                    ]}
                    value={reviewModel}
                  />
                </div>
              }
              title="Review model"
            />
          </Group>
        ) : null}
        {rulesSupported && (info?.approval_rules === true || info === undefined) ? (
          <>
            <ApprovalRulesSection
              footer="Clicking Always allow on an Auto approval card adds a rule here so similar steps run without asking."
              kind="allow"
              placeholder="e.g. Push feature branches to GitHub"
              title="Allow automatically"
            />
            <ApprovalRulesSection
              footer="Always ask before reviewed steps matching these rules (commands on the bots' computer aren't reviewed in Auto). Ask first rules win if an Allow automatically rule also matches."
              kind="ask"
              placeholder="e.g. Before pushing to main or deleting files"
              title="Ask first"
            />
          </>
        ) : null}
      </div>
    </>
  )
}

export function AppearanceSettings(): React.JSX.Element {
  const theme = useUi(state => state.theme)
  const setTheme = useUi(state => state.setTheme)
  const floatingBot = useUi(state => state.floatingBot)
  const setFloatingBot = useUi(state => state.setFloatingBot)

  return (
    <>
      <Heading description="How this window looks.">Appearance</Heading>
      <Group>
        <Row
          control={
            <div
              aria-label="Theme"
              className="inline-flex gap-0.5 rounded-full bg-foreground/[0.06] p-0.5"
              role="radiogroup"
            >
              {(['system', 'light', 'dark'] as ThemePreference[]).map(item => (
                <button
                  aria-checked={theme === item}
                  className={cn(
                    'h-7 min-w-[72px] rounded-full px-3 text-[length:var(--text-secondary)] capitalize outline-none transition-colors focus-visible:ring-2 focus-visible:ring-accent/50',
                    theme === item
                      ? 'bg-background text-foreground shadow-card'
                      : 'text-muted hover:text-foreground'
                  )}
                  key={item}
                  onClick={() => setTheme(item)}
                  role="radio"
                  type="button"
                >
                  {item}
                </button>
              ))}
            </div>
          }
          description="System follows the computer's setting."
          title="Theme"
        />
        {getBridge()?.floatingBot && (
          <Row
            control={
              <Switch
                aria-label="Floating primary bot"
                checked={floatingBot}
                onCheckedChange={setFloatingBot}
              />
            }
            description="Click the floating face to select a window or area. Type a message and press Enter to send it and open the mini chat."
            title="Floating primary bot"
          />
        )}
      </Group>
    </>
  )
}

const UPDATE_CHANNELS: { label: string; value: UpdateChannel }[] = [
  { label: 'Stable', value: 'stable' },
  { label: 'Nightly', value: 'nightly' }
]

function checkedAtLabel(at: null | string): string {
  const time = at ? new Date(at) : null

  if (!time || Number.isNaN(time.getTime())) {
    return ''
  }

  return ` Checked at ${time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`
}

export function updateLabel(state: null | UpdateState): string {
  if (!state) {
    return 'Not checked yet.'
  }

  switch (state.status) {
    case 'disabled':
      return state.message ?? 'Updates are off.'

    case 'checking':
      return 'Checking for updates…'

    case 'available':
      return `Version ${state.availableVersion} is available.`

    case 'downloading':
      return `Downloading version ${state.availableVersion}… ${state.percent ?? 0}%`

    case 'downloaded':
      return `Version ${state.downloadedVersion} is downloaded. Restart to install it.`

    case 'installing':
      return `Installing version ${state.downloadedVersion}. Hexbot restarts when it is done.`

    case 'error':
      return `${state.errorContext === 'download' ? 'Download' : state.errorContext === 'install' ? 'Install' : 'Update check'} failed: ${state.message ?? 'unknown error'}`

    case 'up-to-date':
      return `Up to date.${checkedAtLabel(state.checkedAt)}`

    default:
      return 'Not checked yet.'
  }
}

const DAEMON_STAGES: Record<DaemonUpdate['status'], string> = {
  checking: 'Checking for the update…',
  downloading: 'Downloading…',
  failed: 'Failed.',
  idle: 'Waiting…',
  installing: 'Installing…',
  requested: 'Asking the daemon…',
  restarting: 'Restarting the daemon…',
  staged: 'Downloaded. Waiting to restart…',
  'up-to-date': 'Nothing to install.'
}

export function daemonUpdateLabel(update: DaemonUpdate): string {
  if (update.status === 'failed') {
    return `Daemon update failed: ${update.message ?? 'unknown error'}`
  }

  const stage = DAEMON_STAGES[update.status]

  return update.status === 'downloading' && update.percent !== null
    ? `${stage} ${update.percent}%`
    : stage
}

function DaemonUpdates({ appVersion }: { appVersion: null | string }): React.JSX.Element {
  const daemon = useConnection(state => state.daemon)
  const update = useUpdates(state => state.daemon)

  if (!daemon) {
    return (
      <Group title="Daemon">
        <Row title={<span className="text-muted">Not connected to a daemon.</span>} />
      </Group>
    )
  }

  const behind = daemonBehind(appVersion, daemon.version)
  const canUpdate = Boolean(daemon.update_capability)

  const title = (
    <>
      {daemon.daemon_name} runs <strong className="font-semibold">{daemon.version}</strong>
    </>
  )

  if (update) {
    return (
      <Group title="Daemon">
        <Row
          control={
            update.status === 'failed' ? (
              <>
                {canUpdate && appVersion ? (
                  <Button onClick={() => void updateDaemon(appVersion)} size="sm" variant="primary">
                    Try again
                  </Button>
                ) : null}
                <Button onClick={dismissDaemonUpdate} size="sm">
                  Dismiss
                </Button>
              </>
            ) : undefined
          }
          description={<span role="status">{daemonUpdateLabel(update)}</span>}
          title={title}
        />
      </Group>
    )
  }

  return (
    <Group
      footer={
        appVersion && behind && canUpdate
          ? daemon.update_capability === 'desktop'
            ? `The Hexbot app on ${daemon.daemon_name} downloads the update, then closes and reopens on the new version. Bots stop while it restarts.`
            : 'The daemon downloads the new version, installs it, and restarts. Bots stop while it restarts.'
          : undefined
      }
      title="Daemon"
    >
      <Row
        control={
          appVersion && behind && canUpdate ? (
            <Button onClick={() => void updateDaemon(appVersion)} size="sm" variant="primary">
              Update daemon
            </Button>
          ) : undefined
        }
        description={
          !appVersion
            ? 'Updates are handled by the app running this browser.'
            : !behind
              ? 'The daemon is up to date with this app.'
              : canUpdate
                ? `This app is ${appVersion}. The daemon can update itself to match.`
                : `This app is ${appVersion}. This daemon cannot update itself; update Hexbot on ${daemon.daemon_name} by hand.`
        }
        title={title}
      />
    </Group>
  )
}

function HexbotOSUpdates() {
  const [row, setRow] = useState<HexbotOSRow>()
  useEffect(
    () => watchHexbotOS((method, params, timeout) => rpcCall(method, params, 0, timeout), setRow),
    []
  )

  if (!row) {
    return null
  }

  return (
    <Group
      footer="HexbotOS checks daily. Updates keep your bots and chats and never restart the PC automatically."
      title="Operating system"
    >
      <Row
        control={
          row.install ? (
            <Button
              busy={row.busy}
              disabled={row.busy}
              onClick={row.install}
              size="sm"
              variant="primary"
            >
              Update
            </Button>
          ) : null
        }
        description={row.message}
        title={row.title}
      />
    </Group>
  )
}

export function UpdatesSettings(): React.JSX.Element {
  const bridge = getBridge()
  // A daemon with Update everything updates every machine from here.
  const supported = useConnection(state => Boolean(state.daemon?.app_updates))

  const connection = useConnection(state =>
    state.daemon?.platform === 'linux' && state.status === 'connected' ? state.connects : null
  )

  const [osConnection, setOsConnection] = useState<null | number>(null)
  const os = osConnection === connection ? connection : null

  useEffect(() => {
    if (connection === null) {
      return
    }

    let active = true

    void updateStatus()
      .then(status => {
        if (active) {
          setOsConnection(status.hexbotos ? connection : null)
        }
      })
      .catch(() => {})

    return () => {
      active = false
    }
  }, [connection])

  const app = useUpdates(state => state.app)
  const [pending, setPending] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const action = app ? updateAction(app) : 'check'
  const busy = pending || app?.status === 'checking' || app?.status === 'downloading'

  const run = (call: () => Promise<unknown>) => {
    setPending(true)
    void call()
      .catch(() => undefined)
      .finally(() => setPending(false))
  }

  return (
    <>
      <Heading
        description={
          os !== null
            ? 'Version and release status for Hexbot and HexbotOS.'
            : 'Version and release status for Hexbot.'
        }
      >
        Updates
      </Heading>
      <div className="space-y-8">
        {bridge ? (
          <Group
            footer="Stable is tagged releases. Nightly is built from main every day and may break; switching tracks replaces the app at the next update."
            title="App"
          >
            <Row
              control={
                app?.status !== 'disabled' ? (
                  <>
                    {action === 'download' || action === 'install' ? (
                      <Button
                        disabled={busy}
                        onClick={() =>
                          action === 'install'
                            ? setConfirming(true)
                            : run(() => bridge.updater.download())
                        }
                        size="sm"
                        variant="primary"
                      >
                        {action === 'install'
                          ? 'Restart and install'
                          : app?.errorContext === 'download'
                            ? 'Retry update'
                            : 'Update'}
                      </Button>
                    ) : null}
                    <Button
                      busy={app?.status === 'checking'}
                      disabled={busy}
                      onClick={() => run(() => bridge.updater.check())}
                      size="sm"
                    >
                      Check now
                    </Button>
                  </>
                ) : undefined
              }
              description={<span role="status">{updateLabel(app)}</span>}
              title={
                <>
                  Hexbot <strong className="font-semibold">{bridge.version}</strong>
                </>
              }
            />
            {/* With Update everything the track is the daemon's, for every app. */}
            {supported ? null : (
            <Row
              control={
                <div className="w-[160px]">
                  <Select
                    disabled={busy || !app || app.status === 'disabled'}
                    label="Update track"
                    onValueChange={value =>
                      run(() =>
                        bridge.updater.setChannel(value === 'nightly' ? 'nightly' : 'stable')
                      )
                    }
                    options={UPDATE_CHANNELS}
                    value={app?.channel}
                  />
                </div>
              }
              title="Update track"
            />
            )}
          </Group>
        ) : null}
        {bridge ? (
          <ConfirmUpdate
            onClose={() => setConfirming(false)}
            onConfirm={() => run(() => bridge.updater.install())}
            version={confirming ? installTarget(app) : null}
          />
        ) : null}
        {os !== null ? <HexbotOSUpdates key={os} /> : null}
        {supported ? (
          <UpdateEverythingGroup hasOS={os !== null} />
        ) : (
          <DaemonUpdates appVersion={bridge?.version ?? null} />
        )}
      </div>
    </>
  )
}

export function AboutSettings(): React.JSX.Element {
  const bridge = getBridge()
  const [info, setInfo] = useState<{ hermes_version: null | string; version: string } | null>(null)
  const [licenses, setLicenses] = useState(false)
  useEffect(() => {
    void daemonInfo().then(setInfo)
  }, [])

  const open = (url: string) =>
    bridge ? bridge.openExternal(url) : window.open(url, '_blank', 'noopener,noreferrer')

  const value = (text: string) => (
    <span className="text-[length:var(--text-secondary)] text-muted">{text}</span>
  )

  if (licenses) {
    return <Licenses onBack={() => setLicenses(false)} />
  }

  return (
    <>
      <Heading description="Hexbot is a self-hosted multi-agent app.">About</Heading>
      <div className="space-y-8">
        <Group>
          <Row control={value(bridge?.version ?? info?.version ?? '—')} title="Hexbot" />
          {bridge ? (
            <Row
              control={value(bridge.edition === 'client' ? 'Client only' : 'Full')}
              title="Package"
            />
          ) : null}
          <Row control={value(info?.hermes_version ?? '—')} title="Agent core" />
          <Row control={value('Apache-2.0')} title="License" />
        </Group>
        <div className="flex gap-2">
          <Button
            icon={<ExternalLink size={14} />}
            onClick={() => void open('https://github.com/The1UNeed/hexbot')}
          >
            Source
          </Button>
          <Button icon={<ExternalLink size={14} />} onClick={() => void open('https://hexbot.app')}>
            Website
          </Button>
          <Button icon={<Scale size={14} />} onClick={() => setLicenses(true)}>
            Licenses
          </Button>
        </div>
      </div>
    </>
  )
}

/** The open source projects Hexbot ships or is built on, each linked to its repository. */
function Licenses({ onBack }: { onBack: () => void }) {
  const bridge = getBridge()

  return (
    <>
      <Button
        className="-ml-2 mb-3"
        icon={<ChevronLeft size={14} />}
        onClick={onBack}
        size="sm"
        variant="ghost"
      >
        About
      </Button>
      <Heading description="Hexbot is Apache-2.0 software built with these open source projects. The license and notices of every package this app includes are under Third-party notices.">
        Licenses
      </Heading>
      <div className="space-y-8">
        {OPEN_SOURCE.map(group => (
          <Group key={group.title} title={group.title}>
            {group.projects.map(project => (
              <a
                aria-label={`${project.name}, ${project.license}`}
                className="hex-focus flex min-h-[44px] items-center gap-3 px-4 py-2.5 first:rounded-t-2xl last:rounded-b-2xl hover:bg-foreground/[0.04]"
                href={project.repository}
                key={project.name}
                onClick={event => {
                  if (bridge) {
                    event.preventDefault()
                    void bridge.openExternal(project.repository)
                  }
                }}
                rel="noopener noreferrer"
                target="_blank"
              >
                <span className="min-w-0 flex-1 truncate text-[length:var(--text-body)]">
                  {project.name}
                </span>
                <span className="shrink-0 text-[length:var(--text-secondary)] text-muted">
                  {project.license}
                </span>
                <ExternalLink aria-hidden className="shrink-0 text-muted" size={14} />
              </a>
            ))}
          </Group>
        ))}
        <Group title="Third-party notices">
          <ThirdPartyNotices />
        </Group>
      </div>
    </>
  )
}

/** The licenses of the packages bundled into this app, which the build writes beside it. */
function ThirdPartyNotices() {
  const [text, setText] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    fetch('/third-party-notices.txt')
      .then(async response =>
        response.ok && response.headers.get('content-type')?.startsWith('text/plain')
          ? response.text()
          : ''
      )
      .catch(() => '')
      .then(body => {
        if (live) {
          setText(body)
        }
      })

    return () => {
      live = false
    }
  }, [])

  if (text === null) {
    return <SkeletonLines label="Loading notices" />
  }

  return text ? (
    <ScrollArea
      className="max-h-[60dvh] overflow-hidden rounded-2xl bg-foreground/[0.04]"
      viewportClassName="overflow-auto"
    >
      <pre
        className="whitespace-pre p-4 font-mono text-[length:var(--text-meta)]"
        data-testid="third-party-notices"
      >
        {text}
      </pre>
    </ScrollArea>
  ) : (
    <p className="px-1 text-[length:var(--text-secondary)] text-muted">
      The build adds them. This copy of Hexbot runs from source.
    </p>
  )
}
