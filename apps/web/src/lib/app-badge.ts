/**
 * The number on Hexbot's icon: every message in your bots' chats and rooms
 * you have not seen. The app puts it on the Dock icon, the Linux launcher or
 * the Windows taskbar button; a browser puts it in the tab's title, and on
 * the icon of a page installed as an app where the browser allows it.
 */

import { getBridge } from './bridge'

const TITLE = 'Hexbot'

/** What fits in the round mark on a taskbar button. */
export const badgeLabel = (count: number): string => (count > 99 ? '99+' : String(count))

/** The tab's title with `count` in front, as a messaging site shows it. */
export const badgeTitle = (count: number): string => (count ? `(${count}) ${TITLE}` : TITLE)

/**
 * Windows draws no count on a taskbar button, only a small overlay image:
 * the number in white on red, drawn here at twice its 16-pixel size.
 */
export function overlayImage(count: number): string | undefined {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 32
  const context = canvas.getContext('2d')

  if (!context) {
    return undefined
  }

  const label = badgeLabel(count)
  context.fillStyle = '#e5484d'
  context.beginPath()
  context.arc(16, 16, 16, 0, Math.PI * 2)
  context.fill()
  context.fillStyle = '#ffffff'
  context.font = `600 ${label.length > 2 ? 13 : label.length > 1 ? 17 : 21}px system-ui, sans-serif`
  context.textAlign = 'center'
  context.textBaseline = 'middle'
  context.fillText(label, 16, 17)

  return canvas.toDataURL('image/png')
}

type Badging = Navigator & {
  clearAppBadge?: () => Promise<void>
  setAppBadge?: (count: number) => Promise<void>
}

let shown: null | number = null

/** Shows `count` on the icon; nothing is sent while it stays the same. */
export function showUnreadOnIcon(count: number): void {
  const total = Math.max(0, Math.floor(count) || 0)

  if (total === shown) {
    return
  }

  shown = total
  const bridge = getBridge()

  if (bridge) {
    // An app from before the badge has no way to show it.
    void bridge
      .setBadge?.(total, bridge.platform === 'win32' && total ? overlayImage(total) : undefined)
      .catch(() => undefined)

    return
  }

  document.title = badgeTitle(total)
  const badging = navigator as Badging
  // Only a page installed as an app has an icon of its own; elsewhere this is refused.
  void (total ? badging.setAppBadge?.(total) : badging.clearAppBadge?.())?.catch(() => undefined)
}

/** Forgets what was shown, for tests and a page that starts over. */
export function resetShownUnread(): void {
  shown = null
}
