import type { BrowserWindow } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setBadge, showOverlay, validBadge } from './badge'

const native = vi.hoisted(() => ({
  setBadgeCount: vi.fn(),
  image: { isEmpty: () => false },
  fromDataURL: vi.fn()
}))
vi.mock('electron', () => ({
  app: { setBadgeCount: native.setBadgeCount },
  nativeImage: {
    createFromDataURL: (url: string) => {
      native.fromDataURL(url)
      return native.image
    }
  }
}))

const png = 'data:image/png;base64,iVBORw0KGgo='
const window = (destroyed = false) => ({
  isDestroyed: () => destroyed,
  setOverlayIcon: vi.fn()
})

beforeEach(() => vi.clearAllMocks())

describe('the number on the app icon', () => {
  it('takes a whole count and a PNG, and nothing else', () => {
    expect(validBadge(3, undefined)).toEqual({ count: 3 })
    expect(validBadge(0, null)).toEqual({ count: 0 })
    expect(validBadge(2, png)).toEqual({ count: 2, overlay: png })
    expect(validBadge(123_456, undefined)).toEqual({ count: 9_999 })
    for (const count of [-1, 1.5, '3', NaN, null])
      expect(() => validBadge(count, undefined)).toThrow(TypeError)
    for (const overlay of [
      'https://example.com/a.png',
      'data:image/svg+xml;base64,AA==',
      7,
      `${png}${'A'.repeat(64_000)}`
    ])
      expect(() => validBadge(1, overlay)).toThrow(TypeError)
  })

  it('counts on the Dock and the Linux launcher', () => {
    for (const platform of ['darwin', 'linux']) {
      const win = window()
      setBadge({ count: 4 }, win as unknown as BrowserWindow, platform)
      expect(native.setBadgeCount).toHaveBeenLastCalledWith(4)
      setBadge({ count: 0 }, win as unknown as BrowserWindow, platform)
      expect(native.setBadgeCount).toHaveBeenLastCalledWith(0)
      expect(win.setOverlayIcon).not.toHaveBeenCalled()
    }
  })

  it('puts the number on the Windows taskbar button, and takes it off at zero', () => {
    const win = window()
    setBadge({ count: 2, overlay: png }, win as unknown as BrowserWindow, 'win32')
    expect(native.fromDataURL).toHaveBeenCalledWith(png)
    expect(win.setOverlayIcon).toHaveBeenLastCalledWith(native.image, '2 unread')
    setBadge({ count: 0 }, win as unknown as BrowserWindow, 'win32')
    expect(win.setOverlayIcon).toHaveBeenLastCalledWith(null, '')
    expect(native.setBadgeCount).not.toHaveBeenCalled()
  })

  it('gives a window shown later the number already on the icon', () => {
    setBadge({ count: 5, overlay: png }, null, 'win32')
    const later = window()
    showOverlay(later as unknown as BrowserWindow, 'win32')
    expect(later.setOverlayIcon).toHaveBeenCalledWith(native.image, '5 unread')
    const gone = window(true)
    showOverlay(gone as unknown as BrowserWindow, 'win32')
    expect(gone.setOverlayIcon).not.toHaveBeenCalled()
    showOverlay(later as unknown as BrowserWindow, 'darwin')
    expect(later.setOverlayIcon).toHaveBeenCalledTimes(1)
  })
})
