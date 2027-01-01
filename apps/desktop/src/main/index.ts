import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BrowserWindow,
  Menu,
  Notification,
  app,
  dialog,
  ipcMain,
  nativeTheme,
  powerMonitor,
  session,
  shell,
  type Rectangle,
  type Tray
} from 'electron'
import {
  applicationMenuTemplate,
  nextZoomLevel,
  savedZoomLevel,
  type ZoomDirection
} from './application-menu'
import {
  APP_ORIGIN,
  frameAncestors,
  frameNavigationAllowed,
  installAppProtocol,
  registerAppScheme
} from './app-protocol'
import { bootstrap, type BootstrapProgress } from './backend/bootstrap'
import { DaemonManager } from './backend/manager'
import { hexbotHome } from './backend/paths'
import { resolveWebDevUrl } from './dev-url'
import { appId, edition, hasRuntime, requireRuntime } from './edition'
import { parseDeepLink } from './deep-link'
import { askToNotify, notificationSettingsUrl, notify, reportShown, sendShown } from './notify'
import { setBadge, showOverlay, validBadge } from './badge'
import { OAuthReturns } from './oauth-return'
import { pair, pairingReply, pairWithGrant, type GrantPairOptions, type PairOptions } from './pair'
import { installService, serviceStatus, uninstallService } from './service'
import { installScreenTools } from './screen'
import { installFloatingBot } from './floating-bot'
import { computerUseBinary, computerUseBundle } from './mac-computer-use'
import { showComputerCursor, hideComputerCursor, suspendComputerCursor } from './computer-cursor'
import { ThisComputer, computerName, type ComputerShare } from './computer'
import { createTray, setComputerActivity } from './tray'
import { crashReportsAvailable, setCrashReports, startCrashReports } from './crash-reports'
import { readDesktopState, updateDesktopState } from './desktop-state'
import { readUsageData, setUsageData, startUsageData, usageAvailable } from './usage-data'
import { errorMessage, log } from './log'
import { WindowLifecycle } from './window-lifecycle'
import { handleDaemonUpdateRequest } from './remote-update'
import { guardMicrophone, guardWindow, isTrustedSender } from './window-security'
import {
  cancelRemote,
  checkForUpdates,
  commitRemote,
  downloadUpdate,
  getRemoteRequest,
  getUpdateState,
  installUpdate,
  prepareRemote,
  readNotApplied,
  readUpdateChannelSetting,
  REMOTE_COUNTDOWN_MS,
  setUpdateChannel,
  updaterEvents,
  type UpdateState
} from './updater'

const currentDirectory = dirname(fileURLToPath(import.meta.url))

/** The daemon manager's state, with the install id of the daemon it runs. */
function daemonStatus(): ReturnType<DaemonManager['status']> & { installId: string | null } {
  const status = daemon.status()
  let installId: string | null = null
  if (status.state === 'running')
    try {
      installId = readFileSync(join(hexbotHome(), 'install_id'), 'utf8').trim() || null
    } catch {
      installId = null
    }
  return { ...status, installId }
}
const rendererDirectory = join(currentDirectory, '../renderer')
const webDevUrl = app.isPackaged ? undefined : resolveWebDevUrl()
if (!app.isPackaged) app.setName(hasRuntime ? 'Hexbot (dev)' : 'Hexbot Client (dev)')
const devIcon = !app.isPackaged ? join(currentDirectory, '../../resources/icon-dev.png') : undefined
// Keep Chromium's profile (localStorage, caches) inside the Hexbot home so an
// install is self-contained and tests with a temporary home start clean.
app.setPath('userData', join(hexbotHome(), 'desktop-data'))
await startCrashReports()
startUsageData()
registerAppScheme()
let mainWindow: BrowserWindow | null = null
let floatingBot: ReturnType<typeof installFloatingBot> | undefined
let pendingLink = app.isPackaged ? process.argv.find(arg => parseDeepLink(arg) !== null) : undefined
let daemon: DaemonManager
const lifecycle = new WindowLifecycle()
let tray: Tray | undefined
let creatingWindow: Promise<BrowserWindow> | undefined
// This computer as one of the user's computers: off until the user allows it
// here, with a native question this process asks itself (computer.ts).
const thisComputer = new ThisComputer(join(app.getPath('userData'), 'computer.json'), {
  computerUseProgram: process.platform === 'darwin' ? join(computerUseBundle(), computerUseBinary) : undefined,
  async confirm(what, apps = []) {
    const named = apps.length > 1 ? `${apps.slice(0, -1).join(', ')} and ${apps[apps.length - 1]}` : (apps[0] ?? 'these apps')
    const options = {
      buttons: ['Allow', 'Cancel'],
      cancelId: 1,
      defaultId: 1,
      detail:
        what === 'terminal'
          ? 'Bots you choose can run commands here as you, outside any sandbox. Mac apps are shared separately. In Auto, each command is checked first; in Manual, each one asks; in Bypass, they run without asking. Turn it off here or from the Hexbot icon at any time.'
          : what === 'mac'
            ? `Bots you give ${named} in Settings, Plugins can use ${apps.length > 1 ? 'them' : 'it'} on this Mac while Hexbot is open. Mail and Messages only read and draft: nothing is sent until you press Send. macOS asks once for each app the first time. Turn it off here at any time.`
            : 'Bots with Computer Use can see this screen, click and type. In Auto and Manual they ask before each app the first time in each conversation (Always allow keeps it); in Bypass they skip that. They never type into terminals, editors or Hexbot. Turn it off here or from the Hexbot icon at any time.',
      message:
        what === 'terminal'
          ? 'Share this computer’s terminal?'
          : what === 'mac'
            ? `Share ${named} with bots?`
            : "Let Computer Use reach this computer's screen?",
      type: 'warning' as const
    }
    const answer = mainWindow && !mainWindow.isDestroyed() ? await dialog.showMessageBox(mainWindow, options) : await dialog.showMessageBox(options)
    return answer.response === 0
  },
  changed(share: ComputerShare) {
    for (const window of BrowserWindow.getAllWindows())
      window.webContents.send('hexbot:computer:state', share)
    setComputerActivity({
      allowed: share.terminal || share.desktop || share.macApps.length > 0 || !!share.sharingFolders
    })
  },
  suspendCursor() {
    const cursor = suspendComputerCursor()
    const badge = floatingBot?.suspend()
    return () => {
      cursor?.()
      badge?.()
    }
  },
  cursor(face) {
    if (face) void showComputerCursor(face).catch(() => {})
    else hideComputerCursor()
  },
  acting(active: boolean) {
    setComputerActivity({ active })
  }
})
// Google sign-ins come back to the app; the app comes forward to show them finish.
const oauthReturns = new OAuthReturns(() => void showWindow())

function validString(value: unknown, name: string, max = 1_000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new TypeError(`Invalid ${name}`)
  return value.trim()
}
function validPort(value: unknown): number {
  if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > 65_535)
    throw new TypeError('Invalid port')
  return Number(value)
}
function validatePair(value: unknown): PairOptions {
  if (!value || typeof value !== 'object') throw new TypeError('Invalid pair options')
  const item = value as Record<string, unknown>
  const host = validString(item.host, 'host', 253)
  if (!/^(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)$/i.test(host)) throw new TypeError('Invalid host')
  if (!Number.isInteger(item.port) || Number(item.port) < 1 || Number(item.port) > 65_535)
    throw new TypeError('Invalid port')
  return {
    host,
    port: Number(item.port),
    code: validString(item.code, 'code', 64),
    proof: item.proof === undefined ? undefined : validString(item.proof, 'device proof', 8192),
    deviceName: validString(item.deviceName, 'device name', 128)
  }
}
function validateGrantPair(value: unknown): GrantPairOptions {
  if (!value || typeof value !== 'object') throw new TypeError('Invalid grant pair options')
  const item = value as Record<string, unknown>
  const host = validString(item.host, 'host', 253)
  if (!/^(?:\[[0-9a-f:]+\](?::\d+)?|[a-z0-9.-]+(?::\d+)?)$/i.test(host))
    throw new TypeError('Invalid host')
  if (item.tls !== undefined && typeof item.tls !== 'boolean') throw new TypeError('Invalid TLS')
  return {
    host,
    grant: validString(item.grant, 'grant', 4_096),
    proof: item.proof === undefined ? undefined : validString(item.proof, 'device proof', 8192),
    deviceName: validString(item.deviceName, 'device name', 128),
    tls: item.tls as boolean | undefined
  }
}
async function loadBounds(): Promise<Partial<Rectangle>> {
  try {
    const { x, y, width, height } = await readDesktopState()
    return width && height ? { x, y, width, height } : {}
  } catch {
    return {}
  }
}
// The page's zoom, kept across restarts (View > Zoom In, Zoom Out, Actual Size).
let zoomLevel = 0
async function loadZoomLevel(): Promise<number> {
  try {
    return savedZoomLevel((await readDesktopState()).zoomLevel)
  } catch {
    return 0
  }
}
function zoom(direction: ZoomDirection): void {
  const window = mainWindow
  if (!window || window.isDestroyed()) return
  zoomLevel = nextZoomLevel(window.webContents.getZoomLevel(), direction)
  window.webContents.setZoomLevel(zoomLevel)
  void updateDesktopState({ zoomLevel }).catch(error =>
    log.warn(`zoom level: ${errorMessage(error)}`)
  )
}
async function saveBounds(window: BrowserWindow): Promise<void> {
  if (
    floatingBot?.compact() || window.isDestroyed() || !window.isVisible() ||
    window.isMinimized() || window.isMaximized() || window.isFullScreen()
  ) return
  await updateDesktopState(window.getBounds())
}
function createWindow(): Promise<BrowserWindow> {
  if (mainWindow && !mainWindow.isDestroyed()) return Promise.resolve(mainWindow)
  return (creatingWindow ??= buildWindow().finally(() => {
    creatingWindow = undefined
  }))
}
async function buildWindow(): Promise<BrowserWindow> {
  zoomLevel = await loadZoomLevel()
  const window = new BrowserWindow({
    icon: devIcon,
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 600,
    ...(await loadBounds()),
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    // Matches the page background in tokens.css, so the first frame is not white.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0e0e0e' : '#ffffff',
    show: false,
    webPreferences: {
      // Use Chromium's default throttling to pause hidden animation frames.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: join(currentDirectory, '../preload/index.js')
    }
  })
  // Every page load, the first and reloads, opens at the zoom chosen last.
  window.webContents.on('did-navigate', () => window.webContents.setZoomLevel(zoomLevel))
  if (!app.isPackaged) {
    window.setTitle(app.name)
    window.on('page-title-updated', event => event.preventDefault())
  }
  mainWindow = window
  floatingBot = installFloatingBot(window, join(currentDirectory, '../preload/index.js'), webDevUrl)
  // The page carries the daemon's requests: when it is lost or reloads,
  // what bots started on this computer stops. The switch stays.
  window.webContents.on('render-process-gone', () => void thisComputer.release())
  // A page that stops responding can't carry the daemon's stops any more.
  window.on('unresponsive', () => void thisComputer.release())
  window.webContents.on('destroyed', () => void thisComputer.release())
  window.webContents.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) void thisComputer.release()
  })
  reportShown(window)
  // Windows takes an overlay only on a shown window's taskbar button, which
  // closing to the tray can take away and a show can come before: put the
  // number back on each show and again once the window is in front.
  window.on('show', () => showOverlay(window))
  window.on('focus', () => showOverlay(window))
  guardWindow(window.webContents, url => shell.openExternal(url), webDevUrl)
  guardMicrophone(window.webContents, webDevUrl)
  window.once('ready-to-show', () => {
    if (lifecycle.exiting) return
    window.show()
    // macOS asks about notifications now, in front of you (notify.ts).
    askToNotify()
    if (pendingLink) {
      window.webContents.send('hexbot:navigate', pendingLink)
      pendingLink = undefined
    }
  })
  lifecycle.attach(
    window,
    () => !!tray && !tray.isDestroyed(),
    () => void explainBackground()
  )
  window.on('closed', () => {
    mainWindow = null
    floatingBot = undefined
  })
  // Frames may only load the visual frame page, an own blob (and Chromium's PDF viewer inside it),
  // or a computer screen; see frameNavigationAllowed.
  window.webContents.on('will-frame-navigate', event => {
    if (
      !event.isMainFrame &&
      !frameNavigationAllowed(
        event.url,
        window.webContents.getURL(),
        event.frame?.url ?? '',
        frameAncestors(event.frame)
      )
    )
      event.preventDefault()
  })
  // Restoring a minimized window can report intermediate, off-screen positions.
  // Only save the size and position once the window manager has settled.
  let boundsTimer: NodeJS.Timeout | undefined
  const remember = () => {
    clearTimeout(boundsTimer)
    if (!floatingBot?.compact()) boundsTimer = setTimeout(() => void saveBounds(window), 200)
  }
  window.on('resize', remember)
  window.on('move', remember)
  window.on('closed', () => clearTimeout(boundsTimer))
  if (app.isPackaged) await window.loadURL(`${APP_ORIGIN}/`)
  else {
    const devUrl = webDevUrl!
    try {
      const response = await fetch(devUrl, { signal: AbortSignal.timeout(2_000) })
      if (!response.ok) throw new Error(`Web dev server returned ${response.status}`)
      await window.loadURL(devUrl)
    } catch {
      if (existsSync(join(rendererDirectory, 'index.html'))) await window.loadURL(`${APP_ORIGIN}/`)
      else await window.loadURL('data:text/html,<title>Hexbot</title>')
    }
  }
  return window
}
let explainingBackground = false
async function explainBackground(): Promise<void> {
  if (process.platform === 'darwin' || explainingBackground || !Notification.isSupported()) return
  explainingBackground = true
  try {
    if ((await readDesktopState()).backgroundExplained || lifecycle.exiting) return
    const notification = new Notification({
      title: `${app.name} is still running`,
      body: `${hasRuntime ? 'Your bots keep working.' : 'You still receive notifications.'} Open the app again to return. Choose File > Quit to exit.`,
      icon: devIcon
    })
    notification.on('click', () => void showWindow())
    notification.show()
    await updateDesktopState({ backgroundExplained: true })
  } catch (error) {
    log.warn(`background notice: ${errorMessage(error)}`)
  } finally {
    explainingBackground = false
  }
}
/** Reuse the page and its connection after close, a tray click, or another launch. */
async function showWindow(): Promise<void> {
  if (lifecycle.exiting) return
  const window = await createWindow()
  if (lifecycle.exiting || window.isDestroyed()) return
  floatingBot?.expand()
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
  sendShown(window)
}
function navigate(url: string): void {
  if (lifecycle.exiting) return
  if (!/^\/settings\/[a-z]+$/.test(url) && !parseDeepLink(url)) return
  if (!app.isReady()) {
    pendingLink = url
    return
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    void showWindow()
    mainWindow.webContents.send('hexbot:navigate', url)
  } else {
    pendingLink = url
    void showWindow()
  }
}
/** The app's macOS bundle id, which names it in System Settings; packaged and Dev copies differ. */
function bundleId(): string | undefined {
  if (process.platform !== 'darwin') return undefined
  try {
    const plist = readFileSync(join(app.getPath('exe'), '../../Info.plist'), 'utf8')
    return /<key>CFBundleIdentifier<\/key>\s*<string>([\w.-]+)<\/string>/.exec(plist)?.[1]
  } catch {
    return undefined
  }
}
function sendProgress(progress: BootstrapProgress): void {
  for (const window of BrowserWindow.getAllWindows())
    window.webContents.send('hexbot:daemon:progress', progress)
}
function registerIpc(): void {
  const handle = (channel: string, listener: Parameters<typeof ipcMain.handle>[1]): void => {
    ipcMain.handle(channel, (event, ...args) => {
      if (!isTrustedSender(event, mainWindow, webDevUrl)) throw new Error('Untrusted app frame')
      return listener(event, ...args)
    })
  }
  handle('hexbot:open-app', async (event, endpoint: string) => {
    const { forwardApp } = await import('./app-tunnel')
    const tunnel = await forwardApp(validString(endpoint, 'app link', 4096))
    // Guest code never shares Hexbot's cookies, permissions or preload.
    let preview: BrowserWindow
    try {
      preview = new BrowserWindow({
        width: 1080,
        height: 760,
        title: tunnel.origin,
        webPreferences: {
          partition: randomUUID(),
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false
        }
      })
    } catch (error) {
      tunnel.close()
      throw error
    }
    const owner = event.sender
    const close = () => preview.destroy()
    const expires = setTimeout(close, 60 * 60_000)
    owner.once('destroyed', close)
    preview.once('closed', () => {
      clearTimeout(expires)
      owner.off('destroyed', close)
      tunnel.close()
    })
    const contents = preview.webContents
    contents.session.setPermissionCheckHandler(() => false)
    contents.session.setPermissionRequestHandler((_from, _permission, callback) => callback(false))
    contents.session.on('will-download', event => event.preventDefault())
    // A web app's unsaved-changes guard must not trap the user in Hexbot.
    contents.on('will-prevent-unload', event => event.preventDefault())
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    const stayInApp = (event: Electron.Event, url: string) => {
      if (!url.startsWith(tunnel.origin + '/')) event.preventDefault()
    }
    contents.on('will-navigate', stayInApp)
    contents.on('will-redirect', stayInApp)
    preview.on('page-title-updated', (event, title) => {
      event.preventDefault()
      preview.setTitle(title + ' — ' + tunnel.origin)
    })
    try {
      await preview.loadURL(tunnel.origin)
    } catch (error) {
      // A page can navigate to its login screen before its assets finish loading.
      if (preview.isDestroyed() || (error as NodeJS.ErrnoException).code === 'ERR_ABORTED') return
      close()
      throw new Error('Could not open the app. Ask the bot to check that it is running.')
    }
  })
  handle('hexbot:http-fetch', async (_event, rawUrl: unknown, rawInit: unknown) => {
    // The renderer runs on hexbot-app://, which the daemon's CORS policy does
    // not admit; the main process performs its HTTP calls instead.
    const url = validString(rawUrl, 'url', 4_096)
    if (!/^https?:\/\//.test(url)) throw new TypeError('Only http(s) URLs are allowed')
    const init = (rawInit ?? {}) as { method?: unknown; headers?: unknown; body?: unknown }
    const method = typeof init.method === 'string' ? init.method.toUpperCase() : 'GET'
    const headers: Record<string, string> = {}
    if (init.headers && typeof init.headers === 'object')
      for (const [key, value] of Object.entries(init.headers as Record<string, unknown>))
        if (typeof value === 'string' && key.length < 200) headers[key] = value
    const body = typeof init.body === 'string' ? init.body : undefined
    const response = await fetch(url, {
      method,
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000)
    })
    return {
      status: response.status,
      statusText: response.statusText,
      headers: Object.fromEntries(response.headers.entries()),
      text: await response.text()
    }
  })
  ipcMain.on('hexbot:metadata', event => {
    if (!isTrustedSender(event, mainWindow, webDevUrl)) {
      event.returnValue = null
      return
    }
    event.returnValue = {
      e2eTarget: process.env.HEXBOT_E2E_TARGET,
      hostname: computerName(),
      platform: process.platform,
      version: app.getVersion(),
      isPackaged: app.isPackaged,
      edition,
      appId
    }
  })
  handle('hexbot:daemon:status', () => daemonStatus())
  handle('hexbot:daemon:start', async () => {
    requireRuntime('Running a daemon on this machine')
    return daemon.start(
      app.isPackaged ? () => bootstrap(sendProgress) : undefined,
      'attach-or-start'
    )
  })
  handle('hexbot:daemon:stop', () => daemon.stop())
  handle('hexbot:daemon:local-token', async () => {
    try {
      return (await readFile(join(hexbotHome(), 'local-device.token'), 'utf8')).trim() || null
    } catch {
      return null
    }
  })
  handle('hexbot:pair', (_event, value: unknown) => pairingReply(() => pair(validatePair(value))))
  handle('hexbot:pair-with-grant', (_event, value: unknown) =>
    pairingReply(() => pairWithGrant(validateGrantPair(value)))
  )
  handle('hexbot:notify', (_event, value: unknown) => {
    if (!value || typeof value !== 'object') throw new TypeError('Invalid notification')
    const item = value as Record<string, unknown>
    return notify(
      {
        backgroundOnly: item.backgroundOnly === true,
        silent: item.silent === true,
        title: validString(item.title, 'title', 200),
        body: validString(item.body, 'body', 2_000),
        sectionId:
          item.sectionId === undefined ? undefined : validString(item.sectionId, 'section id', 256)
      },
      () => mainWindow,
      error => log.warn(`notification refused: ${error}`)
    )
  })
  handle('hexbot:badge', (_event, count: unknown, overlay: unknown) =>
    setBadge(validBadge(count, overlay), mainWindow)
  )
  handle('hexbot:notifications:settings', async () => {
    const url = notificationSettingsUrl(process.platform, bundleId())
    if (!url) throw new Error('This system has no notification settings to open')
    await shell.openExternal(url)
  })
  handle('hexbot:screen:show', showWindow)
  handle('hexbot:computer:folders', (_event, token: string) => thisComputer.folders(token))
  handle('hexbot:computer:pick-folder', (_event, token: string) =>
    thisComputer.pickFolder(token, async () => {
      const result = await dialog.showOpenDialog({
        title: 'Make a folder available to Hexbot',
        message:
          'Choose a folder for read and write access. Choose which bots can use it in Hexbot.',
        buttonLabel: 'Choose folder',
        properties: ['openDirectory']
      })
      return result.filePaths[0]
    }, [hexbotHome(), app.getPath('userData')])
  )
  handle('hexbot:computer:remove-folder', (_event, token: string, id: string) =>
    thisComputer.removeFolder(token, id)
  )
  handle('hexbot:computer:cursor', (_event, face: unknown) => {
    requireRuntime('Showing the local bot cursor')
    return showComputerCursor(face)
  })
  handle('hexbot:computer:state', () => thisComputer.state())
  handle('hexbot:computer:allow', (_event, value: unknown) =>
    thisComputer.allow(value && typeof value === 'object' ? (value as Record<string, unknown>) : {})
  )
  handle('hexbot:computer:setup-desktop', () => thisComputer.setupDesktop())
  handle('hexbot:computer:release', () => thisComputer.release())
  handle('hexbot:computer:cancel', (_event, value: unknown) => thisComputer.cancel(value))
  handle('hexbot:computer:run', (_event, value: unknown) => {
    if (!value || typeof value !== 'object') throw new TypeError('Invalid request')
    return thisComputer.run(value as Record<string, unknown>)
  })
  handle('hexbot:open-external', (_event, value: unknown) => {
    const url = new URL(validString(value, 'URL', 2_048))
    if (!['https:', 'http:'].includes(url.protocol)) throw new TypeError('Unsupported URL')
    return shell.openExternal(url.href)
  })
  handle('hexbot:oauth-return:open', () => oauthReturns.open())
  handle('hexbot:oauth-return:wait', (_event, port: unknown) => oauthReturns.wait(validPort(port)))
  handle('hexbot:oauth-return:close', (_event, port: unknown) => oauthReturns.close(validPort(port)))
  handle(
    'hexbot:pick-files',
    async () =>
      (await dialog.showOpenDialog({ properties: ['openFile', 'multiSelections'] })).filePaths
  )
  handle('hexbot:updater:state', () => getUpdateState())
  handle('hexbot:updater:check', () => checkForUpdates('settings'))
  handle('hexbot:updater:download', () => downloadUpdate())
  handle('hexbot:updater:install', () => installUpdate())
  handle('hexbot:updater:channel', () => readUpdateChannelSetting())
  // Update everything: requests the daemon passed on from another client.
  const requestId = (value: unknown): string => {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new TypeError('Invalid request id')
    return value
  }
  handle('hexbot:updater:remote', () => getRemoteRequest())
  handle('hexbot:updater:prepare', (_event, id: unknown, track: unknown, daemonId: unknown) => {
    if (track !== null && track !== 'stable' && track !== 'nightly') throw new TypeError('Invalid update channel')
    if (daemonId !== null && (typeof daemonId !== 'string' || daemonId.length > 64)) throw new TypeError('Invalid daemon')
    return prepareRemote(requestId(id), track, daemonId)
  })
  handle('hexbot:updater:commit', (_event, id: unknown, countdown: unknown) =>
    commitRemote(requestId(id), countdown === true ? REMOTE_COUNTDOWN_MS : 0)
  )
  handle('hexbot:updater:cancel', (_event, id: unknown, later: unknown) => cancelRemote(requestId(id), later === true))
  handle('hexbot:updater:set-channel', (_event, channel: unknown) => {
    if (channel !== 'stable' && channel !== 'nightly') throw new TypeError('Invalid update channel')
    return setUpdateChannel(channel)
  })
  handle('hexbot:crash-reports:set', (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new TypeError('Invalid crash report preference')
    return setCrashReports(enabled)
  })
  handle('hexbot:usage-data:set', (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new TypeError('Invalid usage data preference')
    return setUsageData(enabled)
  })
  handle('hexbot:privacy:get', async () => ({
    crashReports: (await readDesktopState()).crashReports === true,
    crashReportsAvailable: crashReportsAvailable(),
    usageData: await readUsageData(),
    usageDataAvailable: usageAvailable()
  }))
  handle('hexbot:service:install', () => {
    requireRuntime('Starting the daemon at login')
    return daemon.installService(installService)
  })
  handle('hexbot:service:uninstall', () => {
    requireRuntime('Changing the local daemon service')
    return daemon.uninstallService(uninstallService)
  })
  handle('hexbot:service:status', () => serviceStatus())
}

if (app.isPackaged) app.setAsDefaultProtocolClient('hexbot')
if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', (_event, argv) => {
    const link = argv.find(arg => arg.startsWith('hexbot://'))
    if (link) navigate(link)
    // Another launch brings the retained window back on every platform.
    else void showWindow()
  })
  app.on('open-url', (event, url) => {
    event.preventDefault()
    navigate(url)
  })
  void app.whenReady().then(async () => {
    // Register before the first window can intercept close.
    powerMonitor.on('shutdown', () => lifecycle.beginQuit())
    // The window can stay visible across sleep, so the page hears of it from
    // here: its connection may have died without a word.
    powerMonitor.on('resume', () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('hexbot:woke')
    })
    if (devIcon && process.platform === 'darwin') app.dock?.setIcon(devIcon)
    installAppProtocol(rendererDirectory, existsSync)
    daemon = new DaemonManager(undefined, async () => (await serviceStatus()).installed)
    registerIpc()
    installAppProtocol(rendererDirectory, existsSync, session.fromPartition('hexbot-screen').protocol)
    installScreenTools(
      () => mainWindow,
      join(currentDirectory, '../preload/index.js'),
      webDevUrl,
      appId,
      () => daemon.status().state,
      () => floatingBot?.suspend()
    )
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        applicationMenuTemplate(
          {
            openSettings: () => navigate('/settings/providers'),
            checkForUpdates: () => {
              navigate('/settings/updates')
              void checkForUpdates('menu')
            },
            quit: () => app.quit(),
            zoom
          },
          app.name
        )
      )
    )
    updaterEvents.on('state', (state: UpdateState) => {
      // quitAndInstall closes the windows before `before-quit`; without this
      // the close handler hides the window instead and the app never restarts.
      if (state.status === 'installing') lifecycle.setInstalling(true)
      else if (state.errorContext === 'install') lifecycle.setInstalling(false)
      for (const window of BrowserWindow.getAllWindows())
        window.webContents.send('hexbot:updater:status', state)
    })
    updaterEvents.on('remote', remote => {
      for (const window of BrowserWindow.getAllWindows())
        window.webContents.send('hexbot:updater:remote', remote)
    })
    // The app reports whether it runs the daemon it is connected to.
    daemon.on('status', () => {
      const status = daemonStatus()
      for (const window of BrowserWindow.getAllWindows())
        window.webContents.send('hexbot:daemon:status', status)
    })
    daemon.on(
      'update-requested',
      (version: string) => void handleDaemonUpdateRequest(version, daemon)
    )
    await createWindow()
    try {
      tray = createTray(
        daemon,
        () => void showWindow(),
        () => void thisComputer.stop()
      )
      setComputerActivity({
        allowed:
          thisComputer.allowedNow.terminal ||
          thisComputer.allowedNow.desktop ||
          thisComputer.allowedNow.macApps.length > 0 ||
          !!thisComputer.allowedNow.folders?.length
      })
    } catch (error) {
      log.warn(`tray unavailable: ${errorMessage(error)}`)
    }
    // Starts the startup check and the poller (updater.ts); dev builds stay off.
    void getUpdateState()
    void readNotApplied().catch(error => log.warn(`update state unreadable: ${errorMessage(error)}`))
    app.on('activate', () => void showWindow())
  })
}
app.on('before-quit', () => {
  lifecycle.beginQuit()
  hideComputerCursor()
  oauthReturns.closeAll()
  // Nothing bots started on this computer outlives the app: Cua is killed
  // at once, since the app may exit before a gentler stop would finish.
  void thisComputer.release(true)
})
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
