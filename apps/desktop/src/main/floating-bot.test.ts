import { expect, it, vi } from 'vitest'
import { activeSource } from './active-window'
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

it('encodes only the exact foreground window and never falls back to a screen or a neighbour', () => {
  const source = (id: string) => ({
    id,
    name: 'Trip notes',
    thumbnail: { isEmpty: () => false, toDataURL: vi.fn(() => id) }
  })
  const display = source('screen:20:0')
  const other = source('window:201:0')
  const front = source('window:20:0')
  const sources = [display, other, front] as unknown as Electron.DesktopCapturerSource[]
  expect(activeSource(20, sources)).toMatchObject({ app: 'Trip notes', image: front.id })
  expect(() => activeSource(2, sources)).toThrow()
  front.thumbnail.isEmpty = () => true
  expect(() => activeSource(20, sources)).toThrow()
  expect(front.thumbnail.toDataURL).toHaveBeenCalledOnce()
  expect(display.thumbnail.toDataURL).not.toHaveBeenCalled()
  expect(other.thumbnail.toDataURL).not.toHaveBeenCalled()
})
