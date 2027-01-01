import { once } from 'node:events'
import { BrowserWindow, screen, type Point, type Rectangle } from 'electron'
import { captureActiveWindow } from './active-window'
import { readDesktopState, updateDesktopState } from './desktop-state'
import { errorMessage, log } from './log'
import { sendShown } from './notify'
import { guardWindow, isTrustedSender } from './window-security'

const mac = process.platform === 'darwin'
const height = 48

/** Work areas can have negative origins and change when a display goes away. */
export function fitToWorkArea(rect: Rectangle, area: Rectangle) {
  const width = Math.min(rect.width, area.width)
  const height = Math.min(rect.height, area.height)
  return {
    width,
    height,
    x: Math.max(area.x, Math.min(rect.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(rect.y, area.y + area.height - height))
  }
}

export function chatBounds(badge: Rectangle, area: Rectangle) {
  const width = 624
  const height = 400
  return fitToWorkArea(
    {
      width,
      height,
      x: Math.round(badge.x + (badge.width - width) / 2),
      y:
        badge.y + badge.height + height <= area.y + area.height
          ? badge.y + badge.height
          : badge.y - height
    },
    area
  )
}

/**
 * Only the little button gets a second renderer. The mini chat is the app's
 * own window, so its connection, approvals, uploads and drafts stay together.
 */
export function installFloatingBot(owner: BrowserWindow, preload: string, devUrl?: string) {
  let badge: BrowserWindow | null = null
  let face: unknown
  let ready = false
  let position: Point | undefined
  let drag: Point | undefined
  let requested = false
  let normal: { bounds: Rectangle; maximized: boolean; fullscreen: boolean } | undefined
  let minimizedBounds: Rectangle | undefined
  const [minWidth = 960, minHeight = 600] = owner.getMinimumSize()
  let suspended = 0
  const saved = readDesktopState().then(state => {
    const point = state.floatingBot
    if (point && Number.isInteger(point.x) && Number.isInteger(point.y)) position = point
  })

  function place(width: number) {
    const area = position
      ? screen.getDisplayNearestPoint(position).workArea
      : screen.getPrimaryDisplay().workArea
    const origin = position ?? { x: area.x + area.width - width - 24, y: area.y + 40 }
    return fitToWorkArea({ ...origin, width, height }, area)
  }

  function refresh() {
    if (!badge || !ready || owner.isDestroyed()) return
    if (normal || suspended || owner.isFocused()) badge.hide()
    else if (!badge.isVisible()) badge.showInactive()
  }
  const reflow = () => {
    if (badge) badge.setBounds(place(badge.getBounds().width))
  }
  const remove = () => {
    face = null
    requested = false
    badge?.destroy()
    badge = null
    ready = false
    drag = undefined
  }

  function create() {
    const win = new BrowserWindow({
      ...place(220),
      show: false,
      frame: false,
      ...(mac && { type: 'panel' }),
      transparent: true,
      hasShadow: false,
      focusable: false,
      acceptFirstMouse: true,
      resizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        partition: 'hexbot-screen',
        additionalArguments: ['--hexbot-floating-bot'],
        preload
      }
    })
    badge = win
    if (mac) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    guardWindow(win.webContents, async () => {}, devUrl)
    win.webContents.ipc.on('hexbot:floating:action', (event, action, value) => {
      if (badge !== win || !isTrustedSender(event, win, devUrl)) return
      if (action === 'ready') {
        win.webContents.send('hexbot:floating:face', face)
      } else if (action === 'width' && Number.isInteger(value) && value > 0 && value <= 240) {
        win.setBounds(place(value))
        ready = true
        refresh()
      } else if (action === 'down') {
        const cursor = screen.getCursorScreenPoint()
        const { x, y } = win.getBounds()
        drag = { x: cursor.x - x, y: cursor.y - y }
      } else if (action === 'move' && drag) {
        const cursor = screen.getCursorScreenPoint()
        position = { x: cursor.x - drag.x, y: cursor.y - drag.y }
        reflow()
      } else if (action === 'drop' && drag) {
        drag = undefined
        if (position) {
          void updateDesktopState({ floatingBot: position }).catch(error =>
            log.warn(`floating bot position: ${errorMessage(error)}`)
          )
        }
      } else if (action === 'open' && win.isVisible() && !owner.isFocused() && !normal) {
        drag = undefined
        requested = true
        owner.webContents.send('hexbot:floating:open')
      }
    })
    win.once('closed', () => {
      if (badge === win) {
        badge = null
        ready = false
      }
    })
    win.webContents.once('render-process-gone', () => win.destroy())
    void win.loadURL(new URL('/', owner.webContents.getURL()).href).catch(error => {
      if (!win.isDestroyed()) win.destroy()
      log.warn(`floating bot: ${errorMessage(error)}`)
    })
  }

  function expand() {
    if (!normal || owner.isDestroyed()) return
    owner.setAlwaysOnTop(false)
    if (mac) owner.setWindowButtonVisibility(true)
    owner.setBounds(normal.bounds)
    owner.setMinimumSize(minWidth, minHeight)
    if (normal.maximized) owner.maximize()
    if (normal.fullscreen) owner.setFullScreen(true)
    normal = undefined
    owner.webContents.send('hexbot:floating:expanded')
    refresh()
  }
  function reset() {
    remove()
    expand()
  }

  const ipc = owner.webContents.ipc
  ipc.handle('hexbot:floating:display', async (event, data) => {
    if (!isTrustedSender(event, owner, devUrl)) throw new Error('Untrusted app frame')
    face = data
    if (!data) return reset()
    await saved
    if (face !== data || owner.isDestroyed()) return
    if (!badge) create()
    else badge.webContents.send('hexbot:floating:face', face)
  })
  ipc.handle('hexbot:floating:capture', async event => {
    if (!isTrustedSender(event, owner, devUrl) || !requested) return null
    requested = false
    if (!badge?.isVisible() || owner.isFocused()) return null
    const restore = suspend()
    try {
      return await captureActiveWindow()
    } finally {
      restore()
    }
  })
  ipc.handle('hexbot:floating:chat', async (event, action) => {
    if (!isTrustedSender(event, owner, devUrl)) throw new Error('Untrusted app frame')
    if (action === 'close' && normal) return owner.close()
    if (action === 'expand') return expand()
    if (action !== 'open' || normal) return
    if (!badge) throw new Error('Floating bot unavailable')
    const anchor = badge.getBounds()
    const fullscreen = owner.isFullScreen()
    normal = {
      bounds: minimizedBounds ?? owner.getNormalBounds(),
      maximized: owner.isMaximized(),
      fullscreen
    }
    refresh()
    if (owner.isMinimized()) {
      const restored = once(owner, 'restore')
      owner.restore()
      await restored
    }
    if (!normal || owner.isDestroyed()) return
    if (fullscreen) {
      const left = once(owner, 'leave-full-screen')
      owner.setFullScreen(false)
      await left
    }
    if (!normal || owner.isDestroyed()) return
    if (owner.isMaximized()) {
      const restored = once(owner, 'unmaximize')
      owner.unmaximize()
      await restored
    }
    if (!normal || owner.isDestroyed()) return
    if (mac) owner.setWindowButtonVisibility(false)
    owner.setMinimumSize(380, 300)
    owner.setBounds(chatBounds(anchor, screen.getDisplayMatching(anchor).workArea))
    owner.setAlwaysOnTop(true)
    owner.show()
    owner.focus()
    sendShown(owner)
  })

  function suspend() {
    suspended++
    refresh()
    return () => {
      suspended--
      refresh()
    }
  }

  owner.on('focus', () => {
    requested = false
    refresh()
  })
  owner.on('blur', refresh)
  owner.on('hide', expand)
  owner.on('minimize', () => {
    // X11 reports the animated position on the way to the taskbar, even
    // through getNormalBounds(). Keep the full window's starting position.
    minimizedBounds = normal?.bounds ?? owner.getNormalBounds()
    expand()
  })
  owner.on('restore', () => {
    minimizedBounds = undefined
  })
  owner.on('close', expand)
  owner.webContents.on('did-navigate', reset)
  owner.webContents.on('render-process-gone', reset)
  screen.on('display-removed', reflow)
  screen.on('display-metrics-changed', reflow)
  owner.once('closed', () => {
    remove()
    screen.off('display-removed', reflow)
    screen.off('display-metrics-changed', reflow)
  })
  return { compact: () => !!normal, expand, suspend }
}
