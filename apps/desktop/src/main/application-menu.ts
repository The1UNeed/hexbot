import type { MenuItemConstructorOptions } from 'electron'

export type ZoomDirection = 'in' | 'out' | 'reset'

export interface ApplicationMenuActions {
  checkForUpdates(): void
  openSettings(): void
  quit(): void
  zoom(direction: ZoomDirection): void
}

// Electron's own zoom roles step by half a level; each level is a factor of 1.2.
// Chromium stops at 25% and 500%, so -7.5..8.5 stays inside that.
export const ZOOM_STEP = 0.5
export const MIN_ZOOM_LEVEL = -7.5
export const MAX_ZOOM_LEVEL = 8.5

export function nextZoomLevel(current: number, direction: ZoomDirection): number {
  if (direction === 'reset') return 0
  return savedZoomLevel(current + (direction === 'in' ? ZOOM_STEP : -ZOOM_STEP))
}

/** A zoom level read back from desktop-state.json, or 0 when it is missing or broken. */
export function savedZoomLevel(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.min(
    MAX_ZOOM_LEVEL,
    Math.max(MIN_ZOOM_LEVEL, Math.round(value / ZOOM_STEP) * ZOOM_STEP)
  )
}

export function applicationMenuTemplate(
  actions: ApplicationMenuActions,
  appName = 'Hexbot',
  platform = process.platform
): MenuItemConstructorOptions[] {
  const zoomIn = () => actions.zoom('in')
  const zoomItems: MenuItemConstructorOptions[] = [
    { label: 'Actual Size', accelerator: 'CommandOrControl+0', click: () => actions.zoom('reset') },
    { label: 'Zoom In', accelerator: 'CommandOrControl+Plus', click: zoomIn },
    // Plus needs Shift on most keyboards. Take ⌘= and the keypad's + as well, like a browser.
    { label: 'Zoom In', accelerator: 'CommandOrControl+=', visible: false, click: zoomIn },
    { label: 'Zoom In', accelerator: 'CommandOrControl+numadd', visible: false, click: zoomIn },
    { label: 'Zoom Out', accelerator: 'CommandOrControl+-', click: () => actions.zoom('out') },
    {
      label: 'Zoom Out',
      accelerator: 'CommandOrControl+numsub',
      visible: false,
      click: () => actions.zoom('out')
    }
  ]
  const view: MenuItemConstructorOptions = {
    label: 'View',
    // macOS gets page zoom only, as it had no View menu before.
    submenu:
      platform === 'darwin'
        ? zoomItems
        : [
            { role: 'reload' },
            { role: 'forceReload' },
            { role: 'toggleDevTools' },
            { type: 'separator' },
            ...zoomItems,
            { type: 'separator' },
            { role: 'togglefullscreen' }
          ]
  }
  return [
    {
      label: platform === 'darwin' ? appName : 'File',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'CommandOrControl+,', click: actions.openSettings },
        { label: 'Check for Updates…', click: actions.checkForUpdates },
        { type: 'separator' },
        { role: 'quit', click: actions.quit }
      ]
    },
    { role: 'editMenu' },
    view,
    { role: 'windowMenu' }
  ]
}
