import { approvalHelp, USAGE_DOCS_URL } from '@hermes/shared'
import * as Clipboard from 'expo-clipboard'
import * as WebBrowser from 'expo-web-browser'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { Linking, Platform, Pressable, Share, StyleSheet, View } from 'react-native'
import {
  Banner,
  BotFace,
  Button,
  ChoiceRow,
  confirm,
  FacePicker,
  type FaceStyle,
  Field,
  Form,
  Group,
  HIT,
  IconButton,
  IconChip,
  Layer,
  moodForStatus,
  PageLook,
  radius,
  randomFace,
  Row,
  formatAgo,
  type SheetAction,
  SwitchRow,
  Segmented,
  Text,
  useTheme,
  VaultIcon
} from './ui'
import {
  accessMode,
  deviceDirectory,
  type DeviceEntry,
  serviceDevices,
  watchDevicePresence
} from '../../web/src/lib/device-directory'
import {
  Activity,
  BotAccess,
  Devices,
  DeviceConnection,
  HealthRow,
  HealthSharing,
  type PhoneSharing,
  PluginSources,
  ServiceAccess
} from './screens/Devices'
import { SharedFolders } from './screens/ResourceSheet'
import { Licenses } from './Licenses'
import { UpdateEverything } from './UpdateEverything'
import { NotificationSounds } from './screens/NotificationSounds'
import { Usage } from './Usage'
import { ModelPill, useCurrentModel } from './screens/ModelMenu'
import { ServerSignIn } from './screens/ServerSignIn'
import { SubscriptionSignIn } from './screens/SubscriptionSignIn'
import {
  type Bot,
  type Computer,
  type Connector,
  type DiscordMode,
  type Device,
  type VaultItem,
  type Plugin,
  type PluginsList,
  type Room,
  type Rpc,
  type Section,
  type Settings,
  type SkillRequirement
} from './core/types'
import { healthCategories, healthLabel, isHealthService } from './core/phone'
import { botPhoto, refusesFace } from './core/avatar'
import { currentComputers, latestReads } from './core/computer'
import {
  type Job,
  JOB_GITHUB,
  JOB_START_HINTS,
  type JobAddress,
  jobAddressHint,
  jobRequest,
  jobScheduleChange,
  type JobStart,
  jobStartFields,
  type JobStartFields,
  jobStarts,
  jobStartText,
  jobStateText
} from '../../web/src/lib/jobs'
import { requirementText } from './core/skills'
import {
  ACCOUNT_NAMES,
  accountProvider,
  accountSiblings,
  canGive,
  CONNECTOR_SHELVES,
  discordBotText,
  isDiscord,
  inMyPlugins,
  notReadyText,
  pluginRows,
  shelfOf,
  shownBots,
  withWaiting
} from '../../web/src/lib/plugin-rows'
import {
  COLLECTION_INSTALL_MS,
  collectionUrl,
  installName,
  offerAction,
  offerKey,
  type MarketOffer,
  marketOffers,
  serverInstall
} from '../../web/src/lib/plugin-market'
import { DISCORD_MODES, discordModeLabel, discordModeListens } from '../../web/src/lib/discord-modes'
import { MAC_APPS, macAppNames, withMacApp } from '../../web/src/lib/mac-apps'
import {
  certificateApplies,
  FORGET_CERTIFICATE_NOTE,
  modelsSummary,
  PROVIDERS_SAVED_TITLE,
  refusedCertificate,
  SERVER_ADDRESS_HINT,
  SERVER_DESCRIPTION,
  SERVER_PROVIDER,
  SERVER_STATUS_LABELS,
  SERVER_TITLE,
  SERVER_WINDOW_HINT,
  serverDraft,
  type ServerDraft,
  serverDraftProblem,
  serverSaveParams,
  type ServerStatus,
  serverSubtitle,
  serverTestParams,
  TRUST_CERTIFICATE,
  TRUST_CERTIFICATE_HINT,
  type TrustedCertificate
} from '../../web/src/lib/servers'
import { skillContent } from '../../web/src/lib/skill-file'
import type {
  DaemonUpdateOutcome,
  IdentityField,
  Provider,
  VaultItemType,
  VaultRevealed
} from '../../web/src/lib/types'
import { outcomeFailure } from '../../web/src/lib/update-outcome'
import {
  IDENTITY_FIELDS,
  itemSubtitle,
  typeLabel,
  detailFields,
  extendedType,
  vaultTypes,
  ONEPASSWORD_SETUP,
  ONEPASSWORD_ACCESS,
  ONEPASSWORD_FILL,
  ONEPASSWORD_DISCONNECT,
  onePasswordMatches,
  variableFor
} from '../../web/src/lib/vault'
import { BrandSignInButton } from './ui/BrandSignInButton'
import { PluginIcon } from './ui/PluginIcon'
import { PluginAccess } from './screens/PluginAccess'
import { pickFile } from './core/pickFile'
import { fileCopy } from './core/media'
import { Directory } from 'expo-file-system'
import { VoicePlugin } from './screens/VoicePlugin'
import { VoiceSettings } from './screens/VoiceSettings'
import { loadPluginsTable, savePluginsTable } from './core/storage'
import { botStatusOf, isOpenRoom } from './core/routes'
import { allowPush, pushPermission, testNotification } from './core/push'
import { FaceEditor } from './FaceEditor'
import { aboutFile, DocumentPanel, FingerprintCards } from './Fingerprint'
import type { useMobile } from './core/useMobile'
export type Panel = {
  kind:
    | 'about'
    | 'activity'
    | 'apple-health'
    | 'approvals'
    | 'bot'
    | 'bot-create'
    | 'bot-delete'
    | 'computer'
    | 'device'
    | 'connect'
    | 'connector'
    | 'connectors'
    | 'daemon-memory'
    | 'devices'
    | 'discord'
    | 'dreams'
    | 'experimental'
    | 'face'
    | 'heartbeat'
    | 'job'
    | 'job-create'
    | 'jobs'
    | 'licenses'
    | 'market'
    | 'mcp'
    | 'memory'
    | 'network'
    | 'notifications'
    | 'vault'
    | 'vault-add'
    | 'vault-create'
    | 'vault-item'
    | 'plugin'
    | 'plugins'
    | 'privacy'
    | 'provider'
    | 'providers'
    | 'server'
    | 'room'
    | 'room-create'
    | 'rooms'
    | 'settings'
    | 'skill'
    | 'skill-create'
    | 'skills'
    | 'soul'
    | 'tools'
    | 'updates'
    | 'usage'
    | 'voice'
  bot?: Bot
  room?: Room
  data?: Record<string, unknown>
  onInstalled?: () => void
  title?: string
}
type Values = Record<string, string | boolean>

type RowData = Record<string, unknown>
const modes = [
  { id: 'inherit', label: 'Default' },
  { id: 'smart', label: 'Auto' },
  { id: 'manual', label: 'Manual' },
  { id: 'off', label: 'Bypass' }
]
const TOOLS: { key: string; label: string; description: string }[] = [
  {
    key: 'terminal',
    label: 'Terminal',
    description: 'Run commands on allowed computers. Check Approvals for file and network access on the daemon computer. Windows requires Bypass.'
  },
  { key: 'files', label: 'Files', description: 'Read, write and search files on the daemon computer, including outside the workspace.' },
  { key: 'vision', label: 'Vision', description: 'Look at images you attach.' },
  {
    key: 'voice',
    label: 'Voice',
    description: 'Speak replies with the built-in voice.'
  },
  {
    key: 'message_bots',
    label: 'Message other bots',
    description: 'Ask your other bots what they know about you and your work.'
  },
  { key: 'delegate', label: 'Delegate', description: 'Hand a subtask to a copy of itself.' },
  { key: 'scheduling', label: 'Scheduling', description: 'Create reminders and recurring jobs.' }
]
const num = (value: string | boolean | undefined) => {
  if (value === '' || value === undefined) return null
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0)
    throw new Error('Enter a whole number of zero or more.')
  return parsed
}
const str = (v: unknown) => (v == null ? '' : String(v))
/** A bot as the Plugins cards name it. */
type PluginBot = { name: string; display_name: string }
const keyOf = (plugin: Plugin) => `${plugin.kind}:${plugin.id}`
/** Who a plugin is on for, in a few words. */
const pluginBots = (plugin: Plugin, bots: PluginBot[]) => {
  const on = bots.filter(b => plugin.bots.includes(b.name))
  if (!on.length) return 'Off'
  if (on.length === bots.length) return bots.length === 1 ? 'On' : 'Every bot'
  if (on.length <= 2) return on.map(b => b.display_name).join(' and ')
  return `${on.length} bots`
}
/** Who may use a vault item, in a few words; null is every bot. */
const vaultBots = (item: VaultItem, bots: PluginBot[]) => {
  if (item.bots === null) return 'Every bot'
  const on = bots.filter(b => item.bots?.includes(b.name))
  if (!on.length) return 'No bots'
  if (on.length <= 2) return on.map(b => b.display_name).join(' and ')
  return `${on.length} bots`
}
/** What a bot does with each type, as on the desktop. */
const VAULT_TYPE_TEXT: Partial<Record<VaultItemType, string>> = {
  api_key: 'A bot runs a command with it as an environment variable, and never sees it.',
  identity:
    'A bot sees its name and which fields are filled. Hexbot types fields where the bot points on the bots’ computer without asking in Auto and Bypass (Manual asks first); it can’t check which site is showing, and typed text stays visible on that shared desktop.',
  login:
    'Hexbot types it where the bot points on the bots’ computer without showing it directly to the bot. Shared logins fill without asking in Auto and Bypass (Manual asks first); Hexbot can’t check which site or field is showing, and a signed-in session stays on the bots’ computer for any bot that works there.',
  ssh_key: 'A bot runs a command with it in an SSH agent, which never hands out the key.'
}
/** A type as "New …" names it: "New login", "New API key". */
const newVaultName = (type: VaultItemType) =>
  type !== 'api_key' && type !== 'ssh_key'
    ? typeLabel(type).toLowerCase()
    : typeLabel(type || 'login')
/** A vault item's form, empty for a new one; secrets always start empty. */
const vaultFields = (item: VaultItem | undefined): Record<string, string> => ({
  title: item?.title ?? '',
  url: item?.url ?? '',
  username: item?.username ?? '',
  password: '',
  code: '',
  variable: item?.variable ?? '',
  key: '',
  host: item?.host ?? '',
  private_key: '',
  passphrase: '',
  notes: item?.notes ?? '',
  ...Object.fromEntries(IDENTITY_FIELDS.map(f => [`f_${f.key}`, '']))
})
const VAULT_STORE_TEXT: Record<string, string> = {
  onepassword: 'Stored in the Hexbot vault in 1Password. Manage the connection in Plugins.',
  file: "The vault's key is in a file on the daemon's computer that only you can read.",
  keychain: "The vault's key is in the keychain of the daemon's computer.",
  locked: "Hexbot can't read the vault's key. Unlock the keychain on the daemon's computer.",
  secret_service: "The vault's key is in the keyring of the daemon's computer."
}
const COMPUTER_STATE: Record<string, string> = {
  absent: 'Made the first time a bot needs it',
  error: 'Stopped with an error',
  repairing: 'Repairing…',
  resetting: 'Resetting…',
  restarting: 'Restarting…',
  running: 'On',
  starting: 'Starting…',
  stopped: 'Off',
  stopping: 'Turning off…'
}
const COMPUTER_BUSY = ['repairing', 'resetting', 'restarting', 'starting', 'stopping']
/** The bots' one shared computer: its power, size and reset. */
function ComputerUse({ mobile }: { mobile: ReturnType<typeof useMobile> }) {
  const status = mobile.computer
  const [error, setError] = useState<string | null>(null)
  const call = (method?: string, params?: Record<string, unknown>) => {
    setError(null)
    void mobile.computerCall(method, params).catch((e: unknown) => setError(String(e)))
  }
  // Read again on every (re)connection: an error or grants changed while
  // offline don't stay on screen.
  useEffect(() => {
    if (mobile.connection === 'connected') call()
  }, [mobile.connection, mobile.connects])
  const offline = mobile.connection !== 'connected'
  const busy = !!status && COMPUTER_BUSY.includes(status.state)
  const running = status?.state === 'running'
  if (!status)
    return error ? <Banner message={error} tone="danger" testID="computer-error" /> : null
  return (
    <>
      {error || status.error ? (
        <Banner message={error ?? String(status.error)} tone="danger" testID="computer-error" />
      ) : null}
      {status.available === false ? (
        <Group title="Set up">
          <Row
            title="Your bots need Cua for their computer"
            subtitle="Install QEMU and run uv tool install cua on the computer running Hexbot."
            subtitleLines={4}
            testID="computer-setup"
          />
        </Group>
      ) : (
        <Group title="Computer">
          <Row
            title="Status"
            meta={COMPUTER_STATE[status.state] ?? status.state}
            subtitle={
              status.state === 'starting'
                ? 'The first start downloads the computer, a few GB.'
                : "Open a chat's computer button to watch it or use it."
            }
            subtitleLines={3}
            testID="computer-status"
            trailing={
              <View style={styles.controls}>
                {running ? (
                  <>
                    <Button
                      disabled={busy || offline}
                      label="Restart"
                      onPress={() => call('hexbot.computer.restart')}
                      size="small"
                      testID="computer-restart"
                      variant="secondary"
                    />
                    <Button
                      disabled={busy || offline}
                      label="Turn off"
                      onPress={() => call('hexbot.computer.stop')}
                      size="small"
                      testID="computer-stop"
                      variant="secondary"
                    />
                  </>
                ) : (
                  <Button
                    busy={busy}
                    disabled={busy || offline}
                    label="Turn on"
                    onPress={() => call('hexbot.computer.start')}
                    size="small"
                    testID="computer-start"
                  />
                )}
              </View>
            }
          />
          <Row
            destructive
            disabled={busy || offline || status.state === 'absent'}
            onPress={() =>
              confirm(
                'Reset',
                "Everything on your bots' computer is erased, for every bot, and they get a fresh one.",
                () => call('hexbot.computer.reset')
              )
            }
            subtitle="Erase it and start fresh, for every bot."
            testID="computer-reset"
            title="Reset"
          />
        </Group>
      )}
      {status.available !== false && status.sizes ? (
        <Group
          title="Size"
          footer={
            status.state === 'absent'
              ? 'Used when the computer is made.'
              : 'A new size applies after Reset.'
          }
        >
          {status.sizes.map(size => (
            <ChoiceRow
              key={size.name}
              title={`${size.name[0]!.toUpperCase()}${size.name.slice(1)}`}
              subtitle={`${size.cpu} CPUs, ${size.memory_gb} GB`}
              selected={status.size === size.name}
              disabled={offline}
              testID={`computer-size-${size.name}`}
              onPress={() => call('hexbot.computer.configure', { size: size.name })}
            />
          ))}
        </Group>
      ) : null}
    </>
  )
}
/**
 * Settings, Devices, as on the web: every computer bots can use
 * (`machines.rs`) and the bots that work on each one. This phone's own
 * shares sit above it, in the "This phone" group.
 */
function Computers({
  mobile,
  selected,
  phone,
  open,
  openHealth,
  pair,
  revoke,
  active
}: {
  mobile: ReturnType<typeof useMobile>
  selected?: string
  phone: ReactNode
  open: (entry: DeviceEntry) => void
  openHealth: (entry: DeviceEntry) => void
  pair: () => void
  revoke: (id: string) => void
  active: boolean
}) {
  const [tab, setTab] = useState<'sharing' | 'access' | 'connection' | 'activity'>('sharing')
  const [search, setSearch] = useState('')
  // What an action here failed with; how reading the list went is in
  // `computersListed`, which an overtaken read never sets.
  const [error, setError] = useState<string | null>(null)
  // Only the latest action's failure shows: one overtaken by a newer action,
  // or from before a reconnect, isn't about what's on screen now.
  const actions = useRef(latestReads()).current
  const call = (method?: string, params?: Record<string, unknown>) => {
    setError(null)
    const isLatest = actions.start()
    void mobile
      .computersCall(method, params)
      .catch((e: unknown) => isLatest() && setError(e instanceof Error ? e.message : String(e)))
  }
  // Read again on every (re)connection: an error or grants changed while
  // offline don't stay on screen.
  useEffect(() => {
    actions.drop()
    if (mobile.connection === 'connected') call()
  }, [mobile.connection, mobile.connects])
  const offline = mobile.connection !== 'connected'
  // Only this connection's list: grants may have changed while away, and a
  // switch must not show (or change from) what was true before.
  const listed = mobile.computersListed
  const all = currentComputers(listed, mobile.computers)
  useEffect(() => {
    if (!active || offline || !mobile.devices) return
    return watchDevicePresence(mobile.refreshDevicePresence)
  }, [active, offline, mobile.connects, mobile.devices])
  // What actions left the user to do (Forget on a computer that didn't
  // confirm): kept for this daemon until each one's OK, wherever the user
  // went meanwhile.
  const noticeBanner = mobile.computerNotices.map(notice => (
    <Banner
      actionLabel="OK"
      key={notice}
      message={notice}
      onAction={() => mobile.dismissComputerNotice(notice)}
      tone="warning"
      testID="computers-notice"
    />
  ))
  // A daemon from before computers: its bots' computer still answers, so its
  // controls stay; choosing bots for each computer waits for an update there.
  if (listed === 'older')
    return (
      <View style={styles.inset}>
        {noticeBanner}
        {phone}
        <Group>
          <Row title="Pair a device" testID="devices-pair" chevron onPress={pair} />
        </Group>
        <Text tone="muted" variant="footnote">
          Choosing bots for each computer needs a newer Hexbot on the daemon's computer.
        </Text>
        <ComputerUse mobile={mobile} />
      </View>
    )
  if (!all) {
    const failed = error ?? (typeof listed === 'object' ? listed.error : null)
    return (
      <>
        {noticeBanner}
        {failed ? (
          <Banner
            actionLabel="Try again"
            message={failed}
            onAction={() => call()}
            tone="danger"
            testID="computers-error"
          />
        ) : (
          <Text tone="muted" testID="computers-loading" variant="footnote">
            {offline ? 'Your computers show here once Hexbot reconnects.' : 'Loading computers…'}
          </Text>
        )}
      </>
    )
  }
  const entries = mobile.devices
    ? deviceDirectory(all, mobile.devices, mobile.deviceServices)
    : null
  if (entries && !selected)
    return (
      <>
        {noticeBanner}
        <Devices entries={entries} open={open} pair={pair} />
      </>
    )
  const entry = entries?.find(e => e.id === selected)
  if (selected && !entry) return <Text tone="muted">This device is no longer available.</Text>
  const services = entry?.services.filter(source => !isHealthService(source.service)) ?? []
  const list = entry ? all.filter(c => c.id === selected) : all
  const vm = list.find(c => c.kind === 'vm')
  const host = list.find(c => c.kind === 'host')
  const devices = list.filter(c => c.kind === 'device')
  const label = (c: Computer) => (c.kind === 'vm' ? "The bots' computer" : c.name)
  // Older clients share the terminal grant with Computer Use.
  const bots = (c: Computer) =>
    c.terminal.available || c.terminal.bots.length || c.terminal.assigned?.length ? (
      <Group
        footer="Computer Use has its own switch for each shared screen."
        title={`${label(c)} · Terminal`}
      >
        {mobile.bots.length > 6 ? (
          <Field
            hideLabel
            label="Find a bot"
            placeholder="Find a bot"
            testID="device-bot-search"
            value={search}
            onChangeText={setSearch}
          />
        ) : null}
        {mobile.bots
          .filter(b =>
            (b.name + ' ' + b.display_name).toLowerCase().includes(search.trim().toLowerCase())
          )
          .map(b => {
            const on = (c.access?.paused ? c.terminal.assigned ?? [] : c.terminal.bots).includes(b.name)
            return (
              <SwitchRow
                disabled={
                  offline ||
                  (!on && c.access?.paused) ||
                  accessMode(c.access, b.name) !== 'custom' ||
                  (!on && !c.terminal.available)
                }
                key={b.name}
                onValueChange={next =>
                  call('hexbot.computers.grant', {
                    computer: c.id,
                    capability: 'terminal',
                    bot: b.name,
                    on: next
                  })
                }
                subtitle={c.desktop.bots.includes(b.name) ? 'Computer Use' : undefined}
                testID={`computers-${c.id}-terminal-${b.name}`}
                title={b.display_name}
                value={on}
              />
            )
          })}
      </Group>
    ) : null
  const apps = (c: Computer) => {
    const rows = Object.entries(c.apps).flatMap(([bot, names]) =>
      names.map(app => ({ app, bot }))
    )
    return rows.length ? (
      <Group
        title={`Always allowed apps on ${label(c)}`}
        footer="A bot asks before it uses any other app here, except in Bypass."
      >
        {rows.map(({ app, bot }) => (
          <Row
            key={`${bot}-${app}`}
            subtitle={mobile.bots.find(b => b.name === bot)?.display_name ?? bot}
            testID={`computers-app-${c.id}-${bot}-${app}`}
            title={app}
            trailing={
              <Button
                disabled={offline}
                label="Remove"
                onPress={() => call('hexbot.computers.remove_app', { computer: c.id, bot, app })}
                size="small"
                testID={`computers-app-remove-${c.id}-${bot}-${app}`}
                variant="secondary"
              />
            }
          />
        ))}
      </Group>
    ) : null
  }
  return (
    <>
      {noticeBanner}
      {error ? <Banner message={error} tone="danger" testID="computers-error" /> : null}
      {entry && !vm ? (
        <Segmented<'sharing' | 'access' | 'connection' | 'activity'>
          options={[
            { key: 'sharing', label: 'Sharing' },
            ...(entry.access ? [{ key: 'access' as const, label: 'Bot access' }] : []),
            { key: 'connection', label: 'Connection' },
            ...(entry.access ? [{ key: 'activity' as const, label: 'Activity' }] : [])
          ]}
          selected={tab}
          onChange={setTab}
          testID="device-tabs"
        />
      ) : null}
      {entry && tab === 'activity' ? (
        <Activity entry={entry} mobile={mobile} />
      ) : entry && tab === 'access' ? (
        <BotAccess entry={entry} mobile={mobile} />
      ) : entry && tab === 'connection' ? (
        <DeviceConnection
          entry={entry}
          revoke={revoke}
          directLan={on => call('hexbot.computers.direct_lan', { computer: entry.id, on })}
        />
      ) : (
        <>
          {!entries ? (
            <Group>
              <Row title="Pair a device" testID="devices-pair" chevron onPress={pair} />
            </Group>
          ) : null}
          {entry?.access ? (
            <Group>
              <SwitchRow
                title="Allow bots to use this device"
                subtitle={
                  entry.access.paused
                    ? 'Sharing is paused. Turn it on to restore saved permissions.'
                    : undefined
                }
                value={!entry.access.paused}
                disabled={offline}
                testID="device-sharing"
                onValueChange={on => call('hexbot.computers.sharing', { computer: entry.id, on })}
              />
            </Group>
          ) : null}
          {entry?.access?.full.length ? (
            <Text variant="footnote" tone="muted">
              Everything shared here also goes to bots with Full Access, including{' '}
              {entry.access.full.join(', ')}.
            </Text>
          ) : null}
          {!entry || entry.current ? phone : null}
          {entry &&
          (entry.os === 'iOS' || entry.os === 'iPadOS' || services.length < entry.services.length) &&
          !(entry.current && phone && Platform.OS === 'ios') ? (
            <Group>
              <HealthRow open={() => openHealth(entry)} />
            </Group>
          ) : null}
          {entry &&
            services.map(source => (
              <ServiceAccess
                key={source.service}
                mobile={mobile}
                source={source}
                compact={services.length > 1}
                device={entry.name}
              />
            ))}
          {entry && !list.length && !entry.services.length && !(entry.current && phone) ? (
            <Text tone="muted">
              {entry.online
                ? 'Nothing shared. Open Devices on ' + entry.name + ' to choose what to share.'
                : 'This device is offline. Open Hexbot there to reconnect.'}
            </Text>
          ) : null}
          {vm ? (
            <>
              <Group
                title="The bots' computer"
                footer={
                  vm.desktop.note
                    ? `A Linux computer of their own, separate from yours, that every bot shares. ${vm.desktop.note}`
                    : 'A Linux desktop of their own, separate from yours, that every bot shares. Suggested: easy to reset, so commands and saved vault fills run there without prompting in Auto.'
                }
              >
                <SwitchRow
                  disabled={offline}
                  onValueChange={next => call('hexbot.computers.set', { computer: 'vm', on: next })}
                  testID="computers-vm-on"
                  title="Use the bots' computer"
                  value={vm.on}
                />
              </Group>
              {vm.on ? (
                <>
                  <ComputerUse mobile={mobile} />
                  {bots(vm)}
                </>
              ) : null}
            </>
          ) : null}
          {host ? (
            <>
              <Group
                title={`${host.name}, where Hexbot runs`}
                footer={
                  host.terminal.sandboxed
                    ? 'The computer Hexbot runs on. See Approvals for file and network access.'
                    : 'The computer Hexbot runs on. Hexbot has no sandbox on Windows yet, so its terminal works only in Bypass, and Computer Use and Vault fills are unavailable there.'
                }
              >
                <SwitchRow
                  disabled={offline || (!host.desktop.on && !host.desktop.available)}
                  onValueChange={next =>
                    call('hexbot.computers.set', { computer: 'host', desktop: next })
                  }
                  subtitle={
                    host.desktop.note ??
                    'Bots with Computer Use see its screen, click and type in the apps you allow (in Bypass, without asking), never in terminals, editors or Hexbot.'
                  }
                  testID="computers-host-desktop"
                  title="Computer Use here"
                  value={!!host.desktop.on}
                />
              </Group>
              {host.mac_apps?.available ? (
                <Group
                  title={`Mac apps on ${host.name}`}
                  footer="Bots reach an app shared here once its plugin is on for them in Settings, Plugins. macOS asks once for each app the first time."
                >
                  {MAC_APPS.map(app => (
                    <SwitchRow
                      disabled={offline}
                      key={app.id}
                      onValueChange={next =>
                        call('hexbot.computers.set', {
                          computer: 'host',
                          mac_apps: withMacApp(host.mac_apps?.on ?? [], app.id, next)
                        })
                      }
                      subtitle={app.description}
                      testID={`computers-host-mac-${app.id}`}
                      title={app.name}
                      value={(host.mac_apps?.on ?? []).includes(app.id)}
                    />
                  ))}
                </Group>
              ) : null}
              <SharedFolders mobile={mobile} computer="host" />
              {bots(host)}
              {apps(host)}
            </>
          ) : null}
          {devices.map(device => (
            <SharedFolders mobile={mobile} computer={device.id} key={device.id} />
          ))}
          {devices.length || !entry ? (
            <Group
              title="Your computers"
              footer="Online while Hexbot is open there. A computer is added when you let bots use it in Hexbot on that computer."
            >
              {devices.length ? (
                devices.map(d => (
                  <Row
                    key={d.id}
                    meta={d.online ? 'Online' : 'Offline'}
                    subtitle={
                      d.mac_apps?.on.length
                        ? `${d.os ? `${d.os}. ` : ''}Shares ${macAppNames(d.mac_apps.on)} with bots.`
                        : d.os || undefined
                    }
                    testID={`computers-device-${d.id}`}
                    title={d.name}
                    trailing={
                      <Button
                        disabled={offline}
                        label="Forget"
                        onPress={() =>
                          confirm(
                            `Forget ${d.name}?`,
                            'Bots lose it and its allowed apps, and what they are doing there stops. It shows again, with no bots, when Hexbot there connects.',
                            () => call('hexbot.computers.forget', { computer: d.id })
                          )
                        }
                        size="small"
                        testID={`computers-forget-${d.id}`}
                        variant="secondary"
                      />
                    }
                  />
                ))
              ) : (
                <Row
                  testID="computers-none"
                  title="None yet"
                  subtitle="Open Hexbot on another computer and let bots use it there."
                  subtitleLines={3}
                />
              )}
            </Group>
          ) : null}
          {devices.map(d => (
            <View key={d.id}>
              {bots(d)}
              {apps(d)}
            </View>
          ))}
        </>
      )}
    </>
  )
}
export function Management({
  panel: requested,
  onClose,
  onBack,
  onNavigate,
  mobile,
  onSaved,
  onOpenRoom,
  onAsk,
  frame,
  active = true,
  phoneShares,
  phoneUsage
}: {
  panel: Panel | null
  onClose: () => void
  /** Returns to the card this one was opened from; leave out on the first card. */
  onBack?: () => void
  /** Opens a card; `draft` keeps unsaved edits on the card being left. */
  onNavigate: (p: Panel, draft?: Values) => void
  mobile: ReturnType<typeof useMobile>
  onSaved?: () => void
  onOpenRoom?: (room: Room) => void
  /** Opens a bot's chat with `text` waiting in the composer. */
  onAsk?: (bot: Bot, text: string) => void
  /** What this phone shares with bots; leave out where it can't share. */
  phoneShares?: PhoneSharing
  /** This phone's own anonymous usage data switch; leave out where it can't send. */
  phoneUsage?: { available: boolean; on: boolean; setOn: (on: boolean) => void }
  /**
   * Draws the page in place of a front card: on iOS the page is pushed on
   * the system's navigation stack, which puts its title and action in the bar.
   */
  frame?: (page: { title: string; action?: SheetAction; children: ReactNode }) => ReactNode
  /** The page is on top of the stack; leave out for a front card. */
  active?: boolean
}) {
  const theme = useTheme()
  const [rows, setRows] = useState<RowData[]>([])
  const [values, setValues] = useState<Values>({})
  const [extra, setExtra] = useState<RowData>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadedPanel, setLoadedPanel] = useState<Panel | null>(null)
  const [choosingFace, setChoosingFace] = useState(false)
  // Experimental, on this phone only: Plugins as a table in place of the list.
  const [pluginsTable, setPluginsTable] = useState(false)
  const [pluginPage, setPluginPage] = useState<'mine' | 'discover'>('mine')
  const [pluginQuery, setPluginQuery] = useState('')
  useEffect(() => {
    void loadPluginsTable()
      .then(setPluginsTable)
      .catch(() => {})
  }, [requested?.kind])
  // While a closed card slides away it keeps showing what it showed.
  const panel = requested ?? loadedPanel
  const panelLoading = loading || loadedPanel !== panel
  const epoch = useRef(0)
  const rpc: Rpc = mobile.rpc
  // Cards keep a snapshot; read the latest copy so a card returned to is current.
  const bot = panel?.bot
    ? (mobile.bots.find(b => b.name === panel.bot!.name) ?? panel.bot)
    : undefined
  // A Check-ins conversation from before the heartbeat, which can be deleted, unlike its chat.
  const checkinsSection = mobile.sections.find(s => s.bot === bot?.name && s.purpose === 'checkins')
  const room = panel?.room
    ? (mobile.rooms.find(r => r.id === panel.room!.id) ?? panel.room)
    : undefined
  const kind = panel?.kind ?? ''
  const healthPhone = Platform.OS === 'ios' ? phoneShares : undefined
  const localHealth =
    kind === 'apple-health' &&
    (!panel?.data?.device || panel.data.device === 'device:' + mobile.active?.deviceId)
      ? healthPhone
      : undefined
  // A keyed connector shows what saving found beside its actions. A Google or
  // Microsoft page keeps its sign-in notices at the top, by the code to copy.
  const resultBelow =
    kind === 'connector' && !(panel?.data as unknown as Connector | undefined)?.account
  const editingDefaults = ['providers', 'settings', 'approvals'].includes(kind)
  // Keep the daemon's choices separate from edits. Saving one field must
  // never put back a paid speed another client has since turned off.
  const defaults = extra.defaults as Settings | undefined
  const defaultId = str(values.default_model ?? defaults?.default_model)
  const [defaultProvider, ...modelId] = defaultId.split('/')
  const inherited = defaultId === defaults?.default_model ? defaults : null
  const defaultModel = {
    provider: defaultProvider,
    model: modelId.join('/'),
    reasoning: str(values.default_reasoning_effort ?? inherited?.default_reasoning_effort)
  }
  const botDefaults =
    !bot && defaults?.default_model === `${values.provider}/${values.model}` ? defaults : null
  const chosenModel = useCurrentModel(
    mobile.models,
    editingDefaults
      ? defaultModel
      : {
          provider: str(values.provider),
          model: str(values.model),
          reasoning: ''
        }
  )
  // A new bot's face, kept with its draft; typing a name never changes it.
  const newFace: FaceStyle | null =
    kind === 'bot-create' && values.face_shape && values.face_color
      ? { color: str(values.face_color), shape: str(values.face_shape) }
      : null
  // The primary bot first, as on the web.
  const pluginRoster: PluginBot[] = [...mobile.bots]
    .sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)))
    .map(b => ({ name: b.name, display_name: b.display_name || b.name }))
  const run = async (action: () => Promise<unknown>, close = false) => {
    const current = epoch.current
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await action()
      if (kind === 'bot-delete') {
        if (current === epoch.current) onClose()
        return
      }
      await mobile.refresh()
      if (current !== epoch.current) return
      setNotice(previous => previous ?? 'Saved')
      if (kind === 'market') panel?.onInstalled?.()
      onSaved?.()
      if (close) (onBack ?? onClose)()
      else if (
        [
          'devices',
          'skills',
          'jobs',
          'dreams',
          'heartbeat',
          'discord',
          'network',
          'notifications',
          'usage',
          'updates',
          'plugins',
          'plugin',
          'vault',
          'vault-item'
        ].includes(kind)
      )
        await load()
    } catch (e) {
      if (current === epoch.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (current === epoch.current) setBusy(false)
    }
  }
  /** Reads the page's data; `keep` leaves what was typed but not saved. */
  const load = async (keep = false) => {
    const current = epoch.current
    let data: RowData[] = []
    let fields: Values = {}
    let detail: RowData = {}
    switch (kind) {
      case 'providers': {
        const [list, settings] = await Promise.all([
          rpc<{ providers: RowData[] }>('hexbot.providers.list'),
          rpc<Settings>('hexbot.settings.get')
        ])
        data = list.providers
        detail.defaults = settings
        // Returning from a provider keeps edits unless it was disconnected.
        const draft = panel?.data?.draft as Values | undefined
        const provider = str(draft?.default_model).split('/')[0]
        if (
          draft &&
          (!draft.expectedModel || draft.expectedModel === settings.default_model) &&
          (!provider || data.some(p => p.id === provider && p.configured))
        ) {
          fields = draft
        }
        break
      }
      case 'settings':
      case 'approvals':
      case 'daemon-memory':
      case 'privacy': {
        const settings = editingDefaults
          ? await rpc<Settings>('hexbot.settings.get')
          : mobile.settings
        detail.defaults = settings
        fields = Object.fromEntries(
          Object.entries(settings ?? {})
            .filter(
              ([k, v]) =>
                (settings?.default_fast === undefined || !k.startsWith('default_')) &&
                (typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number')
            )
            .map(([k, v]) => [k, typeof v === 'number' ? String(v) : v])
        ) as Values
        break
      }
      case 'bot-create': {
        const settings = await rpc<Settings>('hexbot.settings.get')
        detail.defaults = settings
        // A face picked once for this draft, none of the other bots has; a name never changes it.
        const face = randomFace(mobile.bots.flatMap(b => [b.face, b.kept_face]))
        fields = {
          face_color: face.color,
          face_shape: face.shape,
          name: '',
          display_name: '',
          title: '',
          description: '',
          persona: '',
          provider: str(settings.default_model).split('/')[0] ?? '',
          model: str(settings.default_model).split('/').slice(1).join('/')
        }
        break
      }
      case 'bot':
        if (bot)
          fields = {
            name: bot.name,
            display_name: bot.display_name,
            title: bot.title,
            description: bot.description,
            persona: bot.persona,
            provider: bot.provider ?? '',
            model: bot.model ?? '',
            reasoning_effort: bot.reasoning_effort ?? '',
            fast: bot.fast ?? false,
            approval_mode: bot.approval_mode ?? 'inherit',
            workdir: bot.workdir ?? '',
            dream_enabled: bot.dream_enabled,
            notify: bot.notify ?? true,
            soul_char_limit: str(bot.soul_char_limit),
            memory_char_limit: str(bot.memory_char_limit)
          }
        // The memory card shows the day it changed; the card opens without it if the read fails.
        if (bot) detail = await rpc('hexbot.memory.bot.get', { bot: bot.name }).catch(() => ({}))
        break
      case 'memory': {
        detail = await rpc('hexbot.memory.bot.get', { bot: bot?.name })
        fields = { memory_md: str(detail.memory_md) }
        break
      }
      case 'soul':
        // The bot may have changed it since this card's bot was read.
        fields = {
          persona: (mobile.bots.find(b => b.name === bot?.name) ?? bot)?.persona ?? ''
        }
        break
      case 'about': {
        const result = await rpc('hexbot.memory.user.get')
        fields = { text: str(result.text) }
        break
      }
      case 'tools':
        break
      case 'rooms':
        data = (await rpc<{ rooms: Room[] }>('hexbot.rooms.list', { include_archived: true }))
          .rooms as unknown as RowData[]
        break
      case 'room-create':
        fields = { name: '', main_bot: '' }
        break
      case 'room':
        if (room)
          fields = {
            name: room.name,
            main_bot: room.main_bot ?? '',
            approval_mode: room.approval_mode ?? 'inherit',
            bot_turns_per_human_turn: str(room.limits.bot_turns_per_human_turn),
            budget_tokens_per_human_turn: str(room.limits.budget_tokens_per_human_turn)
          }
        break
      case 'provider':
        fields = { key: '' }
        break
      case 'server': {
        // A saved server's own values, or an empty form to add one.
        const draft = serverDraft(panel?.data as unknown as Provider | undefined)
        fields = { name: draft.name, base_url: draft.address, key: '', window: draft.window }
        break
      }
      case 'network': {
        // Clients: local connections, pairing, and every client paired to the daemon.
        const [result, { devices }] = await Promise.all([
          rpc('hexbot.network.get'),
          rpc<{ devices: Device[] }>('hexbot.devices.list')
        ])
        fields = { lan_enabled: result.lan_enabled === true }
        detail = result
        data = devices as unknown as RowData[]
        break
      }
      case 'devices':
        data = (await rpc<{ devices: Device[] }>('hexbot.devices.list'))
          .devices as unknown as RowData[]
        break
      case 'notifications': {
        const [{ devices }, permission] = await Promise.all([
          rpc<{ devices: Device[] }>('hexbot.devices.list'),
          pushPermission()
        ])
        data = devices.filter(d => d.push) as unknown as RowData[]
        detail = permission as unknown as RowData
        break
      }
      case 'connectors':
        data = (
          await rpc<{ connectors: Connector[] }>(
            'hexbot.connectors.list',
            bot ? { bot: bot.name } : {}
          )
        ).connectors as unknown as RowData[]
        break
      case 'apple-health': {
        // Pausing a phone can leave an all-device grant without a listed source.
        const list = await rpc<PluginsList>('hexbot.plugins.list')
        data = pluginRows(list).filter(
          p =>
            p.category === 'devices' &&
            isHealthService(p.id) &&
            (bot ? p.bots.includes(bot.name) : p.bots.length)
        ) as unknown as RowData[]
        break
      }
      case 'connector':
        // As on the web: the provider in use, else the first one.
        fields = {
          provider:
            str(panel?.data?.provider) ||
            str((panel?.data?.providers as RowData[] | undefined)?.[0]?.id)
        }
        // A Google or Microsoft connector: the account's other connectors,
        // to connect with the same sign-in, and the primary bot to give it to.
        // With plugins as a table no bot is chosen here: it is ticked there.
        if (panel?.data?.account) {
          detail = { plugins: pluginRows(await rpc<PluginsList>('hexbot.plugins.list')) }
          if (!bot && pluginRoster[0] && !pluginsTable) fields[`give:${pluginRoster[0].name}`] = true
        }
        break
      case 'plugins': {
        void mobile.loadComputers().catch(() => {})
        const list = await rpc<PluginsList>('hexbot.plugins.list')
        data = pluginRows(list) as unknown as RowData[]
        detail = { collections: list.collections ?? [], provider: list.vault_provider }
        break
      }
      case 'market': {
        const offer = panel!.data!.offer as MarketOffer
        fields = { name: str(panel!.data!.name) }
        if (offer.kind === 'server') fields.target = offer.url ?? offer.command ?? ''
        else for (const skill of offer.initial) fields[`pick:${skill}`] = true
        break
      }
      case 'vault': {
        const list = await rpc<{ items: VaultItem[]; provider?: string; store: string | null }>(
          'hexbot.vault.list'
        )
        // Icons only decorate the list: one that fails to load leaves letters.
        // One that fails keeps the icons already shown.
        const icons = list.items.some(item => item.icon)
          ? ((
              await rpc<{ icons: Record<string, string> }>('hexbot.vault.icons').catch(() => null)
            )?.icons ?? (extra.icons as Record<string, string> | undefined) ?? {})
          : {}
        data = list.items as unknown as RowData[]
        detail = { icons, store: list.store, provider: list.provider }
        break
      }
      case 'vault-item': {
        // Fresh from the daemon, so a card returned to shows the current bots.
        const opened = panel?.data as unknown as VaultItem | undefined
        const { items } = await rpc<{ items: VaultItem[] }>('hexbot.vault.list')
        const item = items.find(i => i.id === opened?.id)
        // Deleted elsewhere, or taken away: what it showed goes with it.
        if (opened && !item) {
          if (current === epoch.current) {
            setExtra({})
            setValues({})
            ;(onBack ?? onClose)()
          }
          return
        }
        fields = vaultFields(item)
        // What the form opened with: an edit sends only what changed from it.
        detail = { item, opened: fields }
        break
      }
      case 'vault-create':
        fields = vaultFields(undefined)
        break
      case 'plugin': {
        // Fresh from the daemon, so a card returned to shows the current bots.
        const opened = panel?.data as unknown as Plugin | undefined
        const plugins = pluginRows(await rpc<PluginsList>('hexbot.plugins.list'))
        detail = {
          plugin: plugins.find(p => opened && keyOf(p) === keyOf(opened)) ?? panel?.data
        }
        break
      }
      case 'mcp':
        fields = {
          name: '',
          transport: 'http',
          url: '',
          command: '',
          args: '',
          description: '',
          skill: ''
        }
        break
      case 'skills':
        data = (
          await rpc<{ skills: RowData[] }>('hexbot.skills.list', bot ? { bot: bot.name } : {})
        ).skills
        break
      case 'skill': {
        const result = await rpc('hexbot.skills.get', {
          name: panel?.data?.name,
          ...(bot ? { bot: bot.name } : {})
        })
        fields = {
          content: str(result.content),
          name: str(result.name),
          category: str(panel?.data?.category),
          source: str(result.source)
        }
        break
      }
      case 'skill-create':
        fields = { name: '', description: '', instructions: '' }
        break
      case 'dreams':
        data = (await rpc<{ dreams: RowData[] }>('hexbot.dreaming.list', { bot: bot?.name })).dreams
        detail = await rpc('hexbot.dreaming.status', { bot: bot?.name })
        break
      case 'discord':
        try {
          const got = await rpc<{ discord: RowData | null; enabled?: boolean }>(
            'hexbot.discord.get',
            { bot: bot?.name }
          )
          // Discord is turned on for a bot in Plugins; an older daemon says nothing.
          detail = { ...(got.discord ?? {}), off: got.enabled === false }
        } catch (e) {
          // A daemon from before Discord has no such method.
          if (!/unknown method/i.test(e instanceof Error ? e.message : String(e))) throw e
          detail = { unsupported: true }
        }
        fields = { token: '' }
        break
      case 'heartbeat':
        detail = await rpc('hexbot.heartbeat.status', { bot: bot?.name })
        data = (detail.recent as RowData[] | undefined) ?? []
        fields = { text: str(detail.text) }
        break
      case 'connect':
        detail = await rpc('hexbot.connect.status')
        break
      case 'updates':
        detail = await rpc('hexbot.update.status')
        fields = { version: '' }
        break
      case 'jobs': {
        const jobs = async (name?: string) => {
          const result = await rpc<{ jobs: RowData[] }>('hexbot.jobs.list', {
            ...(name && { bot: name }),
            include_disabled: true
          })
          return name ? result.jobs.map(job => ({ ...job, bot: name })) : result.jobs
        }
        try {
          data = await jobs(bot?.name)
        } catch (error) {
          // Daemons before the combined list require a bot handle.
          if (bot || !(error instanceof Error && /missing parameter: bot/i.test(error.message))) throw error
          data = (await Promise.all(mobile.bots.map(b => jobs(b.name)))).flat()
        }
        break
      }
      case 'job':
      case 'job-create':
        // Where other services call it; never part of the job, which its bot reads.
        if ((panel?.data?.schedule as RowData)?.kind === 'webhook')
          detail = {
            address: await rpc<JobAddress>('hexbot.jobs.hook', {
              bot: panel?.data?.bot,
              job_id: panel?.data?.id
            })
          }
        fields = {
          name: str(panel?.data?.name),
          bot: str(bot?.name ?? panel?.data?.bot ?? mobile.bots[0]?.name),
          prompt: str(panel?.data?.prompt),
          ...jobStartFields((panel?.data as unknown as Job | undefined)?.schedule),
          notify: kind === 'job-create' || panel?.data?.notify === true,
          script: str(panel?.data?.script),
          workdir: str(panel?.data?.workdir),
          provider: str(panel?.data?.provider),
          model: str(panel?.data?.model),
          reasoning_effort: str(panel?.data?.reasoning_effort),
          repeat: str((panel?.data?.repeat as RowData)?.times),
          skills: ((panel?.data?.skills as string[]) ?? []).join(', ')
        }
        break
      case 'activity':
        data = (await rpc<{ messages: RowData[] }>('hexbot.activity.list', { limit: 100 })).messages
        break
    }
    if (['bot', 'bot-create'].includes(kind) && panel?.data?.draft)
      fields = { ...fields, ...(panel.data.draft as Values) }
    if (current === epoch.current) {
      setRows(data)
      // A plugin card reloads after each action; keep values typed but not
      // yet saved. It opens empty, and Save values clears them itself.
      if (kind !== 'plugin' && (!keep || kind === 'providers')) setValues(fields)
      // An open vault item read again keeps what it showed, so an identity's
      // edits still save with its fields.
      if (keep && kind === 'vault-item')
        setExtra(previous =>
          (previous.item as VaultItem | undefined)?.id === (detail.item as VaultItem | undefined)?.id
            ? { ...detail, opened: previous.opened ?? detail.opened, revealed: previous.revealed }
            : detail
        )
      else setExtra(detail)
    }
  }
  useEffect(() => {
    epoch.current++
    if (!requested) return
    setRows([])
    setValues({})
    setExtra({})
    setError(null)
    setNotice(null)
    setBusy(false)
    setLoading(true)
    const current = epoch.current
    void load()
      .catch(e => {
        if (current === epoch.current) setError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (current === epoch.current) {
          setLoading(false)
          setLoadedPanel(requested)
        }
      })
    return () => {
      epoch.current++
    }
    // A panel is a snapshot; changing it loads a fresh form.
  }, [requested])
  useEffect(() => {
    if (kind === 'apple-health' && mobile.connection === 'connected')
      void mobile.loadComputers().catch(() => {})
  }, [kind, mobile.connects, mobile.connection])
  // A page on the stack stays while one is pushed over it, so it reads again
  // when it is back on top: a provider just connected shows as connected.
  const wasActive = useRef(active)
  useEffect(() => {
    const back = active && !wasActive.current
    wasActive.current = active
    if (!back || !requested || panelLoading) return
    const current = epoch.current
    void load(true).catch(e => {
      if (current === epoch.current) setError(e instanceof Error ? e.message : String(e))
    })
  }, [active])
  // A heartbeat starts or ends, or the bot changes its checklist, while the card is open.
  useEffect(() => {
    if (kind !== 'heartbeat' || panelLoading) return
    const current = epoch.current
    const shown = str(extra.text)
    // A newer change reads again; this answer may arrive after it.
    let newer = false
    void rpc<RowData>('hexbot.heartbeat.status', { bot: bot?.name })
      .then(detail => {
        if (newer || current !== epoch.current) return
        setRows((detail.recent as RowData[] | undefined) ?? [])
        setExtra(detail)
        // Unsaved edits stay.
        setValues(v => (v.text === shown ? { ...v, text: str(detail.text) } : v))
      })
      .catch(() => {})
    return () => {
      newer = true
    }
  }, [mobile.heartbeats])
  // A bot's Discord connection comes online, drops, or joins a room while its
  // page, or the Discord plugin's, is open.
  useEffect(() => {
    const discordPlugin = kind === 'plugin' && panel?.data?.kind === 'connector' && panel?.data?.id === 'discord'
    if ((kind !== 'discord' && !discordPlugin) || panelLoading) return
    const current = epoch.current
    void load(true).catch(e => {
      if (current === epoch.current) setError(e instanceof Error ? e.message : String(e))
    })
  }, [mobile.discordChanges])
  // The vault changes elsewhere, or a site's icon arrives, while its list is
  // open; one that comes while it loads is read once the load ends.
  const vaultSeen = useRef(mobile.vaultChanges)
  useEffect(() => {
    vaultSeen.current = mobile.vaultChanges
  }, [kind])
  useEffect(() => {
    // An open item reads its grants again too, so a switch never starts
    // from bots changed elsewhere; what was typed stays.
    if (
      (kind !== 'vault' && kind !== 'vault-item') ||
      panelLoading ||
      vaultSeen.current === mobile.vaultChanges
    )
      return
    vaultSeen.current = mobile.vaultChanges
    const current = epoch.current
    void load(true).catch(e => {
      if (current === epoch.current) setError(e instanceof Error ? e.message : String(e))
    })
  }, [mobile.vaultChanges, panelLoading])
  // A connector panel reads its row again after a sign-in or sign-out, so
  // it shows who is signed in and offers the right actions.
  const reloadConnector = async () => {
    if (kind !== 'connector' || !panel) return
    const { connectors } = await rpc<{ connectors: Connector[] }>(
      'hexbot.connectors.list',
      bot ? { bot: bot.name } : {}
    )
    const fresh = connectors.find(c => c.id === str(panel.data?.id))
    setExtra({})
    if (fresh) onNavigate({ ...panel, data: fresh as unknown as RowData })
  }
  // A signed-in MCP server is tried at once, which counts its tools.
  const testServer = async (id: string) => {
    const result = await rpc<{ message: string }>('hexbot.connectors.test', { id })
    setNotice(result.message)
    await reloadConnector()
  }
  // Whether each server the user added answers now, asked when the list opens.
  const [serverStates, setServerStates] = useState<Record<string, ServerStatus>>({})
  useEffect(() => {
    if (kind !== 'providers') return
    let current = true
    for (const { id, server } of rows as unknown as Provider[]) {
      if (!server?.editable) continue
      const found = (status: ServerStatus) =>
        current && setServerStates(states => ({ ...states, [id]: status }))
      found('checking')
      rpc('hexbot.providers.server_test', { base_url: server.base_url, id }).then(
        () => found('connected'),
        () => found('unreachable')
      )
    }
    return () => {
      current = false
    }
  }, [kind, rows])
  // What the form holds now, for a sign-in that finishes later.
  const latestValues = useRef(values)
  latestValues.current = values
  // A sign-in finished: each connector it connected goes to the bots chosen
  // before it, and a bot that was waiting for one keeps it. A sign-in that
  // renews one that stopped working changes no bots.
  const signedIn = async (next: RowData) => {
    setNotice(
      Array.isArray(next.skipped) && next.skipped.length
        ? str(next.message)
        : next.email
          ? `Signed in as ${str(next.email)}`
          : str(next.message)
    )
    const account = (panel?.data as unknown as Connector | undefined)?.account
    // From a bot's own plugins, that bot gets it, as on the web.
    const give = bot
      ? [bot.name]
      : pluginsTable
        ? []
        : pluginRoster.filter(b => latestValues.current[`give:${b.name}`] === true).map(b => b.name)
    if (!account?.signed_in && give.length) {
      // An older daemon connects the one connector and does not say so.
      const ids = Array.isArray(next.connected) ? next.connected.map(str) : [str(panel?.data?.id)]
      const plugins = pluginRows(await rpc<PluginsList>('hexbot.plugins.list'))
      for (const id of ids) {
        const item = plugins.find(p => p.kind === 'connector' && p.id === id)
        await rpc('hexbot.plugins.set_bots', {
          kind: 'connector',
          id,
          bots: item ? withWaiting(item, [...new Set([...item.bots, ...give])]) : give
        })
      }
    }
    void mobile.refresh()
    await reloadConnector()
  }
  // A Google or Microsoft sign-in from a connector panel finishes on its
  // own: the daemon is asked until it says done.
  const signingIn =
    kind === 'connector' && extra.account_login === true && extra.status === 'pending'
  // The sign-in still waiting, so an answer for one the user stopped is dropped.
  const waitingLogin = useRef<unknown>(null)
  waitingLogin.current = signingIn ? extra.login_id : null
  useEffect(() => {
    if (!signingIn) return
    const current = epoch.current
    const timer = setInterval(() => {
      void rpc<RowData>('hexbot.accounts.sign_in_poll', { login_id: extra.login_id })
        .then(next => {
          if (current !== epoch.current || waitingLogin.current !== next.login_id) return
          setExtra(e => ({ ...e, ...next }))
          if (next.status === 'done') {
            void signedIn(next).catch(e => setError(e instanceof Error ? e.message : String(e)))
          } else if (next.status === 'error' || next.status === 'cancelled')
            // Cancelled elsewhere: another sign-in replaced it, or Sign out ended it.
            setError(str(next.message))
        })
        .catch(() => {})
    }, 2000)
    return () => clearInterval(timer)
  }, [signingIn, extra.login_id])
  const set = (key: string, value: string | boolean) => {
    // Minutes are a number, as the desktop's field keeps them.
    const next = key === 'minutes' ? String(value).replace(/\D/g, '') : value
    setValues(v => ({ ...v, [key]: next }))
    // A connector's result was for what it tested: an edit clears it.
    if (resultBelow) {
      setNotice(null)
      setError(null)
    }
  }
  const field = (
    key: string,
    label: string,
    multiline = false,
    hint?: string,
    secret = false,
    maxLength?: number
  ) => (
    <Field
      key={key}
      label={label}
      testID={`field-${key}`}
      value={str(values[key])}
      onChangeText={v => set(key, v)}
      multiline={multiline}
      hint={hint}
      secureTextEntry={secret}
      // An empty row still reads as a field, as the desktop's placeholders do.
      placeholder={
        /_char_limit$/.test(key) && kind === 'bot'
          ? 'Default'
          : /budget|turns_per/.test(key)
            ? kind === 'room'
              ? 'Daemon setting'
              : 'No limit'
            : kind === 'settings'
              ? 'Not set'
              : undefined
      }
      autoCapitalize="none"
      autoCorrect={!secret && multiline}
      maxLength={maxLength}
    />
  )
  const toggle = (key: string, label: string, fallback = false) => (
    <SwitchRow
      key={key}
      title={label}
      testID={`toggle-${key}`}
      value={(values[key] ?? fallback) === true}
      onValueChange={v => set(key, v)}
      disabled={busy || mobile.connection !== 'connected'}
    />
  )
  const expectedModel =
    values.default_model === undefined &&
    (values.default_fast !== undefined || values.default_reasoning_effort !== undefined)
      ? defaults?.default_model
      : undefined
  const keepDraft =
    kind === 'providers'
      ? { ...values, expectedModel: expectedModel ?? '' }
      : ['bot', 'bot-create'].includes(kind) ? values : undefined
  const navigate = (next: Panel['kind'], data?: RowData) =>
    onNavigate({ kind: next, bot, room, data }, keepDraft)
  const row = (title: string, next: Panel['kind'], subtitle?: string, data?: RowData) => (
    <Row
      key={next}
      title={title}
      subtitle={subtitle}
      testID={`manage-${next}`}
      chevron
      onPress={() => navigate(next, data)}
      disabled={busy || mobile.connection !== 'connected'}
    />
  )
  const action = (
    label: string,
    fn: () => Promise<unknown>,
    destructive = false,
    detail = '',
    unavailable = false,
    icon?: string
  ) => (
    <Row
      key={label}
      leading={icon ? <PluginIcon icon={icon} /> : undefined}
      title={label}
      testID={`action-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
      destructive={destructive}
      disabled={unavailable || busy || mobile.connection !== 'connected'}
      onPress={() =>
        destructive
          ? confirm(label, detail || 'This change applies to the selected daemon.', () => {
              void run(fn)
            })
          : void run(fn)
      }
    />
  )
  const chooseMode = (key: string, inherit = true) => {
    const modeHelp: Record<string, string> = {
      inherit: 'Uses the approval setting of this daemon.',
      ...approvalHelp(mobile.info?.interactive_approvals)
    }
    const options = modes.filter(m => inherit || m.id !== 'inherit')
    const selected = str(values[key]) || (inherit ? 'inherit' : 'smart')
    return (
      <Group title="Approvals">
        {mobile.info && !mobile.info.interactive_approvals && mobile.info.sandbox !== null ? (
          <Banner testID="previous-approval-rules" message="This daemon uses earlier approval rules. Update it for routine file and network access in chats and rooms." />
        ) : null}
        {options.map(m => (
          <ChoiceRow
            key={m.id}
            title={m.label}
            subtitle={modeHelp[m.id]}
            selected={selected === m.id}
            onPress={() => set(key, m.id)}
            testID={`mode-${m.id}`}
          />
        ))}
      </Group>
    )
  }
  const supportsDefaults = typeof defaults?.default_fast === 'boolean'
  const defaultPatch = {
    ...(values.default_model !== undefined ? { default_model: values.default_model || null } : {}),
    ...(values.default_reasoning_effort
      ? { default_reasoning_effort: values.default_reasoning_effort }
      : {}),
    ...(values.default_fast !== undefined ? { default_fast: values.default_fast } : {})
  }
  const defaultGroup = () => (
    <Group
      title="Default for new bots"
      footer={
        chosenModel?.fast
          ? 'Tap the model to change reasoning. Fast mode costs more per token.'
          : 'Choose a model and how hard it thinks. Existing bots keep their own settings.'
      }
    >
      <View style={styles.inset}>
        <ModelPill
          defaultForNewBots
          disabled={busy || mobile.connection !== 'connected'}
          models={mobile.models}
          onChange={next => {
            const id = next.model && next.provider ? `${next.provider}/${next.model}` : ''
            if (next.model !== undefined && id !== defaultId)
              setValues(v => {
                const {
                  default_fast: _fast,
                  default_reasoning_effort: _level,
                  default_model: _model,
                  ...rest
                } = v
                return id === str(defaults?.default_model) ? rest : { ...rest, default_model: id }
              })
            if (next.reasoning !== undefined) set('default_reasoning_effort', next.reasoning)
          }}
          rpc={rpc}
          testID="default-model"
          value={defaultModel}
        />
      </View>
      {chosenModel?.fast ? toggle('default_fast', 'Fast mode', inherited?.default_fast) : null}
    </Group>
  )
  /** Saves the daemon's settings that this page's fields hold. */
  const saveDaemonSettings = () =>
        rpc('hexbot.settings.set', {
          expected_default_model: expectedModel,
          patch: {
            approval_mode: values.approval_mode,
            workspace_dir: values.workspace_dir,
            dream_enabled: values.dream_enabled,
            dream_time: values.dream_time,
            // A daemon from before the heartbeat has no such setting.
            ...(typeof mobile.settings?.heartbeat_enabled === 'boolean'
              ? { heartbeat_enabled: values.heartbeat_enabled }
              : {}),
            // Only a daemon that knows usage data can be asked about it.
            ...(typeof mobile.settings?.usage_data === 'boolean'
              ? { usage_data: values.usage_data }
              : {}),
            ...(editingDefaults ? defaultPatch : {}),
            fallback_model: values.fallback_model || null,
            // A daemon from before the review model has no such setting.
            ...(mobile.settings && 'review_model' in mobile.settings
              ? { review_model: values.review_model || null }
              : {}),
            bot_daily_token_budget: num(values.bot_daily_token_budget),
            room_bot_turns_per_human_turn: num(values.room_bot_turns_per_human_turn),
            room_budget_tokens_per_human_turn: num(values.room_budget_tokens_per_human_turn),
            // A daemon from before the limits has no such settings.
            ...(typeof mobile.settings?.soul_char_limit === 'number'
              ? {
                  soul_char_limit: num(values.soul_char_limit),
                  memory_char_limit: num(values.memory_char_limit)
                }
              : {})
          }
        })

  /** Every client paired to the daemon, each with Revoke. */
  const clientsGroup = () => (
        <Group title="Paired clients">
          {rows.map(d => (
            <Row
              key={str(d.id)}
              leading={
                <View
                  style={[
                    styles.dot,
                    { backgroundColor: d.current ? theme.success : theme.hairline }
                  ]}
                />
              }
              title={str(d.name)}
              subtitle={`${d.current ? 'This device' : str(d.platform)} · Last seen ${formatAgo(
                typeof d.last_seen_at === 'number'
                  ? d.last_seen_at * (d.last_seen_at < 10_000_000_000 ? 1000 : 1)
                  : null
              )}`}
              testID={`device-${d.id}`}
              trailing={
                <Button
                  disabled={busy || mobile.connection !== 'connected'}
                  label="Revoke"
                  onPress={() =>
                    confirm(
                      'Revoke device',
                      d.current
                        ? 'This phone will disconnect and need pairing again.'
                        : 'This device will need pairing again.',
                      () => void run(() => rpc('hexbot.devices.revoke', { id: d.id }))
                    )
                  }
                  size="small"
                  testID={`device-revoke-${d.id}`}
                  variant="destructive"
                />
              }
            />
          ))}
        </Group>
  )

  let save: (() => Promise<unknown>) | undefined
  let saveDisabled = false
  // A save that goes to a chat: this page is gone, with nothing to close.
  let saveLeaves = false
  let saveLabel = kind === 'bot-create' ? 'Create' : 'Save'
  let content: React.ReactNode
  switch (kind) {
    case 'settings':
      save = saveDaemonSettings
      content = (
        <>
          {mobile.info?.approvals === 'sandbox' && mobile.info.sandbox === null ? (
            <Banner
              message={
                mobile.info.platform === 'windows'
                  ? "The Windows sandbox is unavailable, so Auto and Manual refuse local commands, code runs, and file tools, including approved full access; scheduled scripts, local Computer Use (this computer and the bots' computer), and Vault fills do not run in any mode. Bypass has no sandbox or credential protection."
                  : 'No OS sandbox is available, so Manual and Auto ask before every shell command and code run on this computer. Install bubblewrap on the computer running the daemon, then restart the daemon to restore isolation.'
              }
              testID="settings-sandbox-notice"
            />
          ) : null}
          {chooseMode('approval_mode', false)}
          {supportsDefaults ? defaultGroup() : null}
          <Group title="Models" footer="Provider/model, such as anthropic/claude-sonnet-5.">
            {supportsDefaults ? null : field('default_model', 'Default for new bots')}
            {field('fallback_model', 'Fallback when a provider fails')}
            {mobile.settings && 'review_model' in mobile.settings
              ? field(
                  'review_model',
                  'Review model for Auto',
                  false,
                  "Checks actions that need review. Empty uses each bot's own model."
                )
              : null}
          </Group>
          {field('workspace_dir', 'Workspace on the daemon')}
          <Group title="Budgets" footer="Leave a budget empty for no limit.">
            {field('bot_daily_token_budget', 'Daily tokens for each bot')}
            {field('room_bot_turns_per_human_turn', 'Bot replies per room message')}
            {field('room_budget_tokens_per_human_turn', 'Tokens per room message')}
          </Group>
          <Group
            title="Dreaming"
            footer="Each night, bots fold the day's conversations into their memory."
          >
            {toggle('dream_enabled', 'Dreaming')}
            {field('dream_time', 'Dream time', false, '24-hour time on the daemon, such as 03:00')}
          </Group>
          {typeof mobile.settings?.soul_char_limit === 'number' ? (
            <Group
              title="Limits"
              footer="The most characters a bot's soul and memory can hold, from 500 to 20,000. Both sit in every message a bot sends, so longer ones cost more. A bot can have its own."
            >
              {field('soul_char_limit', 'Soul')}
              {field('memory_char_limit', 'Memory')}
            </Group>
          ) : null}
          {typeof mobile.settings?.heartbeat_enabled === 'boolean' ? (
            <Group
              title="Heartbeat"
              footer="Every 30 minutes, day and night, each bot works through its checklist and writes in its chat only when something needs you."
            >
              {toggle('heartbeat_enabled', 'Heartbeat')}
            </Group>
          ) : null}
          {typeof mobile.settings?.usage_data === 'boolean' ? (
            <Group
              title="Privacy"
              footer="The daemon's own anonymous usage data: counts of bots, rooms, chats, and messages, and error codes. Never what anyone writes. This phone has its own switch in Settings."
            >
              {toggle('usage_data', 'Share anonymous usage data')}
            </Group>
          ) : null}
        </>
      )
      break
    case 'approvals':
      save = saveDaemonSettings
      content = (
        <>
          {mobile.info?.approvals === 'sandbox' && mobile.info.sandbox === null ? (
            <Banner
              message={
                mobile.info.platform === 'windows'
                  ? "The Windows sandbox is unavailable, so Auto and Manual refuse local commands, code runs, and file tools, including approved full access; scheduled scripts, local Computer Use (this computer and the bots' computer), and Vault fills do not run in any mode. Bypass has no sandbox or credential protection."
                  : 'No OS sandbox is available, so Manual and Auto ask before every shell command and code run on this computer. Install bubblewrap on the computer running the daemon, then restart the daemon to restore isolation.'
              }
              testID="settings-sandbox-notice"
            />
          ) : null}
          {chooseMode('approval_mode', false)}
          {supportsDefaults ? defaultGroup() : null}
          <Group title="Models" footer="Provider/model, such as anthropic/claude-sonnet-5.">
            {supportsDefaults ? null : field('default_model', 'Default for new bots')}
            {field('fallback_model', 'Fallback when a provider fails')}
            {mobile.settings && 'review_model' in mobile.settings
              ? field(
                  'review_model',
                  'Review model for Auto',
                  false,
                  "Checks actions that need review. Empty uses each bot's own model."
                )
              : null}
          </Group>
          {field('workspace_dir', 'Workspace on the daemon')}
          <Group title="Budgets" footer="Leave a budget empty for no limit.">
            {field('bot_daily_token_budget', 'Daily tokens for each bot')}
            {field('room_bot_turns_per_human_turn', 'Bot replies per room message')}
            {field('room_budget_tokens_per_human_turn', 'Tokens per room message')}
          </Group>
        </>
      )
      break
    case 'daemon-memory':
      save = saveDaemonSettings
      content = (
        <>
          <Group title="You">{row('About you', 'about', 'Every bot you own reads this.')}</Group>
          {typeof mobile.settings?.soul_char_limit === 'number' ? (
            <Group
              title="Limits"
              footer="The most characters a bot's soul and memory can hold, from 500 to 20,000. Both sit in every message a bot sends, so longer ones cost more. A bot can have its own."
            >
              {field('soul_char_limit', 'Soul')}
              {field('memory_char_limit', 'Memory')}
            </Group>
          ) : null}
          <Group
            title="Dreaming"
            footer="Each night, bots fold the day's conversations into their memory."
          >
            {toggle('dream_enabled', 'Dreaming')}
            {field('dream_time', 'Dream time', false, '24-hour time on the daemon, such as 03:00')}
          </Group>
          {typeof mobile.settings?.heartbeat_enabled === 'boolean' ? (
            <Group
              title="Heartbeat"
              footer="Every 30 minutes, day and night, each bot works through its checklist and writes in its chat only when something needs you."
            >
              {toggle('heartbeat_enabled', 'Heartbeat')}
            </Group>
          ) : null}
        </>
      )
      break
    case 'privacy':
      save = typeof mobile.settings?.usage_data === 'boolean' ? saveDaemonSettings : undefined
      content = (
        <>
          {phoneUsage?.available ? (
            <Group
              footer="Once a day: that the app was opened, its version, and whether this is a phone or a tablet. Never what you write, names, or your location."
              title="This phone"
            >
              <SwitchRow
                onValueChange={phoneUsage.setOn}
                testID="settings-usage-data"
                title="Share anonymous usage data"
                value={phoneUsage.on}
              />
            </Group>
          ) : null}
          {typeof mobile.settings?.usage_data === 'boolean' ? (
            <Group
              title="The daemon"
              footer="Counts of bots, rooms, chats, and messages, and error codes. Never what anyone writes."
            >
              {toggle('usage_data', 'Share anonymous usage data')}
            </Group>
          ) : null}
          <Group>
            <Row
              chevron
              onPress={() => void WebBrowser.openBrowserAsync(USAGE_DOCS_URL)}
              testID="settings-usage-docs"
              title="Every event we collect"
            />
          </Group>
        </>
      )
      break
    case 'apple-health': {
      if (typeof mobile.computersListed === 'object') {
        content = (
          <Banner
            message={mobile.computersListed.error}
            testID="apple-health-error"
            tone="danger"
            actionLabel="Try again"
            onAction={() => void mobile.loadComputers().catch(() => {})}
          />
        )
        break
      }
      if (mobile.computersListed === 'loading') {
        content = <Text tone="muted">Loading devices…</Text>
        break
      }
      const selected = str(panel?.data?.device)
      const entries = deviceDirectory(
        mobile.computers ?? [],
        mobile.devices ?? [],
        mobile.deviceServices
      )
      const local = entries.find(entry => entry.current)
      const remote = entries.filter(
        entry =>
          (!selected || selected === entry.id) &&
          !(entry.current && healthPhone) &&
          entry.services.some(s => isHealthService(s.service))
      )
      const legacy = rows.filter(p => !mobile.deviceServices.some(s => s.service === p.id))
      content = (
        <>
          {localHealth && (
            <HealthSharing mobile={mobile} phone={localHealth} entry={local} bot={bot?.name} />
          )}
          {remote.map(entry => (
            <HealthSharing key={entry.id} mobile={mobile} entry={entry} bot={bot?.name} />
          ))}
          {!localHealth && !remote.length && (
            <Text tone="muted">Open Devices on an iPhone or iPad to share Apple Health.</Text>
          )}
          {legacy.length > 0 && (
            <Group title="All sharing devices">
              {legacy.map(p => (
                <Row
                  key={str(p.id)}
                  title={p.id === 'phone_health' ? 'Today’s summary' : str(p.name)}
                  testID={'health-plugin-' + p.id}
                  chevron
                  onPress={() => navigate('plugin', p)}
                />
              ))}
            </Group>
          )}
        </>
      )
      break
    }
    case 'computer':
    case 'device':
      content = (
        <Computers
          mobile={mobile}
          selected={str(panel?.data?.device)}
          active={active !== false}
          open={entry => navigate('device', { device: entry.id, name: entry.name })}
          openHealth={entry => navigate('apple-health', { device: entry.id })}
          pair={() => navigate('network')}
          revoke={id =>
            void run(async () => {
              await rpc('hexbot.devices.revoke', { id })
              await mobile.loadComputers()
            }, true)
          }
          phone={
            phoneShares ? (
              <Group
                footer="Choose which bots can use each service while Hexbot is open. Bots with access to all sharing devices can use it immediately. Location is read on demand."
                title="This phone"
              >
                <SwitchRow
                  onValueChange={on => phoneShares.onChange('calendar', on)}
                  testID="settings-phone-calendar"
                  title="Share its calendar with bots"
                  value={phoneShares.calendar}
                />
                <SwitchRow
                  onValueChange={on => phoneShares.onChange('location', on)}
                  testID="settings-phone-location"
                  title="Share where it is with bots"
                  value={phoneShares.location}
                />
                {healthPhone && (
                  <HealthRow
                    phone={healthPhone}
                    open={() => navigate('apple-health', { device: panel?.data?.device })}
                  />
                )}
              </Group>
            ) : null
          }
        />
      )
      break
    case 'bot-create':
    case 'bot':
      save = async () => {
        const params = {
          name: values.name,
          display_name: values.display_name,
          title: values.title,
          description: values.description,
          // A bot's soul is saved from its own card; only a new bot starts with one here.
          ...(bot ? {} : { persona: values.persona, ...(newFace ? { face: newFace } : {}) }),
          // Without a model the daemon uses its default.
          ...(values.provider && values.model
            ? { provider: values.provider, model: values.model }
            : {}),
          ...(bot || values.reasoning_effort
            ? { reasoning_effort: values.reasoning_effort || null }
            : {}),
          ...(!bot && chosenModel?.fast && values.fast !== undefined ? { fast: values.fast } : {}),
          ...(bot
            ? {
                approval_mode: values.approval_mode,
                workdir: values.workdir || null,
                dream_enabled: values.dream_enabled,
                notify: values.notify,
                // Only when changed: a daemon from before fast mode refuses the field.
                ...(values.fast !== (bot.fast ?? false) ? { fast: values.fast === true } : {}),
                // Only a limit the user changed: a daemon from before the limits
                // refuses them, and a limit the field can't show is kept.
                ...Object.fromEntries(
                  (['soul_char_limit', 'memory_char_limit'] as const)
                    .filter(key => str(values[key]) !== str(bot[key]))
                    .map(key => [key, num(values[key])])
                )
              }
            : {})
        }
        const result = await rpc<{ bot: Bot; section?: Section }>(
          bot ? 'hexbot.bots.update' : 'hexbot.bots.create',
          params
        ).catch(error => {
          // A daemon from before stored faces refuses the field; it draws one from the name.
          if (!('face' in params) || !refusesFace(error)) throw error
          const { face: _face, ...rest } = params
          return rpc<{ bot: Bot; section?: Section }>('hexbot.bots.create', rest)
        })
        if (!bot && result.section) await mobile.openSection(result.bot, result.section)
        return result
      }
      content = (
        <>
          <View style={[styles.identity, { backgroundColor: theme.surface }]}>
            {bot ? (
              <>
                <BotFace
                  face={bot.face}
                  imageUri={botPhoto(bot)}
                  mood={moodForStatus(botStatusOf(bot, mobile.sections))}
                  name={bot.display_name}
                  size={88}
                />
                <Button
                  disabled={busy}
                  label="Change face"
                  onPress={() => navigate('face')}
                  size="small"
                  style={{ alignSelf: 'center' }}
                  testID="action-change-face"
                  variant="secondary"
                />
              </>
            ) : (
              <View style={styles.facePreview}>
                <Pressable
                  accessibilityLabel="Change face"
                  accessibilityRole="button"
                  accessibilityState={{ disabled: busy, expanded: choosingFace }}
                  disabled={busy}
                  onPress={() => setChoosingFace(open => !open)}
                  style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}
                  testID="new-bot-face-preview"
                >
                  <BotFace
                    face={newFace}
                    name={str(values.display_name) || str(values.name) || 'New bot'}
                    size={88}
                  />
                </Pressable>
                <IconButton
                  accessibilityLabel="Shuffle face"
                  disabled={busy}
                  icon="shuffle"
                  onPress={() => {
                    const face = randomFace([
                      newFace,
                      ...mobile.bots.flatMap(b => [b.face, b.kept_face])
                    ])
                    setValues(v => ({ ...v, face_color: face.color, face_shape: face.shape }))
                  }}
                  size={36}
                  style={styles.shuffleFace}
                  testID="action-shuffle-face"
                  variant="tinted"
                />
              </View>
            )}
            {!bot && choosingFace && newFace ? (
              <View style={styles.newFace}>
                <FacePicker
                  onChange={face =>
                    setValues(v => ({ ...v, face_color: face.color, face_shape: face.shape }))
                  }
                  testID="new-bot-face"
                  value={newFace}
                />
              </View>
            ) : null}
            {bot ? null : (
              <Text align="center" tone="muted" variant="footnote">
                You can add a photo later.
              </Text>
            )}
          </View>
          <Group title="Details">
            {!bot
              ? field('name', 'Bot name', false, 'Lowercase letters, numbers and hyphens.')
              : null}
            {field('display_name', 'Name')}
            {field('title', 'Role', false, 'One line, such as Chief of staff.')}
            {field(
              'description',
              'Description',
              true,
              'Other bots read this to know what this bot can tell them about you and your work. Leave it blank and Hexbot writes one for them.',
              false,
              400
            )}
          </Group>
          {bot ? (
            <FingerprintCards
              disabled={busy || mobile.connection !== 'connected'}
              memoryAt={extra.updated_at as null | number | undefined}
              name={bot.display_name}
              onOpen={file => navigate(file)}
              soulAt={(mobile.bots.find(b => b.name === bot.name) ?? bot).persona_updated_at}
            />
          ) : (
            field(
              'persona',
              'Soul',
              true,
              `${str(values.display_name) || 'The bot'} can edit its soul too and says when it does. Your chat takes changes after it summarises older messages.`,
              false,
              Number(mobile.settings?.soul_char_limit) || 4000
            )
          )}
          <Group
            title="Model"
            footer={
              chosenModel?.fast
                ? 'Fast mode costs more per token. Scheduled jobs and the heartbeat keep the standard speed.'
                : 'Applies from the next message.'
            }
          >
            <View style={styles.inset}>
              <ModelPill
                disabled={busy || mobile.connection !== 'connected'}
                models={mobile.models}
                onChange={next => {
                  if (next.reasoning !== undefined) set('reasoning_effort', next.reasoning)
                  if (!next.provider || !next.model) return
                  if (next.provider === values.provider && next.model === values.model) return
                  setValues(v => {
                    const { fast: _fast, reasoning_effort: _level, ...rest } = v
                    return { ...(bot ? v : rest), ...next }
                  })
                }}
                rpc={rpc}
                testID="manage-models"
                value={{
                  model: str(values.model),
                  provider: str(values.provider),
                  reasoning: str(values.reasoning_effort ?? botDefaults?.default_reasoning_effort)
                }}
              />
            </View>
            {chosenModel?.fast ? toggle('fast', 'Fast mode', botDefaults?.default_fast) : null}
          </Group>
          {bot ? (
            <>
              {chooseMode('approval_mode')}
              {field(
                'workdir',
                'Workspace on the daemon',
                false,
                'Leave empty to use the daemon workspace.'
              )}
              <Group title="What it can use">
                {row('Tools', 'tools', `${bot.tools.length} on`)}
                {row('Connectors', 'connectors')}
                {row('Skills', 'skills', bot.skills.length ? `${bot.skills.length} on` : undefined)}
                {/* Shown once Discord is on for the bot in Plugins. */}
                {bot.discord !== false ? row('Discord', 'discord') : null}
              </Group>
              <Group title="What it remembers">
                {toggle('dream_enabled', 'Dreaming')}
                {row('Dreaming history', 'dreams')}
                {row('Scheduled jobs', 'jobs')}
              </Group>
              {bot.soul_cap !== undefined ? (
                <Group
                  title="Limits"
                  footer={`The most characters its soul and memory can hold, from 500 to 20,000. Leave one empty for the default in Settings: soul ${str(mobile.settings?.soul_char_limit) || '4000'}, memory ${str(mobile.settings?.memory_char_limit) || '2200'}.`}
                >
                  {field('soul_char_limit', 'Soul limit')}
                  {field('memory_char_limit', 'Memory limit')}
                </Group>
              ) : null}
              {typeof mobile.settings?.heartbeat_enabled === 'boolean' ? (
                <Group title="On its own">{row('Heartbeat', 'heartbeat')}</Group>
              ) : null}
              <Group title="Notifications">{toggle('notify', 'Notify me')}</Group>
              <Group>
                {action('Clear stopped status', () =>
                  rpc('hexbot.bots.clear_status', { name: bot.name })
                )}
                {bot.primary === false && !mobile.bots.some(b => b.primary)
                  ? action('Make primary', async () => {
                      const result = await rpc<{ bot: Bot }>('hexbot.bots.set_primary', {
                        name: bot.name
                      })
                      // The bot's chat takes the new tools with its next message. An
                      // older daemon makes a new section, as its older ones keep theirs.
                      const { section } = await rpc<{ section: Section }>(
                        'hexbot.sections.create',
                        { bot: bot.name }
                      )
                      await mobile.openSection(result.bot, section)
                    })
                  : null}
                {checkinsSection
                  ? action(
                      'Delete earlier check-ins',
                      async () => {
                        await rpc('hexbot.sections.delete', { id: checkinsSection.id })
                        await mobile.refresh()
                      },
                      true,
                      'This deletes what check-ins told you before the heartbeat replaced them.'
                    )
                  : null}
                {/* The primary bot stays; the daemon refuses to delete it too. */}
                {bot.primary ? null : (
                  <Row
                    destructive
                    disabled={busy || mobile.connection !== 'connected'}
                    onPress={() => navigate('bot-delete')}
                    testID="action-delete-bot"
                    title="Delete bot"
                  />
                )}
              </Group>
            </>
          ) : null}
        </>
      )
      break
    case 'bot-delete': {
      if (!bot || bot.primary) {
        content = null
        break
      }
      const name = (bot.display_name || bot.name).replace(/\r\n?/g, '\n')
      content = (
        <>
          <View style={styles.identity}>
            <BotFace face={bot.face} imageUri={botPhoto(bot)} name={name} size={64} />
            <Text align="center" variant="headline" selectable>
              {name}
            </Text>
            <Text align="center" variant="callout" tone="muted">
              This permanently deletes the bot, its chat, memory, and scheduled jobs.
            </Text>
          </View>
          <Field
            autoCapitalize="none"
            autoCorrect={false}
            autoFocus
            editable={!busy}
            label="Type the name exactly as shown, including capital letters and spaces."
            multiline={name.includes('\n')}
            onChangeText={text => set('confirm', text)}
            testID="field-confirm-bot-name"
            value={str(values.confirm)}
          />
          <Button
            busy={busy}
            busyLabel="Deleting…"
            disabled={!requested || values.confirm !== name || mobile.connection !== 'connected'}
            label="Delete permanently"
            onPress={() => void run(() => mobile.deleteBot(bot.name))}
            testID="confirm-delete-bot"
            variant="destructive"
            wide
          />
        </>
      )
      break
    }
    case 'memory':
      save = () => rpc('hexbot.memory.bot.set', { bot: bot?.name, memory_md: values.memory_md })
      content = (
        <DocumentPanel
          about={aboutFile('memory', bot?.display_name ?? 'The bot')}
          cap={Number(extra.cap) || undefined}
          fileName="MEMORY.md"
          onChange={text => set('memory_md', text)}
          value={str(values.memory_md)}
        />
      )
      break
    case 'soul':
      save = () => rpc('hexbot.bots.update', { name: bot?.name, persona: values.persona })
      content = (
        <DocumentPanel
          about={aboutFile('soul', bot?.display_name ?? 'The bot')}
          cap={(mobile.bots.find(b => b.name === bot?.name) ?? bot)?.soul_cap}
          fileName="SOUL.md"
          onChange={text => set('persona', text)}
          value={str(values.persona)}
        />
      )
      break
    case 'face':
      content = bot ? <FaceEditor bot={bot} mobile={mobile} /> : null
      break
    case 'licenses':
      content = <Licenses />
      break
    case 'about':
      save = () => rpc('hexbot.memory.user.set', { text: values.text })
      content = field('text', 'About you', true, 'Every bot you own reads this.', false, 2000)
      break
    case 'tools': {
      const available = bot?.available_tools as string[] | undefined
      content = (
        <>
          {bot && <SharedFolders mobile={mobile} bot={bot.name} />}
          <Group
            footer={`What ${bot?.display_name ?? 'this bot'} can do. Which computers it uses is in Settings, Devices. Tools the daemon isn't set up for don't appear. Changes apply from the next message.`}
          >
            {TOOLS.filter(tool => !available || available.includes(tool.key)).map(tool => (
              <SwitchRow
                key={tool.key}
                title={tool.label}
                subtitle={tool.description}
                testID={`tool-${tool.key}`}
                value={(bot?.tools as string[] | undefined)?.includes(tool.key) ?? false}
                disabled={busy || mobile.connection !== 'connected'}
                onValueChange={enabled => {
                  if (bot)
                    void run(async () => {
                      const result = await rpc<{ bot: Bot }>('hexbot.bots.update', {
                        name: bot.name,
                        tools: enabled
                          ? [...bot.tools, tool.key]
                          : bot.tools.filter(t => t !== tool.key)
                      })
                      onNavigate({ kind: 'tools', bot: result.bot })
                    })
                }}
              />
            ))}
          </Group>
        </>
      )
      break
    }
    case 'rooms':
      content = (
        <Group>
          {rows.map(r => (
            <Row
              key={str(r.id)}
              title={str(r.name)}
              subtitle={r.archived_at ? 'Archived' : `${(r.members as unknown[]).length} members`}
              testID={`managed-room-${r.id}`}
              chevron
              onPress={() =>
                onOpenRoom && !r.archived_at
                  ? onOpenRoom(r as unknown as Room)
                  : onNavigate({ kind: 'room', room: r as unknown as Room })
              }
            />
          ))}
        </Group>
      )
      break
    case 'room-create':
    case 'room': {
      const joined = (name: string) =>
        room
          ? room.members.some(m => m.member_kind === 'bot' && m.member_id === name && !m.left_at)
          : values[`member-${name}`] === true
      // A main bot that has left the room since reads as none, and the daemon clears it on save.
      const mainBot = joined(str(values.main_bot)) ? str(values.main_bot) : ''
      save = async () => {
        const members = mobile.bots.filter(b => joined(b.name)).map(b => b.name)
        const result = await rpc<{ room: Room }>(
          room ? 'hexbot.rooms.update' : 'hexbot.rooms.create',
          {
            ...(room
              ? {
                  id: room.id,
                  limits: {
                    bot_turns_per_human_turn: num(values.bot_turns_per_human_turn),
                    budget_tokens_per_human_turn: num(values.budget_tokens_per_human_turn)
                  },
                  // A Discord room stays on Manual.
                  ...(room.discord ? {} : { approval_mode: values.approval_mode })
                }
              : { members }),
            name: values.name,
            // A Discord room has no main bot.
            ...(room?.discord ? {} : { main_bot: mainBot || null })
          }
        )
        if (!room) await mobile.openRoom(result.room)
        return result
      }
      content = (
        <>
          {field('name', 'Room name')}
          {room?.discord ? null : (
            <Group
              title="Main bot"
              footer="Answers when nobody is mentioned. Mention a bot with @ to ask it directly. Only bots in the room can be its main bot."
            >
              {[
                { name: '', display_name: 'No main bot' },
                ...mobile.bots.filter(b => joined(b.name))
              ].map(b => (
                <ChoiceRow
                  key={b.name || 'none'}
                  title={b.display_name}
                  testID={`main-bot-${b.name || 'none'}`}
                  selected={mainBot === b.name}
                  onPress={() => set('main_bot', b.name)}
                />
              ))}
            </Group>
          )}
          <Group
            title="Bots"
            footer={
              room?.discord
                ? 'A bot joins when someone mentions it in Discord, or when anyone writes where it is an active member or answers everyone. One you remove comes back when someone mentions it.'
                : undefined
            }
          >
            {mobile.bots
              .filter(b => !room?.discord || joined(b.name))
              .map(b => {
                return (
                  <SwitchRow
                    key={b.name}
                    title={b.display_name}
                    testID={`member-${b.name}`}
                    value={joined(b.name)}
                    disabled={busy || mobile.connection !== 'connected'}
                    leading={
                      <BotFace
                        face={b.face}
                        imageUri={botPhoto(b)}
                        name={b.display_name}
                        size={28}
                      />
                    }
                    onValueChange={enabled => {
                      if (!room) {
                        // A bot that leaves the new room cannot stay its main bot.
                        if (!enabled && str(values.main_bot) === b.name) set('main_bot', '')
                        return set(`member-${b.name}`, enabled)
                      }
                      const change = () =>
                        void run(async () => {
                          const updated = await rpc<{ room: Room & { deleted?: boolean } }>(
                            enabled ? 'hexbot.rooms.add_member' : 'hexbot.rooms.remove_member',
                            { id: room.id, bot: b.name }
                          )
                          // Removing the last bot deleted the room; the refresh leaves it.
                          if (updated.room.deleted) return onClose()
                          onNavigate({ kind: 'room', room: updated.room })
                        })
                      const last = !room.members.some(
                        m => m.member_kind === 'bot' && m.member_id !== b.name && !m.left_at
                      )
                      if (enabled || !last) return change()
                      confirm(
                        'Remove and delete room',
                        `${b.display_name} is the last bot here. Removing it deletes this room, its transcript and the memory made from it. The bot itself stays.`,
                        change
                      )
                    }}
                  />
                )
              })}
          </Group>
          {room ? (
            <>
              {room.discord ? (
                <Group title="Approvals">
                  <Row
                    title="Manual"
                    subtitle="People in Discord are not you, so bots there only search the web, read the server and keep notes."
                    testID="room-discord-approvals"
                  />
                  {action('Open in Discord', () => Linking.openURL(room.discord!.url))}
                </Group>
              ) : (
                chooseMode('approval_mode')
              )}
              <Group title="Budgets" footer="Leave a budget empty to use the daemon setting.">
                {field('bot_turns_per_human_turn', 'Bot replies per message')}
                {field('budget_tokens_per_human_turn', 'Tokens per message')}
              </Group>
              <Group>
                {action(room.archived_at ? 'Restore room' : 'Archive room', async () => {
                  await rpc(room.archived_at ? 'hexbot.rooms.unarchive' : 'hexbot.rooms.archive', {
                    id: room.id
                  })
                  // Archiving the open room leaves it; restoring keeps whatever is open.
                  if (!room.archived_at && isOpenRoom(mobile.route, room.id)) mobile.back()
                  onClose()
                })}
                {action(
                  'Delete room',
                  async () => {
                    await rpc('hexbot.rooms.delete', { id: room.id })
                    if (isOpenRoom(mobile.route, room.id)) mobile.back()
                    onClose()
                  },
                  true,
                  'This deletes this room and its history.'
                )}
              </Group>
            </>
          ) : null}
        </>
      )
      break
    }
    case 'providers': {
      // The server row adds OpenAI-compatible servers; each saved one opens
      // its own form.
      const adds = (p: RowData) => p.id === SERVER_PROVIDER
      const provider = (p: RowData) => (
        <Row
          key={str(p.id)}
          title={str(p.label)}
          subtitle={
            adds(p)
              ? SERVER_DESCRIPTION
              : p.server
                ? [
                    SERVER_STATUS_LABELS[serverStates[str(p.id)]],
                    serverSubtitle(p as unknown as Provider)
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : p.configured
                  ? 'Connected'
                  : 'Not connected'
          }
          testID={`provider-${p.id}`}
          chevron
          onPress={() =>
            adds(p) ? navigate('server') : navigate(p.server ? 'server' : 'provider', p)
          }
        />
      )
      // Connected ones first, under their own label, as on the desktop, and
      // the server row on top of the rest: adding a server never connects it.
      const connected = rows.filter(p => p.configured === true && !adds(p))
      const rest = [...rows.filter(adds), ...rows.filter(p => p.configured !== true && !adds(p))]
      if (supportsDefaults && (connected.length || defaults?.default_model))
        save = () =>
          rpc('hexbot.settings.set', { patch: defaultPatch, expected_default_model: expectedModel })
      content = (
        <>
          {connected.length ? (
            <Group title={PROVIDERS_SAVED_TITLE}>{connected.map(provider)}</Group>
          ) : null}
          {save ? defaultGroup() : null}
          {rest.length ? (
            <Group title={connected.length ? 'More providers' : 'All providers'}>
              {rest.map(provider)}
            </Group>
          ) : null}
        </>
      )
      break
    }
    case 'provider': {
      const provider = str(panel?.data?.id)
      content = (
        <>
          <Text>{str(panel?.data?.label)}</Text>
          <>
            {field('key', 'API key', false, undefined, true)}
            <Group>
              {action('Save API key', () =>
                rpc('hexbot.providers.set_key', { provider, key: values.key })
              )}
              {action('Sign in', async () => {
                const login = await rpc('hexbot.providers.login_start', { provider })
                setExtra(login)
                if (login.message) setNotice(str(login.message))
                if (login.url) await Linking.openURL(str(login.url))
              })}
              {extra.login_id ? (
                <>
                  {extra.code ? <Text selectable>{str(extra.code)}</Text> : null}
                  {action('Check sign-in', async () => {
                    const login = await rpc('hexbot.providers.login_poll', {
                      login_id: extra.login_id
                    })
                    setNotice(str(login.message || login.status))
                    setExtra({ ...extra, ...login })
                  })}
                  {action('Cancel sign-in', () =>
                    rpc('hexbot.providers.login_cancel', { login_id: extra.login_id })
                  )}
                </>
              ) : null}
              {action(
                'Disconnect provider',
                () => rpc('hexbot.providers.clear_key', { provider }),
                true
              )}
            </Group>
          </>
        </>
      )
      break
    }
    case 'server': {
      const saved = panel?.data as unknown as Provider | undefined
      const id = saved?.id
      // A certificate just trusted, null for one to forget, or the saved one.
      const certificate = extra.certificate as null | TrustedCertificate | undefined
      const refused = extra.refused as null | TrustedCertificate | undefined
      const draft: ServerDraft = {
        address: str(values.base_url),
        certificate,
        forgetKey: false,
        key: str(values.key),
        name: str(values.name),
        window: str(values.window)
      }
      const problem = serverDraftProblem(draft)
      if (saved && !saved.server?.editable) {
        content = (
          <Text>Set in the daemon&apos;s config.yaml. Change it there, then refresh.</Text>
        )
        break
      }
      // Keep the certificate the daemon stopped at, to offer to trust it.
      const reach = async (method: string, params: RowData) => {
        setExtra(e => ({ ...e, refused: null }))
        try {
          return await rpc(method, params)
        } catch (e) {
          setExtra(current => ({ ...current, refused: refusedCertificate(e, draft.address) }))
          throw e
        }
      }
      const test = async (form: ServerDraft) => {
        const found = await reach('hexbot.providers.server_test', serverTestParams(form, id))
        // The daemon may have found the API under /v1.
        set('base_url', str(found.base_url))
        setNotice(`Found ${modelsSummary((found.models as string[]) ?? [])}`)
      }
      if (!problem) {
        save = async () => {
          const result = await reach('hexbot.providers.server_save', serverSaveParams(draft, id))
          setNotice(`Saved. ${modelsSummary((result.models as string[]) ?? [])}`)
        }
      }
      content = (
        <>
          {refused && certificateApplies(refused, draft.address) ? (
            <Group footer={`${TRUST_CERTIFICATE_HINT}\n${refused.fingerprint}`}>
              {action(TRUST_CERTIFICATE, () => {
                setExtra(e => ({ ...e, certificate: refused }))
                return test({ ...draft, certificate: refused })
              })}
            </Group>
          ) : null}
          <Group>
            {field('name', 'Name', false, undefined, false, 40)}
            {field('base_url', 'Address', false, SERVER_ADDRESS_HINT)}
            {field(
              'key',
              'API key',
              false,
              saved?.server?.has_key ? 'Saved. Type to replace.' : 'Optional.',
              true
            )}
            {field('window', 'Context window', false, SERVER_WINDOW_HINT)}
          </Group>
          <Group footer={problem ?? (certificate === null ? FORGET_CERTIFICATE_NOTE : undefined)}>
            {action(
              'Test',
              () => test(draft),
              false,
              '',
              !draft.address.trim()
            )}
            {saved?.server?.certificate && certificate !== null ? (
              <Row
                title="Forget certificate"
                testID="action-forget-certificate"
                disabled={busy}
                onPress={() => setExtra(e => ({ ...e, certificate: null, refused: null }))}
              />
            ) : null}
            {saved?.server?.has_key
              ? action('Forget key', async () => {
                  await rpc(
                    'hexbot.providers.server_save',
                    serverSaveParams({ ...draft, forgetKey: true, key: '' }, id)
                  )
                  // The panel holds the server as it was opened, so go back.
                  ;(onBack ?? onClose)()
                })
              : null}
            {saved
              ? action(
                  'Remove server',
                  async () => {
                    await rpc('hexbot.providers.server_remove', { id })
                    ;(onBack ?? onClose)()
                  },
                  true,
                  'Bots on it stop answering until you choose another model for them.'
                )
              : null}
          </Group>
        </>
      )
      break
    }
    case 'network':
      content = (
        <>
          <Group>
            <SwitchRow
              title="Allow local connections"
              testID="network-lan"
              value={values.lan_enabled === true}
              disabled={busy || mobile.connection !== 'connected'}
              onValueChange={value =>
                confirm(
                  value ? 'Allow local connections' : 'Turn off local connections',
                  value
                    ? 'Paired clients can connect over LAN and Tailscale.'
                    : 'Local clients will disconnect. Use Hex Connect to return from this phone.',
                  () => void run(() => rpc('hexbot.network.set', { lan_enabled: value }))
                )
              }
            />
          </Group>
          <Group
            footer={
              values.lan_enabled === true
                ? undefined
                : 'Turn on local connections to pair another client.'
            }
          >
            {((extra.addresses as string[]) ?? []).map((a, i) => (
              <Row key={a} title={a} testID={`address-${i}`} />
            ))}
            {action(
              'Create pairing code',
              async () => {
                const code = await rpc('hexbot.pairing.code')
                setNotice(`${code.code}\n${code.link}`)
              },
              false,
              '',
              values.lan_enabled !== true
            )}
          </Group>
          {clientsGroup()}
        </>
      )
      break
    case 'devices':
      content = clientsGroup()
      break
    case 'notifications': {
      const offline = busy || mobile.connection !== 'connected'
      const status = str(extra.status)
      content = (
        <>
          <Group
            footer={
              status === 'denied' && extra.canAsk === false
                ? 'Turn on opens Settings, where Hexbot’s notifications are allowed.'
                : undefined
            }
            title="This phone"
          >
            {status === 'unavailable' ? (
              <Row
                subtitle="This build of Hexbot cannot show notifications."
                testID="notifications-unavailable"
                title="Not available"
              />
            ) : status === 'granted' ? (
              <Row
                meta="On"
                testID="notifications-this-phone"
                title="Notifications"
                trailing={
                  <Button
                    label="Send a test"
                    onPress={() => void run(testNotification)}
                    size="small"
                    testID="notifications-test"
                    variant="plain"
                  />
                }
              />
            ) : (
              <Row
                subtitle="Know when a bot replies or needs you."
                testID="notifications-this-phone"
                title="Off"
                trailing={
                  <Button
                    disabled={offline}
                    label="Turn on"
                    onPress={() => void run(() => allowPush(rpc, mobile.active?.deviceId))}
                    size="small"
                    testID="notifications-allow"
                  />
                }
              />
            )}
          </Group>
          <NotificationSounds />
          <Group
            footer="Hex Connect alerts these phones about unread messages and unanswered requests. It cannot read the bot’s name or message."
            title="Phones"
          >
            {rows.length ? (
              rows.map(d => (
                <Row
                  key={str(d.id)}
                  meta="On"
                  subtitle={d.id === mobile.active?.deviceId ? 'This phone' : undefined}
                  testID={`notifications-phone-${d.id}`}
                  title={str(d.name) || 'Phone'}
                />
              ))
            ) : (
              <Row testID="notifications-no-phones" title="No phone takes notifications yet" />
            )}
          </Group>
          <Group
            footer="Replies, approvals, questions, stops and heartbeat messages, on every device. Never about the chat you have open."
            title="Bots"
          >
            {mobile.bots.map(b => (
              <SwitchRow
                disabled={offline}
                key={b.name}
                leading={
                  <BotFace face={b.face} imageUri={botPhoto(b)} name={b.display_name} size={28} />
                }
                onValueChange={on =>
                  void run(() => rpc('hexbot.bots.update', { name: b.name, notify: on }))
                }
                testID={`notifications-bot-${b.name}`}
                title={b.display_name || b.name}
                value={b.notify !== false}
              />
            ))}
          </Group>
        </>
      )
      break
    }
    case 'usage':
      content = <Usage mobile={mobile} />
      break
    case 'connectors': {
      const health = rows.filter(c => c.group === 'devices' && isHealthService(str(c.id)))
      content = (
        <Group>
          {row('Add MCP server', 'mcp')}
          {health.length > 0 && <HealthRow open={() => navigate('apple-health')} />}
          {rows
            .filter(c => !health.includes(c))
            .map(c => (
              <Row
                key={str(c.id)}
                title={str(c.name)}
                subtitle={str(c.state_text)}
                testID={`connector-${c.id}`}
                chevron
                onPress={() => navigate('connector', c)}
              />
            ))}
        </Group>
      )
      break
    }
    case 'connector': {
      const c = panel!.data as unknown as Connector
      const account = c.account
      const provider = account ? accountProvider(account) : 'google'
      const accountName = ACCOUNT_NAMES[provider]
      const pending = extra.account_login === true && extra.status === 'pending'
      // Through Hex Connect Google comes back by itself; on 127.0.0.1 the
      // phone can't load the page, so its address is pasted here.
      const pasteBack =
        pending && extra.mode === 'browser' && !str(extra.redirect_uri).startsWith('https:')
      // The account's other connectors that still wait for a sign-in.
      const listed = (extra.plugins as unknown as Plugin[] | undefined) ?? []
      const self = listed.find(p => p.kind === 'connector' && p.id === c.id)
      const siblings = self && !account?.signed_in ? accountSiblings(self, listed) : []
      const startSignIn = async () => {
        const also = siblings.filter(p => values[`also:${p.id}`] === true).map(p => p.id)
        // The phone is never the daemon's computer: Google returns through
        // Hex Connect when the daemon has it.
        const login = await rpc<RowData>('hexbot.accounts.sign_in_start', {
          service: account!.service,
          ...(also.length ? { also } : {}),
          ...(provider === 'google' ? { return_via: 'connect' } : {})
        })
        setExtra(e => ({ ...e, ...login, account_login: true }))
        // Microsoft's page waits until the code is copied, so the phone
        // doesn't switch away before the user has it.
        if (login.mode === 'device') {
          setNotice(`Copy the code, then sign in on the ${accountName} page.`)
          return
        }
        setNotice(`Finish signing in on the ${accountName} page.`)
        await Linking.openURL(str(login.url))
      }
      const chosen = c.providers?.find(p => p.id === values.provider)
      // A subscription waits for its sign-in, or its renewal; there is nothing to save before it.
      const renewing = values.renewing === true
      const needsSignIn = Boolean(chosen?.sign_in) && (renewing || !chosen?.configured)
      content = (
        <>
          <Text tone="muted">{c.description}</Text>
          {c.mcp?.sign_in ? (
            <ServerSignIn
              connector={c}
              disabled={busy || mobile.connection !== 'connected'}
              onSignedIn={() => void run(() => testServer(c.id))}
              onSignOut={service =>
                void run(async () => {
                  await rpc('hexbot.accounts.disconnect', { service })
                  await reloadConnector()
                })
              }
              rpc={rpc}
            />
          ) : null}
          {/* With plugins as a table, bots are ticked there once it is a column. */}
          {account && !account.signed_in && !bot && !pending && pluginRoster.length > 1 && !pluginsTable ? (
            <Group title="Bots that get it">
              {pluginRoster.map(b => (
                <SwitchRow
                  key={b.name}
                  title={b.display_name}
                  testID={`account-give-${b.name}`}
                  value={values[`give:${b.name}`] === true}
                  disabled={busy}
                  onValueChange={on => set(`give:${b.name}`, on)}
                />
              ))}
            </Group>
          ) : null}
          {account && siblings.length && !pending ? (
            <Group
              title="Connect with the same sign-in"
              footer={`${accountName} asks you to allow each one. Each goes to the same bots as ${c.name}.`}
            >
              {siblings.map(p => (
                <SwitchRow
                  key={p.id}
                  leading={<PluginIcon icon={p.icon} />}
                  title={p.name}
                  testID={`account-also-${p.id}`}
                  value={values[`also:${p.id}`] === true}
                  disabled={busy}
                  onValueChange={on => set(`also:${p.id}`, on)}
                />
              ))}
            </Group>
          ) : null}
          {account ? (
            <Group
              title="Account"
              footer={
                pasteBack
                  ? `Google ends on a page that doesn't load on this phone. Copy that page's address and paste it here.`
                  : pluginsTable
                    ? `You sign in once on this daemon. ${c.name} then becomes a column in Plugins, where you tick its bots.`
                    : `You sign in once on this daemon. Bots you turn ${c.name} on for use it.`
              }
            >
              <Row
                title={
                  account.signed_in
                    ? `Signed in as ${account.email || accountName}`
                    : 'Not connected'
                }
                subtitle={c.state === 'error' ? c.state_text : undefined}
                testID="account-state"
              />
              {pending && extra.code ? (
                <Row
                  title={str(extra.code)}
                  subtitle={`Enter this code on the ${accountName} page`}
                  testID="account-code"
                />
              ) : null}
              {pasteBack ? field('account_url', 'Address the browser ended on') : null}
              {pasteBack
                ? action(
                    'Finish sign-in',
                    async () => {
                      const next = await rpc<RowData>('hexbot.accounts.sign_in_finish', {
                        login_id: extra.login_id,
                        url: str(values.account_url).trim()
                      })
                      setExtra(e => ({ ...e, ...next }))
                      if (next.status === 'error') throw new Error(str(next.message))
                      await signedIn(next)
                    },
                    false,
                    '',
                    !str(values.account_url).trim()
                  )
                : null}
              {pending && extra.mode === 'device'
                ? action(`Copy code and open ${accountName}`, async () => {
                    await Clipboard.setStringAsync(str(extra.code))
                    await Linking.openURL(str(extra.url))
                  })
                : pending
                  ? action('Open the page again', () => Linking.openURL(str(extra.url)))
                  : null}
              {pending
                ? action('Stop signing in', async () => {
                    await rpc('hexbot.accounts.sign_in_cancel', { login_id: extra.login_id })
                    setExtra(e => ({ plugins: e.plugins }))
                  })
                : null}
              {account.signed_in
                ? action(
                    'Disconnect',
                    async () => {
                      await rpc('hexbot.accounts.disconnect', { service: account.service })
                      await reloadConnector()
                    },
                    true,
                    `Bots lose ${c.name} until you connect it again. Your other connectors stay connected.`
                  )
                : null}
            </Group>
          ) : null}
          {account && !pending ? (
            <BrandSignInButton
              busy={busy}
              disabled={mobile.connection !== 'connected'}
              onPress={() => void run(startSignIn)}
              provider={provider}
              testID={`account-${provider}-sign-in`}
            />
          ) : null}
          {c.providers?.length ? (
            <Group title="Provider">
              {c.providers.map(p => (
                <ChoiceRow
                  key={p.id}
                  title={p.label}
                  subtitle={[
                    p.configured ? (p.sign_in ? 'Signed in' : 'Connected') : '',
                    p.description
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                  testID={`connector-provider-${p.id}`}
                  selected={values.provider === p.id}
                  onPress={() => values.provider !== p.id && set('provider', p.id)}
                />
              ))}
            </Group>
          ) : null}
          {chosen?.sign_in ? (
            <SubscriptionSignIn
              configured={chosen.configured}
              grant={chosen.sign_in}
              key={chosen.id}
              label={chosen.label}
              onRenewingChange={value => set('renewing', value)}
              renewing={renewing}
              onSignedIn={() =>
                onNavigate({
                  ...panel!,
                  data: {
                    ...panel!.data,
                    provider: chosen.id,
                    providers: c.providers!.map(p =>
                      p.id === chosen.id ? { ...p, configured: true } : p
                    )
                  }
                })
              }
              rpc={rpc}
              testID="connector-sign-in"
            />
          ) : null}
          {c.fields
            .filter(f => !f.provider || f.provider === values.provider)
            .map(f =>
              field(
                f.key,
                f.label,
                false,
                [f.help, f.set ? 'Already saved. Leave empty to keep it.' : '']
                  .filter(Boolean)
                  .join(' '),
                f.secret
              )
            )}
          {c.group === 'devices' ? (
            <PluginSources mobile={mobile} service={c.id} bot={bot?.name} />
          ) : null}
          <Group>
            {bot &&
            (c.group !== 'devices' ||
              (mobile.computersListed === 'listed' && !mobile.devices) ||
              mobile.computersListed === 'older' ||
              (c.enabled_for_bot && !mobile.deviceServices.some(s => s.service === c.id))) ? (
              <SwitchRow
                title="Enabled for this bot"
                testID="connector-enabled"
                value={c.enabled_for_bot === true}
                onValueChange={enabled =>
                  void run(async () => {
                    await rpc('hexbot.connectors.set_for_bot', { id: c.id, bot: bot.name, enabled })
                    onNavigate({ ...panel!, data: { ...panel!.data, enabled_for_bot: enabled } })
                  })
                }
              />
            ) : null}
            {action(
              account
                ? 'Save your own OAuth client'
                : chosen?.sign_in
                  ? 'Use subscription'
                  : 'Save credentials',
              async () => {
                const sent = values
                const { test } = await rpc<{ test?: { message?: string; ok?: boolean } }>(
                  'hexbot.connectors.setup',
                  {
                    id: c.id,
                    provider: values.provider || undefined,
                    ...(bot ? { bot: bot.name } : {}),
                    values: Object.fromEntries(
                      c.fields
                        .filter(f => values[f.key] !== undefined && values[f.key] !== '')
                        .map(f => [f.key, values[f.key]])
                    )
                  }
                )
                // Saving tests too; say what the test found, as the web sheet does.
                // An own OAuth client is only saved: its test waits for the sign-in.
                // An edit made meanwhile was not tested, so this answer is not its.
                if (account || latestValues.current !== sent) return
                if (test?.ok === false) {
                  // The values are saved even when the test fails.
                  await mobile.refresh().catch(() => {})
                  if (latestValues.current !== sent) return
                  throw new Error(str(test.message) || 'The test failed.')
                }
                if (test?.message) setNotice(test.message)
              },
              false,
              '',
              needsSignIn
            )}
            {action('Test connector', async () => {
              const result = await rpc('hexbot.connectors.test', {
                id: c.id,
                ...(bot ? { bot: bot.name } : {})
              })
              setNotice(str(result.message))
            })}
            {c.fields.some(f => f.set)
              ? action(
                  account ? 'Remove your client' : 'Clear credentials',
                  () => rpc('hexbot.connectors.clear', { id: c.id }),
                  true
                )
              : null}
            {c.mcp
              ? action(
                  'Remove MCP server',
                  () => rpc('hexbot.connectors.remove_mcp', { name: c.mcp?.name }),
                  true
                )
              : null}
          </Group>
          {/* What saving or testing found, next to the actions, not above the providers. */}
          {error && resultBelow ? (
            <Banner message={error} tone="danger" testID="management-error" />
          ) : null}
          {notice && resultBelow ? (
            <Text selectable tone="muted" testID="management-notice">
              {notice}
            </Text>
          ) : null}
        </>
      )
      break
    }
    case 'mcp':
      save = () => {
        const mcp =
          values.transport === 'http'
            ? { url: values.url }
            : { command: values.command, args: str(values.args).split('\n').filter(Boolean) }
        // Saved from a bot's settings, the server goes to that bot.
        if (bot)
          return rpc('hexbot.connectors.add_mcp', {
            name: values.name,
            transport: values.transport,
            bot: bot.name,
            ...mcp
          })
        const name = str(values.name).trim()
        const about = str(values.description).trim()
        const skill = str(values.skill).trim()
        return rpc('hexbot.plugins.install', {
          name,
          description: about,
          mcp,
          // With plugins as a table no bot has it yet: it is ticked there and reviewed.
          ...(pluginsTable ? { bots: [] } : {}),
          // JSON strings are valid YAML, so any description survives the frontmatter.
          ...(skill
            ? {
                skills: [
                  {
                    // Skill names stop at 64 characters, like plugin names.
                    name: `${name.slice(0, 58)}-guide`,
                    content: `---\ndescription: ${JSON.stringify(about || `How to use the ${name} MCP server.`)}\n---\n${skill}\n`
                  }
                ]
              }
            : {})
        })
      }
      content = (
        <>
          {field('name', 'Server name')}
          <Group>
            {['http', 'stdio'].map(t => (
              <ChoiceRow
                key={t}
                title={t === 'http' ? 'Streamable HTTP' : 'Command on the daemon'}
                testID={`mcp-${t}`}
                selected={values.transport === t}
                onPress={() => set('transport', t)}
              />
            ))}
          </Group>
          {values.transport === 'http' ? (
            field('url', 'Server URL')
          ) : (
            <>
              {field('command', 'Command')}
              {field('args', 'Arguments', true, 'One argument per line.')}
            </>
          )}
          {bot ? null : (
            <>
              {field('description', 'What it is for')}
              {field(
                'skill',
                'Skill for your bots',
                true,
                'Optional. How bots should use this server: which tools to call and what to avoid.'
              )}
              <Text tone="muted" variant="footnote">
                {pluginsTable ? 'No bot has it until you tick its boxes in Plugins.' : 'On for every bot.'} Add
                tokens on the server's card once it is added.
              </Text>
            </>
          )}
        </>
      )
      break
    case 'market': {
      const offer = panel!.data!.offer as MarketOffer
      const name = str(values.name).trim()
      const pack = offer.kind === 'collection'
      const selected = pack ? offer.available.filter(s => values[`pick:${s}`]) : []
      const installed = pack && !offer.available.length
      saveLabel = !pack && offer.again ? 'Add account' : 'Install'
      const target = str(values.target)
      const keys = Object.fromEntries(
        pack ? [] : offer.keys.map(key => [key, str(values[`value:${key}`])])
      )
      saveDisabled =
        !name ||
        (pack ? !selected.length : !target.trim() || offer.keys.some(key => !keys[key]?.trim()))
      if (!installed)
        save = () =>
          rpc(
            'hexbot.plugins.install',
            pack
              ? { name, bots: [], collection: offer.id, selected }
              : serverInstall(offer, name, target, str(values.args), keys),
            pack ? COLLECTION_INSTALL_MS : 90_000
          )
      content = (
        <>
          <Text tone="muted">{offer.description}</Text>
          {installed ? null : field('name', pack ? 'Package name' : 'Server name')}
          {pack ? (
            <>
              <Group footer="Review the instructions and scripts on GitHub before installing. Some skills need other tools or accounts.">
                <Row
                  testID="market-source"
                  title={offer.repo}
                  subtitle={offer.revision.slice(0, 7)}
                  onPress={() => void Linking.openURL(collectionUrl(offer))}
                  chevron
                />
              </Group>
              <Text tone="muted">
                {installed
                  ? offer.unavailable?.length
                    ? 'Skills marked “Name in use” belong to a bot.'
                    : 'Manage access in My plugins.'
                  : 'Choose which bots get access after installation.'}
              </Text>
              <Group
                title={
                  installed
                    ? 'No skills left to install'
                    : `${selected.length} of ${offer.skills.length} skills selected`
                }
              >
                {installed ? null : (
                  <Row
                    title={
                      selected.length === offer.available.length ? 'Clear selection' : 'Select all'
                    }
                    testID="market-select-all"
                    onPress={() =>
                      setValues(v => ({
                        ...v,
                        ...Object.fromEntries(
                          offer.available.map(s => [
                            `pick:${s}`,
                            selected.length !== offer.available.length
                          ])
                        )
                      }))
                    }
                  />
                )}
                {offer.skills.map(skill =>
                  offer.available.includes(skill) ? (
                    toggle(`pick:${skill}`, skill)
                  ) : (
                    <Row
                      key={skill}
                      testID={`market-installed-${skill}`}
                      title={skill}
                      subtitle={offer.unavailable?.includes(skill) ? 'Name in use' : 'Installed'}
                    />
                  )
                )}
              </Group>
            </>
          ) : (
            <>
              {offer.again ? (
                <Text tone="muted">
                  Use a new name and credentials. The existing account keeps its bots.
                </Text>
              ) : null}
              {offer.bearer ? (
                <Text selectable tone="muted">
                  {target}
                </Text>
              ) : (
                field('target', offer.command ? 'Command' : 'Server URL')
              )}
              {offer.command
                ? field('args', 'Re-enter arguments', true, 'One argument per line.')
                : null}
              {offer.keys.map(key =>
                field(
                  `value:${key}`,
                  offer.bearer ? 'Access token or API key' : key,
                  false,
                  undefined,
                  true
                )
              )}
              <Text tone="muted">Choose which bots get access after installation.</Text>
            </>
          )}
        </>
      )
      break
    }
    case 'plugins': {
      const bots = pluginRoster
      const plugins = rows as unknown as Plugin[]
      const mine = pluginPage === 'mine'
      const directory = deviceDirectory(
        mobile.computers ?? [],
        mobile.devices ?? [],
        mobile.deviceServices
      )
      const health = plugins.filter(p => p.category === 'devices' && isHealthService(p.id))
      const otherPlugins = plugins.filter(p => !health.includes(p))
      const hasHealth =
        healthPhone?.appleHealth || health.some(p => inMyPlugins(p, mobile.deviceServices))
      const healthDevices = directory.filter(e => e.services.some(s => isHealthService(s.service)))
      const showHealth =
        health.length > 0 &&
        (pluginsTable || hasHealth === mine) &&
        [
          'Apple Health',
          'devices',
          ...healthCategories.map(healthLabel),
          ...healthDevices.map(e => e.name)
        ]
          .join(' ')
          .toLowerCase()
          .includes(pluginsTable ? '' : pluginQuery.trim().toLowerCase())
      const healthRow = showHealth && (
        <HealthRow
          open={() => navigate('apple-health')}
          subtitle={
            healthDevices.map(e => e.name).join(', ') || 'Choose which data each bot can read.'
          }
        />
      )
      const visible = otherPlugins.filter(
        p =>
          inMyPlugins(p, mobile.deviceServices) === mine &&
          [
            p.name,
            p.description,
            p.category,
            p.connector?.account?.email,
            p.skills?.map(s => s.name).join(' '),
            shelfOf(p),
            p.category === 'devices' ? serviceDevices(directory, p.id) : ''
          ]
            .join(' ')
            .toLowerCase()
            .includes(pluginQuery.trim().toLowerCase())
      )
      const servers = visible.filter(p => p.category === 'mcp')
      const skills = visible.filter(
        p => p.kind === 'skill' || (p.kind === 'package' && p.category !== 'mcp')
      )
      const item = (p: Plugin) => {
        // One that stopped working says so and nothing else, in red, as on
        // the web; a connected one no bot has yet says that, not "Off".
        const failed = p.state === 'error'
        const source = p.category === 'devices' ? serviceDevices(directory, p.id) : ''
        const sources = source ? mobile.deviceServices.filter(s => s.service === p.id) : []
        const who = pluginBots(
          sources.length ? { ...p, bots: sources.flatMap(s => s.bots) } : p,
          bots
        )
        const waits =
          who === 'Off' && (p.category === 'mcp' ? p.ready : p.kind === 'connector')
        return (
          <Row
            key={keyOf(p)}
            leading={<PluginIcon icon={p.icon} />}
            title={p.name}
            subtitle={
              failed ? p.state_text : `${source || p.state_text} · ${waits ? 'No bot yet' : who}`
            }
            subtitleTone={failed ? 'danger' : undefined}
            subtitleLines={source ? 2 : 1}
            testID={`plugin-${keyOf(p)}`}
            chevron
            onPress={() => navigate('plugin', p as unknown as RowData)}
          />
        )
      }
      // Connectors as on the web: what is connected first, then what each
      // account, and each kind of service, still offers.
      const connectors = visible.filter(p => p.kind === 'connector' && p.category !== 'mcp')
      const devicePlugins = connectors.filter(p => p.category === 'devices')
      const connected = connectors.filter(p => p.category !== 'devices')
      const offer = (p: Plugin) => (
        <Row
          key={keyOf(p)}
          leading={<PluginIcon icon={p.icon} />}
          title={p.name}
          subtitle={p.description}
          testID={`plugin-${keyOf(p)}`}
          chevron
          onPress={() => navigate('plugin', p as unknown as RowData)}
        />
      )
      const market = marketOffers(
        plugins,
        (extra.collections as PluginsList['collections']) ?? [],
        pluginsTable ? '' : pluginQuery
      )
      const marketRow = (o: MarketOffer) => (
        <Row
          key={offerKey(o)}
          leading={<PluginIcon icon={o.icon} />}
          title={o.title}
          subtitle={o.kind === 'collection' ? o.author : o.description}
          subtitleLines={2}
          meta={offerAction(o)}
          testID={`market-${offerKey(o)}`}
          chevron
          onPress={() =>
            onNavigate({
              kind: 'market',
              data: { offer: o, name: installName(o, plugins) },
              onInstalled() {
                setPluginPage('mine')
                setPluginQuery('')
              }
            })
          }
        />
      )
      const offers = (
        <>
          {market.packs.length ? (
            <Group title="Skill collections">{market.packs.map(marketRow)}</Group>
          ) : null}
          {market.servers.length ? (
            <Group title="MCP servers">{market.servers.map(marketRow)}</Group>
          ) : null}
        </>
      )
      const provider = str(extra.provider)
      const showVault =
        provider &&
        (pluginsTable || (onePasswordMatches(pluginQuery) && (provider === 'local' ? !mine : mine)))
      const vault = showVault ? (
        <Group
          title="1Password"
          footer={
            provider === 'local' ? undefined : 'Default vault · Hexbot. Manage bot access in Vault.'
          }
        >
          {provider !== 'local' ? (
            action(
              'Disconnect 1Password',
              async () => {
                await rpc('hexbot.vault.onepassword', { provider, disconnect: true })
                setPluginPage('discover')
              },
              true,
              ONEPASSWORD_DISCONNECT,
              false,
              'onepassword'
            )
          ) : values.setupVault ? (
            <>
              <View style={styles.inset}>
                <Text tone="muted" variant="footnote">
                  {ONEPASSWORD_SETUP}
                </Text>
              </View>
              <Row
                testID="onepassword-help"
                title="Setup instructions"
                onPress={() =>
                  void Linking.openURL('https://www.1password.dev/service-accounts/get-started')
                }
              />
              <View style={styles.inset}>
                {field('vaultToken', 'Service account token', false, ONEPASSWORD_ACCESS, true)}
              </View>
              {action(
                'Connect and use as default',
                async () => {
                  await rpc(
                    'hexbot.vault.onepassword',
                    { provider, token: str(values.vaultToken).trim() },
                    30000
                  )
                  set('vaultToken', '')
                  setPluginPage('mine')
                },
                false,
                '',
                !str(values.vaultToken).trim()
              )}
              <Row
                testID="onepassword-cancel"
                title="Cancel"
                disabled={busy}
                onPress={() => {
                  set('vaultToken', '')
                  set('setupVault', false)
                }}
              />
            </>
          ) : (
            <Row
              testID="onepassword-connect"
              title="Connect 1Password"
              leading={<PluginIcon icon="onepassword" />}
              subtitle="Use a dedicated vault for your bots."
              chevron
              onPress={() => set('setupVault', true)}
            />
          )}
        </Group>
      ) : null
      const showVoice = mine && 'voice'.includes(pluginQuery.trim().toLowerCase())
      const voice = (
        <VoicePlugin
          changes={mobile.voiceChanges}
          connected={mobile.connection === 'connected'}
          onOpen={() => navigate('voice')}
          onShown={mobile.voiceShown}
          rpc={rpc}
          sameSession={mobile.sameSession}
        />
      )
      const list = (
        <>
          <Segmented<'mine' | 'discover'>
            options={[
              { key: 'mine', label: 'My plugins' },
              { key: 'discover', label: 'Discover' }
            ]}
            selected={pluginPage}
            onChange={next => {
              setPluginPage(next)
              setPluginQuery('')
            }}
            testID="plugin-pages"
          />
          <Field
            hideLabel
            label="Search plugins"
            placeholder="Search plugins"
            value={pluginQuery}
            onChangeText={setPluginQuery}
            testID="plugin-search"
            autoCapitalize="none"
          />
          {vault}
          {servers.length ? <Group title="MCP servers">{servers.map(item)}</Group> : null}
          {skills.length ? <Group title="Skills">{skills.map(item)}</Group> : null}
          {mine && (devicePlugins.length || showHealth) ? (
            <Group title="Device services">
              {healthRow}
              {devicePlugins.map(item)}
            </Group>
          ) : null}
          {showVoice ? voice : null}
          {mine && connected.length ? (
            <Group
              title="Connected"
              footer="Open one to choose its bots, test it or disconnect it."
            >
              {connected.map(item)}
            </Group>
          ) : null}
          {!mine ? (
            <>
              <Group>
                {row('Add MCP server', 'mcp')}
                {row('Create skill', 'skill-create')}
              </Group>
              {offers}
            </>
          ) : null}
          {!mine &&
            CONNECTOR_SHELVES.map(shelf => {
              const waiting = connectors.filter(p => shelfOf(p) === shelf.id)
              const appleHealth = shelf.id === 'devices' && healthRow
              return waiting.length || appleHealth ? (
                <Group key={shelf.id} title={shelf.title} footer={shelf.description}>
                  {appleHealth}
                  {waiting.map(offer)}
                </Group>
              ) : null
            })}
          {!visible.length &&
          !showHealth &&
          pluginQuery.trim() &&
          !showVault &&
          !showVoice &&
          (mine || !market.count) ? (
            <Text tone="muted">No matching plugins</Text>
          ) : null}
        </>
      )
      // Health grants belong to a device, so they stay together outside the table.
      content = pluginsTable ? (
        <>
          {voice}
          {vault}
          {healthRow && <Group>{healthRow}</Group>}
          <PluginAccess
            market={offers}
            bots={mobile.bots}
            daemon={mobile.active?.id ?? ''}
            // The pages that add a server or a skill are the list's own.
            onAdd={what => navigate(what === 'server' ? 'mcp' : 'skill-create')}
            // Straight to the sign-in or the keys, past the plugin's own page.
            onConnect={p => navigate('connector', p.connector as unknown as RowData)}
            onOpenPlugin={p => navigate('plugin', p as unknown as RowData)}
            plugins={otherPlugins}
            read={async () => pluginRows(await rpc<PluginsList>('hexbot.plugins.list'))}
            reload={() => load()}
            // The list comes from the plugins as just read, so it holds no bot
            // deleted elsewhere and every bot made since this page opened.
            setBots={(p, names) => rpc('hexbot.plugins.set_bots', { kind: p.kind, id: p.id, bots: names })}
          />
        </>
      ) : (
        list
      )
      break
    }
    case 'voice':
      content = (
        <VoiceSettings
          changes={mobile.voiceChanges}
          connected={mobile.connection === 'connected'}
          onShown={mobile.voiceShown}
          rpc={rpc}
          sameSession={mobile.sameSession}
        />
      )
      break
    case 'experimental':
      content = (
        <Group footer="Settings, Plugins opens as a table of every bot against every plugin. Bots with the same label and plugins fold into one row, and changes wait until you review them. Plugins are added and connected there too, from Add plugin.">
          <SwitchRow
            onValueChange={on => {
              setPluginsTable(on)
              void savePluginsTable(on).catch(() => {})
            }}
            testID="experimental-plugins-table"
            title="Plugins as a table"
            value={pluginsTable}
          />
        </Group>
      )
      break
    case 'plugin': {
      const bots = pluginRoster
      const p = (extra.plugin ?? panel!.data) as unknown as Plugin
      const server = p.server
      const values_ = server ? (server.transport === 'http' ? server.headers : server.env) : []
      const valueKind = server?.transport === 'http' ? 'headers' : 'env'
      // `run` reloads this card after each change. Only bots that still exist
      // are sent: one deleted elsewhere while the card was open would make the
      // daemon refuse the whole change.
      // As on the web: a connector whose sign-in stopped working shows the
      // bots waiting for it as on, and a change sends just what is shown.
      const shown = shownBots(p)
      const choose = (next: string[]) =>
        void run(() =>
          rpc('hexbot.plugins.set_bots', {
            kind: p.kind,
            id: p.id,
            bots: (shown.exact ? next : withWaiting(p, next)).filter(name =>
              bots.some(b => b.name === name)
            )
          })
        )
      content = (
        <>
          <Text tone="muted">{p.description}</Text>
          <Text tone={p.state === 'error' ? 'danger' : 'muted'} variant="footnote">
            {p.state_text}
          </Text>
          {p.connector?.mcp?.sign_in ? (
            <ServerSignIn
              connector={p.connector}
              disabled={busy || mobile.connection !== 'connected'}
              onSignedIn={() => void run(() => testServer(p.connector!.id))}
              onSignOut={service =>
                void run(async () => {
                  await rpc('hexbot.accounts.disconnect', { service })
                  await reloadConnector()
                })
              }
              rpc={rpc}
            />
          ) : null}
          {p.connector?.abilities?.length ? (
            <Group title="What bots can do">
              {p.connector.abilities.map(ability => (
                <Row key={ability} title={ability} testID={`plugin-ability-${ability}`} />
              ))}
            </Group>
          ) : null}
          {p.connector?.group === 'devices' ? (
            <PluginSources mobile={mobile} service={p.id} bot={bot?.name} />
          ) : null}
          {/* Discord is connected in each bot's own settings: turning it on for
              a bot opens them, and a connected bot is disconnected before it
              is turned off, as on the web. */}
          {isDiscord(p) ? (
            <Group
              title="Bots"
              footer="Each bot joins Discord as its own app. Turn it on for a bot, then connect it and choose how it acts in that bot's settings."
            >
              {bots.map(b => {
                const on = p.bots.includes(b.name)
                const target = mobile.bots.find(item => item.name === b.name)
                const state = p.discord?.[b.name]?.status
                const open = () => target && onNavigate({ kind: 'discord', bot: target })
                const turnOn = async () => {
                  let done = false
                  await run(async () => {
                    await rpc('hexbot.plugins.set_bots', {
                      kind: p.kind,
                      id: p.id,
                      bots: [...new Set([...p.bots, b.name])]
                    })
                    done = true
                  })
                  if (done) open()
                }
                // Disconnecting first is harmless when the bot isn't connected,
                // and right when it was connected from another device since.
                const turnOff = () =>
                  void run(async () => {
                    await rpc('hexbot.discord.disconnect', { bot: b.name })
                    await rpc('hexbot.plugins.set_bots', {
                      kind: p.kind,
                      id: p.id,
                      bots: p.bots.filter(name => name !== b.name)
                    })
                  })
                return (
                  <View key={b.name}>
                    <SwitchRow
                      title={b.display_name}
                      subtitle={discordBotText(p, b.name)}
                      testID={`plugin-bot-${b.name}`}
                      value={on}
                      disabled={busy || mobile.connection !== 'connected'}
                      onValueChange={next => {
                        if (next) void turnOn()
                        else if (state && state !== 'not_connected')
                          confirm(
                            'Turn off',
                            `${b.display_name} goes offline in Discord, the token is deleted and its Discord choices are reset. Its Discord rooms stay here.`,
                            turnOff
                          )
                        else turnOff()
                      }}
                    />
                    {on && target ? (
                      <Row
                        title={
                          state === 'online'
                            ? `Open ${b.display_name}'s Discord`
                            : `Connect ${b.display_name}`
                        }
                        testID={`plugin-discord-open-${b.name}`}
                        chevron
                        onPress={open}
                      />
                    ) : null}
                  </View>
                )
              })}
            </Group>
          ) : null}
          {/* Until it is set up, a plugin can be taken away from bots but not given,
              except to a bot whose own settings hold its key. */}
          {/* With plugins as a table, bots are ticked there, where a change is reviewed and undone. */}
          {p.connector?.group === 'devices' &&
          mobile.computersListed !== 'older' &&
          !(mobile.computersListed === 'listed' && !mobile.devices) ? (
            mobile.computersListed === 'listed' &&
            !mobile.deviceServices.some(s => s.service === p.id) &&
            shown.bots.length ? (
              <Group title="All sharing devices">
                {bots
                  .filter(b => shown.bots.includes(b.name))
                  .map(b => (
                    <Row
                      key={b.name}
                      title={b.display_name}
                      testID={'device-remove-' + b.name}
                      trailing={
                        <Button
                          label="Remove access"
                          size="small"
                          variant="secondary"
                          testID={'remove-access-' + b.name}
                          onPress={() => choose(shown.bots.filter(name => name !== b.name))}
                        />
                      }
                    />
                  ))}
              </Group>
            ) : null
          ) : isDiscord(p) || (pluginsTable && !bot) ? null : (
            <Group
              title="Bots"
              footer={p.ready ? undefined : notReadyText(p)}
            >
              {bots.map(b => (
                <SwitchRow
                  key={b.name}
                  title={b.display_name}
                  testID={`plugin-bot-${b.name}`}
                  value={shown.bots.includes(b.name)}
                  disabled={
                    busy ||
                    mobile.connection !== 'connected' ||
                    (!canGive(p, b.name) && !shown.bots.includes(b.name))
                  }
                  onValueChange={on =>
                    choose(on ? [...shown.bots, b.name] : shown.bots.filter(name => name !== b.name))
                  }
                />
              ))}
              {/* As on the web: off for every bot takes grants waiting for setup too. */}
              {bots.length > 1 && shown.bots.length
                ? action('Turn off for every bot', () =>
                    rpc('hexbot.plugins.set_bots', { kind: p.kind, id: p.id, bots: [] })
                  )
                : null}
            </Group>
          )}
          {server ? (
            <Group
              title={valueKind === 'headers' ? 'Headers' : 'Environment'}
              footer={server.url ?? [server.command, ...(server.args ?? [])].join(' ')}
            >
              {values_.map(v =>
                field(
                  `value:${v.key}`,
                  v.key,
                  false,
                  v.set ? `Saved${v.hint ? ` ${v.hint}` : ''}. Leave empty to keep it.` : 'Not set',
                  true
                )
              )}
              {field(
                'new_key',
                valueKind === 'headers' ? 'New header' : 'New environment value',
                false,
                valueKind === 'headers' ? 'Such as Authorization' : 'Such as API_TOKEN'
              )}
              {field('new_value', 'Value', false, undefined, true)}
              {action('Save values', async () => {
                const change: Record<string, string> = Object.fromEntries(
                  values_
                    .filter(v => str(values[`value:${v.key}`]).trim())
                    .map(v => [v.key, str(values[`value:${v.key}`])])
                )
                const added = str(values.new_key).trim()
                if (added) change[added] = str(values.new_value)
                await rpc('hexbot.plugins.configure', {
                  kind: p.kind,
                  id: p.id,
                  [valueKind]: change
                })
                setValues({})
              })}
              {values_.map(v =>
                action(`Remove ${v.key}`, () =>
                  rpc('hexbot.plugins.configure', {
                    kind: p.kind,
                    id: p.id,
                    [valueKind]: { [v.key]: null }
                  })
                )
              )}
            </Group>
          ) : null}
          {p.skills?.length ? (
            <Group
              title={p.kind === 'connector' ? 'Skills that come with it' : 'Skills'}
              footer={
                p.kind === 'connector' ? `Bots that have ${p.name} have these skills.` : undefined
              }
            >
              {p.skills.map(skill =>
                skill.disabled_globally ? (
                  // Switched off for every bot: turned back on here.
                  <SwitchRow
                    key={skill.name}
                    title={skill.name}
                    subtitle="Off for every bot"
                    testID={`plugin-skill-${skill.name}`}
                    value={false}
                    disabled={busy || mobile.connection !== 'connected'}
                    onValueChange={() =>
                      void run(() =>
                        rpc('hexbot.skills.set_global', { name: skill.name, enabled: true })
                      )
                    }
                  />
                ) : (
                  <Row
                    key={skill.name}
                    title={skill.name}
                    subtitle={skill.description}
                    testID={`plugin-skill-${skill.name}`}
                  />
                )
              )}
            </Group>
          ) : null}
          <Group>
            {/* A connector on your devices has nothing to set up here. */}
            {p.kind === 'connector' &&
            p.connector &&
            !isDiscord(p) &&
            (p.connector.account || p.connector.fields.length || p.connector.providers?.length)
              ? row(
                  // A Google or Microsoft connector signs in; others take keys.
                  p.connector.account
                    ? p.connector.account.signed_in
                      ? p.state === 'error'
                        ? 'Sign in again'
                        : 'Account'
                      : 'Connect'
                    : p.state === 'not_set_up'
                      ? 'Set up'
                      : 'Keys and provider',
                  'connector',
                  undefined,
                  p.connector as unknown as RowData
                )
              : null}
            {p.kind === 'skill' && p.disabled_globally
              ? action('Undo Off for every bot', () =>
                  rpc('hexbot.skills.set_global', { name: p.id, enabled: true })
                )
              : null}
            {p.kind === 'skill'
              ? row('Skill instructions', 'skill', undefined, {
                  name: p.name,
                  category: p.category
                })
              : null}
            {p.connector && !isDiscord(p) && (p.kind !== 'connector' || p.state !== 'not_set_up')
              ? action('Test', async () => {
                  const result = await rpc('hexbot.connectors.test', { id: p.connector!.id })
                  setNotice(str(result.message))
                })
              : null}
            {p.kind === 'package' || (p.kind === 'connector' && server)
              ? action(
                  `Remove ${p.name}`,
                  async () => {
                    // A package goes with its server and skills; a server added
                    // on its own goes where it was added.
                    await (p.kind === 'package'
                      ? rpc('hexbot.plugins.remove', { kind: 'package', id: p.id })
                      : rpc('hexbot.connectors.remove_mcp', { name: p.name }))
                    ;(onBack ?? onClose)()
                  },
                  true,
                  'It is removed for every bot.'
                )
              : null}
          </Group>
        </>
      )
      break
    }
    case 'vault': {
      const items = rows as unknown as VaultItem[]
      const store = str(extra.store)
      const icons = (extra.icons ?? {}) as Record<string, string>
      const categories = vaultTypes(store === 'onepassword')
      const groups = [...categories, { type: 'unsupported', plural: 'Other items' }]
        .map(type => ({
          ...type,
          items: items.filter(item => item.type === type.type)
        }))
        .filter(group => group.items.length)
      content = (
        <>
          <Group footer={groups.length ? undefined : store ? VAULT_STORE_TEXT[store] : undefined}>
            <Row
              title="Add"
              testID="manage-vault-add"
              chevron
              disabled={Boolean(error) || panelLoading}
              onPress={() => navigate('vault-add', { provider: extra.provider })}
            />
          </Group>
          {groups.map((group, index) => (
            <Group
              key={group.type}
              title={group.plural}
              footer={index === groups.length - 1 && store ? VAULT_STORE_TEXT[store] : undefined}
            >
              {group.items.map(item => (
                <Row
                  key={item.id}
                  leading={<VaultIcon icons={icons} item={item} />}
                  title={item.title}
                  subtitle={[itemSubtitle(item), vaultBots(item, pluginRoster)]
                    .filter(Boolean)
                    .join(' · ')}
                  testID={`vault-${item.id}`}
                  chevron
                  onPress={() => navigate('vault-item', item as unknown as RowData)}
                />
              ))}
            </Group>
          ))}
          {items.length ? null : (
            <Text tone="muted" variant="footnote">
              When a bot needs to sign in somewhere or use a key, it asks you in its chat.
            </Text>
          )}
        </>
      )
      break
    }
    case 'vault-add':
      content = (
        <Group footer="The vault tool never returns a secret to a bot: Hexbot types it into a page or hands it to a command (fields left visible on the shared desktop can still appear in later screenshots).">
          {vaultTypes(str(panel?.data?.provider).startsWith('op:')).map(type => (
            <Row
              key={type.type}
              title={type.label}
              subtitle={VAULT_TYPE_TEXT[type.type]}
              testID={`vault-add-${type.type}`}
              chevron
              disabled={busy || mobile.connection !== 'connected'}
              onPress={() =>
                navigate('vault-create', {
                  type: type.type,
                  provider: panel?.data?.provider
                } as RowData)
              }
            />
          ))}
        </Group>
      )
      break
    case 'vault-create':
    case 'vault-item': {
      const item = (extra.item ?? panel?.data) as unknown as VaultItem | undefined
      const editing = kind === 'vault-item' && item ? item : undefined
      const type = (editing?.type ?? (str(panel?.data?.type) || 'login')) as VaultItemType
      const revealed = extra.revealed as VaultRevealed | undefined
      const provider = panel?.data?.provider
      const details = detailFields(type, revealed?.item ?? editing)
      const remote = Boolean(editing?.details || str(provider).startsWith('op:'))
      // A new SSH key is made by the daemon unless the user pastes their own.
      const generating = !editing && type === 'ssh_key' && !str(values.private_key).trim()
      save = () => {
        if (generating)
          return rpc('hexbot.vault.generate', {
            provider,
            title: str(values.title).trim() || 'SSH key',
            host: str(values.host).trim(),
            notes: str(values.notes)
          })
        const change: Record<string, unknown> = editing
          ? { id: editing.id, version: revealed?.item.version ?? editing.version }
          : { type, provider }
        if (type === 'document' && !editing)
          change.document = { name: str(values.fileName), base64: str(values.fileData) }
        if ((!editing || revealed) && details.length) {
          change.values = Object.fromEntries(
            details
              .filter(
                d =>
                  d.editable &&
                  values['v_' + d.key] !== undefined &&
                  str(values['v_' + d.key]) !== revealed?.values?.[d.key]
              )
              .map(d => [d.key, str(values['v_' + d.key])])
          )
        }
        // An edit sends only what changed since the form opened, so a change
        // made elsewhere meanwhile stays; a new item sends everything.
        const opened = (extra.opened ?? {}) as Record<string, string>
        const put = (key: string, value: string) => {
          const was = opened[key] ?? ''
          // Notes and a username are sent as typed; the rest are trimmed.
          const same = value === (key === 'notes' || key === 'username' ? was : was.trim())
          if (!editing || !same) change[key] = value
        }
        put('title', str(values.title).trim())
        if (!remote || !editing) put('notes', str(values.notes))
        else if (revealed && str(values.notes) !== (revealed.notes ?? ''))
          change.notes = str(values.notes)
        if (type === 'login') {
          put('url', str(values.url).trim())
          put('username', str(values.username))
          if (str(values.password)) change.password = str(values.password)
          if (str(values.code).trim()) change.code = str(values.code)
        } else if (type === 'password') {
          put('url', str(values.url).trim())
        } else if (type === 'api_key') {
          put('url', str(values.url).trim())
          // Left empty, the daemon names it from the title, as the hint shows.
          if (str(values.variable).trim()) put('variable', str(values.variable).trim())
          if (str(values.key).trim()) change.key = str(values.key).trim()
        } else if (type === 'ssh_key') {
          put('host', str(values.host).trim())
          if (str(values.private_key).trim()) change.private_key = str(values.private_key)
          if (str(values.passphrase)) change.passphrase = str(values.passphrase)
        } else if (type === 'identity' && (!editing || revealed)) {
          // Only what changed here, so an edit made elsewhere since stays;
          // an emptied field is sent empty, which clears it.
          change.fields = Object.fromEntries(
            IDENTITY_FIELDS.map(f => [f.key, str(values[`f_${f.key}`]).trim()]).filter(
              ([key, value]) => value !== (revealed?.fields?.[key as IdentityField] ?? '').trim()
            )
          )
        }
        return rpc('hexbot.vault.save', change)
      }
      const bots = pluginRoster
      const every = editing ? editing.bots === null : true
      const on = (name: string) => every || Boolean(editing?.bots?.includes(name))
      // Not through `run`: reloading the card would drop unsaved edits. Busy
      // holds the switches until the answer, which only this card may take.
      const share = (next: string[] | null) => {
        const current = epoch.current
        setBusy(true)
        setError(null)
        // From the list shown: the daemon refuses one changed elsewhere meanwhile.
        void rpc<{ item: VaultItem }>('hexbot.vault.set_bots', {
          id: editing!.id,
          bots: next,
          expected: editing!.bots
        })
          .then(result => {
            if (current === epoch.current) setExtra(previous => ({ ...previous, item: result.item }))
          })
          .catch(e => {
            if (current !== epoch.current) return
            setError(e instanceof Error ? e.message : String(e))
            // Changed elsewhere: read the bots again, keeping what was typed.
            if (/changed elsewhere/.test(String(e))) void load(true).catch(() => {})
          })
          .finally(() => {
            if (current === epoch.current) setBusy(false)
          })
      }
      // Not through `run`: reloading the card would hide it again. Only this
      // card takes the answer, and a one-time code goes when it expires.
      const reveal = () => {
        const current = epoch.current
        void rpc<VaultRevealed>('hexbot.vault.reveal', { id: editing!.id })
          .then(shown => {
            if (current !== epoch.current) return
            const opened = vaultFields(shown.item)
            setExtra(previous => ({
              ...previous,
              ...(shown.item.details && { item: shown.item, opened }),
              revealed: shown
            }))
            if (shown.item.details) {
              // Refresh fields that were not edited before Show. Never reuse a
              // positional custom field from a different 1Password version.
              const was = extra.opened as Record<string, string> | undefined
              setValues(previous => {
                const next: Values = { ...previous, notes: shown.notes ?? '' }
                for (const [key, value] of Object.entries(opened)) {
                  if (key !== 'notes' && previous[key] === was?.[key]) next[key] = value
                }
                for (const key of Object.keys(previous)) {
                  if (key.startsWith('v_')) delete next[key]
                }
                for (const [key, value] of Object.entries(shown.values ?? {}))
                  next['v_' + key] = value
                return next
              })
            }
            if (shown.fields)
              setValues(previous => ({
                ...previous,
                ...Object.fromEntries(
                  IDENTITY_FIELDS.map(f => [`f_${f.key}`, shown.fields?.[f.key] ?? ''])
                )
              }))
            if (shown.code)
              setTimeout(() => {
                if (current === epoch.current)
                  setExtra(previous => ({ ...previous, revealed: undefined }))
              }, Math.max(1, shown.code.valid_for) * 1000)
          })
          .catch(e => {
            if (current === epoch.current) setError(e instanceof Error ? e.message : String(e))
          })
      }
      const keep = editing ? 'Leave empty to keep it.' : undefined
      // Once revealed, something shows, even for an item a KeePass app left empty.
      const shown =
        type === 'login'
          ? revealed
            ? `${revealed.password || 'No password'}${revealed.code?.code ? `\nOne-time code ${revealed.code.code}` : ''}`
            : undefined
          : type === 'api_key'
            ? revealed
              ? revealed.key || 'No key'
              : undefined
            : type === 'ssh_key'
              ? revealed
                ? revealed.private_key || 'No private key'
                : undefined
              : undefined
      // Copied as it is, each by itself: the key as its file, never with the passphrase.
      const copyRow = (title: string, value: string) => (
        <Row
          key={title}
          title={title}
          testID={`action-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
          onPress={() => {
            void Clipboard.setStringAsync(value).then(() => setNotice('Copied'))
          }}
        />
      )
      content = (
        <>
          {type === 'login' ? (
            <>
              {field('url', 'Site', false, 'Such as https://app.schoology.com')}
              {field('title', 'Name')}
              {field('username', 'Username or email')}
              {field('password', 'Password', false, keep, true)}
              {field(
                'code',
                'One-time code key (optional)',
                false,
                editing?.has_code ? 'Leave empty to keep it.' : 'The setup key or otpauth:// link',
                true
              )}
            </>
          ) : null}
          {type === 'api_key' ? (
            <>
              {field('title', 'Name', false, 'Such as OpenAI')}
              {field('url', 'Service (optional)', false, 'Such as https://platform.openai.com')}
              {field(
                'variable',
                'Variable',
                false,
                `A command reads the key from this environment variable. Empty: ${
                  editing?.variable || variableFor(str(values.title), str(values.url))
                }`
              )}
              {field('key', 'Key', false, keep, true)}
            </>
          ) : null}
          {type === 'ssh_key' ? (
            <>
              {field('title', 'Name', false, 'Such as GitHub deploy key')}
              {field('host', 'Host (optional)', false, 'Where it signs in, such as git@github.com')}
              {field(
                'private_key',
                'Private key',
                true,
                editing
                  ? 'Leave empty to keep it.'
                  : 'Leave empty and Hexbot makes a new Ed25519 key. Or paste one you have.'
              )}
              {/* A key Hexbot makes has none: asked only for one pasted or saved. */}
              {editing || str(values.private_key).trim()
                ? field('passphrase', 'Passphrase (if the key has one)', false, keep, true)
                : null}
            </>
          ) : null}
          {type === 'identity' ? (
            <>
              {field(
                'title',
                'Name',
                false,
                'Bots see this name and which fields are filled, never what they hold.'
              )}
              {!editing || revealed
                ? IDENTITY_FIELDS.map(f => field(`f_${f.key}`, f.label))
                : null}
            </>
          ) : null}
          {remote && type === 'ssh_key' ? (
            <Text tone="muted" variant="footnote">
              Hexbot uses the passphrase to unlock an imported key. 1Password stores the unlocked
              key in its encrypted vault.
            </Text>
          ) : null}
          {extendedType(type) ? field('title', 'Name') : null}
          {type === 'password' ? field('url', 'Site (optional)') : null}
          {type === 'document' && !editing ? (
            <Group>
              <Row
                testID="vault-pick-file"
                title={str(values.fileName) || 'Choose a document'}
                subtitle="Up to 10 MB"
                onPress={() =>
                  void pickFile('*/*', 10 * 1024 * 1024)
                    .then(file => {
                      if (file) {
                        set('fileName', file.name)
                        set('fileData', file.base64)
                      }
                    })
                    .catch(e => setError(String(e)))
                }
              />
            </Group>
          ) : null}
          {editing?.files?.map((file, index) => (
            <Group key={file.id}>
              <Row
                testID={`vault-file-${index}`}
                title={file.name}
                subtitle="Save a copy"
                disabled={busy}
                onPress={() =>
                  void (async () => {
                    const result = await rpc<{ name: string; base64: string }>(
                      'hexbot.vault.file',
                      { id: editing.id, file_id: file.id }
                    )
                    const data_url = 'data:application/octet-stream;base64,' + result.base64
                    if (Platform.OS === 'web') {
                      const a = document.createElement('a')
                      a.href = data_url
                      a.download = result.name
                      a.click()
                    } else if (Platform.OS === 'android') {
                      const destination = await Directory.pickDirectoryAsync()
                      const file = destination.createFile(
                        result.name.replace(/[^a-zA-Z0-9_ .-]/g, '_'),
                        'application/octet-stream'
                      )
                      await file.write(result.base64, { encoding: 'base64' })
                    } else {
                      const copy = await fileCopy({ name: result.name, data_url })
                      try {
                        await Share.share({ url: copy.uri })
                      } finally {
                        new Directory(copy.folder).delete()
                      }
                    }
                  })().catch(e => setError(String(e)))
                }
              />
            </Group>
          ))}
          {!editing || revealed
            ? details.map(d =>
                d.editable ? (
                  field(
                    'v_' + d.key,
                    d.label,
                    false,
                    undefined,
                    !editing && ['CreditCardNumber', 'Concealed'].includes(d.kind)
                  )
                ) : (
                  <Text key={d.key} selectable>
                    {d.label} · {revealed?.values?.[d.key]}
                  </Text>
                )
              )
            : null}
          {!remote || !editing || revealed
            ? field('notes', type === 'secure_note' ? 'Note' : 'Notes', true)
            : null}
          {editing?.type === 'ssh_key' && editing.public_key ? (
            <Group title="Public key" footer={editing.fingerprint ?? undefined}>
              <View style={styles.inset} testID="vault-public-key">
                <Text selectable variant="footnote">
                  {editing.public_key}
                </Text>
              </View>
              {copyRow('Copy public key', editing.public_key)}
            </Group>
          ) : null}
          {editing ? (
            <>
              <Group title="Bots" footer={every ? 'Every bot, and bots you add later.' : undefined}>
                <SwitchRow
                  title="Every bot"
                  testID="vault-every-bot"
                  value={every}
                  disabled={busy || mobile.connection !== 'connected'}
                  onValueChange={value => share(value ? null : [])}
                />
                {bots.map(b => (
                  <SwitchRow
                    key={b.name}
                    title={b.display_name}
                    testID={`vault-bot-${b.name}`}
                    value={on(b.name)}
                    disabled={busy || mobile.connection !== 'connected'}
                    onValueChange={value =>
                      share(
                        value
                          ? [...(editing.bots ?? []), b.name]
                          : bots.map(x => x.name).filter(x => x !== b.name && on(x))
                      )
                    }
                  />
                ))}
              </Group>
              <Group footer={VAULT_TYPE_TEXT[type] ?? ONEPASSWORD_FILL}>
                {shown ? (
                  // All of it, selectable to copy: a row would cut a long one off.
                  <>
                    <View style={styles.inset} testID="vault-revealed">
                      <Text selectable variant="body">
                        {shown}
                      </Text>
                    </View>
                    {type === 'ssh_key' && revealed?.private_key
                      ? copyRow('Copy private key', revealed.private_key)
                      : null}
                    {type === 'ssh_key' && revealed?.passphrase ? (
                      <>
                        <View style={styles.inset} testID="vault-revealed-passphrase">
                          <Text selectable variant="body">
                            {revealed.passphrase}
                          </Text>
                          <Text tone="muted" variant="footnote">
                            Passphrase
                          </Text>
                        </View>
                        {copyRow('Copy passphrase', revealed.passphrase)}
                      </>
                    ) : null}
                  </>
                ) : ((type === 'identity' || extendedType(type)) && revealed) ||
                  (type === 'ssh_key' && revealed) ? null : (
                  <Row
                    title={
                      type === 'identity' || extendedType(type)
                        ? 'Show details'
                        : type === 'ssh_key'
                          ? 'Show private key'
                          : type === 'api_key'
                            ? 'Show key'
                            : 'Show password'
                    }
                    testID="action-show-secret"
                    disabled={busy || mobile.connection !== 'connected'}
                    onPress={reveal}
                  />
                )}
                {editing.has_code
                  ? action('Remove one-time code', () =>
                      rpc('hexbot.vault.save', { id: editing.id, code: '' })
                    )
                  : null}
                {action(
                  `Delete ${newVaultName(type)}`,
                  async () => {
                    await rpc('hexbot.vault.delete', { id: editing.id })
                    ;(onBack ?? onClose)()
                  },
                  true,
                  'Your bots can no longer use it. This cannot be undone.'
                )}
              </Group>
            </>
          ) : null}
        </>
      )
      break
    }
    case 'skills':
      content = (
        <Group>
          {row('Create skill', 'skill-create')}
          {rows.map(s => {
            // Waiting for setup: bots can't use it, so the switch can't give it.
            const missing = s.ready === false ? ((s.missing as SkillRequirement[]) ?? []) : null

            return (
              <View key={str(s.name)}>
                <Row
                  title={str(s.name)}
                  subtitle={str(s.description)}
                  testID={`skill-${s.name}`}
                  chevron
                  onPress={() => navigate('skill', s)}
                />
                <SwitchRow
                  title={`Enable ${s.name}`}
                  subtitle={missing?.length ? requirementText(missing) : undefined}
                  testID={`enable-skill-${s.name}`}
                  value={s.enabled === true}
                  disabled={busy || mobile.connection !== 'connected' || !!missing}
                  onValueChange={enabled =>
                    void run(() =>
                      rpc(bot ? 'hexbot.skills.set_for_bot' : 'hexbot.skills.set_global', {
                        name: s.name,
                        ...(bot ? { bot: bot.name } : {}),
                        enabled
                      })
                    )
                  }
                />
              </View>
            )
          })}
        </Group>
      )
      break
    case 'skill-create':
      save = () =>
        rpc('hexbot.skills.save', {
          name: str(values.name).trim().toLowerCase(),
          content: skillContent(str(values.description), str(values.instructions)),
          // Adding never replaces a skill of the same name.
          create: true,
          // With plugins as a table no bot has it yet: it is ticked there and reviewed.
          ...(bot ? { bot: bot.name } : pluginsTable ? { bots_disabled: mobile.bots.map(b => b.name) } : {})
        })
      content = (
        <Group footer="A skill built into Hexbot can't be added again.">
          {field(
            'name',
            'Skill name',
            false,
            'Lowercase letters, digits, - or _, such as release-notes.'
          )}
          {field('description', 'When to use it')}
          {field('instructions', 'Instructions', true)}
        </Group>
      )
      break
    case 'skill':
      // A skill built into Hexbot is read, not changed or deleted.
      if (values.source === 'bundled') {
        content = (
          <Group footer="Built into Hexbot. Turn it off for a bot; it can't be changed or deleted.">
            <Text selectable>{str(values.content)}</Text>
          </Group>
        )
        break
      }
      save = () =>
        rpc('hexbot.skills.save', {
          name: values.name,
          content: values.content,
          category: values.category || '',
          ...(bot ? { bot: bot.name } : {})
        })
      content = (
        <>
          {field('category', 'Category')}
          {field('content', 'Skill instructions', true)}
          {kind === 'skill' ? (
            <Group>
              {bot
                ? action('Share skill to library', () =>
                    rpc('hexbot.skills.share', { name: values.name, bot: bot.name })
                  )
                : null}
              {action(
                'Delete skill',
                () =>
                  rpc('hexbot.skills.delete', {
                    name: values.name,
                    ...(bot ? { bot: bot.name } : {})
                  }),
                true
              )}
            </Group>
          ) : null}
        </>
      )
      break
    case 'dreams':
      content = (
        <>
          <Group>
            {action('Dream now', () => rpc('hexbot.dreaming.run_now', { bot: bot?.name }))}
            <Row
              title="Next dream"
              subtitle={str(extra.next_run_at || 'Off')}
              testID="dream-next"
            />
          </Group>
          {rows.map(d => (
            <Group key={str(d.id)} title={str(d.status)}>
              <Text selectable>{str(d.summary)}</Text>
              {action(
                'Restore memory before this dream',
                () => rpc('hexbot.dreaming.restore', { id: d.id }),
                true,
                'The current memory will be replaced. The daemon records the replacement so it can be restored too.'
              )}
            </Group>
          ))}
        </>
      )
      break
    case 'heartbeat': {
      const name = bot?.display_name ?? 'The bot'
      const enabled = extra.enabled !== false
      const next = extra.running
        ? 'Running now'
        : !enabled
          ? 'Off'
          : extra.empty
            ? 'Add a check to start'
            : extra.next_run_at
              ? new Date(str(extra.next_run_at)).toLocaleString()
              : 'Not scheduled'
      save = () => rpc('hexbot.heartbeat.set', { bot: bot?.name, text: values.text })
      content = (
        <>
          {field(
            'text',
            'HEARTBEAT.md',
            true,
            `One check per line. Every ${str(extra.every_minutes || 30)} minutes, day and night, ${name} works through this list and writes in its chat only when something needs you. Ask it in its chat to keep an eye on something and it adds a line too.`,
            false,
            Number(extra.cap) || 4000
          )}
          <Group
            footer={
              enabled ? undefined : 'Heartbeats are off for every bot. Turn them on in Settings.'
            }
          >
            <Row title="Next heartbeat" subtitle={next} testID="heartbeat-next" />
            {action(
              'Run now',
              () => rpc('hexbot.heartbeat.run_now', { bot: bot?.name }),
              false,
              '',
              extra.empty === true || extra.running === true || values.text !== extra.text
            )}
          </Group>
          {rows.map(r => (
            <Group
              key={str(r.id)}
              title={`${r.kind === 'manual' ? 'You asked' : 'Heartbeat'} · ${new Date(str(r.started_at)).toLocaleString()}`}
            >
              <View style={styles.inset}>
                <Text selectable>
                  {r.status === 'running'
                    ? 'Running'
                    : r.status === 'failed'
                      ? `Failed: ${str(r.summary)}`
                      : `${r.messaged ? 'Posted in your chat' : 'Nothing to tell you'}${r.summary ? `. ${str(r.summary)}` : ''}`}
                </Text>
              </View>
            </Group>
          ))}
        </>
      )
      break
    }
    case 'discord': {
      const name = bot?.display_name ?? 'The bot'
      const token = str(values.token).trim()
      const connect = action(
        'Connect',
        async () => {
          await rpc('hexbot.discord.connect', { bot: bot?.name, token })
          set('token', '')
        },
        false,
        '',
        !token
      )
      const tokenField = field(
        'token',
        'Bot token',
        false,
        "Saved on the daemon, where bots' tools can't read it, except in Bypass.",
        true
      )
      if (extra.unsupported) {
        content = <Text tone="muted">Update the daemon to connect bots to Discord.</Text>
        break
      }
      if (extra.off) {
        content = (
          <>
            <Text tone="muted" variant="callout">
              {`${name} can join Discord servers as its own Discord app and talk with people there.`}
            </Text>
            <Group footer="Turn it on in Settings, Plugins, then come back here to connect it.">
              <Row title={`Discord is off for ${name}.`} testID="discord-off" />
              <Row
                title="Open Plugins"
                testID="discord-open-plugins"
                chevron
                onPress={() => onNavigate({ kind: 'plugins' })}
              />
            </Group>
          </>
        )
        break
      }
      const defaultMode = str(extra.mode) || 'reads'
      const servers = (extra.servers as RowData[] | undefined) ?? []
      // One server's own choice, pushed from the Servers list.
      const server = panel?.data?.server ? str(panel.data.server) : null
      if (server && extra.bot) {
        const chosen = servers.find(item => item.id === server)
        const current = chosen ? str(chosen.mode) : ''
        const choose = (mode: string | null) =>
          void run(() =>
            rpc('hexbot.discord.set_mode', { bot: bot?.name, guild_id: server, mode })
          )
        content = (
          <>
            <Group
              title={`How ${name} acts here`}
              footer={`To keep ${name} out of a channel, change its permissions in Discord.`}
            >
              <ChoiceRow
                title={`Same as default (${discordModeLabel(defaultMode as DiscordMode)})`}
                selected={!current}
                onPress={() => choose(null)}
                testID="discord-server-default"
              />
              {DISCORD_MODES.map(mode => (
                <ChoiceRow
                  key={mode.value}
                  title={mode.label}
                  subtitle={mode.description}
                  selected={current === mode.value}
                  onPress={() => choose(mode.value)}
                  testID={`discord-server-mode-${mode.value}`}
                />
              ))}
            </Group>
          </>
        )
        break
      }
      if (!extra.bot) {
        content = (
          <>
            <Text tone="muted" variant="callout">
              {`${name} joins Discord servers as its own Discord app and talks with people there. Each channel it talks in becomes a room you can watch here.`}
            </Text>
            <Group title="Make a Discord app for this bot">
              <Row
                title="1. Open the Discord Developer Portal"
                subtitle={`Choose New Application and name it ${name}.`}
                testID="discord-portal"
                chevron
                onPress={() => void Linking.openURL('https://discord.com/developers/applications')}
              />
              <Row
                title="2. Under Bot, turn on Message Content Intent"
                testID="discord-intent"
                subtitle="Without it the app sees only messages that mention it."
              />
              <Row
                title="3. Copy the bot's token"
                testID="discord-token-step"
                subtitle="Still under Bot, choose Reset Token and copy the token."
              />
            </Group>
            <Group>
              {tokenField}
              {connect}
            </Group>
          </>
        )
        break
      }
      const state =
        extra.status === 'online'
          ? 'Online in Discord'
          : extra.status === 'error'
            ? str(extra.error) || 'Not connected'
            : 'Connecting'
      const discordRooms = (extra.rooms as RowData[] | undefined) ?? []
      content = (
        <>
          <Group
            footer={`In Discord, ${name} can only search the web, read the server and keep notes. It never sees About you, and it is told never to share what it knows about you.`}
          >
            <Row title={str(extra.username) || name} subtitle={state} testID="discord-state" />
            {action('Add to a server', () => Linking.openURL(str(extra.invite_url)))}
          </Group>
          {extra.status === 'error' ? (
            <Group title="Connect again">
              {tokenField}
              {connect}
            </Group>
          ) : null}
          {/* A daemon from before modes reads along everywhere and lists no servers. */}
          {extra.mode ? (
            <Group
              title={`How ${name} acts in Discord`}
              footer={
                discordModeListens(defaultMode as DiscordMode) ||
                servers.some(item => discordModeListens(item.mode as DiscordMode))
                  ? `${name} spends tokens on messages that don't mention it. In a busy server, set a daily token budget for each bot; your primary bot can do it for you.`
                  : servers.length
                    ? 'Each server can have its own choice below.'
                    : undefined
              }
            >
              {DISCORD_MODES.map(mode => (
                <ChoiceRow
                  key={mode.value}
                  title={mode.label}
                  subtitle={mode.description}
                  selected={defaultMode === mode.value}
                  onPress={() =>
                    void run(() =>
                      rpc('hexbot.discord.set_mode', { bot: bot?.name, mode: mode.value })
                    )
                  }
                  testID={`discord-mode-${mode.value}`}
                />
              ))}
            </Group>
          ) : null}
          {extra.mode ? (
            <Group
              title="Servers"
              footer={servers.length ? undefined : `Add ${name} to a server and it shows here.`}
            >
              {servers.map(item => (
                <Row
                  key={str(item.id)}
                  title={str(item.name)}
                  subtitle={
                    item.mode ? discordModeLabel(item.mode as DiscordMode) : 'Same as default'
                  }
                  testID={`discord-server-${str(item.id)}`}
                  chevron
                  onPress={() =>
                    onNavigate({
                      kind: 'discord',
                      bot,
                      data: { server: item.id, name: item.name }
                    })
                  }
                />
              ))}
            </Group>
          ) : null}
          <Group
            title="Rooms in Discord"
            footer={
              discordRooms.length
                ? undefined
                : discordModeListens(defaultMode as DiscordMode)
                  ? `Add ${name} to a server. Each channel where someone writes becomes a room here.`
                  : `Add ${name} to a server, then @mention it in a channel. That channel becomes a room here.`
            }
          >
            {discordRooms.map(r => {
              const opened = mobile.rooms.find(item => item.id === r.id)
              return (
                <Row
                  key={str(r.id)}
                  title={`#${str(r.channel_name) || 'channel'}`}
                  subtitle={str(r.guild_name)}
                  testID={`discord-room-${r.id}`}
                  chevron={Boolean(opened && onOpenRoom)}
                  onPress={opened && onOpenRoom ? () => onOpenRoom(opened) : undefined}
                />
              )
            })}
          </Group>
          <Group>
            {action(
              'Disconnect',
              () => rpc('hexbot.discord.disconnect', { bot: bot?.name }),
              true,
              `${name} goes offline in Discord and the token is deleted. Its Discord rooms stay here.`
            )}
            <Row
              title="Turn off in Plugins"
              testID="discord-plugins"
              chevron
              onPress={() => onNavigate({ kind: 'plugins' })}
            />
          </Group>
        </>
      )
      break
    }
    case 'connect':
      content = (
        <>
          <Group>
            <Row
              title={extra.registered ? 'Connected' : 'Not connected'}
              subtitle={str(extra.tunnel_hostname || extra.last_error)}
              testID="connect-state"
            />
            {extra.registered
              ? action(
                  'Disconnect Hex Connect',
                  async () => {
                    await rpc('hexbot.connect.disconnect')
                    setExtra(await rpc('hexbot.connect.status'))
                  },
                  true,
                  'Remote connections through Hex Connect will close.'
                )
              : action('Register this daemon', async () => {
                  const registration = await rpc('hexbot.connect.register_start')
                  setExtra(registration)
                  setNotice(`Code: ${registration.user_code}`)
                  await Linking.openURL(str(registration.verify_url))
                })}
            {extra.device_code
              ? action('Check registration', async () => {
                  const result = await rpc('hexbot.connect.register_poll', {
                    device_code: extra.device_code
                  })
                  setNotice(str(result.status))
                  if (result.status !== 'pending') setExtra(await rpc('hexbot.connect.status'))
                })
              : null}
          </Group>
        </>
      )
      break
    case 'updates':
      content = (
        <>
          <Group
            footer={
              extra.capability
                ? undefined
                : 'This daemon runs from source. Update its checkout on its computer.'
            }
          >
            <Row
              title="Status"
              meta={str(extra.status).replace(/^./, c => c.toUpperCase())}
              subtitle={str(extra.message)}
              testID="update-state"
            />
            <Row
              title="Current version"
              meta={str(extra.version) || mobile.info?.version}
              testID="update-version"
            />
            {extra.outcome &&
            Date.now() - Date.parse((extra.outcome as DaemonUpdateOutcome).at) < 86_400_000 ? (
              <Row
                title="Last update"
                subtitle={
                  outcomeFailure(
                    extra.outcome as DaemonUpdateOutcome,
                    (extra.outcome as DaemonUpdateOutcome).id
                  ) ?? `Updated to ${(extra.outcome as DaemonUpdateOutcome).to}.`
                }
                testID="update-outcome"
              />
            ) : null}
          </Group>
          {mobile.info?.app_updates ? (
            <UpdateEverything
              connected={mobile.connection === 'connected'}
              info={mobile.info}
              rpc={rpc}
            />
          ) : extra.capability ? (
            <>
              {field('version', 'Version to install')}
              {action(
                'Update daemon',
                () => rpc('hexbot.update.request', { version: values.version }),
                true,
                'The daemon will install this released version and restart. Running work may be interrupted.'
              )}
            </>
          ) : null}
        </>
      )
      break
    case 'jobs':
      content = (
        <Group>
          {row('Create scheduled job', 'job-create')}
          {rows.map(j => (
            <Row
              key={str(j.id)}
              title={str(j.name)}
              subtitle={[
                mobile.bots.find(b => b.name === j.bot)?.display_name || str(j.bot),
                jobStartText((j as unknown as Job).schedule),
                j.enabled ? str(j.trigger_error) : 'Paused'
              ]
                .filter(Boolean)
                .join(', ')}
              subtitleLines={2}
              testID={`job-${j.id}`}
              chevron
              onPress={() => navigate('job', j)}
            />
          ))}
        </Group>
      )
      break
    case 'job':
    case 'job-create': {
      // A job belongs to its bot; a different bot means a new job.
      const jobBot = kind === 'job' ? str(panel?.data?.bot) : str(values.bot)
      const job = kind === 'job' ? (panel?.data as unknown as Job) : undefined
      const starts = values as unknown as JobStartFields
      const address = extra.address as JobAddress | undefined
      const asked =
        starts.start === 'ask' ? mobile.bots.find(b => b.name === jobBot) : undefined
      saveDisabled =
        (starts.start === 'ask' && !asked) ||
        !str(values.prompt).trim() ||
        !str(starts.start === 'ask' ? starts.when : values.name).trim()
      if (asked) {
        saveLabel = `Ask ${asked.display_name || asked.name}`
        saveLeaves = true
      }
      save = async () => {
        if (asked)
          return onAsk?.(asked, jobRequest(starts.when, str(values.prompt), job?.name))
        return rpc(kind === 'job' ? 'hexbot.jobs.update' : 'hexbot.jobs.create', {
          bot: jobBot,
          ...(kind === 'job' ? { job_id: panel?.data?.id } : {}),
          name: values.name,
          prompt: values.prompt,
          notify: values.notify === true,
          ...jobScheduleChange(starts, job?.schedule),
          script: values.script || null,
          workdir: values.workdir || null,
          provider: values.provider || null,
          model: values.model || null,
          reasoning_effort: values.reasoning_effort || null,
          skills: str(values.skills)
            .split(',')
            .map(s => s.trim())
            .filter(Boolean),
          repeat: num(values.repeat)
        })
      }
      content = (
        <>
          {starts.start === 'ask' ? null : field('name', 'Job name')}
          {kind === 'job' ? (
            <Group>
              <Row
                testID="job-bot"
                title="Bot"
                meta={mobile.bots.find(b => b.name === jobBot)?.display_name || jobBot}
              />
            </Group>
          ) : (
            field('bot', 'Bot name')
          )}
          {field('prompt', 'Instructions', true)}
          {mobile.info?.job_triggers ? (
            <Group footer={JOB_START_HINTS[starts.start]} title="Starts">
              {jobStarts(job?.schedule).map(({ label, value }) => (
                <ChoiceRow
                  key={value}
                  onPress={() => set('start', value satisfies JobStart)}
                  selected={starts.start === value}
                  testID={`job-start-${value}`}
                  title={label}
                />
              ))}
            </Group>
          ) : null}
          {starts.start === 'time'
            ? field(
                'time',
                'Schedule',
                false,
                mobile.info?.job_triggers ? undefined : JOB_START_HINTS.time
              )
            : null}
          {starts.start === 'ask'
            ? field(
                'when',
                'Whenever',
                true,
                'For example: a page is added to the Launch database in Notion.'
              )
            : null}
          {starts.start === 'calendar' ? field('minutes', 'Minutes before') : null}
          {starts.start === 'github' ? (
            <>
              {field('repo', 'Repository', false, 'As owner/repository.')}
              <Group>
                {JOB_GITHUB.map(({ label, value }) => (
                  <ChoiceRow
                    key={value || 'all'}
                    onPress={() => set('only', value)}
                    selected={starts.only === value}
                    testID={`job-github-${value || 'all'}`}
                    title={label}
                  />
                ))}
              </Group>
            </>
          ) : null}
          {starts.start === 'mail' || starts.start === 'calendar' || starts.start === 'github'
            ? field(
                'filter',
                'Only with these words',
                false,
                starts.start === 'mail'
                  ? 'Optional, for example from:sam invoice.'
                  : 'Optional, for example title:launch.'
              )
            : null}
          {starts.start === 'webhook' && address ? (
            <Group
              footer={
                address.local_only
                  ? 'Only the daemon’s own computer can call it now. Turn on access from your network in Settings, Devices.'
                  : jobAddressHint(address)
              }
              title="Address"
            >
              {address.urls.map(url => (
                <Row
                  key={url}
                  onPress={() => void Clipboard.setStringAsync(url).then(() => setNotice('Copied'))}
                  subtitle="Tap to copy"
                  testID="job-address"
                  title={url}
                />
              ))}
              {action(
                'New address',
                async () => {
                  const next = await rpc<JobAddress>('hexbot.jobs.hook', {
                    bot: jobBot,
                    job_id: job?.id,
                    renew: true
                  })
                  setExtra(previous => ({ ...previous, address: next }))
                },
                true,
                'The old one stops working at once.'
              )}
            </Group>
          ) : starts.start === 'webhook' ? (
            <Text tone="muted">Save the job, then open it to copy its address.</Text>
          ) : null}
          {starts.start === 'ask' ? null : (
            <>
              <Group footer="Posts each run’s result in your chat with the bot and notifies your devices.">
                {toggle('notify', 'Tell me what came of it')}
              </Group>
              {field('script', 'Script on the daemon', false, 'Optional. Relative to the workspace.')}
              {field('workdir', 'Workspace on the daemon')}
              {field('provider', 'Provider override')}
              {field('model', 'Model override')}
              {field('reasoning_effort', 'Reasoning effort')}
              {field('skills', 'Skills', false, 'Comma-separated skill names.')}
              {field('repeat', 'Number of runs', false, 'Leave empty to repeat indefinitely.')}
            </>
          )}
          {kind === 'job' ? (
            <Group title="Last run">
              <Row
                testID="job-last-status"
                title="Status"
                meta={job ? jobStateText(job, iso => new Date(iso).toLocaleString()) : null}
              />
              {panel?.data?.last_error ? (
                <Text selectable tone="danger">
                  {str(panel.data.last_error)}
                </Text>
              ) : null}
              {panel?.data?.last_output ? (
                <Text selectable>
                  {str(panel.data.last_output).slice(0, 12000)}
                  {str(panel.data.last_output).length > 12000
                    ? '\nOutput truncated. Read the full output on the daemon.'
                    : ''}
                </Text>
              ) : null}
            </Group>
          ) : null}
          {kind === 'job' ? (
            <Group>
              {action(panel?.data?.enabled ? 'Pause job' : 'Resume job', async () => {
                const result = await rpc(
                  'hexbot.jobs.' + (panel?.data?.enabled ? 'pause' : 'resume'),
                  { bot: jobBot, job_id: panel?.data?.id }
                )
                onNavigate({ ...panel!, data: { ...(result.job as RowData), bot: jobBot } })
              })}
              {action('Run job now', () =>
                rpc('hexbot.jobs.run', { bot: jobBot, job_id: panel?.data?.id })
              )}
              {action(
                'Delete job',
                async () => {
                  await rpc('hexbot.jobs.remove', { bot: jobBot, job_id: panel?.data?.id })
                  navigate('jobs')
                },
                true
              )}
            </Group>
          ) : null}
        </>
      )
      break
    }
    case 'activity':
      content = (
        <Group>
          {rows.map((m, i) => (
            <Row
              key={str(m.id ?? i)}
              title={`${m.from_bot} to ${m.to_bot}`}
              subtitle={str(m.text)}
              subtitleLines={5}
              testID={`activity-${i}`}
            />
          ))}
        </Group>
      )
      break
    default:
      content = null
  }
  const titles: Record<string, string> = {
    settings: 'Daemon settings',
    approvals: 'Approvals',
    'daemon-memory': 'Memory',
    privacy: 'Privacy',
    computer: 'Devices',
    'apple-health': 'Apple Health',
    device: str(panel?.data?.name) || 'Device',
    'bot-create': 'New bot',
    'bot-delete': 'Delete bot',
    bot: bot ? `Edit ${bot.display_name}` : 'Edit bot',
    memory: 'Memory',
    soul: 'Soul',
    face: 'Face',
    about: 'About you',
    licenses: 'Licenses',
    tools: 'Tools',
    rooms: 'All rooms',
    'room-create': 'New room',
    room: room?.name ?? 'Room',
    providers: 'Providers',
    provider: str(panel?.data?.label),
    server: str(panel?.data?.label) || SERVER_TITLE,
    network: 'Pair a device',
    devices: 'Devices',
    notifications: 'Notifications',
    usage: 'Usage',
    connectors: 'Connectors',
    connector: str(panel?.data?.name),
    market: (panel?.data?.offer as MarketOffer | undefined)?.title ?? 'Install plugin',
    mcp: 'Add MCP server',
    plugins: 'Plugins',
    experimental: 'Experimental',
    plugin: str(panel?.data?.name),
    voice: 'Voice',
    vault: 'Vault',
    'vault-add': 'Add to vault',
    'vault-item': str(panel?.data?.title),
    'vault-create': `New ${newVaultName(str(panel?.data?.type) as VaultItemType)}`,
    skills: 'Skills',
    skill: str(panel?.data?.name),
    'skill-create': 'Create skill',
    dreams: 'Dreaming',
    heartbeat: 'Heartbeat',
    discord: panel?.data?.server ? str(panel.data.name) : 'Discord',
    connect: 'Hex Connect',
    updates: 'Daemon updates',
    jobs: 'Scheduled jobs',
    job: 'Scheduled job',
    'job-create': 'New scheduled job',
    activity: 'Bot activity'
  }
  /** One line under the title saying what the page is for, as on the desktop. */
  const descriptions: Record<string, string> = {
    voice:
      'Speak your messages instead of typing them. Press the microphone beside Send, then edit the words before you send them.',
    about: 'About you goes to every bot you own. Each bot keeps its own memory in its profile.',
    activity: 'Messages your bots sent each other.',
    computer: 'Choose a device to manage sharing and bot access.',
    connect:
      'Reach this daemon from outside your network. Chat traffic never passes through Connect.',
    devices: 'Phones, browsers and computers that can use this daemon.',
    network: 'Pair phones and computers with this daemon over your local network.',
    vault:
      extra.store === 'onepassword'
        ? '1Password · Hexbot. New items are available to every bot. Open an item to change access.'
        : 'Logins, keys and details your bots use for you. Hexbot types fields into a page or hands keys to a command. Fields on the shared desktop can appear in screenshots.',
    plugins: pluginsTable
      ? 'Every bot against every plugin, under the account it comes from. Changes wait until you review them.'
      : '',
    experimental:
      'Features still being tried. Each is off until you switch it on, applies to this phone only, and may change or go.',
    providers:
      'The model providers your bots can use. Usage is billed by them; Hexbot includes no credits.',
    server: `${SERVER_DESCRIPTION}. Saving asks it for its models first.`,
    settings:
      'Choose when Hexbot asks before a bot acts, and set the defaults, budgets and daily work of every bot.',
    updates: 'Version and release status for this daemon.',
    usage: 'Tokens and estimated cost reported by this daemon, by bot, model, and kind of work.'
  }
  const empty: Record<string, string> = {
    devices: 'No paired devices.',
    skills: 'No skills yet.',
    jobs: 'No scheduled jobs yet.',
    activity: 'No messages between bots yet.',
    dreams: 'No dreams yet.',
    heartbeat: 'No heartbeats yet.',
    rooms: 'No rooms yet.'
  }
  const title = titles[kind] || 'Settings'
  const sheetAction: SheetAction | undefined =
    save && !panelLoading
      ? {
          label: saveLabel,
          busy,
          disabled: saveDisabled || mobile.connection !== 'connected',
          onPress: () => void (saveLeaves ? save!() : run(save!, true))
        }
      : undefined
  const body = (
    <PageLook.Provider value>
      <Form>
        {descriptions[kind] ? (
          <Text style={styles.description} tone="muted" variant="callout">
            {descriptions[kind]}
          </Text>
        ) : null}
        {/* A keyed connector shows its result beside its actions. */}
        {error && !resultBelow ? (
          <Banner message={error} tone="danger" testID="management-error" />
        ) : null}
        {notice && !resultBelow ? (
          <Text selectable tone="muted" testID="management-notice">
            {notice}
          </Text>
        ) : null}
        {localHealth && (
          <Group footer="Bots can read data only while Hexbot is open. Results go to your daemon and the bot’s model provider.">
            <SwitchRow
              leading={<IconChip name="heart-outline" />}
              title="Share Apple Health"
              testID="settings-apple-health"
              value={!!localHealth.appleHealth}
              disabled={
                !localHealth.appleHealth &&
                mobile.computersListed !== 'listed' &&
                mobile.computersListed !== 'older'
              }
              onValueChange={on => localHealth.onChange('appleHealth', on)}
            />
          </Group>
        )}
        {panelLoading ? (
          <Text tone="muted" testID="management-loading">
            Loading…
          </Text>
        ) : (
          content
        )}
        {!panelLoading && rows.length === 0 && empty[kind] ? (
          <Text tone="muted">{empty[kind]}</Text>
        ) : null}
        {busy && kind !== 'bot-delete' ? <Text tone="muted">Working…</Text> : null}
      </Form>
    </PageLook.Provider>
  )
  if (frame) return frame({ action: sheetAction, children: body, title })
  return (
    <Layer
      visible={!!requested}
      onClose={onClose}
      onBack={onBack}
      title={title}
      testID="management-sheet"
      action={sheetAction}
    >
      {body}
    </Layer>
  )
}

const styles = StyleSheet.create({
  controls: { flexDirection: 'row', gap: 6 },
  description: { marginBottom: -8, marginTop: 4, paddingHorizontal: 4 },
  dot: { borderRadius: 4, height: 8, width: 8 },
  facePreview: { paddingHorizontal: HIT },
  identity: { alignItems: 'center', borderRadius: radius.panel, gap: 12, padding: 18 },
  inset: { gap: 14, paddingHorizontal: 16, paddingVertical: 14 },
  newFace: { alignSelf: 'stretch' },
  shuffleFace: { bottom: 4, position: 'absolute', right: 4 }
})
