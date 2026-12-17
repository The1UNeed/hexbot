// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import { SystemAvoidsKeyboard } from '../ui/Screen'
import { useDockInsets } from '../ui/useKeyboard'

type Frame = { screenY: number; height: number }
const phone = vi.hoisted(() => ({
  platform: { OS: 'ios' },
  frame: { y: 0, height: 852 },
  covered: false,
  metrics: vi.fn<() => Frame | undefined>(),
  listeners: new Map<string, (event: { endCoordinates: Frame }) => void>()
}))

vi.mock('react-native', () => ({
  Platform: phone.platform,
  Keyboard: {
    metrics: phone.metrics,
    scheduleLayoutAnimation: vi.fn(),
    addListener: (name: string, listener: (event: { endCoordinates: Frame }) => void) => {
      phone.listeners.set(name, listener)
      return { remove: () => phone.listeners.delete(name) }
    }
  }
}))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaFrame: () => phone.frame,
  useSafeAreaInsets: () => ({ bottom: 34 })
}))
vi.mock('../ui/Layer', () => ({ useCovered: () => phone.covered }))
vi.mock('../ui/Screen', async () => ({
  SystemAvoidsKeyboard: (await import('react')).createContext(false)
}))

afterEach(() => {
  cleanup()
  phone.platform.OS = 'ios'
  phone.frame.height = 852
  phone.covered = false
  phone.metrics.mockReset()
  expect(phone.listeners.size).toBe(0)
})

function keyboard(name: string, screenY: number, height: number) {
  act(() => phone.listeners.get(name)!({ endCoordinates: { screenY, height } }))
}

it('keeps the chat above the iPhone keyboard as it changes height and closes', () => {
  const { result } = renderHook(() => useDockInsets(8))
  expect(result.current).toEqual({ bottom: 34, keyboardInset: 0 })
  keyboard('keyboardWillShow', 543, 309)
  expect(result.current).toEqual({ bottom: 8, keyboardInset: 309 })
  keyboard('keyboardWillChangeFrame', 493, 359)
  expect(result.current).toEqual({ bottom: 8, keyboardInset: 359 })
  keyboard('keyboardWillHide', 852, 359)
  expect(result.current).toEqual({ bottom: 34, keyboardInset: 0 })
  keyboard('keyboardWillChangeFrame', 852, 309)
  expect(result.current).toEqual({ bottom: 34, keyboardInset: 0 })
  keyboard('keyboardWillChangeFrame', 0, 0)
  expect(result.current).toEqual({ bottom: 34, keyboardInset: 0 })
})

it('handles a keyboard already open from Search and a sheet taking it over', () => {
  phone.metrics.mockReturnValue({ screenY: 543, height: 309 })
  const { result, rerender } = renderHook(() => useDockInsets(8))
  expect(result.current.keyboardInset).toBe(309)
  phone.covered = true
  rerender()
  expect(result.current).toEqual({ bottom: 34, keyboardInset: 0 })
  phone.covered = false
  rerender()
  expect(result.current.keyboardInset).toBe(309)
})

it('only lifts Search by the space Android has not already removed', () => {
  phone.platform.OS = 'android'
  const { result, rerender } = renderHook(() => useDockInsets(10))
  keyboard('keyboardDidShow', 543, 275)
  expect(result.current).toEqual({ bottom: 10, keyboardInset: 309 })
  phone.frame.height = 543
  rerender()
  expect(result.current).toEqual({ bottom: 10, keyboardInset: 0 })
  keyboard('keyboardDidHide', 852, 0)
  expect(result.current).toEqual({ bottom: 34, keyboardInset: 0 })
})

it('leaves keyboard avoidance to SwiftUI in a split column', () => {
  const { result } = renderHook(() => useDockInsets(8), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(SystemAvoidsKeyboard.Provider, { value: true }, children)
  })
  keyboard('keyboardWillShow', 543, 309)
  expect(result.current).toEqual({ bottom: 8, keyboardInset: 0 })
})
