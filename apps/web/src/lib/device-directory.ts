import type { AccessMode, Computer, Device, DeviceAccess, DeviceService } from './types'

export type DeviceView = 'map' | 'list'
export const DEVICE_VIEW_KEY = 'hexbot.devices.view'

export interface DeviceEntry {
  access?: DeviceAccess
  client?: Device
  computer?: Computer
  current: boolean
  id: string
  name: string
  online: boolean
  os: string
  services: DeviceService[]
}

const platforms: Record<string, string> = {
  android: 'Android',
  browser: 'Browser',
  darwin: 'macOS',
  desktop: 'Desktop',
  ios: 'iOS',
  ipados: 'iPadOS',
  linux: 'Linux',
  macos: 'macOS',
  web: 'Browser',
  windows: 'Windows',
  win32: 'Windows'
}

/** One row per credential. Only the daemon's local client folds into the host.
 * Never match by display name, address, OS or the current route. */
export function deviceDirectory(
  computers: Computer[],
  devices: Device[],
  services: DeviceService[]
): DeviceEntry[] {
  const byId = new Map(computers.map(c => [c.id, c]))
  const entries: DeviceEntry[] = []

  const add = (id: string, client?: Device) => {
    const computer = byId.get(id)
    const name = computer?.name || client?.name || 'Unnamed device'
    const reported = name.match(/^Hexbot on (.+)$/)?.[1]
    const browser = /^(Chrome|Edge|Firefox|Opera|Safari|Browser|Hexbot web) on /.test(name)

    // A desktop app paired by code also reports "browser". Only cookie
    // sessions get the browser treatment when the daemon can tell us.
    const generic = client?.platform === 'connect' || client?.platform === 'browser'

    const web =
      client?.installation_id === null || (client?.installation_id === undefined && browser)

    const platform = reported || (generic ? (web ? 'Browser' : 'Desktop') : client?.platform)

    const os = computer?.os || client?.os || platform || ''
    const offered = services.filter(s => s.computer === id)
    const screen = computer?.desktop

    if (
      computer?.access &&
      screen &&
      (screen.bots.length || screen.assigned?.length || (screen.available && screen.on !== false))
    ) {
      offered.unshift({
        access: computer.access,
        available: !computer.access.paused && screen.available && screen.on !== false,
        bots: [...new Set([...screen.bots, ...(screen.assigned ?? [])])],
        computer_use: screen.computer_use,
        computer: id,
        service: 'computer_use',
        name: 'Computer Use',
        all_devices: []
      })
    }

    entries.push({
      access: computer?.access ?? client?.access,
      client,
      computer,
      current: Boolean(client?.current),
      id,
      name:
        reported && platforms[reported.toLowerCase()]
          ? 'Hexbot on ' + platforms[reported.toLowerCase()]
          : name,
      online:
        id === 'host' ||
        Boolean(client?.current || client?.connections?.length || computer?.online),
      os: platforms[os.toLowerCase()] ?? os,
      services: offered
    })
  }

  if (byId.has('host')) {
    add(
      'host',
      devices.find(d => d.platform === 'local' && d.current) ??
        devices.find(d => d.platform === 'local')
    )
  }

  if (byId.has('vm')) {
    add('vm')
  }

  for (const device of [...devices].sort((a, b) => Number(b.current) - Number(a.current))) {
    if (device.platform !== 'local') {
      add('device:' + device.id, device)
    }
  }

  return entries
}

/** Display only. Keep every ID independently searchable and revocable.
 * Always show live devices and those with sharing or access configured. */
export function directorySections(entries: DeviceEntry[], query: string) {
  if (query.trim()) {
    return { main: findDevices(entries, query), other: [] }
  }

  const main: DeviceEntry[] = []
  const other: DeviceEntry[] = []
  const recent = new Map<string, DeviceEntry>()
  const seen = (e: DeviceEntry) => e.client?.last_seen_at ?? e.client?.created_at ?? 0

  for (const entry of entries) {
    if (!entry.client || entry.id === 'host') {
      continue
    }

    for (const key of [entry.client.installation_id, 'name:' + entry.name]) {
      if (!key) {
        continue
      }

      const previous = recent.get(key)

      if (!previous || entry.online || (!previous.online && seen(entry) > seen(previous))) {
        recent.set(key, entry)
      }
    }
  }

  for (const entry of entries) {
    const access = entry.access

    const keep =
      entry.online ||
      !entry.client ||
      entry.computer ||
      entry.services.length ||
      access?.paused ||
      access?.blocked.length ||
      access?.full.length ||
      access?.transfers?.length ||
      entry.client.direct_lan

    const installation = entry.client?.installation_id

    const older =
      (installation && recent.get(installation) !== entry) ||
      (entry.name.startsWith('Hexbot on ') && recent.get('name:' + entry.name) !== entry)

    if (!keep && (older || deviceIcon(entry) === 'browser')) {
      other.push(entry)
    } else {
      main.push(entry)
    }
  }

  return { main, other: other.sort((a, b) => seen(b) - seen(a)) }
}

export function signInCaption(entry: DeviceEntry) {
  const last = entry.client?.last_seen_at

  return last
    ? 'Last seen ' + new Date(last * (last < 1e10 ? 1000 : 1)).toLocaleString()
    : 'Offline'
}

export function serviceDevices(entries: DeviceEntry[], service: string) {
  const names = entries.flatMap(entry => {
    const source = entry.services.find(s => s.service === service)

    if (!source) {
      return []
    }

    const status = !source.available ? ' (paused)' : source.preferred ? ' (preferred)' : ''

    return [entry.name + status]
  })

  return names.join(', ')
}

export function deviceIcon(entry: DeviceEntry) {
  if (entry.id === 'host') {
    return 'host'
  }

  if (entry.id === 'vm') {
    return 'vm'
  }

  if (/browser|web/i.test(entry.os)) {
    return 'browser'
  }

  if (/ipad|tablet/i.test(entry.os + ' ' + entry.name)) {
    return 'tablet'
  }

  if (/ios|iphone|android|phone/i.test(entry.os)) {
    return 'phone'
  }

  return 'computer'
}

export function sharedServices(entry: DeviceEntry) {
  if (entry.access?.paused) {
    return ['Sharing paused']
  }

  const names = entry.services.filter(s => s.available).map(s => s.name)
  const c = entry.computer

  if (Object.keys(c?.offered_folders ?? {}).length || Object.keys(c?.folders ?? {}).length) {
    names.push('Folders')
  }

  if (c?.terminal.available && c.on) {
    names.unshift('Terminal')
  }

  if (c?.desktop.available && c.on && c.desktop.on !== false && !names.includes('Computer Use')) {
    names.push('Computer Use')
  }

  return names
}

export function deviceStatus(entry: DeviceEntry) {
  if (entry.id === 'vm') {
    return !entry.computer?.on ? 'Off' : entry.computer.available ? 'Available' : 'Needs setup'
  }

  return entry.online ? 'Online' : 'Offline'
}

export function connectionLabel(connection: NonNullable<Device['connections']>[number]) {
  return connection.latency_ms == null
    ? connection.route
    : connection.route + ' · ' + connection.latency_ms + ' ms'
}

export function routeDetail(route: NonNullable<Device['connections']>[number]) {
  const state = {
    active: 'Connected',
    standby: 'Standby',
    unavailable: 'Unreachable',
    disabled: 'Direct LAN off'
  }[route.state ?? 'active']

  return route.address ? state + ' · ' + route.address : state
}

export function deviceHint(entry: DeviceEntry) {
  return 'Use ' + JSON.stringify(entry.name) + ' (' + entry.id + ') for this message. '
}

export const devicePickerNote =
  'Choose an online device for this message. Permissions stay the same.'

export function deviceCaption(entry: DeviceEntry, devices?: DeviceEntry[]) {
  const role = entry.id === 'host' ? 'Runs Hexbot' : entry.id === 'vm' ? 'Linux desktop' : entry.os

  const duplicate = devices?.some(other => other.id !== entry.id && other.name === entry.name)

  return [
    entry.client?.hostname !== entry.name && entry.client?.hostname,
    role,
    entry.current ? 'This device' : deviceStatus(entry),
    duplicate && entry.id.slice(-6)
  ]
    .filter(Boolean)
    .join(' · ')
}

export function findDevices(entries: DeviceEntry[], search: string) {
  const query = search.trim().toLowerCase()

  return query
    ? entries.filter(entry =>
        [entry.name, entry.os, deviceCaption(entry, entries), ...sharedServices(entry)]
          .join(' ')
          .toLowerCase()
          .includes(query)
      )
    : entries
}

/** A paired client can come and go without changing any shared services. */
export function watchDevicePresence(refresh: () => Promise<void>) {
  const timer = setInterval(() => {
    if (typeof document === 'undefined' || !document.hidden) {
      void refresh()
    }
  }, 8000)

  return () => clearInterval(timer)
}

export const scopeWarning =
  'This bot can currently use every device sharing this service. It will keep access on the other devices that share it, including those currently offline. New devices will need a separate grant.'

export const accessModes = [
  { key: 'blocked', label: 'No access' },
  { key: 'custom', label: 'Custom' },
  { key: 'full', label: 'Full Access' }
] as const

export function accessMode(access: DeviceAccess | undefined, bot: string): AccessMode {
  if (access?.blocked.includes(bot)) {
    return 'blocked'
  }

  return access?.full.includes(bot) ? 'full' : 'custom'
}

export function accessSummary(entry: DeviceEntry, bot: string) {
  if (entry.access?.paused) {
    return 'Sharing paused'
  }

  const mode = accessMode(entry.access, bot)

  if (mode === 'blocked') {
    return 'No access'
  }

  if (mode === 'full') {
    return 'Full Access'
  }

  const names = entry.services
    .filter(s => s.bots.includes(bot))
    .map(s => s.name + (s.available ? '' : ' (paused)'))

  for (const folder of Object.values(entry.computer?.folders ?? {})) {
    if (folder.bots.includes(bot)) {
      names.push(folder.path.split('/').pop() || folder.path)
    }
  }

  if (entry.computer?.terminal.bots.includes(bot)) {
    names.unshift('Terminal')
  }

  if (
    entry.computer?.desktop.bots.includes(bot) &&
    !entry.services.some(s => s.service === 'computer_use')
  ) {
    names.push('Computer Use')
  }

  return names.join(', ') || 'Nothing shared'
}

export function fullWarning(device: string, bot: string) {
  return (
    bot +
    ' will be able to use everything ' +
    device +
    ' shares now and in the future, including services you share with other bots. Turning off sharing on the device still stops access.'
  )
}

export function modeNote(mode: AccessMode) {
  if (mode === 'full') {
    return 'Included in Full Access'
  }

  if (mode === 'blocked') {
    return 'No access to this device'
  }

  return undefined
}

export function offeredFolders(computers: Computer[]): FolderPage[] {
  return computers.flatMap(computer =>
    Object.entries(computer.offered_folders ?? {}).map(([root, path]) => ({
      computer: computer.id,
      name: computer.name,
      root,
      path,
      parent: null,
      entries: [],
      full: computer.access?.full ?? [],
      shareable: true,
      identity: []
    }))
  )
}

export interface FolderPage {
  computer?: string
  root?: string
  name: string
  path: string
  parent: string | null
  entries: string[]
  full: string[]
  shareable: boolean
  identity: string[]
}

export function findFolders(page: FolderPage, search: string) {
  const query = search.trim().toLowerCase()

  return page.entries.filter(name => name.toLowerCase().includes(query))
}

export function folderNotice(page: FolderPage, bot: string, displayName: string) {
  const inherited = page.full.filter(name => name !== bot)

  return (
    displayName +
    ' can read and change the original files, including new files and subfolders. Access lasts until revoked in Devices.' +
    (inherited.length
      ? ' Also included through Full Access on ' + page.name + ' — ' + inherited.join(', ') + '.'
      : '')
  )
}

export function folderHint(page: FolderPage) {
  return (
    'Shared folder on ' +
    page.name +
    ' ' +
    JSON.stringify(page.path) +
    (page.computer ? ' (' + page.computer + ')' : '') +
    ' '
  )
}

export function folderPath(page: FolderPage, name: string) {
  return (page.path === '/' ? '' : page.path) + '/' + name.slice(0, -1)
}

export function folderGrant(page: FolderPage, bot: string) {
  return {
    computer: page.computer ?? 'host',
    ...(page.root ? { root: page.root } : {}),
    action: 'share',
    path: page.path,
    identity: page.identity,
    full: page.full,
    bot
  }
}

export interface DeviceActivity {
  id: string
  at: number
  action: string
  bot: string
  status: string
  can_stop: boolean
}
type Request = <T>(method: string, params: Record<string, unknown>) => Promise<T>

export function watchActivity(
  computer: string,
  request: Request,
  update: (rows: DeviceActivity[]) => void,
  fail: (error: string) => void
) {
  let active = true
  let timer: ReturnType<typeof setTimeout> | undefined

  const load = async () => {
    try {
      const response = await request<{ activity: DeviceActivity[] }>('hexbot.computers.activity', {
        computer
      })

      if (active) {
        update(response.activity)
      }
    } catch (e) {
      if (active) {
        fail(String(e))
      }
    }

    if (active) {
      timer = setTimeout(() => void load(), 2500)
    }
  }

  void load()

  return () => {
    active = false
    clearTimeout(timer)
  }
}

export function activityTime(row: DeviceActivity) {
  return new Date(row.at * 1000).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
}

export function filterActivity(rows: DeviceActivity[], query: string) {
  return rows.filter(row =>
    [row.bot, row.action, row.status, activityTime(row)]
      .join(' ')
      .toLowerCase()
      .includes(query.trim().toLowerCase())
  )
}
