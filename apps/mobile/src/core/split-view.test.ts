// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import { SplitView } from '../shell/SplitView'

const { pass, state } = vi.hoisted(() => ({
  pass: ({ children }: { children?: ReactNode }) => children ?? null,
  state: { select: vi.fn() }
}))

vi.mock('@expo/ui/swift-ui', () => ({
  Button: () => null,
  Host: pass,
  NavigationDestination: pass,
  NavigationSplitView: Object.assign((props: object) => pass(props), { Detail: pass, Sidebar: pass }),
  NavigationStack: pass,
  RNHostView: pass,
  Toolbar: Object.assign((props: object) => pass(props), { Content: pass, Item: pass }),
  ToolbarItem: pass
}))
vi.mock('@expo/ui/swift-ui/modifiers', () => {
  const modifier = () => ({})
  return {
    accessibilityLabel: modifier,
    disabled: modifier,
    ignoreSafeArea: modifier,
    navigationBarTitleDisplayMode: modifier,
    navigationTitle: modifier,
    onAppear: modifier,
    onDisappear: modifier,
    tint: modifier
  }
})
vi.mock('react-native', () => ({
  ScrollView: pass,
  StyleSheet: { create: (styles: object) => styles },
  View: pass
}))
vi.mock('react-native-safe-area-context', () => ({ SafeAreaProvider: pass }))
vi.mock('../screens', () => ({
  AccountFace: () => null,
  accountLabel: () => '',
  chatActions: () => [],
  ChatTitle: () => null,
  DaemonSwitch: () => null,
  HomeScreen: () => null
}))
vi.mock('../ui', () => ({
  EmptyState: () => null,
  SoftEdges: pass,
  SystemAvoidsKeyboard: { Provider: pass },
  TopFade: () => null,
  useCovered: () => false,
  useTheme: () => ({ scheme: 'light' })
}))
// The open chat beside the list, as App provides it.
vi.mock('../../App', () => ({
  useAppScreens: () => ({
    chat: createElement('div', { 'data-testid': 'chat' }),
    chatProps: { title: 'Owl' },
    homeProps: {},
    keepPanels: () => {},
    panels: [],
    renderPanel: () => null,
    select: state.select,
    selected: 'bot-owl'
  })
}))

afterEach(cleanup)

it('leaves the open chat alone when a narrower window takes the split view away', () => {
  vi.useFakeTimers()
  const view = render(createElement(SplitView))
  // Narrowing swaps it for the phone's stack, which shows the same chat.
  view.unmount()
  act(() => vi.advanceTimersByTime(1000))
  expect(state.select).not.toHaveBeenCalled()
  vi.useRealTimers()
})
