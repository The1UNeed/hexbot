import { expect, it, vi } from 'vitest'
import { palettes } from '../ui/theme'
import { visualDocument, visualHeight } from './visual'

vi.mock('react-native', () => ({ Platform: { select: () => 'Menlo' } }))

it('uses the chart palette and the chosen appearance for labels and controls', () => {
  const page = '<svg><text>42</text></svg>'
  const light = visualDocument(page, palettes.light)
  const dark = visualDocument(page, palettes.dark)
  expect(light).toContain(`--chart-1:${palettes.light.chart[0]}`)
  expect(light).toContain('color-scheme:light')
  expect(dark).toContain('color-scheme:dark')
  expect(dark).toContain('fill:currentColor')
  // The first series needs more contrast on the dark card's raised surfaces.
  expect(dark).toContain('--chart-1:')
  expect(dark).not.toContain(`--chart-1:${palettes.dark.chart[0]}`)
})

it('installs the visual policy before bot content and rejects CSS injection into the theme', () => {
  const document = visualDocument('<script>fetch("https://daemon")</script>', {
    ...palettes.light,
    text: '</style><script>bad</script>'
  })
  expect(document.indexOf('Content-Security-Policy')).toBeLessThan(document.indexOf('fetch('))
  expect(document).toContain('connect-src data: blob:')
  expect(document).toContain("form-action 'none'")
  expect(document).not.toContain('bad')
})

it('puts the theme and the page defaults ahead of the page, so its own CSS wins', () => {
  const document = visualDocument(
    '<!DOCTYPE html><html><head><style>body{padding:0}</style></head><body><p>Hi</p></body></html>',
    palettes.dark
  )
  expect(document.startsWith('<!doctype html>')).toBe(true)
  expect(document.match(/<!doctype/gi)).toHaveLength(1)
  expect(document).toContain(`:root{--background:${palettes.dark.surface};`)
  expect(document).toContain('body{margin:0}')
  expect(document).toContain('body{padding:16px}')
  expect(document.indexOf('padding:16px')).toBeLessThan(document.indexOf('body{padding:0}'))
  // The page is not nested in a body of ours.
  expect(document).not.toMatch(/<body>\s*<html>/)
})

it('measures inline pages only, after the policy and before bot code', () => {
  const html = '<script>draw()</script>'
  const page = visualDocument(html, palettes.light, true)
  expect(page.indexOf('Content-Security-Policy')).toBeLessThan(page.indexOf('ResizeObserver'))
  expect(page.indexOf('ResizeObserver')).toBeLessThan(page.indexOf('draw()'))
  expect(page).not.toContain('body{padding:')
  expect(visualDocument(html, palettes.light)).not.toContain('ResizeObserver')
})

it('accepts only valid sizing messages from the sandbox or the native bridge', () => {
  const size = (height: unknown) => ({ method: 'ui/notifications/size-changed', params: { height } })
  expect(visualHeight(size(123.3))).toBe(124)
  expect(visualHeight(JSON.stringify(size(2400)))).toBe(2400)
  for (const height of [null, '123', 0, -5, Infinity, NaN]) {
    expect(visualHeight(size(height))).toBeUndefined()
  }
  expect(visualHeight('not JSON')).toBeUndefined()
  expect(visualHeight({ method: 'ui/open-link', params: { height: 100 } })).toBeUndefined()
})
