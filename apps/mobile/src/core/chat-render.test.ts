// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import * as Clipboard from 'expo-clipboard'
import { createElement, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { MarkdownText, type ResolveTag } from '../MarkdownText'
import { chatActions, ChatScreen } from '../screens/ChatScreen'
import type { ChatScreenProps } from '../screens/ChatScreen'
import type { ChatItem, DraftStore } from '../screens/types'
import * as messageTextModule from './message-text'
import { formatDayDivider } from '../ui/format'

const nativeAnim = vi.hoisted(() => ({
  reduceMotion: false,
  timingCalls: [] as { toValue: number; duration: number; useNativeDriver?: boolean }[],
  loopStarts: 0,
  loopStops: 0
}))

const renderedList = vi.hoisted(() => vi.fn())
// FlatList's native windowing is irrelevant here; exercise every production row.
vi.mock('react-native', async () => {
  const { createElement } = await import('react')
  // Keep fills and heights in the DOM to check bubbles and reserved media space.
  const fill = (style: unknown): string | undefined =>
    [style].flat(Infinity).reduce<string | undefined>(
      (found, part) => (part as { backgroundColor?: string } | null)?.backgroundColor ?? found,
      undefined
    )
  const view = ({ children, style, testID }: { children?: ReactNode; style?: unknown; testID?: string }) =>
    createElement('div', {
      'data-fill': fill(style),
      'data-testid': testID,
      style: { height: Object.assign({}, ...[style].flat(Infinity)).height }
    }, children)
  class MockValue {
    value: number
    constructor(initial: number) {
      this.value = initial
    }
    setValue(next: number) {
      this.value = next
    }
  }
  const composite = (onStart?: () => void, onStop?: () => void) => ({
    start: () => onStart?.(),
    stop: () => onStop?.()
  })
  return {
    View: view, ScrollView: view,
    Text: ({ children, onPress, style, testID }: { children?: ReactNode; onPress?: () => void; style?: unknown; testID?: string }) =>
      createElement('div', { 'data-fill': fill(style), 'data-testid': testID, onClick: onPress }, children),
    Image: ({ source, onError, onLoad }: { source: { uri: string }; onError: () => void; onLoad: () => void }) =>
      createElement('img', { src: source.uri, onError, onLoad }),
    AccessibilityInfo: {
      isReduceMotionEnabled: () => Promise.resolve(nativeAnim.reduceMotion),
      addEventListener: () => ({ remove: () => {} })
    },
    Animated: {
      Value: MockValue,
      View: view,
      timing: (_val: unknown, config: { toValue: number; duration: number; useNativeDriver?: boolean }) => {
        nativeAnim.timingCalls.push(config)
        return composite()
      },
      sequence: () => composite(),
      parallel: () => composite(),
      loop: () =>
        composite(
          () => {
            nativeAnim.loopStarts += 1
          },
          () => {
            nativeAnim.loopStops += 1
          }
        )
    },
    // A long press, as a context menu: the one gesture the DOM has for it.
    Pressable: ({ accessibilityLabel, accessibilityRole, children, onLongPress, onPress, onPressIn, onPressOut, testID }: { accessibilityLabel?: string; accessibilityRole?: string; children?: ReactNode; onLongPress?: () => void; onPress?: () => void; onPressIn?: () => void; onPressOut?: () => void; testID?: string }) =>
      createElement('div', { 'aria-label': accessibilityLabel, role: accessibilityRole, 'data-testid': testID, onClick: onPress, onContextMenu: onLongPress, onMouseDown: onPressIn, onMouseUp: onPressOut }, children),
    // The message menu is a modal; closed, it draws nothing.
    Modal: ({ children, visible }: { children?: ReactNode; visible?: boolean }) =>
      visible ? createElement('div', null, children) : null,
    // The sheet's read-only text says what is selected in it.
    TextInput: ({ onChangeText, onSelectionChange, testID, value }: { onChangeText?: (next: string) => void; onSelectionChange?: (event: unknown) => void; testID?: string; value?: string }) =>
      testID === 'select-text-body'
        ? createElement('textarea', {
            'data-testid': testID,
            readOnly: true,
            value,
            onSelect: ({ currentTarget }: { currentTarget: HTMLTextAreaElement }) =>
              onSelectionChange?.({ nativeEvent: { selection: { end: currentTarget.selectionEnd, start: currentTarget.selectionStart } } })
          })
        : testID === 'chat-input'
          ? createElement('input', {
              'data-testid': testID,
              value: value ?? '',
              onChange: (event: { target: { value: string } }) => onChangeText?.(event.target.value)
            })
          : null,
    Alert: { alert: vi.fn() },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Platform: { OS: 'ios' },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    FlatList: (props: { data: { id: string }[]; renderItem: (input: unknown) => ReactNode }) => {
      renderedList(props)
      return createElement('div', null, props.data.map((item, index) =>
        createElement('div', { key: item.id }, props.renderItem({ item, index }))))
    }
  }
})
vi.mock('@expo/vector-icons', () => ({ Ionicons: () => null }))
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }))
vi.mock('../ui/PluginIcon', () => ({ PluginIcon: () => null }))
const audio = vi.hoisted(() => ({
  currentStatus: { duration: 0, error: null },
  isLoaded: true,
  addListener: vi.fn((_event: string, _listener: (status: { error: string | null }) => void) => ({ remove: vi.fn() }))
}))
vi.mock('expo-audio', () => ({
  useAudioPlayer: () => audio, useAudioPlayerStatus: () => audio.currentStatus,
  setAudioModeAsync: vi.fn()
}))
const video = vi.hoisted(() => ({
  play: vi.fn(),
  status: 'loading',
  addListener: vi.fn((_event: string, _listener: (event: { status: string }) => void) => ({ remove: vi.fn() }))
}))
vi.mock('expo-video', () => ({ useVideoPlayer: () => video, VideoView: () => null }))
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
vi.mock('../ui', async () => {
  const { createElement } = await import('react')
  const format = await import('../ui/format')
  const view = ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('div', { 'data-testid': testID }, children)
  const text = ({
    accessibilityElementsHidden,
    children,
    testID,
    variant
  }: {
    accessibilityElementsHidden?: boolean
    children?: ReactNode
    testID?: string
    variant?: string
  }) =>
    createElement(
      'div',
      {
        'aria-hidden': accessibilityElementsHidden ? 'true' : undefined,
        'data-testid': testID,
        'data-variant': variant
      },
      children
    )
  return {
    ...format,
    Text: text, Screen: view, Glass: view, TopBar: () => null,
    FloatingBar: view, ScrollSurface: view, SoftEdges: view, FLOAT_GAP: 8, useFloatHeight: () => [0, () => undefined], useUnderBar: () => 0,
    BotFace: () => null, RoomFace: () => null, LoadingFace: () => null,
    Button: ({ accessibilityLabel, onPress, disabled, busy }: { accessibilityLabel?: string; onPress?: () => void; disabled?: boolean; busy?: boolean }) =>
      createElement('button', { 'aria-label': accessibilityLabel, onClick: onPress, disabled: disabled || busy }),
    IconButton: ({ disabled, onPress, testID }: { disabled?: boolean; onPress?: () => void; testID?: string }) =>
      createElement('i', { 'aria-disabled': Boolean(disabled), 'data-testid': testID, onClick: onPress }),
    Banner: () => null,
    NoticeStack: ({ notices }: { notices: { title: string; actions: { label: string; onPress: () => void }[] }[] }) =>
      createElement('div', null, notices[0].title,
        ...notices[0].actions.map(action => createElement('button', { onClick: action.onPress }, action.label))),
    useDockInsets: (gap: number) => ({ bottom: gap, keyboardInset: 0 }), useTheme: () => ({ fill: '#eeeeee', hairline: '#dddddd' }),
    bubbleFill: () => 'grey', faceColor: () => null, faceWash: () => 'grey', withAlpha: () => 'grey', radius: {}, mono: 'monospace',
    Field: () => null, HIT: 44, useCover: () => {},
    ModalSheet: ({ action, children, testID, visible }: { action?: { disabled?: boolean; onPress: () => void }; children?: ReactNode; testID?: string; visible: boolean }) =>
      visible
        ? createElement('div', { 'data-testid': testID },
            action && createElement('i', { 'aria-disabled': Boolean(action.disabled), 'data-testid': `${testID}-action`, onClick: action.onPress }),
            children)
        : null
  }
})
afterEach(cleanup)

it('requests one page when two scroll events arrive before the loading state renders', async () => {
  const load = vi.fn(async () => {})
  render(createElement(ChatScreen, {
    title: 'Owl', items: [{ kind: 'message', id: 'one', role: 'bot', text: 'Hello' }],
    hasEarlier: true, onLoadEarlier: load, onSend: vi.fn(), onApprove: vi.fn()
  }))
  const { onScroll } = renderedList.mock.lastCall![0]
  const scroll = (y: number) =>
    onScroll({ nativeEvent: { contentOffset: { y }, contentSize: { height: 1000 }, layoutMeasurement: { height: 500 } } })
  await act(async () => {
    scroll(450)
    scroll(500)
  })
  expect(load).toHaveBeenCalledTimes(1)
})

it('waits for a pull on a short transcript and retries a failed page without reopening the chat', async () => {
  const load = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(undefined)
  const reconnect = vi.fn()
  render(createElement(ChatScreen, {
    title: 'Owl', items: [{ kind: 'message', id: 'one', role: 'bot', text: 'Hello' }],
    hasEarlier: true, onLoadEarlier: load, onRetry: reconnect, onSend: vi.fn(), onApprove: vi.fn()
  }))
  const list = () => renderedList.mock.lastCall![0]
  const pull = () => {
    list().onTouchStart({ nativeEvent: { touches: [{ pageY: 30 }] } })
    list().onTouchMove({ nativeEvent: { touches: [{ pageY: 60 }] } })
  }
  list().onLayout({ nativeEvent: { layout: { height: 500 } } })
  list().onContentSizeChange(390, 250)
  list().onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 250 }, layoutMeasurement: { height: 500 } } })
  expect(load).not.toHaveBeenCalled()
  act(pull)
  const retry = await screen.findByRole('button', { name: 'Retry' })
  list().onContentSizeChange(390, 350)
  act(pull)
  expect(load).toHaveBeenCalledTimes(1)
  fireEvent.click(retry)
  expect(load).toHaveBeenCalledTimes(2)
  expect(reconnect).not.toHaveBeenCalled()
  expect(screen.queryByText('Couldn’t load earlier messages')).toBeNull()
})

it('shows text during an interrupted image load and reuses the decoded image on reconnect', async () => {
  const items: ChatItem[] = [{
    kind: 'message', id: 'made', role: 'bot', text: 'Your report is ready.',
    attachments: [{ id: 'a', kind: 'image', name: 'sales.png', path: '/art/sales.png', dimensions: { width: 640, height: 320 } }]
  }]
  const props = { title: 'Owl', items, onSend: vi.fn(), onApprove: vi.fn() }
  let finish!: (value: string) => void
  const stalled = () => new Promise<string>(resolve => { finish = resolve })
  const view = render(createElement(ChatScreen, props))
  const words = screen.getByText('Your report is ready.')
  const frame = screen.getByTestId('chat-media-frame-a')
  expect(screen.queryByTestId('chat-file-a')).toBeNull()
  const height = frame.style.height
  expect(height).toBe('120px')
  expect(frame.contains(screen.getByText('Loading image…'))).toBe(true)
  view.rerender(createElement(ChatScreen, { ...props, loadMedia: stalled }))
  expect(frame.contains(screen.getByTestId('chat-media-loading'))).toBe(true)
  const fresh = vi.fn(async () => 'https://daemon.test/new')
  view.rerender(createElement(ChatScreen, { ...props, loadMedia: fresh }))
  const image = await screen.findByRole('img')
  expect(frame.contains(screen.getByTestId('chat-media-loading'))).toBe(true)
  fireEvent.load(image)
  expect(screen.queryByTestId('chat-media-loading')).toBeNull()
  expect(frame.contains(image)).toBe(true)
  expect(frame.style.height).toBe(height)
  await act(async () => finish('https://daemon.test/old'))
  const next = vi.fn(async () => 'https://daemon.test/again')
  view.rerender(createElement(ChatScreen, { ...props, loadMedia: next }))
  expect(next).not.toHaveBeenCalled()
  expect(image.getAttribute('src')).toBe('https://daemon.test/new')
  expect(screen.getByText('Your report is ready.')).toBe(words)
})

it('replaces an expired local photo with the daemon copy and bounds automatic retries', async () => {
  const items: ChatItem[] = [{
    kind: 'message', id: 'sent', role: 'user', text: 'Picture',
    attachments: [{ id: 'a', kind: 'image', name: 'a.png', path: '/a.png', uri: 'file:///tmp/a.png' }]
  }]
  const load = vi.fn(async () => 'https://daemon.test/a')
  vi.useFakeTimers()
  try {
    render(createElement(ChatScreen, {
      title: 'Owl', items, loadMedia: load, onSend: vi.fn(), onApprove: vi.fn()
    }))
    expect(load).not.toHaveBeenCalled()
    fireEvent.error(screen.getByRole('img'))
    await act(() => vi.advanceTimersByTimeAsync(1000))
    expect(screen.getByRole('img').getAttribute('src')).toBe('https://daemon.test/a')
    fireEvent.error(screen.getByRole('img'))
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(load).toHaveBeenCalledOnce()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reload a.png' })) })
    expect(load).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

it('renders only the streaming row per delta, and refreshes historical rows when the bot face changes', () => {
  const history: ChatItem[] = Array.from({ length: 60 }, (_, i) => ({
    kind: 'message', id: `history-${i}`, role: 'bot', text: `Finished ${i}`
  }))
  const renderText = vi.fn((item: Extract<ChatItem, { kind: 'message' }>) => createElement('span', null, item.text))
  const props: ChatScreenProps = {
    title: 'Owl', face: { name: 'Owl' }, items: history,
    onSend: vi.fn(), onApprove: vi.fn(), renderMessageText: renderText
  }
  const view = render(createElement(ChatScreen, props))
  expect(renderText).toHaveBeenCalledTimes(60)
  let live: ChatItem = { kind: 'message', id: 'streaming', role: 'bot', text: 'token', streaming: true }
  view.rerender(createElement(ChatScreen, { ...props, items: [...history, live] }))
  renderText.mockClear()
  for (let i = 0; i < 5; i++) {
    live = { ...live, text: `${live.text}token` }
    view.rerender(createElement(ChatScreen, { ...props, items: [...history, live] }))
  }
  expect(renderText).toHaveBeenCalledTimes(5)
  renderText.mockClear()
  view.rerender(createElement(ChatScreen, { ...props, face: { name: 'Renamed Owl' }, items: [...history, live] }))
  expect(renderText).toHaveBeenCalledTimes(61)
})

it('resolves tags with the message speaker without re-parsing unchanged MarkdownText rows during typing or streaming', () => {
  const opened: Array<{ handle: string; speaker?: string }> = []
  const resolveTag: ResolveTag = (tag, speaker) =>
    tag.kind === 'bot'
      ? { label: tag.handle.toUpperCase(), onPress: () => opened.push({ handle: tag.handle, speaker }) }
      : null
  const renderMessageText: NonNullable<ChatScreenProps['renderMessageText']> = item =>
    item.text
      ? createElement(MarkdownText, { resolveTag, selectable: false, speaker: item.speaker, text: item.text })
      : null
  const history: ChatItem[] = Array.from({ length: 20 }, (_, i) => ({
    kind: 'message', id: `h-${i}`, role: 'bot', speaker: i % 2 ? 'fox' : 'owl', text: `Check @bio on item ${i}`
  }))
  let draftValue = ''
  const listeners = new Set<() => void>()
  const draftStore: DraftStore = {
    get: () => draftValue,
    set: next => {
      const updated = typeof next === 'function' ? next(draftValue) : next
      if (updated === draftValue) return
      draftValue = updated
      for (const listener of listeners) listener()
    },
    subscribe: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
  const parseSpy = vi.spyOn(messageTextModule, 'parseMessage')
  try {
    const props: ChatScreenProps = {
      title: 'Owl', face: { name: 'Owl' }, items: history, draftStore,
      onDraftChange: next => draftStore.set(next), onSend: vi.fn(), onApprove: vi.fn(), renderMessageText
    }
    const view = render(createElement(ChatScreen, props))
    expect(parseSpy).toHaveBeenCalledTimes(20)

    // Typing into the scoped draft store updates only the composer, never re-rendering the list or parsing messages.
    parseSpy.mockClear()
    renderedList.mockClear()
    const input = screen.getByTestId('chat-input') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.change(input, { target: { value: 'hello world' } })
    expect(input.value).toBe('hello world')
    expect(renderedList).not.toHaveBeenCalled()
    expect(parseSpy).not.toHaveBeenCalled()

    // Streaming deltas parse only the streaming row; unchanged historical bubbles never re-parse.
    let live: ChatItem = { kind: 'message', id: 'live', role: 'bot', speaker: 'owl', text: 'a', streaming: true }
    view.rerender(createElement(ChatScreen, { ...props, items: [...history, live] }))
    parseSpy.mockClear()
    for (let i = 0; i < 4; i++) {
      live = { ...live, text: `${live.text}b` }
      view.rerender(createElement(ChatScreen, { ...props, items: [...history, live] }))
    }
    expect(parseSpy).toHaveBeenCalledTimes(4)

    // Changing the bot face forces every MessageBubble to re-call renderMessageText;
    // memo(MarkdownText) still skips re-rendering and re-parsing unchanged historical rows.
    parseSpy.mockClear()
    view.rerender(createElement(ChatScreen, { ...props, face: { name: 'Renamed Owl' }, items: history }))
    expect(parseSpy).not.toHaveBeenCalled()

    // Even when resolveTag changes (forcing MarkdownText to re-render), parseMessage stays cached per text.
    const nextOpened: Array<{ handle: string; speaker?: string }> = []
    const nextResolveTag: ResolveTag = (tag, speaker) =>
      tag.kind === 'bot'
        ? { label: tag.handle.toUpperCase(), onPress: () => nextOpened.push({ handle: tag.handle, speaker }) }
        : null
    const nextRenderMessageText: NonNullable<ChatScreenProps['renderMessageText']> = item =>
      item.text
        ? createElement(MarkdownText, {
            resolveTag: nextResolveTag,
            selectable: false,
            speaker: item.speaker,
            text: item.text
          })
        : null
    parseSpy.mockClear()
    view.rerender(
      createElement(ChatScreen, {
        ...props,
        face: { name: 'Renamed Owl' },
        items: history,
        renderMessageText: nextRenderMessageText
      })
    )
    expect(parseSpy).not.toHaveBeenCalled()

    // Tags resolve with each row's speaker using the latest resolver.
    const bioTags = screen.getAllByText('BIO')
    fireEvent.click(bioTags[0]!)
    fireEvent.click(bioTags[1]!)
    expect(opened).toEqual([])
    expect(nextOpened).toEqual([
      { handle: 'bio', speaker: 'fox' },
      { handle: 'bio', speaker: 'owl' }
    ])
  } finally {
    parseSpy.mockRestore()
  }
})

it('divides the chat between days and after quiet spells, not between quick messages', () => {
  const start = new Date(2026, 9, 26, 10, 12).getTime()
  const at = (minutes: number) => start + minutes * 60_000
  const message = (id: string, role: 'bot' | 'user', minutes: number): ChatItem => ({
    kind: 'message', id, role, text: id, createdAt: at(minutes)
  })
  const items = [
    message('Spawn a Biology bot', 'user', 0),
    message('Biology is ready.', 'bot', 2),
    // A restored step with no words neither divides nor resets the quiet spell.
    { kind: 'message', id: 'step', role: 'bot', text: '', createdAt: at(30) } as ChatItem,
    message('One more thing', 'user', 12),
    message('Your summative is due today.', 'bot', 180),
    message('Still not started.', 'bot', 24 * 60),
    { kind: 'message', id: 'live', role: 'bot', text: 'Writing', streaming: true } as ChatItem
  ]
  render(createElement(ChatScreen, {
    title: 'Owl', face: { name: 'Owl' }, items, onSend: vi.fn(), onApprove: vi.fn()
  }))
  expect([0, 180, 24 * 60].map(minutes => screen.getByText(formatDayDivider(at(minutes))))).toHaveLength(3)
  for (const minutes of [2, 12, 30]) expect(screen.queryByText(formatDayDivider(at(minutes)))).toBeNull()
})

it('turns a plugin off for the checked bots in one answer', async () => {
  const onApprove = vi.fn()
  const items: ChatItem[] = [{
    kind: 'approval', id: 'batch', request: {
      requestId: 'batch', choices: ['once', 'deny'],
      form: {
        kind: 'plugin', action: 'disable', id: 'skill:pdf', name: 'pdf', bot: 'Math, English',
        bots: [{ name: 'math', label: 'Math' }, { name: 'en', label: 'English' }], fields: []
      }
    }
  }]
  render(createElement(ChatScreen, { title: 'HexBot', items, onSend: vi.fn(), onApprove }))
  fireEvent.click(screen.getByText('Math'))
  const buttons = screen.getByTestId('plugin-batch').querySelectorAll('button')
  expect(buttons).toHaveLength(2)
  await act(async () => { fireEvent.click(buttons[0]!) })
  expect(onApprove).toHaveBeenCalledTimes(1)
  expect(onApprove.mock.calls[0]).toContainEqual({ bots: ['en'], provider: null, values: {} })
})

it('shows a plugin card and a sign-in card in the chat, folded until opened', () => {
  const approval = (id: string, form: NonNullable<Extract<ChatItem, { kind: 'approval' }>['request']['form']>): ChatItem => ({
    kind: 'approval', id, request: { requestId: id, choices: ['once', 'deny'], form }
  })
  render(createElement(ChatScreen, {
    title: 'HexBot', items: [
      approval('ap-1', {
        kind: 'plugin', action: 'setup', id: 'connector:notion', name: 'Notion', bot: 'HexBot',
        description: 'Read and write pages and databases in your workspace.', icon: 'notion',
        fields: [{ key: 'NOTION_API_KEY', label: 'Notion API key', set: false }]
      }),
      approval('ap-2', {
        kind: 'plugin', action: 'enable', id: 'skill:pdf', name: 'pdf', bot: 'Researcher', other: true, fields: []
      }),
      approval('ap-3', { kind: 'sign_in', site: 'app.schoology.com', title: 'Schoology' })
    ],
    onSend: vi.fn(), onApprove: vi.fn()
  }))
  expect(screen.getByText('Notion')).toBeTruthy()
  expect(screen.getByText('Read and write pages and databases in your workspace.')).toBeTruthy()
  // Setup folds its keys behind Connect; turning on for another bot says which.
  expect(screen.queryByText('Notion API key')).toBeNull()
  expect(screen.getByText('For Researcher')).toBeTruthy()
  expect(screen.getByText('Schoology')).toBeTruthy()
  expect(screen.getByText('app.schoology.com')).toBeTruthy()
})

it("puts a chat's bar buttons in reading order, with a profile or settings icon", () => {
  const base = { items: [], onSend() {}, onApprove() {}, title: 'Owl' }
  const bot = chatActions({ ...base, onOpenSearch() {}, onOpenComputer() {}, onOpenSettings() {} })
  expect(bot.map(a => [a.key, a.systemImage])).toEqual([
    ['search', 'magnifyingglass'],
    ['computer', 'desktopcomputer'],
    ['settings', 'person.crop.circle']
  ])
  const room = chatActions({ ...base, members: [], onOpenSearch() {}, onOpenSettings() {} })
  expect(room.map(a => [a.key, a.systemImage, a.label])).toEqual([
    ['search', 'magnifyingglass', 'Search'],
    ['settings', 'gearshape', 'Room settings']
  ])
})

it('waits for the cached chat to open, then reads only the recording selected', async () => {
  const load = vi.fn().mockResolvedValue('file:///sample')
  const items: ChatItem[] = [
    {
      kind: 'message', id: 'sent', role: 'user', text: 'Watch this',
      attachments: [
        { id: 'v', kind: 'video', name: 'clip.mp4', path: '/a/clip.mp4' },
        { id: 'f', kind: 'file', name: 'notes.txt', path: '/a/notes.txt' }
      ]
    },
    {
      kind: 'message', id: 'made', role: 'bot', text: '',
      attachments: [{ id: 'a', kind: 'audio', name: 'voice.mp3', path: '/art/voice.mp3' }]
    }
  ]
  const props = { title: 'Owl', face: { name: 'Owl' }, items, onSend: vi.fn(), onApprove: vi.fn() }
  const view = render(createElement(ChatScreen, props))
  expect(screen.queryByRole('button', { name: 'Load voice.mp3' })).toBeNull()
  expect(screen.queryByTestId('chat-file-a')).toBeNull()
  expect(screen.queryByTestId('chat-file-v')).toBeNull()
  const audioFrame = screen.getByTestId('chat-media-frame-a')
  const videoFrame = screen.getByTestId('chat-media-frame-v')
  const height = videoFrame.style.height
  expect(parseFloat(height)).toBeGreaterThan(0)
  expect(audioFrame.contains(screen.getByText('Loading audio…'))).toBe(true)
  expect(videoFrame.contains(screen.getByText('Loading video…'))).toBe(true)
  const poster = 'data:image/jpeg;base64,/9j/'
  const loadThumbnail = vi.fn().mockResolvedValue(poster)
  view.rerender(createElement(ChatScreen, { ...props, loadMedia: load, loadThumbnail }))
  expect((await screen.findByRole('img')).getAttribute('src')).toBe(poster)
  await act(async () => {
    fireEvent.error(screen.getByRole('img'))
  })
  expect(screen.queryByRole('img')).toBeNull()
  expect(loadThumbnail.mock.calls).toEqual([['/a/clip.mp4']])
  expect(screen.queryByTestId('chat-video')).toBeNull()
  expect(load).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Load voice.mp3' }))
  expect(audioFrame.contains(await screen.findByTestId('chat-audio'))).toBe(true)
  expect(load.mock.calls).toEqual([['/art/voice.mp3', 'a']])
  const clip = screen.getByRole('button', { name: 'Load clip.mp4' })
  expect(videoFrame.contains(clip)).toBe(true)
  fireEvent.click(clip)
  const player = await screen.findByTestId('chat-video')
  expect(videoFrame.contains(player)).toBe(true)
  expect(videoFrame.style.height).toBe(height)
  expect(screen.getByText('Loading video…')).toBeDefined()
  const [, report] = video.addListener.mock.lastCall!
  act(() => report({ status: 'readyToPlay' }))
  expect(screen.queryByTestId('chat-media-loading')).toBeNull()
  expect(video.play).toHaveBeenCalledOnce()
  const reconnect = vi.fn(async () => 'file:///replacement')
  view.rerender(createElement(ChatScreen, { ...props, loadMedia: reconnect, loadThumbnail }))
  await waitFor(() => expect(screen.getByTestId('chat-video')).not.toBe(player))
  const [, replacement] = video.addListener.mock.lastCall!
  act(() => replacement({ status: 'readyToPlay' }))
  expect(video.play).toHaveBeenCalledOnce()
  act(() => replacement({ status: 'error' }))
  expect(videoFrame.contains(screen.getByRole('button', { name: 'Reload clip.mp4' }))).toBe(true)
  // The card cuts the name before its extension, so the extension always shows, and names the kind.
  expect(['notes', '.txt', 'Text'].map(text => screen.getByText(text).textContent)).toEqual([
    'notes',
    '.txt',
    'Text'
  ])
})

it('requests a fresh media link after the native player reports a failed stream', async () => {
  const load = vi.fn(async () => 'https://daemon.test/api/media/' + 'b'.repeat(32))
  const items: ChatItem[] = [{
    kind: 'message', id: 'made', role: 'bot', text: '',
    attachments: [{ id: 'a', kind: 'audio', name: 'voice.mp3', path: '/art/voice.mp3' }]
  }]
  render(createElement(ChatScreen, {
    title: 'Owl', items, loadMedia: load, onSend: vi.fn(), onApprove: vi.fn()
  }))
  fireEvent.click(screen.getByRole('button', { name: 'Load voice.mp3' }))
  await screen.findByTestId('chat-audio')
  const [, report] = audio.addListener.mock.lastCall!
  act(() => {
    report({ error: 'HTTP 410' })
    report({ error: null })
  })
  const retry = await screen.findByRole('button', { name: 'Reload voice.mp3' })
  expect(load).toHaveBeenCalledTimes(1)
  fireEvent.click(retry)
  expect(await screen.findByTestId('chat-audio')).toBeDefined()
  expect(load).toHaveBeenCalledTimes(2)
})

it('a long press on a message replies to it, copies it whole or opens it to select any part', () => {
  const recall = vi.fn()
  const quote = vi.fn()
  const items: ChatItem[] = [
    { kind: 'message', id: 'mine', role: 'user', text: 'When is **it** due?' },
    {
      kind: 'message', id: 'reply', role: 'bot',
      text: 'The [Biology final draft](https://school.example/a/1) is due **November 24**.\n\nNotion still shows November 20.'
    }
  ]
  const props = {
    title: 'School', face: { name: 'School' }, items, onSend: vi.fn(), onApprove: vi.fn(),
    renderMessageText: (item: { text: string }) => createElement('span', null, item.text), recallId: 'mine', onRecall: recall
  }
  const view = render(createElement(ChatScreen, { ...props, onQuote: quote }))
  const plain = 'The Biology final draft (https://school.example/a/1) is due November 24.\n\nNotion still shows November 20.'
  const press = (id: string, choice?: string) => {
    fireEvent.contextMenu(screen.getByTestId(`chat-message-${id}`))
    const offered = screen.getAllByRole('menuitem').map(item => item.textContent)
    fireEvent.click(choice ? screen.getByTestId(`message-menu-${choice}`) : screen.getByTestId('message-menu-backdrop'))
    return offered
  }

  // No history row yet, so nothing to react to.
  expect(press('reply', 'copy')).toEqual(['Reply', 'Copy', 'Select text'])
  expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith(plain)
  press('reply', 'reply')
  expect(quote).toHaveBeenLastCalledWith(
    { handle: undefined, name: 'School' },
    'The Biology final draft is due November 24. Notion still shows November 20.'
  )

  // Every paragraph in one place, as the bubble reads; the selected words can be added alone.
  expect(screen.queryByTestId('select-text')).toBeNull()
  press('reply', 'select-text')
  const body = screen.getByTestId<HTMLTextAreaElement>('select-text-body')
  expect(body.value).toBe(plain)
  expect(screen.getByTestId('select-text-action').getAttribute('aria-disabled')).toBe('true')
  body.setSelectionRange(4, 23)
  fireEvent.select(body)
  fireEvent.click(screen.getByTestId('select-text-action'))
  expect(quote).toHaveBeenLastCalledWith({ handle: undefined, name: 'School' }, 'Biology final draft')

  // Your own words are copied as you wrote them, and the latest can still be recalled.
  expect(press('mine', 'copy')).toEqual(['Reply', 'Copy', 'Select text', 'Recall'])
  expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith('When is **it** due?')
  press('mine', 'recall')
  expect(recall).toHaveBeenCalledWith('mine')
  press('mine')
  expect(recall).toHaveBeenCalledTimes(1)

  // Where you can only read, there is nothing to reply to.
  view.rerender(createElement(ChatScreen, { ...props, archived: true, onQuote: quote }))
  expect(press('reply')).toEqual(['Copy', 'Select text'])
})

it('keeps a quote over the composer, needs words to send it, and draws it in the sent message', () => {
  const remove = vi.fn()
  const items: ChatItem[] = [
    { kind: 'message', id: 'mine', role: 'user', text: '> **Owl**\n> The ferry costs $24.\n\nAnd on Sunday?' }
  ]
  render(createElement(ChatScreen, {
    title: 'Owl', face: { name: 'Owl' }, items, onSend: vi.fn(), onApprove: vi.fn(), onRemoveComment: remove,
    comments: [{ id: 'q', message: true, name: 'Owl', note: '', quote: 'The museum opens at 10.' }]
  }))

  const bubble = screen.getByTestId('chat-message-mine')
  expect(within(bubble).getByTestId('chat-quote').textContent).toBe('OwlThe ferry costs $24.')
  expect(bubble.textContent).not.toContain('>')
  expect(bubble.textContent).toContain('And on Sunday?')

  expect(screen.getByTestId('chat-quote-chip').textContent).toContain('The museum opens at 10.')
  expect(screen.getByTestId('chat-send').getAttribute('aria-disabled')).toBe('true')
  fireEvent.change(screen.getByTestId('chat-input'), { target: { value: 'When?' } })
  expect(screen.getByTestId('chat-send').getAttribute('aria-disabled')).not.toBe('true')
  fireEvent.click(screen.getByTestId('chat-quote-remove'))
  expect(remove).toHaveBeenCalledWith('q')
})

it('offers reactions on a bot\'s message that can take one, and takes yours back from its chip', () => {
  const react = vi.fn()
  const items: ChatItem[] = [
    { kind: 'message', id: 'mine', role: 'user', text: 'Thanks!', reactions: [{ emoji: '🎉', mine: false }] },
    { kind: 'message', id: 'reply', role: 'bot', text: 'Booked the **9am**.', rowId: 'a2', reactions: [{ emoji: '👍', mine: true }] },
    // Not read back from history yet: no row to name, so no emoji.
    { kind: 'message', id: 'unsaved', role: 'bot', text: 'One more thing.' }
  ]
  render(createElement(ChatScreen, {
    title: 'Owl', face: { name: 'Owl' }, items, onSend: vi.fn(), onApprove: vi.fn(),
    renderMessageText: item => createElement('span', null, item.text), onReact: react
  }))

  expect(screen.queryByTestId('message-menu')).toBeNull()
  fireEvent.contextMenu(screen.getByTestId('chat-message-reply'))
  expect(screen.getByTestId('message-menu')).toBeTruthy()
  fireEvent.click(screen.getByTestId('message-react-❤️'))
  expect(react).toHaveBeenLastCalledWith('a2', '❤️')
  expect(screen.queryByTestId('message-menu')).toBeNull()

  // The menu still copies the message as its bubble reads.
  fireEvent.contextMenu(screen.getByTestId('chat-message-reply'))
  fireEvent.click(screen.getByTestId('message-menu-copy'))
  expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith('Booked the 9am.')

  // Your chip takes your reaction back; the bot's on your message does nothing.
  const chips = (id: string) => screen.getByTestId(`chat-reactions-${id}`).firstElementChild!
  fireEvent.click(chips('reply'))
  expect(react).toHaveBeenLastCalledWith('a2', '👍')
  react.mockClear()
  fireEvent.click(chips('mine'))
  expect(react).not.toHaveBeenCalled()

  fireEvent.contextMenu(screen.getByTestId('chat-message-unsaved'))
  expect(screen.queryByTestId('message-react-👍')).toBeNull()
  expect(screen.getByTestId('message-menu-copy')).toBeTruthy()
})

it('says what the bot is doing in two parts, and marks a bot it messaged', () => {
  const thread = vi.fn()
  const items: ChatItem[] = [
    { kind: 'ask', id: 'ask-1', before: 'Messaged', after: '', name: 'Biology', face: { name: 'Biology' }, bot: 'biology', peer: 'hexbot' },
    { kind: 'ask', id: 'ask-2', before: '', after: 'helped', name: 'A teammate' }
  ]
  render(createElement(ChatScreen, {
    title: 'HexBot', face: { name: 'HexBot' }, items, onSend: vi.fn(), onApprove: vi.fn(),
    waiting: { label: { object: 'Taobao', verb: 'Opening' }, mood: 'computer' }, onOpenThread: thread
  }))
  expect(screen.getByTestId('chat-waiting').textContent).toBe('Opening Taobao')
  const askRow = screen.getByTestId('chat-ask-ask-1')
  const visibleTexts = [...askRow.querySelectorAll('[data-variant]')].filter(
    el => el.getAttribute('aria-hidden') !== 'true'
  )
  expect(visibleTexts.map(el => el.textContent)).toEqual(['Messaged', 'Biology'])
  // Hidden sizer reserves the widest scaled label ("Message from") with the same caption style.
  const sizer = askRow.querySelector('[aria-hidden="true"]')
  expect(sizer?.textContent).toBe('Message from')
  expect(sizer?.getAttribute('data-variant')).toBe('caption')
  // The name sits bare, with no pill around the face, until it is pressed.
  const pill = screen.getByTestId('chat-ask-pill-ask-1')
  expect(pill.getAttribute('data-fill')).toBe('transparent')
  fireEvent.mouseDown(askRow)
  expect(pill.getAttribute('data-fill')).toBe('#eeeeee')
  fireEvent.mouseUp(askRow)
  expect(pill.getAttribute('data-fill')).toBe('transparent')
  // A row with nothing to open never shows a pill.
  fireEvent.mouseDown(screen.getByTestId('chat-ask-ask-2'))
  expect(screen.getByTestId('chat-ask-pill-ask-2').getAttribute('data-fill')).toBe('transparent')
  fireEvent.click(askRow)
  expect(thread).toHaveBeenCalledWith('biology', 'hexbot')
  // Without the two bots' names there is no conversation to open.
  fireEvent.click(screen.getByTestId('chat-ask-ask-2'))
  expect(thread).toHaveBeenCalledTimes(1)
})

it('animates live ask rows with native opacity, settles smoothly, stays still for history, and respects Reduce Motion', async () => {
  nativeAnim.reduceMotion = false
  nativeAnim.timingCalls = []
  nativeAnim.loopStarts = 0
  nativeAnim.loopStops = 0

  // 1. Settled history ask starts completely still.
  const settledItem: ChatItem = {
    kind: 'ask',
    id: 'hist-1',
    before: 'Message from',
    after: '',
    name: 'Biology',
    bot: 'biology',
    peer: 'hexbot'
  }
  const histView = render(
    createElement(ChatScreen, {
      title: 'HexBot',
      face: { name: 'HexBot' },
      items: [settledItem],
      onSend: vi.fn(),
      onApprove: vi.fn()
    })
  )
  await act(async () => {
    await Promise.resolve()
  })
  expect(nativeAnim.loopStarts).toBe(0)
  expect(nativeAnim.timingCalls).toHaveLength(0)
  histView.unmount()

  // 2. Running ask pulses with native opacity, then settles smoothly when done.
  const runningItem: ChatItem = {
    kind: 'ask',
    id: 'live-1',
    before: 'Messaging',
    after: '',
    name: 'Biology',
    bot: 'biology',
    peer: 'hexbot',
    running: true
  }
  const view = render(
    createElement(ChatScreen, {
      title: 'HexBot',
      face: { name: 'HexBot' },
      items: [runningItem],
      onSend: vi.fn(),
      onApprove: vi.fn()
    })
  )
  await act(async () => {
    await Promise.resolve()
  })
  expect(nativeAnim.loopStarts).toBe(1)
  expect(nativeAnim.timingCalls.every(call => call.useNativeDriver === true)).toBe(true)

  const beforeSettleTimings = nativeAnim.timingCalls.length
  view.rerender(
    createElement(ChatScreen, {
      title: 'HexBot',
      face: { name: 'HexBot' },
      items: [{ ...runningItem, before: 'Message from', running: false }],
      onSend: vi.fn(),
      onApprove: vi.fn()
    })
  )
  expect(nativeAnim.loopStops).toBe(1)
  expect(nativeAnim.timingCalls.length).toBeGreaterThan(beforeSettleTimings)
  expect(nativeAnim.timingCalls.slice(beforeSettleTimings).every(c => c.useNativeDriver === true)).toBe(true)
  view.unmount()

  // 3. Reduce Motion disables both the live pulse and the settle transition.
  nativeAnim.reduceMotion = true
  nativeAnim.timingCalls = []
  nativeAnim.loopStarts = 0
  nativeAnim.loopStops = 0
  const reduced = render(
    createElement(ChatScreen, {
      title: 'HexBot',
      face: { name: 'HexBot' },
      items: [runningItem],
      onSend: vi.fn(),
      onApprove: vi.fn()
    })
  )
  await act(async () => {
    await Promise.resolve()
  })
  expect(nativeAnim.loopStarts).toBe(0)
  expect(nativeAnim.timingCalls).toHaveLength(0)
  reduced.rerender(
    createElement(ChatScreen, {
      title: 'HexBot',
      face: { name: 'HexBot' },
      items: [{ ...runningItem, before: 'Message from', running: false }],
      onSend: vi.fn(),
      onApprove: vi.fn()
    })
  )
  expect(nativeAnim.timingCalls).toHaveLength(0)
  nativeAnim.reduceMotion = false
})
