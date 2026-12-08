import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { badgeLabel, badgeTitle, resetShownUnread, showUnreadOnIcon } from './app-badge'

beforeEach(() => {
  resetShownUnread()
  document.title = 'Hexbot'
})

afterEach(() => {
  document.title = 'Hexbot'
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('showUnreadOnIcon', () => {
  it('puts the count on the app icon, once per change', () => {
    const setBadge = vi.fn(async () => undefined)
    vi.stubGlobal('hexbot', { platform: 'darwin', setBadge })

    showUnreadOnIcon(3)
    showUnreadOnIcon(3)
    showUnreadOnIcon(0)

    expect(setBadge.mock.calls).toEqual([
      [3, undefined],
      [0, undefined]
    ])
    expect(document.title).toBe('Hexbot')
  })

  it('draws the number for the Windows taskbar button', () => {
    const setBadge = vi.fn(async () => undefined)
    vi.stubGlobal('hexbot', { platform: 'win32', setBadge })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      arc: vi.fn(),
      beginPath: vi.fn(),
      fill: vi.fn(),
      fillText: vi.fn()
    } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AA==')

    showUnreadOnIcon(120)
    showUnreadOnIcon(0)

    expect(setBadge.mock.calls).toEqual([
      [120, 'data:image/png;base64,AA=='],
      [0, undefined]
    ])
  })

  it('leaves an app from before the badge alone', () => {
    vi.stubGlobal('hexbot', { platform: 'darwin' })

    expect(() => showUnreadOnIcon(2)).not.toThrow()
    expect(document.title).toBe('Hexbot')
  })

  it('shows the count in a browser tab and on an installed page', () => {
    const setAppBadge = vi.fn(async () => undefined)
    const clearAppBadge = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', { ...navigator, clearAppBadge, setAppBadge })

    showUnreadOnIcon(2)
    expect(document.title).toBe('(2) Hexbot')
    expect(setAppBadge).toHaveBeenCalledWith(2)

    showUnreadOnIcon(0)
    expect(document.title).toBe('Hexbot')
    expect(clearAppBadge).toHaveBeenCalled()
  })

  it('shortens what fits on a taskbar mark', () => {
    expect(badgeLabel(7)).toBe('7')
    expect(badgeLabel(99)).toBe('99')
    expect(badgeLabel(100)).toBe('99+')
    expect(badgeTitle(0)).toBe('Hexbot')
    expect(badgeTitle(140)).toBe('(140) Hexbot')
  })
})
