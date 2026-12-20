import { describe, expect, it, vi } from 'vitest'
import { cursorPage } from './computer-cursor'

vi.mock('electron', () => ({}))

describe('Computer Use cursor', () => {
  it('only draws local shapes and colors', () => {
    const untrusted = '"><iframe src="https://example.org">'
    expect(cursorPage({ color: untrusted, shape: untrusted, png: untrusted })).toBe(cursorPage({}))
  })
})
