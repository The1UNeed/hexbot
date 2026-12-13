import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import {
  app,
  BrowserWindow,
  desktopCapturer,
  globalShortcut,
  ipcMain,
  screen,
  shell,
  systemPreferences,
  type Rectangle
} from 'electron'
import { lockedDaemonPid } from './backend/manager'
import { canonicalRuntimePath, hexbotExecutable, nativeDir, runtimeDir } from './backend/paths'
import { changeDesktopState, readDesktopState } from './desktop-state'
import { requireRuntime } from './edition'
import { launchAgentStatus } from './service'
import { guardWindow, isTrustedSender } from './window-security'

// Core Graphics uses the same top-left origin and point units as Electron.
// Match front-to-back bounds to native window captures by ID, never by title.
const WINDOW_BOUNDS = `
ObjC.import("CoreGraphics")
const windows = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0)))
JSON.stringify(windows.filter(w => w.kCGWindowLayer === 0 && w.kCGWindowAlpha > 0)
  .map(w => ({ ...w.kCGWindowBounds, id: w.kCGWindowNumber, name: w.kCGWindowOwnerName })))
`
async function windowBounds(bounds: Rectangle) {
  try {
    const { stdout } = await promisify(execFile)(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', WINDOW_BOUNDS],
      { timeout: 1500 }
    )
    const windows: { X: number; Y: number; Width: number; Height: number; id: number; name: string }[] =
      JSON.parse(stdout)
    return windows.flatMap(w => {
      const x = Math.max(w.X - bounds.x, 0)
      const y = Math.max(w.Y - bounds.y, 0)
      const width = Math.min(w.X + w.Width - bounds.x, bounds.width) - x
      const height = Math.min(w.Y + w.Height - bounds.y, bounds.height) - y
      return width > 40 && height > 40 ? [{ x, y, width, height, id: w.id, name: w.name }] : []
    })
  } catch {
    return [] // Drag selection and the entire screen still work.
  }
}

const panes = {
  screen: 'Privacy_ScreenCapture',
  disk: 'Privacy_AllFiles',
  accessibility: 'Privacy_Accessibility'
}
const hasAccess = () => systemPreferences.getMediaAccessStatus('screen') === 'granted'
const driver = () =>
  ['/Applications/CuaDriver.app', join(homedir(), 'Applications/CuaDriver.app')].find(existsSync)

// A launch agent reads Messages independently of the desktop app.
export async function hostMessagesReader(state: string, bundle: string) {
  requireRuntime('Allowing Messages on this Mac')
  if (state === 'running') return bundle
  if (state === 'external') {
    const { running, pid } = await launchAgentStatus()
    if (running && pid && pid === (await lockedDaemonPid())) {
      // The launcher may already point at the next version. The service
      // records the binary it actually runs in native/<version>/hexbot-core.
      const record = JSON.parse(await readFile(join(runtimeDir(), 'native-running.json'), 'utf8'))
      if (record.pid === pid) {
        const reader = canonicalRuntimePath(record.executable)
        if (basename(reader) === 'hexbot-core' && dirname(dirname(reader)) === canonicalRuntimePath(nativeDir('')))
          return reader
        if (!app.isPackaged && reader === canonicalRuntimePath(hexbotExecutable())) return reader
      }
    }
  }
  throw new Error('Could not identify the app that runs the daemon.')
}

export function installScreenTools(
  main: () => BrowserWindow | null,
  preload: string,
  devUrl: string | undefined,
  appId: string,
  daemonState: () => string
) {
  let panel: BrowserWindow | null = null
  let shortcut = ''
  let failure = ''
  let pending = false
  const close = () => panel?.destroy()
  const trigger = () => {
    if (panel) return close()
    main()?.webContents.send('hexbot:screen:shortcut')
  }
  const state = () => ({ shortcut, failure, granted: hasAccess(), driver: !!driver() })
  function register(next: string) {
    if (next === shortcut) return
    if (
      next &&
      (!/^(?:(?:Command|Control|Alt|Shift)\+){1,4}(?:[A-Z0-9]|Space)$/.test(next) ||
        !/(Command|Control|Alt)\+/.test(next) ||
        !globalShortcut.register(next, trigger))
    ) {
      throw new Error('That shortcut is unavailable. Try a different combination.')
    }
    if (shortcut) globalShortcut.unregister(shortcut)
    shortcut = next
    failure = ''
  }
  const mac = process.platform === 'darwin'
  const restore =
    mac &&
    readDesktopState().then(saved => {
      try {
        register(saved.screenShortcuts?.[appId] ?? '')
      } catch {
        failure = 'Your shortcut is in use. Record another shortcut.'
      }
    })
  const handle = (channel: string, run: (value: unknown) => unknown) =>
    ipcMain.handle('hexbot:screen:' + channel, async (event, value) => {
      if (!isTrustedSender(event, main(), devUrl)) throw new Error('Untrusted app frame')
      await restore
      return run(value)
    })

  if (mac) {
    handle('state', state)
    handle('register', async value => {
      if (typeof value !== 'string') throw new Error('Invalid shortcut')
      const previous = shortcut
      register(value)
      try {
        await changeDesktopState(({ screenShortcuts }) => ({
          screenShortcuts: { ...screenShortcuts, [appId]: value }
        }))
        failure = ''
      } catch (error) {
        register(previous)
        throw error
      }
      return state()
    })
  }

  // Only the isolated panel sees the frozen display. Closing it discards
  // everything except the crops the user explicitly submitted.
  function show(bounds: Rectangle, data: object, file?: string) {
    const owner = main()
    if (!owner || owner.isDestroyed()) return null
    close()
    const win = new BrowserWindow({
      ...bounds,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      hasShadow: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      fullscreenable: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        preload,
        partition: 'hexbot-screen',
        additionalArguments: ['--hexbot-screen-panel']
      }
    })
    panel = win
    if (mac) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    if (mac) win.setAlwaysOnTop(true, 'screen-saver')
    guardWindow(win.webContents, async () => {}, devUrl)
    const icon = file ? app.getFileIcon(file, { size: 'normal' }) : null
    const url = new URL('/', owner.webContents.getURL()).href
    const end = () => {
      if (!win.isDestroyed()) win.destroy()
    }
    owner.webContents.once('did-navigate', end)
    owner.once('closed', end)
    win.webContents.once('render-process-gone', end)
    win.webContents.on('before-input-event', (_, input) => {
      if (input.key === 'Escape' && input.type === 'keyDown') end()
    })
    return new Promise<unknown>((resolve, reject) => {
      const action = async (event: Electron.IpcMainEvent, kind: string, value: unknown) => {
        if (!isTrustedSender(event, win, devUrl)) return
        if (kind === 'ready') {
          const image = await icon
          if (win.isDestroyed()) return
          win.webContents.send('hexbot:panel:data', { ...data, icon: image?.toDataURL() })
          win.show()
        } else if (kind === 'drag' && file && icon) {
          const image = await icon
          if (!win.isDestroyed()) win.webContents.startDrag({ file, icon: image })
        } else if (
          kind === 'pane' &&
          file &&
          (value === 'screen' || value === 'accessibility' || value === 'disk')
        ) {
          await shell.openExternal(
            'x-apple.systempreferences:com.apple.preference.security?' + panes[value]
          )
        } else if (kind === 'finish') {
          resolve(value)
          end()
        }
      }
      const listen = (event: Electron.IpcMainEvent, kind: string, value: unknown) => {
        void action(event, kind, value).catch(error => {
          reject(error)
          end()
        })
      }
      ipcMain.on('hexbot:panel', listen)
      win.once('closed', () => {
        ipcMain.off('hexbot:panel', listen)
        owner.webContents.off('did-navigate', end)
        owner.off('closed', end)
        if (panel === win) panel = null
        resolve(null)
      })
      void win.loadURL(url).catch(error => {
        reject(error)
        end()
      })
    })
  }
  async function permissions(target: 'driver' | 'screen' | 'disk', host = false) {
    let file = target === 'driver' ? driver() : dirname(dirname(dirname(process.execPath)))
    if (!file || !file.endsWith('.app')) throw new Error('Set up Cua on this Mac first.')
    if (host) file = await hostMessagesReader(daemonState(), file)
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
    const width = 360,
      height = 156
    await shell.openExternal(
      'x-apple.systempreferences:com.apple.preference.security?' +
        (target === 'driver' ? panes.accessibility : panes[target])
    )
    void show(
      {
        x: Math.round(area.x + (area.width - width) / 2),
        y: area.y + area.height - height - 12,
        width,
        height
      },
      { kind: 'permission', name: basename(file, '.app'), target },
      file
    )?.catch(error => console.warn('Could not show permission guide', error))
  }
  if (mac)
    handle('permissions', value => {
      if (value === 'host-disk') return permissions('disk', true)
      if (value !== 'screen' && value !== 'driver' && value !== 'disk')
        throw new Error('Unknown permission')
      return permissions(value)
    })
  handle('pick', async bots => {
    if (pending) return null
    pending = true
    try {
      if (mac && !hasAccess()) {
        await permissions('screen')
        return null
      }
      close()
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
      const { bounds, scaleFactor } = display
      const [sources, windows] = await Promise.all([
        desktopCapturer.getSources({
          types: mac ? ['screen', 'window'] : ['screen'],
          thumbnailSize: {
            width: Math.round(bounds.width * scaleFactor),
            height: Math.round(bounds.height * scaleFactor)
          }
        }),
        mac ? windowBounds(bounds) : []
      ])
      const displays = sources.filter(item => item.id.startsWith('screen:'))
      const source =
        displays.find(item => item.display_id === String(display.id)) ??
        (displays.length === 1 && screen.getAllDisplays().length === 1 ? displays[0] : undefined)
      if (!source || source.thumbnail.isEmpty())
        throw new Error(
          'Could not capture this display. Check Screen Recording in System Settings.'
        )
      return await show(bounds, {
        kind: 'capture',
        image: source.thumbnail.toDataURL(),
        // Never substitute the display crop for a window. It could contain
        // pixels from other apps sitting on top of the selected one.
        windows: windows.map(({ id, ...rect }) => {
          const shot = sources.find(item => item.id.startsWith(`window:${id}:`))?.thumbnail
          return { ...rect, image: shot && !shot.isEmpty() ? shot.toDataURL() : undefined }
        }),
        mac,
        bots
      })
    } finally {
      pending = false
    }
  })
  app.on('will-quit', () => {
    if (shortcut) globalShortcut.unregister(shortcut)
  })
}
