// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { HomeScreen, type HomeScreenProps } from '../screens/HomeScreen'
import type { ConnectionState } from '../screens/types'

vi.mock('react-native', async () => {
  const { createElement } = await import('react')
  const view = ({ children }: { children?: ReactNode }) => createElement('div', null, children)
  return {
    View: view, Pressable: view, Modal: () => null,
    TextInput: ({ onChangeText, testID }: { onChangeText: (text: string) => void; testID: string }) =>
      createElement('input', { 'data-testid': testID, onInput: (e: { target: EventTarget }) => onChangeText((e.target as HTMLInputElement).value) }), RefreshControl: () => null,
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    FlatList: ({
      ListEmptyComponent,
      ListFooterComponent,
      ListHeaderComponent,
      data
    }: {
      ListEmptyComponent?: ReactNode
      ListFooterComponent?: ReactNode
      ListHeaderComponent?: ReactNode
      data: unknown[]
    }) => createElement('div', null, ListHeaderComponent, data.length ? null : ListEmptyComponent, ListFooterComponent)
  }
})
vi.mock('@expo/vector-icons', () => ({ Ionicons: () => null }))
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
vi.mock('../ui', async () => {
  const { createElement } = await import('react')
  const view = ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('div', { 'data-testid': testID }, children)
  return {
    Text: view, Screen: view, Glass: view, IconButton: () => null, radius: {},
    FloatingBar: view, ScrollSurface: view, SoftEdges: view, FLOAT_GAP: 8, useFloatHeight: () => [0, () => undefined], useUnderBar: () => 0,
    BotFace: () => null, PersonFace: () => null, RoomFace: () => null,
    ContextMenu: () => null, Field: () => null, ModalSheet: () => null,
    Banner: ({ message, testID }: { message: string; testID: string }) =>
      createElement('div', { 'data-testid': testID }, message),
    Button: ({ label, testID }: { label: string; testID: string }) =>
      createElement('button', { 'data-testid': testID }, label),
    Group: ({ children, title }: { children?: ReactNode; title: string }) => createElement('div', null, title, children),
    Row: ({ onPress, subtitle, testID, title }: { onPress: () => void; subtitle: string; testID: string; title: string }) =>
      createElement('button', { 'data-testid': testID, onClick: onPress }, title, ' | ', subtitle),
    EmptyState: ({ action, message, testID, title }: { action?: ReactNode; message?: string; testID: string; title: string }) =>
      createElement('div', { 'data-testid': testID }, title, message, action),
    formatListTime: () => '', useDockInsets: (gap: number) => ({ bottom: gap, keyboardInset: 0 }), useTheme: () => ({}), HIT: 44
  }
})
afterEach(cleanup)

const home = (state: ConnectionState, extra: Partial<HomeScreenProps> = {}) =>
  render(createElement(HomeScreen, {
    conversations: [], onOpen: vi.fn(), onOpenSettings: vi.fn(), onNewBot: vi.fn(),
    daemon: { name: 'Mac-mini.local', address: 'mac-mini.local:9119', via: 'lan', state },
    ...extra
  }))

it('does not call an unreachable daemon empty or offer to add HexBot to it', () => {
  home('offline')
  expect(screen.getByTestId('home-connection').textContent).toBe(
    'Cannot reach Mac-mini.local. It may be asleep or off the network.'
  )
  expect(screen.getByTestId('home-waiting-daemon').textContent).toContain('Nothing loaded yet')
  expect(screen.queryByTestId('home-empty')).toBeNull()
  expect(screen.queryByText('Add HexBot')).toBeNull()
})

it('offers HexBot once a connected daemon has no bots', () => {
  home('connected', {
    notificationsPrompt: { onClose: vi.fn(), onEnable: vi.fn() },
    onOpenLibrary: vi.fn(),
    primaryChoice: { onAdd: vi.fn() }
  })
  expect(screen.getByTestId('home-empty').textContent).toBe('No bots yetAdd HexBot')
  expect(screen.queryByTestId('home-library')).toBeNull()
  expect(screen.queryByTestId('home-notifications')).toBeNull()
  expect(screen.getByTestId('home-empty-primary').textContent).toBe('Add HexBot')
  expect(screen.queryByTestId('home-waiting-daemon')).toBeNull()
})

it('finds what was said and shared in every chat and room, and opens it there', async () => {
  vi.useFakeTimers()
  const nothing = { files: [], messages: [], more: false, visuals: [] }
  const message = { at: 1, author: null, bot: 'owl', id: '3', section_id: 'c1', snippet: 'Read my lease' }
  const file = { at: 2, author: 'me', id: '4', name: 'lease.pdf', path: '/out/lease.pdf', room_id: 'r1' }
  const onSearch = vi.fn(async (query: string) =>
    query === 'lease' ? { ...nothing, files: [file], messages: [message] } : nothing
  )
  const onOpenFound = vi.fn()
  home('connected', {
    conversations: [
      { id: 'owl', kind: 'bot', name: 'Owl', preview: 'About the zebra' },
      { id: 'r1', kind: 'room', name: 'Garden' }
    ],
    onOpenFound,
    onSearch
  })
  const type = async (text: string) => {
    const input = screen.getByTestId('home-search') as HTMLInputElement
    await act(async () => {
      input.value = text
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  try {
    await type('lease')
    expect(screen.getByTestId('home-searching').textContent).toBe('Searching…')
    await act(async () => vi.runAllTimersAsync())
    expect(screen.getByTestId('found-message-0').textContent).toBe('Owl | You: Read my lease')
    expect(screen.getByTestId('found-file-0').textContent).toBe('lease.pdf | Garden')
    screen.getByTestId('found-file-0').click()
    expect(onOpenFound).toHaveBeenCalledWith(file)
    // The daemon looks through what was said, so the last line of a row does not count as its name.
    await type('zebra')
    await act(async () => vi.runAllTimersAsync())
    expect(screen.getByTestId('home-no-results').textContent).toContain('Nothing matches "zebra"')
    // A name shows at once, with the search still running under it.
    await type('ówl')
    expect(screen.getByText('Searching…')).toBeTruthy()
    expect(screen.queryByTestId('home-searching')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})
