// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import { FloatingBar, PhoneHeader, ScrollSurface, SoftEdges } from '../ui/EdgeFade'

const theme = vi.hoisted(() => ({ reduceTransparency: false, background: '#ffffff' }))

vi.mock('expo', () => ({
  requireOptionalNativeModule: () => ({}),
  requireNativeView:
    (_module: string, name: string) =>
    ({
      children,
      edge,
      pointerEvents
    }: {
      children: ReactNode
      edge?: string
      pointerEvents?: string
    }) =>
      createElement(
        'div',
        { 'data-view': name, 'data-edge': edge, 'data-pointer': pointerEvents },
        children
      )
}))
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  StyleSheet: { create: (style: object) => style },
  View: ({ pointerEvents }: { pointerEvents: string }) =>
    createElement('div', { 'data-fade': pointerEvents })
}))
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 54 }) }))
vi.mock('react-native-screens/experimental', () => ({
  ScrollViewMarker: ({
    scrollEdgeEffects
  }: {
    scrollEdgeEffects: { top: string; bottom: string }
  }) =>
    createElement('div', {
      'data-effects': [scrollEdgeEffects.top, scrollEdgeEffects.bottom].join(' ')
    })
}))
vi.mock('../ui/Badge', () => ({ withAlpha: (color: string) => color }))
vi.mock('../ui/Glass', () => ({ glassMaterial: 'liquid' }))
vi.mock('../ui/theme', () => ({ useTheme: () => theme }))
vi.mock('../ui/Screen', async () => ({
  SystemAvoidsKeyboard: (await import('react')).createContext(false)
}))

afterEach(() => {
  cleanup()
  theme.reduceTransparency = false
})

function chat(inverted: boolean) {
  const bar = createElement(FloatingBar, { edge: 'top', size: 118 }, 'Back')
  const list = createElement(SoftEdges, { inverted, children: createElement('div') })
  const dock = createElement(FloatingBar, { edge: 'bottom', size: 90 }, 'Message')
  return createElement(
    PhoneHeader.Provider,
    { value: { bar, height: 110 } },
    createElement(ScrollSurface, null, list, dock)
  )
}

it('keeps the blur off the inverted transcript and uses a fade with Reduce Transparency', () => {
  const { container, rerender } = render(chat(false))
  const surface = container.querySelector('[data-view="ScrollSurface"]')!
  expect(surface.querySelector(':scope > [data-effects="soft soft"]')).toBeTruthy()
  expect(surface.querySelector('[data-view="TranscriptEdges"]')).toBeNull()

  rerender(chat(true))
  expect(
    surface.querySelector(
      ':scope > [data-effects="hidden hidden"] + [data-view="TranscriptEdges"][data-pointer="none"]'
    )
  ).toBeTruthy()
  expect(surface.querySelector('[data-edge="top"]')?.textContent).toBe('Back')
  expect(surface.querySelector('[data-edge="bottom"]')?.textContent).toBe('Message')
  expect(surface.querySelector('[data-fade]')).toBeNull()

  theme.reduceTransparency = true
  rerender(chat(true))
  expect(surface.querySelectorAll('[data-edge]')).toHaveLength(0)
  expect(surface.querySelectorAll('[data-fade="none"]')).toHaveLength(2)

  theme.reduceTransparency = false
  rerender(chat(true))
  expect(surface.querySelectorAll('[data-edge]')).toHaveLength(2)
})
