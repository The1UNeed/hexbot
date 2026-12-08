import { app, nativeImage, type BrowserWindow } from 'electron'

/**
 * The number on the app's icon: every message in your bots' chats and rooms
 * you have not seen. macOS draws it on the Dock icon, and Linux on the
 * launcher's where the desktop takes Unity's launcher count; Windows has no
 * count on a taskbar button, so the page draws the number as a small image
 * and it sits on the shown window's button as an overlay.
 */
export interface Badge {
  count: number
  /** A PNG data URL of the number, for Windows. */
  overlay?: string
}

const OVERLAY_MAX = 64_000

/** A badge the page sent, or a TypeError. */
export function validBadge(count: unknown, overlay: unknown): Badge {
  if (!Number.isInteger(count) || Number(count) < 0) throw new TypeError('Invalid badge count')
  if (overlay === undefined || overlay === null) return { count: Math.min(Number(count), 9_999) }
  if (
    typeof overlay !== 'string' ||
    overlay.length > OVERLAY_MAX ||
    !overlay.startsWith('data:image/png;base64,')
  )
    throw new TypeError('Invalid badge image')
  return { count: Math.min(Number(count), 9_999), overlay }
}

let current: Badge = { count: 0 }

/** Puts `badge` on the icon, and remembers it for a window opened later. */
export function setBadge(
  badge: Badge,
  window: BrowserWindow | null,
  platform: string = process.platform
): void {
  current = badge
  if (platform === 'win32') showOverlay(window, platform)
  else app.setBadgeCount(badge.count)
}

/** Windows keeps an overlay per window: a new window gets the current one. */
export function showOverlay(
  window: BrowserWindow | null,
  platform: string = process.platform
): void {
  if (platform !== 'win32' || !window || window.isDestroyed()) return
  const image =
    current.count && current.overlay ? nativeImage.createFromDataURL(current.overlay) : null
  window.setOverlayIcon(
    image && !image.isEmpty() ? image : null,
    current.count ? `${current.count} unread` : ''
  )
}
