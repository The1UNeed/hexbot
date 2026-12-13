// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { VisualFrame } from '../VisualFrame.native'

vi.mock('react-native', () => ({ Alert: {}, Linking: {} }))
vi.mock('react-native-webview', () => ({
  WebView: ({
    source,
    onLoad,
    onContentProcessDidTerminate
  }: {
    source: { html: string }
    onLoad: () => void
    onContentProcessDidTerminate: () => void
  }) => createElement('button', { onClick: onContentProcessDidTerminate, onFocus: onLoad }, source.html)
}))
vi.mock('../ui', () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) =>
    createElement('button', { onClick: onPress }, label)
}))

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it('offers reload on a silent stall and lets a slow page finish without remounting', () => {
  vi.useFakeTimers()
  render(createElement(VisualFrame, { document: 'Sales chart', title: 'Sales' }))
  const first = screen.getByText('Sales chart')
  act(() => vi.advanceTimersByTime(12_000))
  fireEvent.click(screen.getByText('Reload visual'))
  const next = screen.getByText('Sales chart')
  expect(next).not.toBe(first)
  act(() => vi.advanceTimersByTime(12_000))
  expect(screen.getByText('Reload visual')).toBeTruthy()
  fireEvent.focus(next)
  expect(screen.queryByText('Reload visual')).toBeNull()
  expect(screen.getByText('Sales chart')).toBe(next)
})

it('can restore the local page if iOS reclaims its WebView, without a crash loop', () => {
  render(createElement(VisualFrame, { document: 'Sales chart', title: 'Sales' }))
  const first = screen.getByText('Sales chart')
  fireEvent.click(first)
  const second = screen.getByText('Sales chart')
  expect(second).not.toBe(first)
  fireEvent.click(second)
  fireEvent.click(screen.getByText('Reload visual'))
  expect(screen.getByText('Sales chart')).not.toBe(second)
})
