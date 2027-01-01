import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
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
import { chatBounds, type installFloatingBot } from './floating-bot'
import { captureMacWindow } from './mac-window'
import { canListWindows, windowBounds } from './picker-windows'
import { computerUseApp, computerUseBinary, computerUseBundle, macPermissionNote } from './mac-computer-use'
import { launchAgentStatus } from './service'
import { guardWindow, isTrustedSender } from './window-security'

type QuickPick = { anchor: Rectangle; signal: AbortSignal; theme: unknown }
type QuickPanel = QuickPick & { retain: (id?: unknown) => void }

// Only send small window previews to the picker. The original native
// images stay here until Attach, and are discarded on cancel.
export function prepareWindows(
  windows: Awaited<ReturnType<typeof windowBounds>>,
  sources: Electron.DesktopCapturerSource[]
) {
  const shots = new Map<number, Electron.NativeImage>()
  const previews = windows.map(({ id, ...rect }) => {
    const item = sources.find(source => source.id.startsWith(`window:${id}:`))
    // Keep unavailable windows in the hit test to prevent clicks falling through.
    if (!item || item.thumbnail.isEmpty()) return rect
    const shot = item.thumbnail
    shots.set(id, shot)
    const { width, height } = shot.getSize()
    const preview = shot.resize(width > height ? { width: 360 } : { height: 360 })
    return {
      ...rect,
      name: rect.name || item.name || 'Window',
      id,
      image: preview.toDataURL(),
      title: rect.name && item.name !== rect.name ? item.name : undefined,
      icon: item.appIcon && !item.appIcon.isEmpty()
        ? item.appIcon.resize({ width: 32 }).toDataURL()
        : undefined
    }
  })
  const resolve = (images: (number | string)[]) =>
    images.map(image => {
      if (typeof image === 'string') return image
      const shot = shots.get(image)
      if (!shot) throw new Error('Could not capture this window.')
      return shot.toDataURL()
    })
  // A question can stay open indefinitely. Drop every other window as soon
  // as the user selects one, and all windows for an area or a removed shot.
  const retain = (selected?: unknown) => {
    for (const id of shots.keys()) {
      if (id !== selected) shots.delete(id)
    }
  }
  return { previews, resolve, retain }
}

const panes = {
  screen: 'Privacy_ScreenCapture',
  disk: 'Privacy_AllFiles',
  accessibility: 'Privacy_Accessibility'
}
const appBundle = () => dirname(dirname(dirname(process.execPath)))
const hasAccess = () => systemPreferences.getMediaAccessStatus('screen') === 'granted'

// A login service needs its own Mac permissions, independently of the app.
export async function hostPermissionTarget(state: string, bundle: string, computer = false) {
  requireRuntime('Allowing Hexbot on this Mac')
  if (state === 'running' && !computer) return bundle
  if (state === 'running' && !app.isPackaged) return computerUseBundle()
  if (state === 'external' || state === 'running') {
    const pid = await lockedDaemonPid()
    const service = state === 'external' ? await launchAgentStatus() : null
    if (pid && (!service || (service.running && service.pid === pid))) {
      // The launcher may already point at the next version. The service
      // records the binary it actually runs in native/<version>/hexbot-core.
      const record = JSON.parse(await readFile(join(runtimeDir(), 'native-running.json'), 'utf8'))
      if (record.pid === pid) {
        const reader = canonicalRuntimePath(record.executable)
        if (basename(reader) === 'hexbot-core' && dirname(dirname(reader)) === canonicalRuntimePath(nativeDir(''))) {
          const helper = join(dirname(reader), computerUseApp)
          if (computer && existsSync(join(helper, computerUseBinary))) return helper
          // A daemon from before the helper still runs under its original identity.
          return service ? reader : bundle
        }
        if (!app.isPackaged && reader === canonicalRuntimePath(hexbotExecutable()))
          return computer ? computerUseBundle() : reader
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
  daemonState: () => string,
  floating: () => ReturnType<typeof installFloatingBot> | undefined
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
  const state = () => ({ shortcut, failure, granted: hasAccess() })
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

  const computerTarget = async (host: boolean) =>
    host ? hostPermissionTarget(daemonState(), appBundle(), true) : computerUseBundle()
  async function computerNote(file: string) {
    if (basename(file) === computerUseApp) return macPermissionNote(join(file, computerUseBinary))
    // Only the helper can confirm its grants, even during a daemon update.
    return 'Check Accessibility and Screen Recording for Hexbot in System Settings.'
  }

  if (mac) {
    handle('state', async host => {
      const computerUseNote = await computerTarget(host === true)
        .then(computerNote)
        .catch(() => 'Could not check Hexbot Computer Use permissions on this Mac.')
      return { ...state(), computerUseNote }
    })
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
  function show(bounds: Rectangle, data: object, file?: string, quick?: QuickPanel) {
    const owner = main()
    if (!owner || owner.isDestroyed() || quick?.signal.aborted) return null
    close()
    const win = new BrowserWindow({
      ...bounds,
      show: false,
      frame: false,
      acceptFirstMouse: true,
      enableLargerThanScreen: true,
      roundedCorners: false,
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
    quick?.signal.addEventListener('abort', end)
    owner.webContents.once('did-navigate', end)
    owner.once('closed', end)
    win.webContents.once('render-process-gone', end)
    win.webContents.on('before-input-event', (_, input) => {
      if (input.key === 'Escape' && input.type === 'keyDown') end()
    })
    return new Promise<unknown>((resolve, reject) => {
      let composing = false
      const action = async (event: Electron.IpcMainEvent, kind: string, value: unknown) => {
        if (!isTrustedSender(event, win, devUrl)) return
        if (kind === 'ready') {
          const image = await icon
          if (win.isDestroyed()) return
          win.webContents.send('hexbot:panel:data', { ...data, icon: image?.toDataURL() })
          win.show()
        } else if (kind === 'compose' && quick && !composing) {
          composing = true
          data = {} // Release the frozen display and the list of previews.
          quick.retain(value)
          const area = screen.getDisplayMatching(quick.anchor).workArea
          win.setBounds(chatBounds(quick.anchor, area, 544, 80))
          win.focus()
        } else if (kind === 'discard' && quick && composing) {
          quick.retain()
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
          resolve(quick && !composing ? null : value)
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
        quick?.signal.removeEventListener('abort', end)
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
  function permissionsChanged() {
    const owner = main()
    if (owner && !owner.isDestroyed()) owner.webContents.send('hexbot:screen:permissions-changed')
  }
  async function permissions(target: 'computer' | 'screen' | 'disk', host = false) {
    const bundle = appBundle()
    if (!bundle.endsWith('.app')) throw new Error('Could not find the Hexbot app.')
    let file = bundle
    if (target === 'computer') {
      file = await computerTarget(host)
      if (basename(file) === computerUseApp && !existsSync(join(file, computerUseBinary)))
        throw new Error('Could not find Hexbot Computer Use.')
      if ((await computerNote(file)) === null) return permissionsChanged()
    } else if (host) {
      file = await hostPermissionTarget(daemonState(), bundle)
    }
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
    const width = 360,
      height = 156
    await shell.openExternal(
      'x-apple.systempreferences:com.apple.preference.security?' +
        (target === 'computer' ? panes.accessibility : panes[target])
    )
    void show(
      {
        x: Math.round(area.x + (area.width - width) / 2),
        y: area.y + area.height - height - 12,
        width,
        height
      },
      { kind: 'permission', name: file.endsWith('.app') ? basename(file, '.app') : 'Hexbot', target },
      file
    )?.catch(error => console.warn('Could not show permission guide', error))
      .finally(permissionsChanged)
  }
  if (mac)
    handle('permissions', value => {
      if (value === 'host-computer') return permissions('computer', true)
      if (value === 'host-disk') return permissions('disk', true)
      if (value !== 'screen' && value !== 'computer' && value !== 'disk')
        throw new Error('Unknown permission')
      return permissions(value)
    })
  const capture = async (target: 'active' | 'recent' | 'pick', quick?: QuickPick) => {
    if (pending) return null
    pending = true
    const restoreBadge = floating()?.suspend()
    try {
      if (mac && !hasAccess()) {
        await permissions('screen')
        return null
      }
      close()
      if (target !== 'pick') return await captureMacWindow(target)
      const cursor = screen.getCursorScreenPoint()
      const display = quick
        ? screen.getDisplayMatching(quick.anchor)
        : screen.getDisplayNearestPoint(cursor)
      const list = mac || (!!quick && canListWindows)
      const { bounds, scaleFactor } = display
      const [sources, windows] = await Promise.all([
        desktopCapturer.getSources({
          types: list ? ['screen', 'window'] : ['screen'],
          fetchWindowIcons: list,
          thumbnailSize: {
            width: Math.round(bounds.width * scaleFactor),
            height: Math.round(bounds.height * scaleFactor)
          }
        }),
        list ? windowBounds(bounds, scaleFactor) : []
      ])
      const displays = sources.filter(item => item.id.startsWith('screen:'))
      const source =
        displays.find(item => item.display_id === String(display.id)) ??
        (displays.length === 1 && screen.getAllDisplays().length === 1 ? displays[0] : undefined)
      if (!source || source.thumbnail.isEmpty())
        throw new Error(
          'Could not capture this display. Check Screen Recording in System Settings.'
        )
      const { previews, resolve, retain } = prepareWindows(windows, sources)
      const selection = await show(
        bounds,
        {
          kind: 'capture',
          image: source.thumbnail.toDataURL(),
          display: { width: bounds.width, height: bounds.height },
          cursor: { x: cursor.x - bounds.x, y: cursor.y - bounds.y },
          windows: previews,
          quick: !!quick,
          theme: quick?.theme,
          mac
        },
        undefined,
        quick && { ...quick, retain }
      ) as { images: (number | string)[]; text?: string } | null
      if (!selection || quick?.signal.aborted) return null
      if (quick) {
        if (!selection.text?.trim() || selection.images.length > 1) return null
        const [image] = resolve(selection.images)
        return { text: selection.text.trim(), image }
      }
      return { images: resolve(selection.images) }
    } finally {
      restoreBadge?.()
      pending = false
    }
  }
  handle('pick', () => capture('pick'))
  handle('compose', theme => {
    const request = floating()?.takeRequest()
    return request ? capture('pick', { ...request, theme }) : null
  })
  if (mac) {
    handle('window', value => {
      if (value !== 'recent' && value !== 'active') throw new Error('Unknown window selection')
      return capture(value)
    })
  }
  app.on('will-quit', () => {
    if (shortcut) globalShortcut.unregister(shortcut)
  })
}
