import { Ionicons } from '@expo/vector-icons'
import {
  type ComponentRef,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import * as Clipboard from 'expo-clipboard'
import {
  AccessibilityInfo,
  Animated,
  FlatList,
  type LayoutChangeEvent,
  type ListRenderItemInfo,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  useWindowDimensions,
  View
} from 'react-native'

import type { FileComment } from '../../../web/src/lib/file-comments'
import { explainError, FIX_LABELS } from '../../../web/src/lib/explain-error'
import { plainError } from '../../../web/src/lib/plain-error'
import { ownWords, replyWords, type Speaker, splitQuotes } from '../../../web/src/lib/quotes'
import { type ComposerTools, insertIntoDraft } from '../../../web/src/lib/composer-tools'
import type { SearchVisual } from '../../../web/src/lib/search'
import { VISUAL_MAX_HEIGHT } from '../../../web/src/lib/visual-style'
import type { WorkLabel } from '../../../web/src/lib/work-label'
import { visualDocument } from '../core/visual'
import { VisualFrame } from '../VisualFrame'
import { messageText } from '../core/message-text'

import {
  BotFace,
  LoadingFace,
  type BotStatus,
  bubbleFill,
  Button,
  FLOAT_GAP,
  FloatingBar,
  faceWash,
  dividesChat,
  type FaceMood,
  type FaceSource,
  formatDayDivider,
  Glass,
  IconButton,
  mono,
  palettes,
  NoticeStack,
  radius,
  RoomFace,
  Screen,
  ScrollSurface,
  SoftEdges,
  Text,
  useDockInsets,
  useFloatHeight,
  useTheme,
  useUnderBar,
  withAlpha
} from '../ui'
import type { AttachSource } from '../core/pickFile'
import type { Rpc } from '../core/types'
import { useVoice, VoiceBar, VoiceButton, type VoiceTarget } from './VoiceButton'
import { AttachMenu } from './AttachMenu'
import {
  CardResult,
  Lift,
  type Send,
  SendOrigin,
  useDraftOrigin,
  useSendOrigin,
  useUnroll
} from './ChatMotion'
import { FileCard } from './FileCard'
import { MediaAttachment } from './MediaAttachment'
import { MessageMenu } from './MessageMenu'
import { EmailDraftCard } from './EmailDraftCard'
import { PluginCard } from './PluginCard'
import { SelectTextSheet } from './SelectTextSheet'
import { SignInCard } from './SignInCard'
import { VaultSecretCard } from './VaultSecretCard'
import type {
  ApprovalChoice,
  ApprovalRequestView,
  AttachmentView,
  CardAnswer,
  ComposerAttachment,
  ChatItem,
  DraftStore
} from './types'

type MessageItem = Extract<ChatItem, { kind: 'message' }>

export interface ChatScreenProps {
  /** The bot's or the room's name. */
  title: string
  /** A line under the name, such as a room's members. */
  subtitle?: string | null
  /** The bot's face. Rooms pass `members` instead. */
  face?: FaceSource
  members?: FaceSource[]
  status?: BotStatus
  /** What the bot feels right now, worn over its status for a moment. */
  emotion?: FaceMood

  /** The transcript, oldest first. */
  items: ChatItem[]
  /**
   * A bot is working and writing nothing right now: what it does, in two parts
   * ("Opening" "Taobao"), and the face that goes with it. `computer` is a
   * moving pointer.
   */
  waiting?: { label: WorkLabel; mood?: FaceMood; who?: FaceSource | null } | null
  /** A turn is running. With `onStop`, a room's, the composer offers Stop until there is text. */
  busy?: boolean

  onSend: (text: string) => void
  onStop?: () => void
  /** Leave out to hide the attach button. Its menu offers photos, the camera and files. */
  onAttach?: (source: AttachSource | DataTransfer) => void
  loadTools?: () => Promise<ComposerTools>
  attachments?: ComposerAttachment[]
  onRemoveAttachment?: (id: string) => void
  /** Opens a file that finished uploading, to preview it. */
  onOpenAttachment?: (id: string) => void
  /** Tries a failed upload again. */
  onRetryAttachment?: (id: string) => void
  /** Quotes and comments left on files, which go with the next message. */
  comments?: FileComment[]
  onRemoveComment?: (id: string) => void
  /** Opens the file a comment is on. */
  onOpenComment?: (comment: FileComment) => void
  /** The bot waits on a question: comments alone can't send until it is answered. */
  holdComments?: boolean
  /** Controlled draft; leave both out to let the screen keep it. */
  draft?: string
  /** Scoped draft store; isolates keystroke re-renders inside the composer. */
  draftStore?: DraftStore
  onDraftChange?: (text: string) => void
  /** The microphone button beside Send. Leave out to hide it. */
  voice?: VoiceTarget
  /** Turn off sending while offline; the composer says why. */
  sendDisabledReason?: string | null

  onOpenSettings?: () => void
  /** Opens Settings, Providers, the fix a refused provider key names. */
  onOpenProviders?: () => void

  onApprove: (
    requestId: string,
    choice: ApprovalChoice,
    answer?: CardAnswer
  ) => Promise<unknown> | void
  /** Lets a plugin card run a subscription sign-in, such as SuperGrok for X search. */
  rpc?: Rpc
  /** Your message Recall can take back; a long press on it offers Recall. */
  recallId?: string | null
  onRecall?: (id: string) => void
  /**
   * Leaves your emoji on a bot's message, by its history row; the same emoji
   * again takes it back. A long press on such a message offers it; a bot's
   * own chat only.
   */
  onReact?: (rowId: string, emoji: string) => void
  /** Adds words of a message to the next one; a long press on a message offers it as Reply. */
  onQuote?: (from: Speaker, words: string) => void
  /** Opens the conversation in which `peer` asked `bot`; the ask row opens it. */
  onOpenThread?: (bot: string, peer: string, sectionId?: string) => void

  archived?: boolean
  onUnarchive?: () => void
  /** A room that is a Discord channel: its face carries Discord's mark. */
  discord?: boolean
  /** Replies go somewhere else, such as a room that is a Discord channel: no composer. */
  elsewhere?: { text: string; actionLabel: string; onAction: () => void } | null

  /** The history is still on its way: show the face loading, not an empty chat. */
  opening?: boolean
  hasEarlier?: boolean
  loadingEarlier?: boolean
  onLoadEarlier?: () => Promise<void>

  error?: string | null
  /**
   * The bot whose turn the error stopped: its card then says what happened in
   * plain words (`explainError`). Without it the error is the heading.
   */
  errorBot?: string
  /** When the error happened, in milliseconds. */
  errorAt?: number
  onRetry?: () => void
  onDismissError?: () => void

  /** Draw a message's text yourself, such as with a Markdown renderer. */
  renderMessageText?: (item: MessageItem) => ReactNode
  /**
   * A file the daemon keeps, as a URI to play; a bot's own chat only. `id` is
   * the message's file, so a file shared again after a change is read again.
   */
  loadMedia?: (path: string, id: string) => Promise<string>
  loadThumbnail?: (path: string) => Promise<string | undefined>
  /** Opens the bots' computer on its own card; the button shows only with this. */
  onOpenComputer?: () => void
  /** A bot is acting on the computer, or you paused them: the button shows a dot. */
  computerLive?: boolean
  /** Opens a visual item from the transcript. */
  onOpenVisual?: (visual: SearchVisual) => void
  /** Previews a file the daemon keeps; its card opens it only with this. */
  onOpenFile?: (file: AttachmentView) => void
  /** Opens search in this conversation; the button shows only with this. */
  onOpenSearch?: () => void
  /** Opens a bot's chat's Recent files; the button shows only with this. */
  onOpenFiles?: () => void
  /** A message search found: the transcript scrolls to it and marks it. A new nonce shows it again. */
  focus?: { id: string; nonce: number } | null
  /** Under the empty state of a new chat, such as the model it will use. */
  intro?: ReactNode
  /** A card above the composer the chat needs answered before the next message, such as a new model. */
  notice?: ReactNode
}

type Entry = ChatItem | { id: string; kind: 'waiting' }
type ListEntry = { id: string; entry: Entry; continued: boolean }
const waitingEntry: Entry = { id: 'waiting', kind: 'waiting' }
const entryKey = (item: ListEntry) => item.id

/** One button in a chat's native bar. */
export interface BarAction {
  key: string
  label: string
  accessibilityLabel: string
  /** An SF Symbol on iOS. */
  systemImage:
    | 'desktopcomputer'
    | 'desktopcomputer.and.arrow.down'
    | 'doc.on.doc'
    | 'gearshape'
    | 'magnifyingglass'
    | 'person.crop.circle'
  /** Drawn in the info colour, such as while a bot uses the computer. */
  live?: boolean
  onPress: () => void
}

/**
 * The buttons a chat puts in the system's bar, in reading order: Search, the
 * chat's files, the bots' computer, and the profile or room settings. iOS moves them into the
 * side rail on the closed iPhone Duo, top to bottom in the same order. Each
 * shows only when the screen offers it.
 */
export function chatActions(props: ChatScreenProps): BarAction[] {
  const room = !!props.members
  const actions: BarAction[] = []

  if (props.onOpenSearch) {
    actions.push({
      accessibilityLabel: room ? 'Search this room' : 'Search this chat',
      key: 'search',
      label: 'Search',
      onPress: props.onOpenSearch,
      systemImage: 'magnifyingglass'
    })
  }

  if (props.onOpenFiles) {
    actions.push({
      accessibilityLabel: 'Recent files',
      key: 'files',
      label: 'Files',
      onPress: props.onOpenFiles,
      systemImage: 'doc.on.doc'
    })
  }

  if (props.onOpenComputer) {
    actions.push({
      accessibilityLabel: "Your bots' computer",
      key: 'computer',
      label: 'Computer',
      live: props.computerLive,
      onPress: props.onOpenComputer,
      systemImage: props.computerLive ? 'desktopcomputer.and.arrow.down' : 'desktopcomputer'
    })
  }

  if (props.onOpenSettings) {
    actions.push({
      accessibilityLabel: room ? 'Room settings' : `Edit ${props.title}`,
      key: 'settings',
      label: room ? 'Room settings' : 'Profile',
      onPress: props.onOpenSettings,
      systemImage: room ? 'gearshape' : 'person.crop.circle'
    })
  }

  return actions
}

/** The chat's face and name for the system's bar; a press opens the profile or room settings. */
export function ChatTitle(props: ChatScreenProps) {
  const { face, members, onOpenSettings, status, subtitle, title } = props
  const room = !!members
  const theme = useTheme()

  return (
    <Pressable
      accessibilityHint={
        onOpenSettings ? (room ? 'Opens the room settings' : 'Opens the profile') : undefined
      }
      accessibilityLabel={title}
      accessibilityRole={onOpenSettings ? 'button' : 'header'}
      disabled={!onOpenSettings}
      onPress={onOpenSettings}
      style={({ pressed }) => [styles.titleButton, { opacity: pressed ? 0.7 : 1 }]}
      testID="chat-title"
    >
      <Glass
        interactive={!!onOpenSettings}
        radius={24}
        // The Discord mark hangs off the face's corner; room for it inside the capsule.
        style={[styles.titlePill, room && props.discord && styles.titlePillDiscord]}
      >
        {room ? (
          <RoomFace
            discord={props.discord}
            members={members}
            name={title}
            outline={theme.chrome}
            size={30}
            status={status}
          />
        ) : (
          <BotFace
            {...(face ?? { name: title })}
            mood={props.emotion}
            name={title}
            size={30}
            status={status}
          />
        )}
        <View style={styles.titleText}>
          <Text numberOfLines={1} variant="subhead">
            {title}
          </Text>
          {subtitle ? (
            <Text numberOfLines={1} tone="muted" variant="caption">
              {subtitle}
            </Text>
          ) : null}
        </View>
      </Glass>
    </Pressable>
  )
}

/**
 * One conversation: a bot's chat or a room. Bot messages sit on soft grey
 * bubbles on the left, yours on ink bubbles on the right. Tool use folds into
 * one quiet line per run, and approvals stop the transcript with a card.
 *
 * The route supplies the header using `ChatTitle` and `chatActions`.
 */
export const ChatScreen = memo(function ChatScreen(props: ChatScreenProps) {
  const sendOrigin = useRef<Send | null>(null)
  const screen = (
    <Screen edges={['left', 'right']} testID="chat-screen">
      <SendOrigin.Provider value={sendOrigin}>
        <ChatBody {...props} />
      </SendOrigin.Provider>
    </Screen>
  )

  if (Platform.OS !== 'web') return screen
  // React Native Web's View does not forward browser drop events.
  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      onDragOver={event => event.preventDefault()}
      onDrop={event => {
        event.preventDefault()
        if (!props.archived && !props.elsewhere && event.dataTransfer.types.includes('Files'))
          props.onAttach?.(event.dataTransfer)
      }}
    >
      {screen}
    </div>
  )
})

/** The transcript and the composer. */
function ChatBody(props: ChatScreenProps) {
  const {
    archived,
    busy,
    face,
    hasEarlier,
    items,
    loadingEarlier,
    members,
    onLoadEarlier,
    opening,
    title,
    waiting
  } = props
  const room = !!members
  // A failed page belongs to its place in the conversation. Retry that page
  // without reconnecting and reopening the chat at the newest message.
  const first = items[0]?.id
  const [failedBefore, setFailedBefore] = useState<string>()
  const history = useRef({ offset: 0, height: 0, content: Infinity, touch: Infinity, pending: false })
  const loadEarlier = async () => {
    // Another scroll event can arrive before loadingEarlier renders.
    if (!onLoadEarlier || history.current.pending) return
    history.current.pending = true
    setFailedBefore(undefined)
    try {
      await onLoadEarlier()
    } catch {
      setFailedBefore(first)
    } finally {
      history.current.pending = false
    }
  }
  const canLoadEarlier = hasEarlier && !loadingEarlier && failedBefore !== first
  const retryEarlier = !props.error && hasEarlier && failedBefore && failedBefore === first
  const error = retryEarlier ? 'Couldn’t load earlier messages' : props.error
  const onRetry = retryEarlier ? loadEarlier : props.onRetry
  const onDismissError = retryEarlier ? () => setFailedBefore(undefined) : props.onDismissError
  // A stopped turn's error, in plain words and with where its fix is.
  const explained = props.error && props.errorBot ? explainError(props.error, props.errorBot) : null
  const theme = useTheme()
  const { bottom, keyboardInset } = useDockInsets(8)
  const top = useUnderBar()
  const [measuredDock, onDock] = useFloatHeight()
  // The message box's own row; anything above it in the dock is words.
  const [row, onRow] = useFloatHeight()
  // Before the composer is measured, keep the last message clear of where it will be.
  const dockHeight = measuredDock || 56 + bottom
  const clear = { paddingBottom: dockHeight + FLOAT_GAP, paddingTop: top + FLOAT_GAP }

  // Inverted list: newest first, so the view starts at the bottom and stays there.
  const entries = useMemo<ListEntry[]>(() => {
    const list: ListEntry[] = []
    // The last message with something to show; a step with no words or files draws nothing.
    let said: MessageItem | undefined
    // Whether the last thing drawn is the bot's own bubble or card, which a card joins.
    let botLast = false
    for (const [index, entry] of items.entries()) {
      const previous = items[index - 1]
      const shown =
        entry.kind === 'message' && Boolean(entry.text || entry.attachments?.length || entry.error)
      // Between days and after a quiet spell, a divider says when.
      const at = shown ? (entry.createdAt ?? 0) : 0
      const divided = dividesChat(said ? (said.createdAt ?? 0) : undefined, at)
      if (divided)
        list.push({
          id: `day-${entry.id}`,
          entry: { kind: 'day', id: `day-${entry.id}`, at },
          continued: false
        })
      if (shown) said = entry
      list.push({
        id: entry.id,
        entry,
        continued:
          !divided &&
          (entry.kind === 'approval'
            ? botLast
            : entry.kind === 'message' &&
              previous?.kind === 'message' &&
              previous.role === entry.role &&
              previous.author?.name === entry.author?.name)
      })
      if (shown) botLast = entry.role === 'bot' && !entry.error
      // An answered card is a line in the middle of the column, not the bot's card.
      else if (entry.kind !== 'message')
        botLast = entry.kind === 'approval' && !entry.request.decision
    }
    list.reverse()

    return waiting ? [{ id: 'waiting', entry: waitingEntry, continued: false }, ...list] : list
  }, [items, !!waiting])
  const fallbackFace = useMemo(() => face ?? { name: title }, [face, title])
  const list = useRef<FlatList<ListEntry>>(null)
  const [flash, setFlash] = useState<null | { id: string; nonce: number }>(null)
  const { focus } = props
  // The request itself, not its nonce: a new conversation starts nonces over.
  const shown = useRef<typeof focus>(null)
  // Scroll to what search found once per request, not on every new message.
  useEffect(() => {
    if (!focus || shown.current === focus) return
    let index = entries.findIndex(item => item.id === focus.id)
    if (index < 0) return
    const said = entries[index]!.entry
    // A message that only drew a visual shows nothing itself: the visual, just above it, does.
    if (
      said.kind === 'message' &&
      !(said.text || said.attachments?.length || said.error) &&
      entries[index + 1]?.entry.kind === 'visual'
    )
      index += 1
    shown.current = focus
    list.current?.scrollToIndex({ animated: true, index, viewPosition: 0.5 })
    setFlash({ ...focus, id: entries[index]!.id })
  }, [entries, focus])
  // Its own timer, so new messages arriving meanwhile cannot leave the mark on.
  useEffect(() => {
    if (!flash) return
    const timer = setTimeout(() => setFlash(null), 1600)
    return () => clearTimeout(timer)
  }, [flash])
  const {
    emotion,
    onApprove,
    onOpenFile,
    onOpenThread,
    onOpenVisual,
    onQuote,
    onReact,
    onRecall,
    recallId,
    renderMessageText,
    loadMedia,
    loadThumbnail,
    rpc
  } = props
  // The message a long press chose to select from; the sheet shows while it is set.
  const [selecting, setSelecting] = useState<null | { from: Speaker; text: string }>(null)
  // The message a long press chose; its menu shows while it is set.
  const [pressed, setPressed] = useState<null | {
    from: Speaker
    id: string
    mine?: string
    /** Its history row, when it can take a reaction. */
    rowId?: string
    /** What the bubble shows, and what the message was written as. */
    text: string
    source: string
  }>(null)
  // A quote waits in the composer, so a chat you can only read takes none.
  const reply = archived || props.elsewhere ? undefined : onQuote
  // Read at the press, so a message streaming in does not draw every row again.
  const latest = useRef(items)
  latest.current = items
  const pressMessage = useCallback(
    (id: string) => {
      const item = latest.current.find(
        (entry): entry is MessageItem => entry.kind === 'message' && entry.id === id
      )
      if (!item?.text) return
      setPressed({
        from:
          item.role === 'user'
            ? { name: 'Me' }
            : {
                handle: room && item.role === 'bot' ? item.speaker : undefined,
                name: item.author?.name ?? title
              },
        id,
        mine: item.reactions?.find(reaction => reaction.mine)?.emoji,
        rowId: item.role === 'bot' && !item.streaming ? item.rowId : undefined,
        source: item.text,
        // A bot's Markdown marks are drawn, not written.
        text:
          item.role === 'user' || !renderMessageText ? ownWords(item.text) : messageText(item.text)
      })
    },
    [renderMessageText, room, title]
  )
  const waitingLabel = waiting?.label
  const waitingMood = waiting?.mood
  const waitingWho = waiting?.who ?? (room ? null : fallbackFace)
  const renderItem = useCallback(
    ({ item: { entry, continued } }: ListRenderItemInfo<ListEntry>) => {
      const row = (
        <TranscriptEntry
          entry={entry}
          continued={continued}
          face={
            (entry.kind === 'message' || entry.kind === 'visual') && !room
              ? fallbackFace
              : undefined
          }
          room={room}
          onLongPress={entry.kind === 'message' ? pressMessage : undefined}
          renderText={entry.kind === 'message' ? renderMessageText : undefined}
          loadMedia={entry.kind === 'message' ? loadMedia : undefined}
          loadThumbnail={entry.kind === 'message' ? loadThumbnail : undefined}
          onOpenFile={entry.kind === 'message' ? onOpenFile : undefined}
          onApprove={entry.kind === 'approval' ? onApprove : undefined}
          rpc={entry.kind === 'approval' ? rpc : undefined}
          onOpenVisual={entry.kind === 'visual' ? onOpenVisual : undefined}
          onOpenThread={entry.kind === 'ask' ? onOpenThread : undefined}
          onReact={entry.kind === 'message' ? onReact : undefined}
          waitingLabel={entry.kind === 'waiting' ? waitingLabel : undefined}
          waitingWho={entry.kind === 'waiting' ? waitingWho : undefined}
          mood={entry.kind === 'waiting' ? (emotion ?? waitingMood) : undefined}
        />
      )
      return entry.id === flash?.id ? (
        <View style={[styles.flash, { backgroundColor: withAlpha(theme.accent, 0.12) }]}>
          {row}
        </View>
      ) : (
        row
      )
    },
    [
      flash,
      theme.accent,
      room,
      fallbackFace,
      pressMessage,
      renderMessageText,
      loadMedia,
      loadThumbnail,
      onApprove,
      onOpenFile,
      rpc,
      onOpenVisual,
      onOpenThread,
      onReact,
      // The words, not the object the parent builds anew each time.
      waitingLabel?.verb,
      waitingLabel?.object,
      waitingWho,
      waitingMood,
      emotion
    ]
  )

  return (
    <>
      <SelectTextSheet
        onAdd={reply && selecting ? words => reply(selecting.from, words) : undefined}
        onClose={() => setSelecting(null)}
        text={selecting?.text ?? null}
      />
      <MessageMenu
        message={pressed}
        onClose={() => setPressed(null)}
        onCopy={() => pressed && void Clipboard.setStringAsync(pressed.text)}
        onReact={
          pressed?.rowId && onReact ? emoji => onReact(pressed.rowId!, emoji) : undefined
        }
        onRecall={
          pressed && pressed.id === recallId && onRecall ? () => onRecall(pressed.id) : undefined
        }
        onReply={
          pressed && reply ? () => reply(pressed.from, replyWords(pressed.source)) : undefined
        }
        onSelect={() => pressed && setSelecting(pressed)}
      />
      <ScrollSurface style={{ marginBottom: keyboardInset }}>
        {items.length === 0 && !waiting && opening ? (
          <View style={[styles.empty, clear]} testID="chat-opening">
            <LoadingFace {...(face ?? { name: title })} name={title} />
          </View>
        ) : items.length === 0 && !waiting ? (
          // Keyed apart: the native marker sets up only the scroll view it first holds.
          <SoftEdges key="empty">
            <ScrollView
              contentContainerStyle={[styles.empty, clear]}
              contentInsetAdjustmentBehavior="never"
              keyboardDismissMode="interactive"
              keyboardShouldPersistTaps="handled"
              testID="chat-empty"
            >
              {room ? (
                <RoomFace discord={props.discord} members={members} name={title} size={88} />
              ) : (
                <BotFace {...(face ?? { name: title })} mood="happy" name={title} size={88} />
              )}
              <Text align="center" variant="headline">
                {`Say hello to ${title}`}
              </Text>
              {room ? (
                <Text align="center" tone="muted" variant="callout">
                  Mention a bot with @ to ask it directly. Otherwise the main bot answers.
                </Text>
              ) : null}
              {props.intro}
            </ScrollView>
          </SoftEdges>
        ) : (
          <SoftEdges inverted key="transcript">
            <FlatList
              ListFooterComponent={
                hasEarlier ? (
                  <View style={styles.earlier}>
                    <Text accessibilityLiveRegion="polite" tone="muted" variant="caption">
                      {loadingEarlier ? 'Loading earlier messages…' : ''}
                    </Text>
                  </View>
                ) : undefined
              }
              // Inverted, so the top padding is the bottom of the screen.
              contentContainerStyle={[
                styles.transcript,
                { paddingBottom: top + FLOAT_GAP, paddingTop: dockHeight + FLOAT_GAP }
              ]}
              contentInsetAdjustmentBehavior="never"
              data={entries}
              inverted
              keyExtractor={entryKey}
              keyboardDismissMode="interactive"
              keyboardShouldPersistTaps="handled"
              // The inverted list moves toward older messages as its offset grows.
              // A layout change alone (including the Retry notice) must never fetch.
              onScroll={({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }) => {
                const up = contentOffset.y > Math.max(0, history.current.offset)
                history.current.offset = contentOffset.y
                const end = contentSize.height - layoutMeasurement.height
                if (canLoadEarlier && up && end > 0 && end - contentOffset.y <= layoutMeasurement.height * 0.2) {
                  loadEarlier()
                }
              }}
              // A short page can't scroll. Let a pull down reveal its earlier messages.
              onLayout={event => {
                history.current.height = event.nativeEvent.layout.height
              }}
              onContentSizeChange={(_, height) => {
                history.current.content = height
              }}
              onTouchStart={event => {
                history.current.touch = event.nativeEvent.touches[0]?.pageY ?? Infinity
              }}
              onTouchMove={event => {
                const { content, height, touch } = history.current
                const finger = event.nativeEvent.touches[0]
                if (canLoadEarlier && content <= height && finger && finger.pageY > touch + 10) {
                  history.current.touch = Infinity
                  loadEarlier()
                }
              }}
              onScrollToIndexFailed={info => {
                // Rows far up are not measured yet: get near, then try again.
                list.current?.scrollToOffset({
                  animated: false,
                  offset: info.averageItemLength * info.index
                })
                setTimeout(
                  () =>
                    list.current?.scrollToIndex({
                      animated: true,
                      index: info.index,
                      viewPosition: 0.5
                    }),
                  100
                )
              }}
              ref={list}
              renderItem={renderItem}
              scrollIndicatorInsets={{ bottom: top, top: dockHeight }}
              testID="chat-transcript"
              // Keep two screens of lookahead in each direction. Mounting
              // distant rows also starts their full-size image downloads.
              windowSize={5}
            />
          </SoftEdges>
        )}
        <FloatingBar
          onLayout={onDock}
          style={styles.dock}
          edge="bottom"
          // Words in the dock (archived, elsewhere, a note) sit on a solid stretch.
          hold={
            archived || props.elsewhere || (row && dockHeight - row - bottom > 12)
              ? dockHeight - 8
              : 0
          }
          size={dockHeight + FLOAT_GAP}
        >
          {error ? (
            // Notices float above the composer, never in the chat (the web's NoticeDock).
            <View style={styles.error}>
              <NoticeStack
                notices={[
                  {
                    actions: [
                      // The profile holds the bot's model, the fix a model error names.
                      ...(explained?.fix === 'model' && props.onOpenSettings
                        ? [{ label: FIX_LABELS.model, onPress: props.onOpenSettings, primary: true }]
                        : explained?.fix === 'providers' && props.onOpenProviders
                          ? [{ label: FIX_LABELS.providers, onPress: props.onOpenProviders, primary: true }]
                          : []),
                      ...(onRetry ? [{ label: 'Retry', onPress: onRetry }] : [])
                    ],
                    detail: explained?.detail,
                    title: explained?.title ?? plainError(error),
                    id: 'chat-error',
                    onDismiss: onDismissError,
                    testID: 'chat-error',
                    time: props.errorAt,
                    tone: 'danger'
                  }
                ]}
              />
            </View>
          ) : null}

          {archived ? (
            <View style={[styles.archived, { paddingBottom: bottom }]} testID="chat-archived">
              <Text style={styles.archivedText} tone="muted" variant="callout">
                {room ? 'This room is archived.' : 'This chat is archived.'}
              </Text>
              {props.onUnarchive ? (
                <Button
                  label="Restore"
                  onPress={props.onUnarchive}
                  testID="chat-unarchive"
                  variant="secondary"
                />
              ) : null}
            </View>
          ) : props.elsewhere ? (
            <View style={[styles.archived, { paddingBottom: bottom }]} testID="chat-elsewhere">
              <Text style={styles.archivedText} tone="muted" variant="callout">
                {props.elsewhere.text}
              </Text>
              <View style={styles.elsewhereActions}>
                {busy && props.onStop ? (
                  <Button
                    label="Stop"
                    onPress={props.onStop}
                    testID="chat-elsewhere-stop"
                    variant="secondary"
                  />
                ) : null}
                <Button
                  label={props.elsewhere.actionLabel}
                  onPress={props.elsewhere.onAction}
                  testID="chat-elsewhere-open"
                  variant="secondary"
                />
              </View>
            </View>
          ) : (
            <>
              {props.notice ? <View style={styles.modelNotice}>{props.notice}</View> : null}
              <Composer {...props} bottom={bottom} busy={busy} onRowLayout={onRow} />
            </>
          )}
        </FloatingBar>
      </ScrollSurface>
    </>
  )
}

const TranscriptEntry = memo(function TranscriptEntry({
  entry,
  continued,
  face,
  room,
  onLongPress,
  renderText,
  loadMedia,
  loadThumbnail,
  onApprove,
  onOpenFile,
  rpc,
  onOpenVisual,
  onOpenThread,
  onReact,
  waitingLabel,
  waitingWho,
  mood
}: {
  entry: Entry
  continued: boolean
  face?: FaceSource
  room: boolean
  onLongPress?: (id: string) => void
  renderText?: ChatScreenProps['renderMessageText']
  loadMedia?: ChatScreenProps['loadMedia']
  loadThumbnail?: ChatScreenProps['loadThumbnail']
  onApprove?: ChatScreenProps['onApprove']
  onOpenFile?: ChatScreenProps['onOpenFile']
  rpc?: Rpc
  onOpenVisual?: ChatScreenProps['onOpenVisual']
  onOpenThread?: ChatScreenProps['onOpenThread']
  onReact?: ChatScreenProps['onReact']
  waitingLabel?: WorkLabel
  waitingWho?: FaceSource | null
  mood?: FaceMood
}) {
  switch (entry.kind) {
    case 'waiting':
      return <WaitingRow label={waitingLabel} mood={mood} who={waitingWho} />
    case 'ask':
      return <AskRow ask={entry} onOpen={onOpenThread} />
    case 'day':
      return (
        <Text align="center" style={styles.day} tone="muted" variant="caption">
          {formatDayDivider(entry.at)}
        </Text>
      )
    case 'notice':
      return (
        <Text
          align="center"
          style={styles.notice}
          tone={entry.tone === 'danger' ? 'danger' : 'muted'}
          variant="footnote"
        >
          {entry.text}
        </Text>
      )
    case 'visual':
      return (
        <VisualCard
          face={face}
          html={entry.visual.html}
          onOpen={() => onOpenVisual?.(entry.visual)}
          title={entry.visual.title}
        />
      )
    case 'approval':
      return entry.request.form?.kind === 'email_draft' ? (
        <EmailDraftCard
          form={entry.request.form}
          joined={continued}
          onAnswer={onApprove!}
          request={entry.request}
        />
      ) : entry.request.form?.kind === 'plugin' ? (
        <PluginCard
          form={entry.request.form}
          joined={continued}
          onAnswer={onApprove!}
          request={entry.request}
          rpc={rpc}
        />
      ) : entry.request.form?.kind === 'vault_secret' ? (
        <VaultSecretCard
          form={entry.request.form}
          joined={continued}
          onAnswer={onApprove!}
          request={entry.request}
        />
      ) : entry.request.form ? (
        <SignInCard
          form={entry.request.form}
          joined={continued}
          onAnswer={onApprove!}
          request={entry.request}
        />
      ) : (
        <ApprovalCard joined={continued} onAnswer={onApprove!} request={entry.request} />
      )
    case 'message': {
      return (
        <MessageBubble
          chat={{ face: face ?? null, room }}
          continued={continued}
          item={entry}
          onLongPress={onLongPress}
          renderText={renderText}
          loadMedia={loadMedia}
          loadThumbnail={loadThumbnail}
          onOpenFile={onOpenFile}
          onReact={onReact}
          // In a room every bot is named; in a thread between bots, the one that asks.
          showAuthor={
            (room || (!!entry.author && entry.author.name !== face?.name)) &&
            entry.role !== 'user' &&
            !continued
          }
        />
      )
    }
  }
})

function MessageBubble({
  chat,
  continued,
  item,
  onLongPress,
  renderText,
  loadMedia,
  loadThumbnail,
  onOpenFile,
  onReact,
  showAuthor
}: {
  /** The thread's bot, for replies that do not name one. */
  chat: { face: FaceSource | null; room: boolean }
  item: MessageItem
  continued: boolean
  showAuthor: boolean
  onLongPress?: (id: string) => void
  renderText?: (item: MessageItem) => ReactNode
  loadMedia?: ChatScreenProps['loadMedia']
  loadThumbnail?: ChatScreenProps['loadThumbnail']
  onOpenFile?: ChatScreenProps['onOpenFile']
  onReact?: ChatScreenProps['onReact']
}) {
  const theme = useTheme()
  const origin = useSendOrigin(item)
  const mine = item.role === 'user'
  const rendered = renderText && !mine ? renderText(item) : null
  // What your message refers to stands over its words.
  const { quotes, text: words } = useMemo(
    () => (mine ? splitQuotes(item.text) : { quotes: [], text: item.text }),
    [item.text, mine]
  )
  const quoted = withAlpha(theme.onInk, 0.72)

  return (
    <View
      style={[
        styles.message,
        { alignItems: mine ? 'flex-end' : 'flex-start', marginTop: continued ? 4 : 14 }
      ]}
    >
      {showAuthor && item.author ? (
        <View style={styles.author}>
          {item.role === 'bot' ? <BotFace {...item.author} size={20} /> : null}
          <Text tone="muted" variant="caption">
            {item.author.name}
          </Text>
        </View>
      ) : null}
      {item.text || rendered ? (
        <Lift from={origin?.field} bubble>
          <Pressable
            accessibilityHint={onLongPress ? 'Long press for options' : undefined}
            delayLongPress={350}
            onLongPress={onLongPress ? () => onLongPress(item.id) : undefined}
            style={[
              styles.bubble,
              origin?.field && { maxWidth: '100%' },
              { backgroundColor: bubbleFill(item, chat, theme) }
            ]}
            testID={`chat-message-${item.id}`}
          >
            {quotes.map((quote, index) => (
              <View
                key={index}
                style={[styles.quote, { borderLeftColor: withAlpha(theme.onInk, 0.4) }]}
                testID="chat-quote"
              >
                <Text style={[styles.quoteName, { color: quoted }]} variant="footnote">
                  {quote.name}
                </Text>
                <Text numberOfLines={6} style={{ color: quoted }} variant="footnote">
                  {quote.text}
                </Text>
              </View>
            ))}
            {rendered ? (
              rendered
            ) : words ? (
              <Text
                selectable={Platform.OS === 'web'}
                style={mine ? { color: theme.onInk } : null}
                variant="body"
              >
                {words}
              </Text>
            ) : null}
          </Pressable>
        </Lift>
      ) : null}
      {/* Tucked under the bubble's corner: yours on a bot's message, the bot's on yours. */}
      {item.reactions?.length ? (
        <View style={styles.reactions} testID={`chat-reactions-${item.id}`}>
          {item.reactions.map(reaction => {
            const remove =
              reaction.mine && item.rowId && onReact
                ? () => onReact(item.rowId!, reaction.emoji)
                : undefined
            return (
              <Pressable
                accessibilityHint={remove ? 'Removes your reaction' : undefined}
                accessibilityLabel={
                  reaction.mine ? `You reacted ${reaction.emoji}` : `Reacted ${reaction.emoji}`
                }
                accessibilityRole={remove ? 'button' : 'text'}
                disabled={!remove}
                hitSlop={8}
                key={`${reaction.mine ? 'mine' : 'bot'}-${reaction.emoji}`}
                onPress={remove}
                style={[
                  styles.reactionChip,
                  { backgroundColor: theme.background, borderColor: theme.hairline }
                ]}
              >
                <Text style={styles.reactionEmoji}>{reaction.emoji}</Text>
              </Pressable>
            )
          })}
        </View>
      ) : null}
      {item.attachments?.length ? (
        <View style={[styles.attachments, { justifyContent: mine ? 'flex-end' : 'flex-start' }]}>
          {item.attachments.map((file, index) => {
            const card = (
              <FileCard
                key={file.id}
                name={file.name}
                onOpen={
                  file.path && onOpenFile ? point => onOpenFile({ ...file, origin: point }) : undefined
                }
                testID={`chat-file-${file.id}`}
              />
            )
            const media = file.kind === 'image' || file.kind === 'video' || file.kind === 'audio'
            return (
              <Lift from={origin?.files[index]} key={file.id} delay={Math.min(index, 3) * 30}>
                {media && (!chat.room || file.uri) ? (
                  <MediaAttachment
                    card={card}
                    file={file}
                    key={JSON.stringify([file.id, file.path, file.uri])}
                    load={loadMedia}
                    loadThumbnail={loadThumbnail}
                    onOpen={
                      file.kind === 'image' && file.path && onOpenFile
                        ? point => onOpenFile({ ...file, origin: point })
                        : undefined
                    }
                  />
                ) : (
                  card
                )}
              </Lift>
            )
          })}
        </View>
      ) : null}
      {item.error ? (
        <View accessibilityRole="alert" style={styles.messageError}>
          <Ionicons color={theme.danger} name="alert-circle" size={14} />
          <Text tone="danger" variant="footnote">
            {item.error}
          </Text>
        </View>
      ) : null}
    </View>
  )
}

/**
 * The live line while a bot works: its face and what it is doing, in two
 * tones. The specific part ("Taobao" in "Opening Taobao") is drawn stronger
 * than the verb, as on the web.
 */
function WaitingRow({
  label,
  mood,
  who
}: {
  label?: WorkLabel
  mood?: FaceMood
  who?: FaceSource | null
}) {
  const theme = useTheme()
  const verb = label?.verb ?? 'Thinking…'

  return (
    <View
      accessibilityLabel={label?.object ? `${verb} ${label.object}` : verb}
      accessibilityLiveRegion="polite"
      style={styles.waiting}
      testID="chat-waiting"
    >
      {who ? <BotFace {...who} mood={mood ?? 'working'} size={26} /> : null}
      <Text numberOfLines={1} style={styles.waitingText} tone="muted" variant="footnote">
        {verb}
        {label?.object ? (
          <Text style={{ color: withAlpha(theme.text, 0.8) }} variant="footnote">
            {` ${label.object}`}
          </Text>
        ) : null}
      </Text>
    </View>
  )
}

const nativeDriver = Platform.OS !== 'web'

function useReduceMotion() {
  const [reduce, setReduce] = useState<boolean | null>(() =>
    typeof AccessibilityInfo?.isReduceMotionEnabled === 'function' ? null : false
  )

  useEffect(() => {
    let alive = true
    void AccessibilityInfo?.isReduceMotionEnabled?.()
      .then(enabled => {
        if (alive) setReduce(Boolean(enabled))
      })
      .catch(() => {
        if (alive) setReduce(false)
      })
    const subscription = AccessibilityInfo?.addEventListener?.('reduceMotionChanged', setReduce)

    return () => {
      alive = false
      subscription?.remove()
    }
  }, [])

  return reduce
}

/**
 * One bot messaging another in a turn, marked with the other bot's face and
 * name: "Messaging" Biology while running, settling smoothly in place to
 * "Message from" Biology or "Messaged" Biology. Opens the conversation between
 * the two when it can.
 */
function AskRow({
  ask,
  onOpen
}: {
  ask: Extract<ChatItem, { kind: 'ask' }>
  onOpen?: ChatScreenProps['onOpenThread']
}) {
  const theme = useTheme()
  const reduceMotion = useReduceMotion()
  const running = ask.running ?? ask.before === 'Messaging'
  const labelOpacity = useRef(new Animated.Value(1)).current
  const [pressed, setPressed] = useState(false)
  const prevRunning = useRef(running)
  const prevBefore = useRef(ask.before)

  useEffect(() => {
    const wasRunning = prevRunning.current
    const beforeChanged = prevBefore.current !== ask.before
    prevRunning.current = running
    prevBefore.current = ask.before

    let active: Animated.CompositeAnimation | null = null

    if (running) {
      labelOpacity.setValue(1)
      if (reduceMotion === false) {
        active = Animated.loop(
          Animated.sequence([
            Animated.timing(labelOpacity, {
              duration: 1100,
              toValue: 0.56,
              useNativeDriver: nativeDriver
            }),
            Animated.timing(labelOpacity, {
              duration: 1100,
              toValue: 1,
              useNativeDriver: nativeDriver
            })
          ])
        )
        active.start()
      }
    } else if ((wasRunning || beforeChanged) && reduceMotion === false) {
      if (beforeChanged) labelOpacity.setValue(0.35)
      active = Animated.timing(labelOpacity, {
        duration: 220,
        toValue: 1,
        useNativeDriver: nativeDriver
      })
      active.start()
    } else {
      labelOpacity.setValue(1)
    }

    return () => {
      active?.stop()
    }
  }, [ask.before, labelOpacity, reduceMotion, running])

  const open =
    onOpen && ask.bot && ask.peer
      ? () =>
          ask.sectionId ? onOpen(ask.bot!, ask.peer!, ask.sectionId) : onOpen(ask.bot!, ask.peer!)
      : undefined

  return (
    <Pressable
      accessibilityHint={open ? 'Opens their conversation' : undefined}
      accessibilityLabel={[ask.before, ask.name, ask.after].filter(Boolean).join(' ')}
      accessibilityRole={open ? 'button' : 'text'}
      disabled={!open}
      hitSlop={6}
      onPress={open}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      style={styles.ask}
      testID={`chat-ask-${ask.id}`}
    >
      {ask.before ? (
        <View style={styles.askPrefixSlot}>
          <Text
            accessibilityElementsHidden
            aria-hidden
            importantForAccessibility="no-hide-descendants"
            numberOfLines={1}
            pointerEvents="none"
            style={styles.askPrefixSizer}
            variant="caption"
          >
            Message from
          </Text>
          <Animated.View style={[styles.askPrefixOverlay, { opacity: labelOpacity }]}>
            <Text numberOfLines={1} style={styles.askPrefix} tone="muted" variant="caption">
              {ask.before}
            </Text>
          </Animated.View>
        </View>
      ) : null}
      <View
        style={[
          styles.askPill,
          pressed && open
            ? { backgroundColor: theme.fill, borderColor: theme.hairline }
            : { backgroundColor: 'transparent', borderColor: 'transparent' }
        ]}
        testID={`chat-ask-pill-${ask.id}`}
      >
        {ask.face ? <BotFace {...ask.face} size={18} /> : null}
        <Text numberOfLines={1} style={styles.askName} variant="caption">
          {ask.name}
        </Text>
      </View>
      {ask.after ? (
        <Text tone="muted" variant="caption">
          {ask.after}
        </Text>
      ) : null}
    </Pressable>
  )
}

/** A live page in the transcript. Only the expand button opens the sheet. */
export function VisualCard({
  face,
  html,
  onOpen,
  title
}: {
  face?: FaceSource | null
  html: string
  title: string
  onOpen: () => void
}) {
  const theme = useTheme()
  const wash = face ? faceWash(face, theme.fill, theme.scheme) : theme.fill
  const [height, setHeight] = useState(120)
  // Let the transcript lay out before building the page and mounting a WebView.
  const [laidOut, setLaidOut] = useState(false)
  const page = useMemo(
    () => (laidOut ? visualDocument(html, palettes[theme.scheme], true) : null),
    [html, laidOut, theme.scheme]
  )

  return (
    <View style={[styles.visual, { backgroundColor: theme.surface, borderColor: theme.hairline }]}>
      <View style={styles.visualHeader}>
        <View style={[styles.visualIcon, { backgroundColor: wash }]}>
          <Ionicons color={theme.text} name="bar-chart" size={14} />
        </View>
        <Text numberOfLines={2} style={{ flex: 1 }} variant="subhead">
          {title}
        </Text>
        <IconButton
          accessibilityLabel="Expand visual"
          icon="expand-outline"
          iconSize={17}
          onPress={onOpen}
          testID="visual-expand"
        />
      </View>
      <View
        onLayout={laidOut ? undefined : () => setLaidOut(true)}
        style={[styles.visualPage, { height: Math.min(height, VISUAL_MAX_HEIGHT) }]}
      >
        {page && (
          <VisualFrame
            background={theme.surface}
            document={page}
            onHeight={setHeight}
            nestedScrollEnabled={height > VISUAL_MAX_HEIGHT}
            title={title}
          />
        )}
      </View>
    </View>
  )
}

const CHOICE_LABELS: Record<ApprovalChoice, string> = {
  always: 'Always allow',
  deny: 'Deny',
  once: 'Allow once',
  session: 'Allow for now'
}

/** Above and below an answered approval's line, for touch. */
const UNROLL_PAD = 10

const DECISION_LABELS: Record<ApprovalChoice, string> = {
  always: 'Always allowed',
  deny: 'Denied',
  once: 'Allowed once',
  session: 'Allowed for now'
}

/**
 * Once answered, the card leaves one small line under the message: a record of
 * what you chose, not something the bot said. The line is the start of its own
 * details: it unrolls in place, so the first line never moves. The button lies
 * under the text, which is selectable once open.
 */
function AnsweredApproval({
  decided,
  request
}: {
  decided: ApprovalChoice
  request: ApprovalRequestView
}) {
  const theme = useTheme()
  const [open, setOpen] = useState(false)
  // One line as drawn: each platform scales text its own way.
  const [line, setLine] = useState(18)
  const { height, onLayout, progress } = useUnroll(open, line)
  const denied = decided === 'deny'
  const command = request.command?.trim()
  const summary = request.title || command || request.reason
  const toggle = () => setOpen(value => !value)
  // Open, a tap on the words closes them again and a long press copies them:
  // without its own handler, a long press would end as a tap.
  const words = {
    onLongPress: open ? () => {} : undefined,
    onPress: open ? toggle : undefined,
    selectable: open,
    variant: 'caption'
  } as const

  return (
    <View style={styles.answered} testID={`approval-${request.requestId}`}>
      <Pressable
        accessibilityLabel={[DECISION_LABELS[decided], summary].filter(Boolean).join('. ')}
        accessibilityRole="button"
        aria-expanded={open}
        onPress={toggle}
        style={StyleSheet.absoluteFill}
      />
      <Animated.View style={[styles.answeredClip, { height }]}>
        <View onLayout={onLayout} style={styles.answeredBody}>
          <View style={styles.answeredRow}>
            <View style={styles.answeredLabel}>
              <Ionicons
                color={denied ? theme.danger : theme.success}
                name={denied ? 'close' : 'checkmark'}
                size={14}
              />
              <Text
                numberOfLines={1}
                onLayout={event => setLine(event.nativeEvent.layout.height)}
                style={styles.answeredDecision}
                tone={denied ? 'danger' : undefined}
                variant="caption"
              >
                {DECISION_LABELS[decided]}
              </Text>
            </View>
            <View style={[styles.answeredText, { pointerEvents: open ? 'auto' : 'none' }]}>
              <Text
                {...words}
                style={[styles.answeredLine, !request.title && command ? styles.mono : null]}
                tone={open ? 'text' : 'muted'}
              >
                {summary}
              </Text>
              <Animated.View
                style={[
                  styles.answeredCut,
                  {
                    backgroundImage: `linear-gradient(to right, ${withAlpha(theme.background, 0)}, ${theme.background})`,
                    height: line,
                    opacity: progress.interpolate({ inputRange: [0, 1], outputRange: [1, 0] })
                  }
                ]}
              />
            </View>
            <Animated.View
              style={[
                styles.answeredChevron,
                {
                  height: line,
                  transform: [
                    {
                      rotate: progress.interpolate({
                        inputRange: [0, 1],
                        outputRange: ['0deg', '180deg']
                      })
                    }
                  ]
                }
              ]}
            >
              <Ionicons color={theme.muted} name="chevron-down" size={12} />
            </Animated.View>
          </View>
          <Animated.View
            aria-hidden={!open}
            style={[
              styles.answeredDetails,
              { opacity: progress, pointerEvents: open ? 'box-none' : 'none' }
            ]}
          >
            {request.title && command ? (
              <Text {...words} style={[styles.answeredLine, styles.mono]}>
                {command}
              </Text>
            ) : null}
            {request.reason && request.reason !== summary ? (
              <Text {...words} style={styles.answeredLine} tone="muted">
                {request.reason}
              </Text>
            ) : null}
            {decided === 'always' && request.rule ? (
              <Text {...words} style={styles.answeredLine} tone="muted">
                Saved rule: {request.rule}
              </Text>
            ) : null}
          </Animated.View>
        </View>
      </Animated.View>
    </View>
  )
}

/** A bot asking before it acts: what it wants to run, why, and the answers. */
export function ApprovalCard({
  joined,
  onAnswer,
  request
}: {
  /** Right under the bot's own bubble or card: it sits 4 pt below, one stack. */
  joined?: boolean
  request: ApprovalRequestView
  onAnswer: (requestId: string, choice: ApprovalChoice) => void
}) {
  const theme = useTheme()
  const [showCommand, setShowCommand] = useState(false)
  const [cardHeight, setCardHeight] = useState(0)
  const decided = request.decision
  const allow = request.choices.filter(choice => choice !== 'deny')
  const hideCommandByDefault = Boolean(request.title && request.command)

  if (decided) {
    return (
      <CardResult height={cardHeight} kind="choice">
        <AnsweredApproval decided={decided} request={request} />
      </CardResult>
    )
  }

  return (
    <View
      onLayout={event => setCardHeight(event.nativeEvent.layout.height)}
      accessibilityLabel="Approval needed"
      style={[styles.approval, joined && styles.joined, { backgroundColor: theme.fill }]}
      testID={`approval-${request.requestId}`}
    >
      <View style={styles.approvalHead}>
        <Ionicons color={theme.accent} name="hand-left-outline" size={18} />
        <Text variant="subhead">
          {request.title || request.toolLabel || 'Wants to run a command'}
        </Text>
      </View>
      {request.reason ? <Text variant="callout">{request.reason}</Text> : null}
      {hideCommandByDefault ? (
        <Pressable onPress={() => setShowCommand(value => !value)}>
          <Text tone="muted" variant="footnote">
            {showCommand ? 'Hide command' : 'Show command'}
          </Text>
        </Pressable>
      ) : null}
      {request.command && (!hideCommandByDefault || showCommand) ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={[styles.command, { backgroundColor: theme.inset }]}
        >
          <Text selectable style={styles.commandText} variant="footnote">
            {request.command}
          </Text>
        </ScrollView>
      ) : null}
      {request.choices.includes('always') && request.rule ? (
        <Text tone="muted" variant="footnote">
          Always allow saves: {request.rule}
        </Text>
      ) : null}
      <View style={styles.approvalActions}>
        {allow.map((choice, index) => (
          <Button
            key={choice}
            label={CHOICE_LABELS[choice]}
            onPress={() => onAnswer(request.requestId, choice)}
            style={[styles.approvalButton, index > 0 && { backgroundColor: theme.inset }]}
            testID={`approval-${request.requestId}-${choice}`}
            variant={index === 0 ? 'primary' : 'secondary'}
          />
        ))}
        {request.choices.includes('deny') ? (
          <Button
            label="Deny"
            onPress={() => onAnswer(request.requestId, 'deny')}
            style={[styles.approvalButton, { backgroundColor: theme.inset }]}
            testID={`approval-${request.requestId}-deny`}
            variant="secondary"
          />
        ) : null}
      </View>
    </View>
  )
}

const noopSubscribe = () => () => {}
const emptyDraft = () => ''

function Composer({
  items,
  attachments,
  bottom,
  busy,
  comments,
  draft,
  draftStore,
  holdComments,
  onAttach,
  loadTools,
  onDraftChange,
  onOpenAttachment,
  onOpenComment,
  onRemoveAttachment,
  onRemoveComment,
  onRetryAttachment,
  onSend,
  onStop,
  sendDisabledReason,
  title,
  voice,
  onRowLayout
}: ChatScreenProps & { bottom: number; onRowLayout?: (event: LayoutChangeEvent) => void }) {
  const theme = useTheme()
  // A phone held sideways is short: the field grows to a third of it at most.
  const { height } = useWindowDimensions()
  const origin = useDraftOrigin()
  const [own, setOwn] = useState('')
  const stored = useSyncExternalStore(
    draftStore ? draftStore.subscribe : noopSubscribe,
    draftStore ? draftStore.get : emptyDraft,
    draftStore ? draftStore.get : emptyDraft
  )
  const plus = useRef<ComponentRef<typeof View>>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; w: number; h: number } | null>(null)
  const text = draft !== undefined ? draft : draftStore ? stored : own
  const setText = (next: string) => {
    if (draft !== undefined) {
      onDraftChange?.(next)
    } else if (draftStore) {
      onDraftChange?.(next)
      draftStore.set(next)
    } else {
      setOwn(next)
      onDraftChange?.(next)
    }
  }
  const [voiceError, setVoiceError] = useState<string | null>(null)
  // Where the cursor is, for spoken words; null until the field is used.
  const selection = useRef<{ start: number; end: number } | null>(null)
  const voiceScope = voice?.scope
  useEffect(() => {
    selection.current = null
    setVoiceError(null)
  }, [voiceScope])
  const speak = (spoken: string) => {
    const at = selection.current
    const current = draft !== undefined ? draft : draftStore ? draftStore.get() : own
    const next = insertIntoDraft(current, spoken, at?.start, at?.end)
    selection.current = { end: next.caret, start: next.caret }
    setText(next.text)
  }
  const recorder = useVoice(voice, { onError: setVoiceError, onText: speak })
  const speaking = recorder !== null && recorder.phase !== 'idle'
  const quotes = comments?.filter(comment => comment.message) ?? []
  const onFiles = comments?.filter(comment => !comment.message) ?? []
  // A quote alone says nothing yet.
  const canSend =
    (text.trim() !== '' || !!attachments?.length || (!!onFiles.length && !holdComments)) &&
    !sendDisabledReason
  const commentsWait = !!onFiles.length && holdComments && text.trim() === ''
  // A new quote is there to be written about.
  const quoteId = quotes.at(-1)?.id
  const lastQuote = useRef(quoteId)
  useEffect(() => {
    const added = quoteId && quoteId !== lastQuote.current
    lastQuote.current = quoteId
    if (!added) return
    // The menu or sheet it came from has to be gone before iOS gives the field the keyboard.
    const timer = setTimeout(() => origin.field.current?.focus(), 350)
    return () => clearTimeout(timer)
  }, [origin.field, quoteId])

  const send = () => {
    if (!canSend) {
      return
    }

    origin.capture(
      text.trim(),
      items.findLast(item => item.kind === 'message' && item.role === 'user')?.id
    )
    onSend(text.trim())

    if (draft === undefined && !draftStore) {
      setOwn('')
    }
  }

  return (
    <View style={[styles.composer, { paddingBottom: bottom }]} testID="chat-composer">
      {/* Why you can't send yet is in the empty field's placeholder; a draft hides it, so it gets a line. */}
      {sendDisabledReason ? (
        text !== '' ? (
          <Text align="center" tone="muted" variant="footnote">
            {sendDisabledReason}
          </Text>
        ) : null
      ) : commentsWait ? (
        <Text align="center" tone="muted" variant="footnote">
          Answer the question first. Your comments go with your next message.
        </Text>
      ) : null}
      {voiceError ? (
        <Pressable
          accessibilityHint="Dismisses this"
          accessibilityRole="alert"
          onPress={() => setVoiceError(null)}
          testID="chat-voice-error"
        >
          <Text align="center" tone="danger" variant="footnote">
            {voiceError}
          </Text>
        </Pressable>
      ) : null}
      {quotes.map(quote => (
        <View
          key={quote.id}
          style={[styles.quoteChip, { backgroundColor: theme.fill }]}
          testID="chat-quote-chip"
        >
          <Ionicons color={theme.muted} name="arrow-undo" size={16} />
          <View style={styles.quoteText}>
            <Text numberOfLines={1} tone="muted" variant="caption">
              {quote.name}
            </Text>
            <Text numberOfLines={1} variant="footnote">
              {quote.quote}
            </Text>
          </View>
          {onRemoveComment ? (
            <IconButton
              accessibilityLabel={`Remove quote from ${quote.name}`}
              color={theme.muted}
              icon="close"
              iconSize={16}
              onPress={() => onRemoveComment(quote.id)}
              size={28}
              testID="chat-quote-remove"
            />
          ) : null}
        </View>
      ))}
      {onFiles.length ? (
        <ScrollView
          contentContainerStyle={styles.pending}
          horizontal
          keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator={false}
          testID="chat-comments"
        >
          {onFiles.map((comment, index) => (
            <View
              key={comment.id}
              style={[styles.pendingFile, styles.comment, { backgroundColor: theme.fill }]}
            >
              <Pressable
                accessibilityHint={comment.path ? 'Opens the file' : undefined}
                accessibilityLabel={`Comment ${index + 1} on ${comment.name}${comment.where ? `, ${comment.where}` : ''}: ${comment.note}`}
                accessibilityRole="button"
                disabled={!comment.path || !onOpenComment}
                onPress={() => onOpenComment?.(comment)}
                style={styles.pendingOpen}
                testID={`chat-comment-${index + 1}`}
              >
                <View style={[styles.commentNumber, { backgroundColor: theme.accent }]}>
                  <Text style={{ color: theme.onAccent }} variant="caption">
                    {index + 1}
                  </Text>
                </View>
                <Text numberOfLines={1} style={styles.fileName} variant="footnote">
                  {comment.note}
                </Text>
                {/* A short place ("line 3", "B2:C4") fits beside the note; a long one names the file. */}
                <Text numberOfLines={1} style={styles.commentWhere} tone="muted" variant="caption">
                  {comment.where && comment.where.length <= 16 ? comment.where : comment.name}
                </Text>
              </Pressable>
              {onRemoveComment ? (
                <IconButton
                  accessibilityLabel={`Remove comment ${index + 1}`}
                  color={theme.muted}
                  icon="close"
                  iconSize={16}
                  onPress={() => onRemoveComment(comment.id)}
                  size={28}
                  testID={`chat-comment-remove-${index + 1}`}
                />
              ) : null}
            </View>
          ))}
        </ScrollView>
      ) : null}
      {attachments?.length ? (
        <ScrollView
          contentContainerStyle={styles.pending}
          horizontal
          showsHorizontalScrollIndicator={false}
        >
          {attachments.map((file, index) => (
            <View
              ref={node => {
                origin.tiles.current[index] = node
              }}
              key={file.id}
              style={[styles.pendingFile, { backgroundColor: theme.fill }]}
            >
              {/* Uploading spins; a failed upload says why and tries again; a
                  finished one opens to preview. */}
              <Pressable
                accessibilityLabel={
                  file.status === 'ready'
                    ? file.previewable === false
                      ? file.name
                      : `Preview ${file.name}`
                    : file.status === 'failed'
                      ? `Retry uploading ${file.name}. ${file.error ?? ''}`
                      : `Uploading ${file.name}, ${Math.floor((file.progress ?? 0) * 100)}%`
                }
                accessibilityRole="button"
                accessibilityState={{ busy: file.status === 'uploading' }}
                disabled={
                  file.status === 'uploading' ||
                  (file.status === 'ready'
                    ? !onOpenAttachment || file.previewable === false
                    : !onRetryAttachment)
                }
                onPress={() =>
                  file.status === 'ready'
                    ? onOpenAttachment?.(file.id)
                    : onRetryAttachment?.(file.id)
                }
                style={styles.pendingOpen}
                testID={`chat-attachment-${file.id}`}
              >
                {file.status === 'uploading' ? (
                  <Text style={styles.percent} tone="muted" variant="footnote">
                    {Math.floor((file.progress ?? 0) * 100)}%
                  </Text>
                ) : (
                  <Ionicons
                    color={file.status === 'failed' ? theme.danger : theme.muted}
                    name={
                      file.status === 'failed'
                        ? 'refresh'
                        : file.kind === 'image'
                          ? 'image-outline'
                          : file.kind === 'video'
                            ? 'videocam-outline'
                            : 'document-outline'
                    }
                    size={16}
                  />
                )}
                <Text
                  numberOfLines={1}
                  style={styles.fileName}
                  tone={file.status === 'failed' ? 'danger' : undefined}
                  variant="footnote"
                >
                  {file.status === 'failed'
                    ? `${file.name}: ${file.error ?? 'not uploaded'}`
                    : file.name}
                </Text>
              </Pressable>
              {onRemoveAttachment ? (
                <IconButton
                  accessibilityLabel={`Remove ${file.name}`}
                  color={theme.muted}
                  icon="close"
                  iconSize={16}
                  onPress={() => onRemoveAttachment(file.id)}
                  size={28}
                  testID={`chat-attachment-remove-${file.id}`}
                />
              ) : null}
            </View>
          ))}
        </ScrollView>
      ) : null}
      <View onLayout={onRowLayout} style={styles.composerRow}>
        {/* One rounded box holds +, the words and Send, as the desktop's composer. */}
        <Glass radius={24} style={styles.inputWell}>
          {onAttach && !speaking ? (
            <View
              collapsable={Platform.OS === 'web' ? undefined : false}
              ref={plus}
              style={styles.wellLead}
            >
              <IconButton
                accessibilityLabel="Attach a photo, video or file, share a folder or choose a device"
                icon="add"
                iconSize={22}
                onPress={() =>
                  plus.current?.measureInWindow((x, y, w, h) => setMenu({ h, w, x, y }))
                }
                size={36}
                testID="chat-attach"
                variant="tinted"
              />
              <AttachMenu
                anchor={menu}
                loadTools={loadTools}
                onInsert={speak}
                onChoose={onAttach}
                onClose={() => setMenu(null)}
              />
            </View>
          ) : null}
          {speaking ? <VoiceBar voice={recorder} /> : null}
          {/* Always here, so the draft and its cursor stay behind the recording bar. */}
          <TextInput
            ref={origin.field}
            accessibilityLabel={`Message ${title}`}
            maxFontSizeMultiplier={1.6}
            multiline
            onChangeText={setText}
            onSelectionChange={event => {
              selection.current = event.nativeEvent.selection
            }}
            placeholder={sendDisabledReason ?? `Message ${title}`}
            placeholderTextColor={theme.faint}
            selectionColor={theme.accent}
            style={[
              styles.input,
              { color: theme.text, maxHeight: Math.min(140, Math.round(height / 3)) },
              onAttach && !speaking && styles.inputAfterLead,
              speaking && styles.behind
            ]}
            submitBehavior="newline"
            testID="chat-input"
            value={text}
          />
          {recorder && !speaking ? <VoiceButton voice={recorder} /> : null}
          {!speaking && busy && onStop && !canSend ? (
            <IconButton
              accessibilityLabel="Stop"
              icon="stop"
              iconSize={14}
              onPress={onStop}
              size={36}
              style={styles.wellButton}
              testID="chat-stop"
              variant="filled"
            />
          ) : null}
          {!speaking && (!busy || canSend || !onStop) ? (
            <IconButton
              accessibilityLabel="Send"
              disabled={!canSend}
              icon="arrow-up"
              iconSize={20}
              onPress={send}
              size={36}
              style={styles.wellButton}
              testID="chat-send"
              variant="filled"
            />
          ) : null}
        </Glass>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  behind: { display: 'none' },
  approval: { borderRadius: radius.bubble, gap: 10, marginTop: 14, maxWidth: '92%', padding: 14 },
  approvalActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  approvalButton: { minHeight: 44, paddingHorizontal: 18 },
  approvalHead: { alignItems: 'center', flexDirection: 'row', gap: 8 },
  // The padding is the touch area. The margin takes it back from the layout.
  answered: {
    marginBottom: 6 - UNROLL_PAD,
    marginTop: 12 - UNROLL_PAD,
    paddingHorizontal: 14,
    paddingVertical: UNROLL_PAD
  },
  // Out of the clip's flow, so it is measured whole while the clip is one line.
  answeredBody: { left: 0, pointerEvents: 'box-none', position: 'absolute', right: 0, top: 0 },
  answeredChevron: { justifyContent: 'center', pointerEvents: 'none' },
  answeredClip: { overflow: 'hidden', pointerEvents: 'box-none' },
  answeredCut: { pointerEvents: 'none', position: 'absolute', right: 0, top: 0, width: 64 },
  answeredDecision: { lineHeight: 18 },
  answeredDetails: { gap: 8, paddingLeft: 19, paddingTop: 8 },
  answeredLabel: {
    alignItems: 'center',
    alignSelf: 'flex-start',
    flexDirection: 'row',
    gap: 5,
    pointerEvents: 'none'
  },
  answeredLine: { fontWeight: '400', lineHeight: 18 },
  answeredRow: { flexDirection: 'row', gap: 10, pointerEvents: 'box-none' },
  answeredText: { flex: 1 },
  archived: { alignItems: 'center', gap: 10, paddingHorizontal: 16, paddingTop: 12 },
  dock: { bottom: 0, left: 0, position: 'absolute', right: 0 },
  elsewhereActions: { flexDirection: 'row', gap: 8 },
  // In the middle of the column, like the time between messages.
  ask: {
    alignItems: 'center',
    alignSelf: 'center',
    flexDirection: 'row',
    gap: 8,
    marginTop: 10,
    paddingHorizontal: 4
  },
  // Reserve width for the widest scaled status word ("Message from") using the same caption
  // typography so the pill stays anchored across Dynamic Type sizes when the label settles.
  askPrefixSlot: { justifyContent: 'center' },
  askPrefixSizer: { opacity: 0 },
  askPrefixOverlay: {
    bottom: 0,
    justifyContent: 'center',
    position: 'absolute',
    right: 0,
    top: 0
  },
  askPrefix: { textAlign: 'right' },
  askPill: {
    alignItems: 'center',
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: 6,
    maxWidth: 220,
    paddingLeft: 6,
    paddingRight: 10,
    paddingVertical: 4
  },
  askName: { flexShrink: 1, fontWeight: '600' },
  archivedText: { textAlign: 'center' },
  attachments: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4, maxWidth: '82%' },
  author: { alignItems: 'center', flexDirection: 'row', gap: 6, marginBottom: 4, marginLeft: 4 },
  bubble: {
    borderRadius: radius.bubble,
    maxWidth: '82%',
    paddingHorizontal: 14,
    paddingVertical: 9
  },
  command: { borderRadius: 12, flexGrow: 0 },
  commandText: { fontFamily: mono, padding: 12 },
  mono: { fontFamily: mono },
  composer: { gap: 8, paddingHorizontal: 12, paddingTop: 6 },
  composerRow: { alignItems: 'flex-end', flexDirection: 'row', gap: 8 },
  day: { marginBottom: 2, marginTop: 18 },
  earlier: { alignItems: 'center', paddingVertical: 8 },
  empty: {
    alignItems: 'center',
    flexGrow: 1,
    gap: 12,
    justifyContent: 'center',
    paddingHorizontal: 32,
    paddingVertical: 24
  },
  error: { paddingHorizontal: 12, paddingTop: 6 },
  modelNotice: { paddingHorizontal: 12, paddingTop: 6 },
  fileName: { flexShrink: 1 },
  input: {
    flex: 1,
    fontSize: 17,
    lineHeight: 22,
    maxHeight: 140,
    minHeight: 44,
    paddingBottom: 11,
    paddingHorizontal: 16,
    paddingTop: 11
  },
  inputAfterLead: { paddingLeft: 8 },
  inputWell: { alignItems: 'flex-end', flex: 1, flexDirection: 'row', minHeight: 48 },
  message: { width: '100%' },
  messageError: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 4,
    marginTop: 4,
    paddingHorizontal: 4
  },
  joined: { marginTop: 4 },
  reactionChip: {
    alignItems: 'center',
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    height: 24,
    justifyContent: 'center',
    minWidth: 30,
    paddingHorizontal: 5
  },
  reactionEmoji: { fontSize: 14, lineHeight: 18 },
  reactions: { flexDirection: 'row', gap: 4, marginTop: -8, paddingHorizontal: 10, zIndex: 1 },
  notice: { marginTop: 14, paddingHorizontal: 24 },
  comment: { maxWidth: 260 },
  quote: { borderLeftWidth: 2, marginBottom: 6, paddingLeft: 9 },
  quoteChip: {
    alignItems: 'center',
    borderRadius: radius.tile,
    flexDirection: 'row',
    gap: 8,
    paddingLeft: 12,
    paddingRight: 6,
    paddingVertical: 6
  },
  quoteName: { fontWeight: '600' },
  quoteText: { flex: 1, minWidth: 0 },
  commentNumber: {
    alignItems: 'center',
    borderRadius: 9,
    height: 18,
    justifyContent: 'center',
    minWidth: 18,
    paddingHorizontal: 4
  },
  commentWhere: { flexShrink: 0, maxWidth: 110 },
  pending: { gap: 8 },
  pendingOpen: { alignItems: 'center', flexDirection: 'row', flexShrink: 1, gap: 6 },
  percent: { fontVariant: ['tabular-nums'], minWidth: 30 },
  pendingFile: {
    alignItems: 'center',
    borderRadius: 999,
    flexDirection: 'row',
    gap: 6,
    maxWidth: 220,
    paddingLeft: 12,
    paddingRight: 4
  },
  titleButton: { maxWidth: '100%' },
  titlePill: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 8,
    minHeight: 44,
    paddingLeft: 7,
    paddingRight: 14
  },
  titlePillDiscord: { paddingLeft: 12 },
  titleText: { flexShrink: 1 },
  flash: { borderRadius: 16 },
  transcript: { paddingBottom: 8, paddingHorizontal: 14, paddingTop: 12 },
  visual: {
    borderRadius: radius.card,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: 10,
    overflow: 'hidden',
    width: '100%'
  },
  visualHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 8,
    minHeight: 48,
    paddingLeft: 14
  },
  visualIcon: {
    alignItems: 'center',
    borderRadius: 8,
    height: 24,
    justifyContent: 'center',
    width: 24
  },
  visualPage: { marginBottom: 14, marginHorizontal: 14 },
  waiting: { alignItems: 'center', flexDirection: 'row', gap: 8, marginTop: 14 },
  waitingText: { flexShrink: 1 },
  wellButton: { marginBottom: 6, marginRight: 6 },
  wellLead: { marginBottom: 6, marginLeft: 6 }
})
