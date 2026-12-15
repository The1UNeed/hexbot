import {
  AppWindow,
  CalendarDays,
  ChevronRight,
  HeartPulse,
  Laptop,
  List,
  ListChecks,
  Mail,
  MapPin,
  MessagesSquare,
  Monitor,
  Network,
  PanelsTopLeft,
  Plus,
  Search,
  Server,
  Smartphone,
  StickyNote,
  Tablet,
  Terminal,
  Users,
  X
} from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'

import { Avatar } from '../../components/ui/avatar'
import { Button } from '../../components/ui/button'
import { confirm } from '../../components/ui/confirm'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { Switch } from '../../components/ui/switch'
import { devicesRevoke } from '../../lib/api'
import { botFace } from '../../lib/avatar-builder'
import { cn } from '../../lib/cn'
import {
  accessMode,
  accessModes,
  accessSummary,
  activityTime,
  connectionLabel,
  DEVICE_VIEW_KEY,
  type DeviceActivity,
  deviceCaption,
  deviceDirectory,
  type DeviceEntry,
  deviceIcon,
  deviceStatus,
  type DeviceView,
  directorySections,
  filterActivity,
  fullWarning,
  modeNote,
  routeDetail,
  scopeWarning,
  sharedServices,
  signInCaption,
  watchActivity
} from '../../lib/device-directory'
import { rpcCall } from '../../lib/rpc'
import type { AccessMode, DeviceService } from '../../lib/types'
import { useBots } from '../../stores/bots'
import { useComputers } from '../../stores/computers'
import { connectionRead, useConnection } from '../../stores/connection'
import { cardClass, dividerClass, errorText, Group, Row } from '../bot-settings/shared'

const icons = {
  browser: AppWindow,
  computer: Laptop,
  host: Server,
  phone: Smartphone,
  tablet: Tablet,
  vm: Monitor
}

function DeviceIcon({ entry }: { entry: DeviceEntry }) {
  const Icon = icons[deviceIcon(entry)]

  return (
    <span className="relative grid size-8 shrink-0 place-items-center rounded-[10px] bg-foreground/[0.06]">
      <Icon size={17} />
      <span
        className={cn(
          'absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-background',
          entry.online ? 'bg-success' : 'bg-muted'
        )}
      />
    </span>
  )
}

function DeviceNode({
  entry,
  active,
  onClick,
  list = false
}: {
  entry: DeviceEntry
  active: boolean
  onClick: () => void
  list?: boolean
}) {
  const shares = sharedServices(entry)

  return (
    <button
      aria-label={entry.name}
      aria-pressed={active}
      className={cn(
        'hex-focus relative flex w-full min-w-0 items-center gap-2.5 p-3 text-left hover:bg-foreground/[0.06]',
        list
          ? 'px-4'
          : 'gap-1.5 p-2 @min-[540px]:gap-2.5 @min-[540px]:p-3 rounded-[14px] border border-foreground/15 bg-background shadow-sm hover:bg-background hover:border-foreground/40',
        active && (list ? 'bg-foreground/[0.05]' : 'border-foreground/60 ring-2 ring-foreground/10')
      )}
      onClick={onClick}
      title={[entry.name, ...shares].join(' · ')}
      type="button"
    >
      <DeviceIcon entry={entry} />
      <span className="min-w-0 flex-1">
        <span
          className={cn(
            'block truncate font-medium',
            list
              ? 'text-[length:var(--text-body)]'
              : 'text-[length:var(--text-secondary)] @min-[540px]:text-[length:var(--text-body)]'
          )}
        >
          {entry.id === 'vm' && !list ? (
            <>
              <span className="@min-[540px]:hidden">Linux desktop</span>
              <span className="hidden @min-[540px]:inline">{entry.name}</span>
            </>
          ) : (
            entry.name
          )}
        </span>
        <span className="block truncate text-[length:var(--text-meta)] text-muted">
          <span className={list ? undefined : 'hidden @min-[540px]:inline'}>
            {deviceCaption(entry)}
          </span>
          {!list && (
            <span className="@min-[540px]:hidden">
              {entry.current
                ? 'This device'
                : entry.id === 'host'
                  ? 'Runs Hexbot'
                  : entry.id === 'vm'
                    ? deviceStatus(entry)
                    : entry.os}
            </span>
          )}
        </span>
      </span>
      {list ? (
        <>
          <span className="hidden max-w-[38%] truncate text-[length:var(--text-meta)] text-muted @min-[500px]:block">
            {shares.join(', ') || 'Nothing shared'}
          </span>
          <ChevronRight className="text-muted" size={14} />
        </>
      ) : null}
      {!list && shares.length ? (
        <span className="hidden items-center gap-1 text-muted @min-[580px]:flex">
          {shares.includes('Terminal') ? <Terminal size={13} /> : null}
          {shares.includes('Computer Use') ? <Monitor size={13} /> : null}
          {shares.includes('Location') ? <MapPin size={13} /> : null}
          {shares.filter(name => !['Terminal', 'Computer Use', 'Location'].includes(name))
            .length ? (
            <AppWindow size={13} />
          ) : null}
        </span>
      ) : null}
    </button>
  )
}

function Routes({
  entry,
  row,
  start,
  height
}: {
  entry: DeviceEntry
  row: number
  start: number
  height: number
}) {
  const routes = entry.client?.connections ?? []

  return (
    <div
      className="relative flex h-full flex-col justify-center gap-1.5"
      style={{ gridRow: row, gridColumn: 2 }}
    >
      {(routes.length ? routes : [null]).map((route, index) => {
        const active = entry.online && (!route?.state || route.state === 'active')
        const middle = height / 2
        const end = middle + (index - (Math.max(1, routes.length) - 1) / 2) * 28

        return (
          <div className="flex h-[22px] items-center justify-center" key={index}>
            <svg
              aria-hidden="true"
              className={cn(
                'pointer-events-none absolute inset-0 h-full w-full overflow-visible',
                active ? 'text-success' : 'text-muted/45'
              )}
              preserveAspectRatio="none"
              viewBox={'0 0 100 ' + height}
            >
              <path
                d={`M 0 ${start} C 30 ${start}, 20 ${end}, 50 ${end} S 80 ${middle}, 100 ${middle}`}
                fill="none"
                stroke="currentColor"
                strokeDasharray={active ? undefined : '4 4'}
                strokeWidth="1.3"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            <span
              className={cn(
                'relative z-[1] max-w-full truncate rounded-full border bg-background px-2 py-0.5 text-[11px] text-muted',
                active ? 'border-success/40' : 'border-foreground/15'
              )}
              title={route ? connectionLabel(route) + ' · ' + routeDetail(route) : undefined}
            >
              {route ? (active ? connectionLabel(route) : route.route) : deviceStatus(entry)}
            </span>
          </div>
        )
      })}
    </div>
  )
}

function Directory({
  entries,
  selected,
  pick,
  view
}: {
  entries: DeviceEntry[]
  selected?: string
  pick: (id: string) => void
  view: DeviceView
}) {
  const host = entries.find(e => e.id === 'host')
  const vm = entries.find(e => e.id === 'vm')
  const clients = entries.filter(e => e.client && e.id !== 'host')

  const node = (entry: DeviceEntry, list = false) => (
    <DeviceNode
      active={selected === entry.id}
      entry={entry}
      key={entry.id}
      list={list}
      onClick={() => pick(entry.id)}
    />
  )

  if (!entries.length) {
    return <p className="p-8 text-center text-muted">No matching devices</p>
  }

  if (view === 'list' || !host) {
    return <div className={dividerClass}>{entries.map(e => node(e, true))}</div>
  }

  const branches = clients.length ? clients : vm ? [vm] : []

  // Keep both ends of each route centred even when one device has many connections.
  const heights = branches.map(entry =>
    Math.max(76, (entry.client?.connections?.length ?? 0) * 28 + 12)
  )

  const total = heights.reduce((sum, h) => sum + h, 0)

  return (
    <div
      className="overflow-x-auto"
      style={{
        backgroundImage:
          'radial-gradient(color-mix(in srgb, var(--color-foreground) 10%, transparent) 1px, transparent 1px)',
        backgroundSize: '18px 18px'
      }}
    >
      <div
        className="grid min-h-[290px] min-w-[360px] grid-cols-[minmax(0,1fr)_104px_minmax(0,1fr)] content-center items-center px-3 py-5 @min-[540px]:grid-cols-[1fr_30%_1fr] @min-[540px]:px-6"
        style={{ gridTemplateRows: heights.map(h => h + 'px').join(' ') || 'auto' }}
      >
        <div className="relative z-[2]" style={{ gridColumn: 1, gridRow: '1 / -1' }}>
          {node(host)}
          {vm && clients.length ? (
            <div className="absolute top-full w-full pt-5">
              <span className="absolute top-0 left-1/2 h-5 border-l border-foreground/30" />
              {node(vm)}
            </div>
          ) : null}
        </div>
        {branches.map((entry, i) => (
          <Routes
            entry={entry}
            height={heights[i]!}
            key={entry.id}
            row={i + 1}
            start={total / 2 - heights.slice(0, i).reduce((sum, h) => sum + h, 0)}
          />
        ))}
        {branches.map((entry, i) => (
          <div className="relative z-[2]" key={entry.id} style={{ gridColumn: 3, gridRow: i + 1 }}>
            {node(entry)}
          </div>
        ))}
      </div>
    </div>
  )
}

const serviceIcons: Record<string, typeof CalendarDays> = {
  location: MapPin,
  computer_use: Monitor,
  phone_calendar: CalendarDays,
  apple_calendar: CalendarDays,
  apple_notes: StickyNote,
  apple_contacts: Users,
  apple_messages: MessagesSquare,
  apple_mail: Mail,
  apple_reminders: ListChecks
}

function BotAccess({ entry }: { entry: DeviceEntry }) {
  const byName = useBots(s => s.byName)
  const order = useBots(s => s.order)
  const { setAccess, error, refresh } = useComputers()
  const [transferError, setTransferError] = useState('')
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)

  const names = order.filter(
    id =>
      byName[id] &&
      (byName[id]!.display_name + ' ' + id + ' ' + accessSummary(entry, id))
        .toLowerCase()
        .includes(query.trim().toLowerCase())
  )

  const change = async (id: string, next: AccessMode) => {
    const name = byName[id]!.display_name

    if (
      next === 'full' &&
      !(await confirm({
        title: 'Give ' + name + ' Full Access?',
        detail: fullWarning(entry.name, name)
      }))
    ) {
      return
    }

    setBusy(true)

    try {
      await setAccess(entry.id, id, next)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <Input
        aria-label="Find a bot"
        onChange={e => setQuery(e.target.value)}
        placeholder="Find a bot or service"
        value={query}
      />
      {error && (
        <p className="text-danger" role="alert">
          {error}
        </p>
      )}
      <div className={cn(cardClass, dividerClass)}>
        {names.map(id => {
          const bot = byName[id]!
          const mode = accessMode(entry.access, id)

          const summary =
            mode === 'blocked'
              ? 'All permissions paused'
              : mode === 'full'
                ? 'All current and future services'
                : accessSummary(entry, id)

          return (
            <div className="flex items-center gap-2.5 px-3 py-3" key={id}>
              <Avatar {...botFace(bot)} name={bot.display_name} size="sm" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{bot.display_name}</p>
                <p className="text-[length:var(--text-meta)] text-muted">{summary}</p>
              </div>
              <div className="w-32 shrink-0">
                <Select
                  disabled={busy}
                  label={bot.display_name + ' access on ' + entry.name}
                  onValueChange={next => void change(id, next as AccessMode)}
                  options={accessModes.map(m => ({ label: m.label, value: m.key }))}
                  value={mode}
                />
              </div>
            </div>
          )
        })}
        {!names.length && <p className="px-4 py-3 text-muted">No bots found</p>}
      </div>
      <p className="text-[length:var(--text-meta)] text-muted">
        Choose Custom to use the permissions set in Sharing. Switching back to Custom restores those
        choices.
      </p>
      {entry.access?.transfers?.length ? (
        <Group
          description="Only the sending bot can start a read. It still needs access to the service."
          title="Sharing between bots"
        >
          {entry.access.transfers.map(grant => (
            <Row
              control={
                <Button
                  disabled={busy}
                  onClick={() => {
                    setBusy(true)
                    setTransferError('')
                    void rpcCall('hexbot.computers.revoke_transfer', {
                      computer: entry.id,
                      id: grant.id
                    })
                      .then(() => refresh())
                      .catch(e => setTransferError(errorText(e)))
                      .finally(() => setBusy(false))
                  }}
                  size="sm"
                  variant="secondary"
                >
                  Revoke
                </Button>
              }
              description={
                (byName[grant.from]?.display_name ?? grant.from) +
                ' → ' +
                (byName[grant.to]?.display_name ?? grant.to)
              }
              key={grant.id}
              title={grant.name}
            />
          ))}
        </Group>
      ) : null}
      {transferError && (
        <p className="text-danger" role="alert">
          {transferError}
        </p>
      )}
    </div>
  )
}

export function ServiceAccess({
  source,
  device,
  onlyBot,
  compact = false,
  title
}: {
  source: DeviceService
  device: string
  onlyBot?: string
  compact?: boolean
  title?: string
}) {
  const order = useBots(s => s.order)
  const byName = useBots(s => s.byName)
  const grant = useComputers(s => s.grantService)
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')

  const assigned = source.assigned ?? source.bots

  const toggle = async (bot: string, on: boolean) => {
    const current = connectionRead()
    const enablePlugin = on && source.computer_use?.includes(bot) === false

    if (
      enablePlugin &&
      !(await confirm({
        title: 'Turn on Computer Use for ' + byName[bot]!.display_name + '?',
        detail:
          'This gives access to ' +
          device +
          ' and any other shared screens already assigned to this bot. Terminal access stays unchanged.'
      }))
    ) {
      return
    }

    if (
      !on &&
      source.all_devices.includes(bot) &&
      !(await confirm({
        title: 'Limit ' + source.name + ' to selected devices?',
        detail: scopeWarning
      }))
    ) {
      return
    }

    if (!current()) {
      return
    }

    setBusy(true)

    try {
      if (source.service === 'computer_use') {
        await useComputers.getState().grant(source.computer, 'screen', bot, on, enablePlugin)
      } else {
        await grant(source.computer, source.service, bot, on)
      }
    } finally {
      setBusy(false)
    }
  }

  const [expanded, setExpanded] = useState(false)
  const names = onlyBot ? [onlyBot] : order
  const grouped = compact || names.length > 6

  const Icon =
    serviceIcons[source.service] ?? (source.service.includes('health') ? HeartPulse : PanelsTopLeft)

  const open = !grouped || expanded

  const rows = names.filter(
    id =>
      byName[id] &&
      (!query ||
        (byName[id]!.display_name + ' ' + id).toLowerCase().includes(query.trim().toLowerCase()))
  )

  return (
    <div className={cn(!compact && cardClass, dividerClass)}>
      {!onlyBot && (
        <button
          aria-expanded={grouped ? open : undefined}
          className="hex-focus flex w-full items-center gap-2.5 px-4 py-3.5 text-left enabled:hover:bg-foreground/[0.04]"
          disabled={!grouped}
          onClick={() => setExpanded(!expanded)}
          type="button"
        >
          {compact && <Icon className="shrink-0 text-muted" size={17} />}
          <span className="min-w-0 flex-1 truncate font-medium">{title ?? source.name}</span>
          {compact && !open && (
            <span aria-hidden className="flex -space-x-1">
              {assigned
                .slice(0, 3)
                .map(
                  id =>
                    byName[id] && (
                      <Avatar
                        key={id}
                        {...botFace(byName[id]!)}
                        name={byName[id]!.display_name}
                        size="sm"
                      />
                    )
                )}
            </span>
          )}
          <span className="shrink-0 text-[length:var(--text-meta)] text-muted">
            {!source.available ? 'Paused · ' : ''}
            {assigned.length} {assigned.length === 1 ? 'bot' : 'bots'}
          </span>
          {grouped && <ChevronRight className={cn('text-muted', open && 'rotate-90')} size={14} />}
        </button>
      )}
      {open && !onlyBot && source.preferred !== undefined && (
        <Row
          control={
            <Switch
              aria-label={'Prefer ' + device + ' for ' + source.name}
              checked={source.preferred}
              disabled={busy || (!source.available && !source.preferred)}
              onCheckedChange={on => {
                setBusy(true)
                void useComputers
                  .getState()
                  .prefer(source.computer, source.service, on)
                  .finally(() => setBusy(false))
              }}
            />
          }
          description="Use first when available and allowed. You can still name another device in chat."
          title="Prefer this device"
        />
      )}
      {names.length > 6 && open ? (
        <div className="px-3 py-2">
          <Input
            aria-label={'Find a bot for ' + source.name}
            onChange={event => setQuery(event.target.value)}
            placeholder="Find a bot"
            value={query}
          />
        </div>
      ) : null}
      {open &&
        rows.map(id => {
          const bot = byName[id]!
          const on = assigned.includes(id)

          const note = modeNote(accessMode(source.access, id))

          return (
            <Row
              control={
                <Switch
                  aria-label={bot.display_name + ' can use ' + source.name + ' on ' + device}
                  checked={on}
                  disabled={busy || Boolean(note) || (!on && !source.available)}
                  onCheckedChange={next => void toggle(id, next)}
                />
              }
              description={
                note ??
                (on && source.computer_use?.includes(id) === false
                  ? 'Computer Use is off'
                  : source.all_devices.includes(id)
                    ? 'All sharing devices'
                    : !source.available
                      ? 'Sharing paused'
                      : undefined)
              }
              key={id}
              title={
                onlyBot ? (
                  device
                ) : (
                  <span className="flex items-center gap-2">
                    <Avatar {...botFace(bot)} name={bot.display_name} size="sm" />
                    <span className="truncate">{bot.display_name}</span>
                  </span>
                )
              }
            />
          )
        })}
      {open && !rows.length ? <p className="px-4 py-3 text-muted">No bots found</p> : null}
    </div>
  )
}

/** The same service switches in Plugins and one bot's settings. */
export function PluginSources({
  service,
  bot,
  children,
  remove,
  enabled
}: {
  service: string
  bot?: string
  children: ReactNode
  remove: (name: string) => void
  enabled: string[]
}) {
  const byName = useBots(s => s.byName)
  const { answered, computers, devices, error, refresh, services } = useComputers()
  const connects = useConnection(s => s.connects)
  useEffect(() => {
    void refresh()
  }, [connects, refresh])

  if (answered !== connects) {
    return error ? (
      <p className="text-danger" role="alert">
        {error}
      </p>
    ) : null
  }

  if (!devices || !computers) {
    return <>{children}</>
  }

  const entries = deviceDirectory(computers, devices, services).filter(e =>
    e.services.some(s => s.service === service)
  )

  return (
    <div className="space-y-3">
      <p className="text-[length:var(--text-secondary)] text-muted">
        {entries.length
          ? 'Choose which devices each bot can use.'
          : 'Share this service in Devices on the source device first.'}
      </p>
      {entries.map(entry => (
        <ServiceAccess
          device={entry.name}
          key={entry.id}
          onlyBot={bot}
          source={entry.services.find(s => s.service === service)!}
          title={entry.name}
        />
      ))}
      {!entries.length && enabled.length > 0 && (
        <Group title="All sharing devices">
          {enabled.map(name => (
            <Row
              control={
                <Button onClick={() => remove(name)} size="sm">
                  Remove access
                </Button>
              }
              key={name}
              title={byName[name]?.display_name ?? name}
            />
          ))}
        </Group>
      )}
      {error && (
        <p className="text-danger" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}

function ConnectionDetails({ entry }: { entry: DeviceEntry }) {
  const client = entry.client
  const refresh = useComputers(s => s.refresh)
  const [error, setError] = useState('')

  const revoke = async () => {
    if (
      !client ||
      entry.current ||
      entry.id === 'host' ||
      !(await confirm({
        title: 'Revoke ' + entry.name + '?',
        detail:
          'This device will disconnect and bots will lose access to what it shares. Pair it again to reconnect.'
      }))
    ) {
      return
    }

    try {
      await devicesRevoke(client.id)
      await refresh()
    } catch (e) {
      setError(errorText(e))
    }
  }

  const last = client?.last_seen_at

  return (
    <Group>
      <Row description={deviceStatus(entry)} title={entry.os || 'Device'} />
      {client?.connections?.map((route, i) => (
        <Row description={routeDetail(route)} key={i} title={connectionLabel(route)} />
      ))}
      {client && entry.id !== 'host' && client.direct_lan !== undefined && (
        <Row
          control={
            <Switch
              aria-label="Allow direct LAN from Hex Connect"
              checked={client.direct_lan}
              onCheckedChange={on => {
                setError('')
                void rpcCall('hexbot.computers.direct_lan', { computer: entry.id, on })
                  .then(() => refresh())
                  .catch(e => setError(errorText(e)))
              }}
            />
          }
          description="Use the fastest verified route on the next connection. Only enable this on trusted networks. Local traffic may be unencrypted."
          title="Allow direct LAN from Hex Connect"
        />
      )}
      {last ? (
        <Row
          description={new Date(last * (last < 10000000000 ? 1000 : 1)).toLocaleString()}
          title="Last seen"
        />
      ) : null}
      {client && !entry.current && entry.id !== 'host' ? (
        <Row
          control={
            <Button className="text-danger" onClick={() => void revoke()} variant="ghost">
              Revoke
            </Button>
          }
          title="Disconnect this device"
        />
      ) : null}
      {error && (
        <p className="p-3 text-danger" role="alert">
          {error}
        </p>
      )}
    </Group>
  )
}

function Activity({ entry }: { entry: DeviceEntry }) {
  const [rows, setRows] = useState<DeviceActivity[] | null>(null)
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')
  const target = useConnection(s => s.target)
  useEffect(
    () =>
      watchActivity(
        entry.id,
        rpcCall,
        next => {
          setError('')
          setRows(next)
        },
        setError
      ),
    [target, entry.id]
  )
  const found = filterActivity(rows ?? [], query)

  return (
    <div className="space-y-3">
      <Input
        aria-label="Search activity"
        onChange={e => setQuery(e.target.value)}
        placeholder="Search activity"
        value={query}
      />
      {error && (
        <p className="text-danger" role="alert">
          {error}
        </p>
      )}
      {rows && (
        <div className={cn(cardClass, dividerClass)}>
          {!found.length && (
            <p className="px-4 py-3 text-muted">{query ? 'No matches' : 'No recent activity'}</p>
          )}
          {found.map(row => (
            <Row
              control={
                row.can_stop ? (
                  <Button
                    onClick={() =>
                      void rpcCall(
                        'hexbot.computers.stop_request',
                        { computer: entry.id, request: row.id },
                        0
                      ).catch(e => setError(String(e)))
                    }
                    size="sm"
                    variant="secondary"
                  >
                    Stop
                  </Button>
                ) : null
              }
              description={activityTime(row) + ' · ' + row.status}
              key={row.id}
              title={row.action + ' · ' + row.bot}
            />
          ))}
        </div>
      )}
      <p className="text-[length:var(--text-meta)] text-muted">
        Recent requests since Hexbot started. Contents stay out of this list.
      </p>
    </div>
  )
}

export function Devices({ controls }: { controls: (entry: DeviceEntry) => ReactNode }) {
  const computers = useComputers(s => s.computers)
  const devices = useComputers(s => s.devices)
  const services = useComputers(s => s.services)
  const refreshPresence = useComputers(s => s.refreshPresence)
  const sharing = useComputers(s => s.sharing)
  const [saving, setSaving] = useState(false)

  const [view, setView] = useState<DeviceView>(() => {
    try {
      return localStorage.getItem(DEVICE_VIEW_KEY) === 'list' ? 'list' : 'map'
    } catch {
      return 'map'
    }
  })

  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState('')
  const [tab, setTab] = useState('Sharing')
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        void refreshPresence()
      }
    }, 8000)

    return () => window.clearInterval(timer)
  }, [refreshPresence])
  const entries = deviceDirectory(computers ?? [], devices ?? [], services)
  const { main: found, other } = directorySections(entries, query)
  const [expanded, setExpanded] = useState(false)
  const active = entries.find(e => e.id === selected)

  const pick = (id: string) => {
    setSelected(id === selected ? '' : id)
    setTab('Sharing')
  }

  return (
    <div className="@container">
      <div
        className={cn(
          'grid items-start gap-4',
          active && '@min-[720px]:grid-cols-[minmax(0,1fr)_336px]'
        )}
      >
        <div
          className={cn(
            '@container min-w-0 overflow-hidden rounded-2xl border border-foreground/10 bg-background/40',
            active && 'hidden @min-[720px]:block'
          )}
        >
          <div className="flex items-center justify-between gap-2 border-b border-foreground/10 p-3">
            <label className="relative min-w-0">
              <Search className="absolute top-1/2 left-3 -translate-y-1/2 text-muted" size={14} />
              <Input
                aria-label="Find a device"
                className="h-8 pl-9"
                onChange={e => setQuery(e.target.value)}
                placeholder="Find a device"
                value={query}
              />
            </label>
            <div className="flex rounded-[10px] bg-foreground/[0.06] p-0.5">
              {(['map', 'list'] as const).map(mode => (
                <button
                  aria-pressed={mode === view}
                  className={cn(
                    'hex-focus flex h-7 items-center gap-1.5 rounded-[8px] px-2 text-[length:var(--text-secondary)]',
                    view === mode ? 'bg-background shadow-sm' : 'text-muted'
                  )}
                  key={mode}
                  onClick={() => {
                    setView(mode)

                    try {
                      localStorage.setItem(DEVICE_VIEW_KEY, mode)
                    } catch {
                      /* Private browsing. */
                    }
                  }}
                  type="button"
                >
                  {mode === 'map' ? <Network size={14} /> : <List size={14} />}
                  {mode === 'map' ? 'Map' : 'List'}
                </button>
              ))}
            </div>
          </div>
          <Directory entries={found} pick={pick} selected={active?.id} view={view} />
          {other.length > 0 && (
            <div className="border-t border-foreground/10">
              <button
                aria-expanded={expanded}
                className="hex-focus flex w-full items-center gap-2 px-4 py-3 text-left text-muted hover:bg-foreground/[0.06]"
                onClick={() => setExpanded(!expanded)}
                type="button"
              >
                <ChevronRight className={expanded ? 'rotate-90' : ''} size={15} />
                Other sign-ins ({other.length})
              </button>
              {expanded &&
                other.map(entry => (
                  <button
                    className="hex-focus flex w-full items-center gap-2 px-4 py-2 text-left hover:bg-foreground/[0.06]"
                    key={entry.id}
                    onClick={() => {
                      setSelected(entry.id)
                      setTab('Connection')
                    }}
                    type="button"
                  >
                    <DeviceIcon entry={entry} />
                    <span className="min-w-0 flex-1 truncate">
                      {entry.name}
                      <span className="block text-[length:var(--text-meta)] text-muted">
                        {signInCaption(entry)}
                      </span>
                    </span>
                    <ChevronRight className="text-muted" size={14} />
                  </button>
                ))}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-4 border-t border-foreground/10 px-4 py-3 text-[length:var(--text-meta)] text-muted">
            <span className="mr-auto">
              {found.length} {found.length === 1 ? 'device' : 'devices'}
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-0.5 w-4 bg-success" />
              Online
            </span>
            <span className="flex items-center gap-1.5">
              <span className="w-4 border-t border-dashed border-muted" />
              Offline
            </span>
          </div>
        </div>
        {active && (
          <section
            aria-label={active.name + ' details'}
            className="min-w-0 space-y-4 @min-[720px]:max-h-[520px] @min-[720px]:overflow-y-auto"
            key={active.id}
          >
            <div className="flex items-center gap-3 px-1">
              <DeviceIcon entry={active} />
              <div className="min-w-0 flex-1">
                <h3 className="truncate font-semibold">{active.name}</h3>
                <p className="truncate text-[length:var(--text-meta)] text-muted">
                  {deviceCaption(active)}
                </p>
              </div>
              <Button
                aria-label="Close device details"
                onClick={() => pick('')}
                size="icon"
                variant="ghost"
              >
                <X size={15} />
              </Button>
            </div>
            {active.id !== 'vm' && (
              <div className="flex items-center justify-between gap-0.5">
                {(active.access
                  ? ['Sharing', 'Bot access', 'Connection', 'Activity']
                  : ['Sharing', 'Connection']
                ).map(label => (
                  <Button
                    aria-pressed={tab === label}
                    className="px-2"
                    key={label}
                    onClick={() => setTab(label)}
                    size="sm"
                    variant={tab === label ? 'secondary' : 'ghost'}
                  >
                    {label}
                  </Button>
                ))}
              </div>
            )}
            {tab === 'Activity' ? (
              <Activity entry={active} />
            ) : tab === 'Bot access' ? (
              <BotAccess entry={active} />
            ) : tab === 'Connection' ? (
              <ConnectionDetails entry={active} />
            ) : (
              <>
                {active.access && (
                  <div className={cardClass}>
                    <Row
                      control={
                        <Switch
                          aria-label={'Allow bots to use ' + active.name}
                          checked={!active.access.paused}
                          disabled={saving}
                          onCheckedChange={next => {
                            setSaving(true)
                            void sharing(active.id, next).finally(() => setSaving(false))
                          }}
                        />
                      }
                      description={
                        active.access.paused
                          ? 'Sharing is paused. Turn it on to restore saved permissions.'
                          : undefined
                      }
                      title="Allow bots to use this device"
                    />
                  </div>
                )}
                {!!active.access?.full.length && (
                  <p className="px-1 text-[length:var(--text-secondary)] text-muted">
                    Everything shared here also goes to bots with Full Access, including{' '}
                    {active.access.full.join(', ')}.
                  </p>
                )}
                {active.services.length > 0 && (
                  <div className={cn(cardClass, dividerClass)}>
                    {active.services.map(source => (
                      <ServiceAccess
                        compact={active.services.length > 1}
                        device={active.name}
                        key={source.service}
                        source={source}
                      />
                    ))}
                  </div>
                )}
                {controls(active)}
              </>
            )}
          </section>
        )}
      </div>
    </div>
  )
}

export function SharedFolders({ bot, computer }: { bot?: string; computer?: string }) {
  const { computers, refresh } = useComputers()
  const connects = useConnection(s => s.connects)
  const target = useConnection(s => s.target)
  const [error, setError] = useState('')
  useEffect(() => {
    if (bot) {
      void refresh()
    }
  }, [bot, refresh, connects])

  return (
    <>
      {computers?.map(host => {
        if ((computer && host.id !== computer) || !host?.folders) {
          return null
        }

        const entries = Object.entries(host.folders).flatMap(([id, folder]) => {
          const inherited =
            bot && accessMode(host.access, bot) === 'full' && !folder.bots.includes(bot)

          const names = bot ? (inherited || folder.bots.includes(bot) ? [bot] : []) : folder.bots

          return names.map(name => ({ id, path: folder.path, name, inherited }))
        })

        if (!entries.length) {
          return null
        }

        const revoke = async (id: string, name: string) => {
          if (useConnection.getState().target !== target) {
            return
          }

          try {
            setError('')
            await rpcCall(
              'hexbot.computers.folder',
              { computer: host.id, action: 'revoke', folder: id, bot: name },
              0
            )
            await refresh()
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e))
          }
        }

        return (
          <Group
            description="Changes affect the originals. Bots with Full Access can use all shared files and folders until you switch them to Custom or No access."
            key={host.id}
            title={'Shared files and folders on ' + host.name}
          >
            {entries.map(({ id, path, name, inherited }) => (
              <Row
                control={
                  inherited ? null : (
                    <Button onClick={() => void revoke(id, name)} size="sm" variant="secondary">
                      Revoke
                    </Button>
                  )
                }
                description={inherited ? 'Included in Full Access' : name + ' · Read and write'}
                key={id + name}
                title={<span className="break-all">{path}</span>}
              />
            ))}
            {error && (
              <p className="p-3 text-danger" role="alert">
                {error}
              </p>
            )}
          </Group>
        )
      })}
    </>
  )
}

export function PairButton({ onClick }: { onClick: () => void }) {
  return (
    <Button icon={<Plus size={14} />} onClick={onClick} size="sm" variant="secondary">
      Pair a device
    </Button>
  )
}
