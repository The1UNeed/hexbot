import type { PairingReply } from '@hermes/shared'
import { contextBridge, ipcRenderer } from 'electron'

const panel = process.argv.includes('--hexbot-screen-panel')
const badge = process.argv.includes('--hexbot-floating-bot')
const metadata = panel || badge ? null : ipcRenderer.sendSync('hexbot:metadata') as {
  e2eTarget?: string
  hostname: string
  platform: NodeJS.Platform
  version: string
  isPackaged: boolean
  edition: 'full' | 'client'
  appId: string
}
const listen = <T>(channel: string, callback: (value: T) => void): (() => void) => {
  if (typeof callback !== 'function') throw new TypeError('Listener must be a function')
  const listener = (_event: Electron.IpcRendererEvent, value: T): void => callback(value)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}
const updateStatuses = new Set([
  'disabled',
  'idle',
  'checking',
  'available',
  'downloading',
  'downloaded',
  'installing',
  'up-to-date',
  'error'
])
// The updater state (src/main/update-state.ts); the renderer only ever sees
// a well-formed one.
function validUpdateState(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const item = value as Record<string, unknown>
  return (
    typeof item.status === 'string' &&
    updateStatuses.has(item.status) &&
    (item.channel === 'stable' || item.channel === 'nightly') &&
    typeof item.currentVersion === 'string'
  )
}
const hexbot = Object.freeze({
  ...metadata,
  floatingBot: Object.freeze({
    display: (data: unknown) => ipcRenderer.invoke('hexbot:floating:display', data),
    onOpen: (callback: () => void) => listen('hexbot:floating:open', callback),
    capture: () => ipcRenderer.invoke('hexbot:floating:capture'),
    showChat: () => ipcRenderer.invoke('hexbot:screen:show'),
    chat: (action: string) => ipcRenderer.invoke('hexbot:floating:chat', action),
    onExpanded: (callback: () => void) => listen('hexbot:floating:expanded', callback)
  }),
  pickScreen: () => ipcRenderer.invoke('hexbot:screen:pick'),
  ...(metadata?.platform === 'darwin' && {
    screen: Object.freeze({
      state: (host: boolean) => ipcRenderer.invoke('hexbot:screen:state', host),
      onPermissionsChanged: (callback: () => void) => listen('hexbot:screen:permissions-changed', callback),
      captureWindow: (target: 'active' | 'recent') =>
        ipcRenderer.invoke('hexbot:screen:window', target),
      showChat: () => ipcRenderer.invoke('hexbot:screen:show'),
      register: (value: string) => ipcRenderer.invoke('hexbot:screen:register', value),
      permissions: (target: string) => ipcRenderer.invoke('hexbot:screen:permissions', target),
      onShortcut: (callback: () => void) => listen('hexbot:screen:shortcut', callback)
    })
  }),
  // This computer as one of the user's computers (src/main/computer.ts).
  computer: Object.freeze({
    folders: (token: string) => ipcRenderer.invoke('hexbot:computer:folders', token),
    pickFolder: (token: string) => ipcRenderer.invoke('hexbot:computer:pick-folder', token),
    removeFolder: (token: string, id: string) =>
      ipcRenderer.invoke('hexbot:computer:remove-folder', token, id),
    cursor: (face: unknown) => ipcRenderer.invoke('hexbot:computer:cursor', face),
    state: () => ipcRenderer.invoke('hexbot:computer:state'),
    allow: (change: { desktop?: boolean; mac_apps?: string[]; terminal?: boolean }) =>
      ipcRenderer.invoke('hexbot:computer:allow', change),
    setupDesktop: () => ipcRenderer.invoke('hexbot:computer:setup-desktop'),
    run: (request: unknown) => ipcRenderer.invoke('hexbot:computer:run', request),
    release: () => ipcRenderer.invoke('hexbot:computer:release'),
    cancel: (requestId: string) => ipcRenderer.invoke('hexbot:computer:cancel', requestId),
    onState: (callback: (value: unknown) => void) => listen('hexbot:computer:state', callback)
  }),
  daemon: Object.freeze({
    status: () => ipcRenderer.invoke('hexbot:daemon:status'),
    onStatus: (callback: (value: unknown) => void) => listen('hexbot:daemon:status', callback),
    start: () => ipcRenderer.invoke('hexbot:daemon:start'),
    stop: () => ipcRenderer.invoke('hexbot:daemon:stop'),
    onProgress: (callback: (value: unknown) => void) => listen('hexbot:daemon:progress', callback),
    localToken: () => ipcRenderer.invoke('hexbot:daemon:local-token')
  }),
  // The main process returns camelCase; the renderer reads the daemon's wire
  // shape (daemon_name, device_id, device_token), so normalise here.
  pair: async (host: string, port: number, code: string, deviceName: string, proof?: string) => {
    const result = (await ipcRenderer.invoke('hexbot:pair', {
      host, port, code, deviceName, proof
    })) as PairingReply<{ deviceToken: string; daemonName: string }>
    if (!result.ok) return result
    return {
      ok: true as const,
      value: { daemon_name: result.value.daemonName, device_id: '', device_token: result.value.deviceToken }
    }
  },
  pairWithGrant: async (input: {
    host: string
    grant: string
    deviceName: string
    tls?: boolean
    proof?: string
  }) => {
    const result = (await ipcRenderer.invoke('hexbot:pair-with-grant', {
      tls: true,
      ...input
    })) as PairingReply<string>
    if (!result.ok) return result
    return {
      ok: true as const,
      value: { daemon_name: input.host, device_id: '', device_token: result.value }
    }
  },
  httpFetch: (
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string }
  ) => ipcRenderer.invoke('hexbot:http-fetch', url, init ?? {}),
  notify: (options: unknown) => ipcRenderer.invoke('hexbot:notify', options),
  // The number on the app's icon (src/main/badge.ts).
  setBadge: (count: number, overlay?: string) => ipcRenderer.invoke('hexbot:badge', count, overlay),
  openNotificationSettings: () => ipcRenderer.invoke('hexbot:notifications:settings'),
  openApp: (url: string) => ipcRenderer.invoke('hexbot:open-app', url),
  openExternal: (url: string) => ipcRenderer.invoke('hexbot:open-external', url),
  pickFiles: () => ipcRenderer.invoke('hexbot:pick-files'),
  // Google's return to 127.0.0.1 on this computer (src/main/oauth-return.ts).
  oauthReturn: Object.freeze({
    open: () => ipcRenderer.invoke('hexbot:oauth-return:open'),
    wait: (port: number) => ipcRenderer.invoke('hexbot:oauth-return:wait', port),
    close: (port: number) => ipcRenderer.invoke('hexbot:oauth-return:close', port)
  }),
  updater: Object.freeze({
    state: () => ipcRenderer.invoke('hexbot:updater:state'),
    channel: () => ipcRenderer.invoke('hexbot:updater:channel'),
    check: () => ipcRenderer.invoke('hexbot:updater:check'),
    download: () => ipcRenderer.invoke('hexbot:updater:download'),
    install: () => ipcRenderer.invoke('hexbot:updater:install'),
    onStatus: (callback: (value: unknown) => void) =>
      listen<unknown>('hexbot:updater:status', value => {
        if (validUpdateState(value)) callback(value)
      }),
    setChannel: (channel: 'stable' | 'nightly') =>
      ipcRenderer.invoke('hexbot:updater:set-channel', channel),
    // Update everything (src/main/updater.ts, prepareRemote).
    remote: () => ipcRenderer.invoke('hexbot:updater:remote'),
    prepare: (requestId: string, track: 'stable' | 'nightly' | null, daemon: string | null) =>
      ipcRenderer.invoke('hexbot:updater:prepare', requestId, track, daemon),
    commit: (requestId: string, countdown: boolean) =>
      ipcRenderer.invoke('hexbot:updater:commit', requestId, countdown),
    cancel: (requestId: string, later: boolean) =>
      ipcRenderer.invoke('hexbot:updater:cancel', requestId, later),
    onRemote: (callback: (value: unknown) => void) => listen('hexbot:updater:remote', callback)
  }),
  setCrashReports: (enabled: boolean) => ipcRenderer.invoke('hexbot:crash-reports:set', enabled),
  setUsageData: (enabled: boolean) => ipcRenderer.invoke('hexbot:usage-data:set', enabled),
  privacy: () => ipcRenderer.invoke('hexbot:privacy:get'),
  service: Object.freeze({
    install: () => ipcRenderer.invoke('hexbot:service:install'),
    uninstall: () => ipcRenderer.invoke('hexbot:service:uninstall'),
    status: () => ipcRenderer.invoke('hexbot:service:status')
  }),
  onNavigate: (callback: (value: string) => void) => listen('hexbot:navigate', callback),
  onWake: (callback: () => void) => listen('hexbot:woke', callback),
  onWindowShown: (callback: (shown: boolean) => void) =>
    listen<unknown>('hexbot:window-shown', value => {
      if (typeof value === 'boolean') callback(value)
    })
})
if (badge) {
  contextBridge.exposeInMainWorld('hexbotBadge', {
    mount: (callback: (data: unknown) => void) => {
      const off = listen('hexbot:floating:face', callback)
      ipcRenderer.send('hexbot:floating:action', 'ready')
      return off
    },
    action: (kind: string, width?: number) => ipcRenderer.send('hexbot:floating:action', kind, width)
  })
} else if (panel) {
  contextBridge.exposeInMainWorld('hexbotPanel', {
    mount: (callback: (data: unknown) => void) => {
      const off = listen('hexbot:panel:data', callback)
      ipcRenderer.send('hexbot:panel', 'ready')
      return off
    },
    action: (kind: string, value: unknown) => ipcRenderer.send('hexbot:panel', kind, value)
  })
} else contextBridge.exposeInMainWorld('hexbot', hexbot)
