import { expect, it, vi } from 'vitest'
import { windowToCapture } from './mac-window'

vi.mock('electron', () => ({}))

const hexbot = {
  id: 1,
  pid: process.pid,
  layer: 0,
  regular: true,
  X: 0,
  Y: 0,
  Width: 800,
  Height: 600,
  name: 'Hexbot',
  title: 'Chat'
}
const other = { ...hexbot, pid: process.pid + 1, id: 2, name: 'Notes', title: 'Trip' }
const front = { ...other, id: 3, X: -900, layer: 3 }
const strip = { ...front, id: 4, Height: 25 }
const windows = [hexbot, strip, { ...front, regular: false }, front, other]

it('the menu skips Hexbot and system overlays but keeps floating app windows', () => {
  expect(windowToCapture(windows, hexbot.pid, 'recent')).toBe(front)
  expect(windowToCapture([hexbot], hexbot.pid, 'recent')).toBeUndefined()
})

it('the shortcut only takes the foreground app, never the app behind it', () => {
  expect(windowToCapture(windows, other.pid, 'active')).toBe(front)
  expect(windowToCapture(windows, hexbot.pid, 'active')).toBe(hexbot)
  expect(windowToCapture(windows, process.pid + 2, 'active')).toBeUndefined()
})

it('the floating bot needs another app in front and never substitutes the last one', () => {
  expect(windowToCapture(windows, other.pid, 'external')).toBe(front)
  expect(windowToCapture(windows, hexbot.pid, 'external')).toBeUndefined()
  expect(windowToCapture(windows, process.pid + 2, 'external')).toBeUndefined()
})
