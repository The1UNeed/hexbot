import { expect, it, vi } from 'vitest'
import { x11Rect } from './picker-windows'
import { chatBounds, fitToWorkArea } from './floating-bot'

vi.mock('electron', () => ({}))

const area = { x: -1024, y: 20, width: 1024, height: 720 }
const badge = { x: -550, y: 26, width: 100, height: 48 }

it('keeps the floating bot reachable after a monitor goes away', () => {
  expect(fitToWorkArea(badge, { ...area, x: 0 })).toEqual({ ...badge, x: 0 })
  expect(fitToWorkArea({ ...badge, x: -2, y: 800 }, area)).toEqual({ ...badge, x: -100, y: 692 })
})

it('opens beside the badge, above it at the bottom, on the same display', () => {
  expect(chatBounds(badge, area)).toEqual({ x: -812, y: 74, width: 624, height: 400 })
  expect(chatBounds({ ...badge, y: 690, x: -100 }, area)).toEqual({
    x: -624,
    y: 290,
    width: 624,
    height: 400
  })
  const small = { ...area, width: 540, height: 320 }
  expect(chatBounds(badge, small)).toEqual(small)
})

it('keeps the single-line bar beside the face on a second display', () => {
  expect(chatBounds({ ...badge, x: -52, y: 690, width: 48 }, area, 544, 80)).toEqual({
    x: -544,
    y: 610,
    width: 544,
    height: 80
  })
})

it('reads visible X11 window bounds at display scale and excludes minimized windows', () => {
  const info = `
    Absolute upper-left X:  -1200
    Absolute upper-left Y:  30
    Width: 1000
    Height: 840
    Map State: IsViewable`
  expect(x11Rect(info, 2)).toEqual({ x: -600, y: 15, width: 500, height: 420 })
  expect(x11Rect(info.replace('IsViewable', 'IsUnMapped'), 2)).toBeUndefined()
  expect(() => x11Rect('Map State: IsViewable', 2)).toThrow()
})
