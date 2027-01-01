import { JsonRpcGatewayError } from '@hermes/shared'
import { useNavigate, useParams, useRouter } from '@tanstack/react-router'
import {
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  PanelRight,
  Pencil,
  Undo2,
  X
} from 'lucide-react'
import {
  type CSSProperties,
  memo,
  startTransition,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'

import { Avatar, useFaceColor } from '../../components/ui/avatar'
import { Button } from '../../components/ui/button'
import { Dialog } from '../../components/ui/dialog'
import { fadeLengths } from '../../components/ui/scroll-area'
import { StatusDot } from '../../components/ui/status-dot'
import {
  approvalRespond,
  attachFile,
  attachmentRemove,
  type AttachResult,
  botsClearStatus,
  newInputId,
  promptSubmit,
  sectionsList,
  sessionRecall
} from '../../lib/api'
import { botFace } from '../../lib/avatar-builder'
import { getBridge } from '../../lib/bridge'
import { cn } from '../../lib/cn'
import { insertIntoDraft } from '../../lib/composer-tools'
import { droppedFiles } from '../../lib/drop-files'
import { moodForStatus } from '../../lib/face'
import { attachmentPrompt } from '../../lib/media'
import { plainError } from '../../lib/plain-error'
import { ownWords } from '../../lib/quotes'
import { NotConnectedError } from '../../lib/rpc'
import { Screenshot } from '../../lib/screen'
import { toMillis } from '../../lib/time'
import type {
  ApprovalChoice,
  ApprovalRequest,
  Attachment,
  Bot,
  BotStatus
} from '../../lib/types'
import { openedElsewhere, selectionsSettled } from '../../lib/use-chat-selection'
import { useHeight } from '../../lib/use-height'
import { phaseLabel } from '../../lib/work-label'
import { botMissing, useBot, useBots } from '../../stores/bots'
import { connectionRead, useConnection } from '../../stores/connection'
import { connectorsActions } from '../../stores/connectors'
import { draftsActions } from '../../stores/drafts'
import { useConversationFeelings, useEmotion } from '../../stores/emotions'
import {
  type FileComment,
  fileCommentsActions,
  useChatComments,
  useFileComments,
  withComments
} from '../../stores/file-comments'
import { holdCopy, stillHeld } from '../../stores/page-copies'
import { useChatReactions } from '../../stores/reactions'
import { useJump } from '../../stores/search'
import {
  knownChat,
  liveSectionsOf,
  sectionsActions,
  sectionStatusOf,
  statusIsHere,
  useLiveSessionId,
  useSection,
  useSections
} from '../../stores/sections'
import {
  transcriptActions,
  type TranscriptMessage,
  useTranscript,
  useTranscripts
} from '../../stores/transcripts'
import { type MiniMessage, useUi } from '../../stores/ui'
import { useVisuals, visualsActions } from '../../stores/visuals'
import { useWholeChat } from '../panel/use-whole-chat'

import { AddMenu } from './add-menu'
import { AskingRow } from './asking-row'
import { cardKey, sendOrigin, useCardMotion } from './chat-motion'
import { ClarifyCard } from './clarify-card'
import { CommentChips } from './comment-chips'
import { composerFieldClass, ComposerShell, fitField } from './composer'
import { type DraftAttachment, DraftFiles, sentKind, useDraftFiles } from './draft-files'
import { EmailDraftCard } from './email-draft-card'
import { FileCard } from './file-card'
import { type FileTarget, flushOpenFiles, mimeOf, openFile } from './file-tab'
import { useHistoryScroll } from './history-scroll'
import { useInterruptedFiles } from './interrupted-draft'
import { Markdown } from './markdown'
import { type ImageOpener, markupSource, MediaView } from './media'
import { MessageMenu, saidBy, Transcript } from './message-menu'
import {
  loadFailureNotice,
  stoppedNotice,
  useNotificationsNotice,
  useToolsNotice,
  waitingNotice
} from './notices/chat-notices'
import type { Notice } from './notices/notice'
import { NoticeDock } from './notices/notice-dock'
import { PluginCard } from './plugin-card'
import { providerGone, ProviderGoneCard } from './provider-gone-card'
import { BubbleReactions, ReactButton } from './reactions'
import { ResourceDialog } from './resource-dialog'
import { RoomConversation } from './room'
import { nearEnd, useSearchJump } from './search-jump'
import { sharedAttachments } from './shared-files'
import { SignInCard } from './sign-in-card'
import { asks, liveMood, liveMoodsOf } from './steps'
import { TagScope } from './tags'
import { ThreadView } from './thread-view'
import { placeCards, type TimelineItem } from './timeline'
import { DeliveryMark, NotSent, useLate } from './unsent'
import { VaultSecretCard } from './vault-secret-card'
import { visualsOf } from './visual'
import { Visuals } from './visual-frame'
import { placeCaret, useVoice } from './voice'
import { isWorking, LiveStatus, StatusLine } from './work-status'

// The chat's Markdown is drawn in markdown.tsx; callers keep importing it from here.
export { Markdown }

const dayKey = (time: number) => new Date(toMillis(time)).toDateString()

/** "Today 9:13 PM", "Yesterday 4:02 PM", or "12 Aug 2:10 PM". */
// Making a formatter costs more than formatting; a chat formats a date per message.
const formatters = new Map<string, Intl.DateTimeFormat>()

const formatter = (options: Intl.DateTimeFormatOptions) => {
  const key = JSON.stringify(options)
  let found = formatters.get(key)

  if (!found) {
    found = new Intl.DateTimeFormat(undefined, options)
    formatters.set(key, found)
  }

  return found
}

export function dayLabel(time: number, now = Date.now()): string {
  const date = new Date(toMillis(time))
  const clock = formatter({ timeStyle: 'short' }).format(date)
  const today = new Date(now)
  const yesterday = new Date(now - 86_400_000)

  if (date.toDateString() === today.toDateString()) {
    return `Today ${clock}`
  }

  if (date.toDateString() === yesterday.toDateString()) {
    return `Yesterday ${clock}`
  }

  const day = formatter({
    day: 'numeric',
    month: 'short',
    ...(date.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' })
  }).format(date)

  return `${day} ${clock}`
}

/** When a message was sent: `sentAt` once known, else when it started. 0 is unknown. */
export const sentAt = (message: { createdAt: number; sentAt?: number }) =>
  toMillis(message.sentAt || message.createdAt)

/**
 * A time separator before a message sent `at`: between days and after 20
 * quiet minutes. `before` is undefined for the first message. An unknown time
 * (0) never separates, so a reload never splits a turn.
 */
export function separates(before: number | undefined, at: number) {
  return (
    at > 0 &&
    (before === undefined ||
      (before > 0 && (dayKey(before) !== dayKey(at) || at - before > 20 * 60_000)))
  )
}

export function DaySeparator({ time }: { time: number }) {
  return (
    <div className="pt-6 pb-2 text-center text-[length:var(--text-meta)] font-medium text-muted">
      {dayLabel(time)}
    </div>
  )
}

/** Small icon buttons that appear beside a bubble on hover. */
export function BubbleActions({
  actions
}: {
  actions: { icon: React.ReactNode; label: string; onClick: () => void }[]
}) {
  return (
    <span className="flex shrink-0 items-center gap-0.5 self-end pb-1.5 opacity-0 transition-opacity duration-[var(--hex-motion-fast)] group-hover:opacity-100 focus-within:opacity-100 touch:opacity-100">
      {actions.map(action => (
        <button
          aria-label={action.label}
          className="hex-focus grid size-7 place-items-center rounded-full text-muted transition-colors duration-[var(--hex-motion-fast)] hover:bg-foreground/[0.06] hover:text-foreground"
          key={action.label}
          onClick={action.onClick}
          title={action.label}
          type="button"
        >
          {action.icon}
        </button>
      ))}
    </span>
  )
}

/**
 * Soft grey for bots, washed with the bot's face colour (`botBubbleStyle`).
 * Humans get the inverse (`userBubbleClass`), like Grok Bot. A message that
 * arrives while the chat is open springs in whole from its corner
 * (`hex-message`), like a text; history is drawn where it is.
 */
export const bubbleClass =
  'min-w-0 max-w-full rounded-[20px] bg-bubble px-3.5 py-2 leading-[1.5] break-words'
export const userBubbleClass = cn(bubbleClass, 'bg-foreground text-background')

/**
 * A bot bubble washed with its face colour, plain grey for a photo. Secondary
 * text inside (names, quotes, code labels) takes `--hex-bot-muted`, which
 * stays readable on every wash.
 */
export function botBubbleStyle(color: null | string): CSSProperties {
  return {
    '--hex-muted-text': 'var(--hex-bot-muted)',
    ...(color
      ? { backgroundColor: `color-mix(in srgb, ${color} var(--hex-bot-wash), var(--hex-bubble))` }
      : {})
  } as CSSProperties
}

/** The transcript column: centred and capped so lines stay readable on wide windows. */
export const transcriptClass = 'mx-auto max-w-[52rem] px-5 py-2'

/**
 * What a message carries, above its bubble: the files you sent, or the ones the
 * bot made or sent. A picture shows whole and opens over the chat; a video or
 * audio file plays where it is; every other file is a card that opens beside
 * the chat, where it can be read and, when it is text, edited with the bot.
 * Without `onFile` and a session (a room) a card only names the file.
 */
export function Attachments({
  attachments,
  mine,
  onFile,
  onImage,
  sessionId
}: {
  attachments: Attachment[]
  mine: boolean
  onFile?: (file: FileTarget) => void
  onImage: ImageOpener
  sessionId?: null | string
}) {
  return (
    <div
      className={cn('flex max-w-full flex-wrap gap-2', mine && 'justify-end')}
      data-outgoing-files={mine || undefined}
    >
      {attachments.map(item => {
        const { kind } = item
        const url = kind === 'image' ? item.dataUrl || item.url : item.url
        const target = item.path || item.url

        const card = (
          <FileCard
            key={item.id}
            label={`Open ${item.name} beside the chat`}
            name={item.name}
            onOpen={
              onFile && target
                ? () =>
                    onFile({
                      mime: item.mime || mimeOf(item.name),
                      name: item.name,
                      path: item.path,
                      url: item.url
                    })
                : undefined
            }
            size={item.size}
          />
        )

        const plays = kind === 'video' || kind === 'audio' || kind === 'image'

        // A file the daemon keeps plays from there; one just sent, from this page.
        if (plays && (url || (item.path && sessionId !== undefined))) {
          return (
            <MediaView
              dimensions={item.dimensions}
              fallback={card}
              key={JSON.stringify([item.id, sessionId, item.path, item.url])}
              kind={kind}
              name={item.name}
              onImage={onImage}
              path={item.path}
              sessionId={sessionId ?? undefined}
              url={url}
            />
          )
        }

        return card
      })}
    </div>
  )
}

/**
 * A Stopped card built from the bot's `status_detail` for a section opened
 * after the incident fired (the live event only reaches open transcripts),
 * or for the bot's chat (`chat`) when the failure has nowhere else to show,
 * such as a dream's. Null once the transcript carries its own error row.
 */
export function stoppedCardFor(
  bot: Bot | undefined,
  sectionId: null | string,
  messages: TranscriptMessage[],
  chat = false
): null | TranscriptMessage {
  const detail = bot?.status === 'stopped' ? bot.status_detail : null

  if (!detail || !sectionId || !statusIsHere(bot, sectionId, chat)) {
    return null
  }

  // The chat's own error rows are about its turns, not a failure elsewhere.
  if (detail.section_id === sectionId && messages.some(message => message.error)) {
    return null
  }

  return {
    attachments: [],
    createdAt: detail.since,
    error: detail.text,
    errorDetail: {
      connector: detail.action?.kind === 'fix_connector' ? detail.action.connector : null
    },
    id: `status-${sectionId}`,
    role: 'system',
    streaming: false,
    text: '',
    toolCalls: []
  }
}

/** The inline card for a turn that did not finish (design: "Status in the chat"). */
/** "notion" -> "Notion", "web_search" -> "Web search", "mcp:github" -> "github". */
export function humanConnector(id: null | string | undefined): string {
  if (!id) {
    return ''
  }

  if (id.startsWith('mcp:')) {
    return id.slice(4)
  }

  const words = id.replace(/_/g, ' ')

  return words.charAt(0).toUpperCase() + words.slice(1)
}

/**
 * A failure in the chat. A request this app could not get to the daemon (a
 * refused or failed send, an upload, a Recall) right after your message is
 * that message's "Not sent · Retry" line, the reason on hover. A turn the bot
 * started and could not finish, such as a provider error, did get your
 * message: it is a "Stopped" card with the reason, Retry and close. A failed
 * request with no message of its own (an upload, a Recall) has the same card,
 * headed "Didn't go through": no turn of the bot's stopped.
 */
export function StoppedCard({
  message,
  mine = false,
  name,
  onDismiss,
  onFix,
  onRetry,
  quiet = false
}: {
  message: TranscriptMessage
  /** Follows your message: a failed request reads as that message not sent. */
  mine?: boolean
  name: string
  onDismiss?: () => void
  onFix?: (connector: string) => void
  onRetry?: () => void
  /** A newer failure for the same message replaces it: kept for screen readers only. */
  quiet?: boolean
}) {
  const connector = message.errorDetail?.connector ?? null
  const connectorName = message.errorDetail?.connectorName ?? humanConnector(connector)
  const reason = plainError(message.error ?? '')

  // Replaced by a newer failure under the same message: only screen readers hear it.
  if (mine && quiet) {
    return (
      <div className="sr-only" data-testid="stopped-card" role="alert">
        <span>{name} stopped.</span> <span>{reason}</span>
      </div>
    )
  }

  if (mine && message.request) {
    return (
      <div
        className="hex-fade group flex items-center justify-end gap-1.5 px-1 pt-1 text-[length:var(--text-meta)] text-danger"
        data-testid="stopped-card"
        role="alert"
        title={reason}
      >
        <span className="sr-only">{name} stopped.</span>
        <span className="sr-only">{reason}</span>
        {onDismiss ? (
          <button
            aria-label="Dismiss"
            className="hex-focus grid size-4 place-items-center rounded-full text-muted opacity-0 transition-opacity duration-[var(--hex-motion-fast)] group-hover:opacity-100 focus-visible:opacity-100 hover:text-foreground touch:opacity-100"
            onClick={onDismiss}
            title="Dismiss"
            type="button"
          >
            <X size={12} />
          </button>
        ) : null}
        <span aria-hidden>Not sent</span>
        {connector && onFix ? (
          <>
            <span aria-hidden>·</span>
            <button
              className="hex-focus rounded font-medium underline-offset-2 hover:underline"
              onClick={() => onFix(connector)}
              type="button"
            >
              Fix {connectorName}
            </button>
          </>
        ) : null}
        {onRetry ? (
          <>
            <span aria-hidden>·</span>
            <button
              className="hex-focus rounded font-medium underline-offset-2 hover:underline"
              onClick={onRetry}
              type="button"
            >
              Retry
            </button>
          </>
        ) : null}
      </div>
    )
  }

  return (
    <div
      className="hex-bubble hex-fade mt-4 flex max-w-[min(85%,40rem)] flex-col gap-2 rounded-[20px] border border-danger/15 bg-danger/[0.05] px-3.5 py-3"
      data-testid="stopped-card"
      role="alert"
    >
      <div className="flex items-center gap-2">
        <span aria-hidden className="size-2 shrink-0 rounded-full bg-danger" />
        <span className="font-medium">
          {message.request ? "Didn't go through" : `${name} stopped`}
        </span>
        <span className="ml-auto flex items-center gap-1">
          {message.createdAt > 0 ? (
            <time className="text-[length:var(--text-meta)] text-muted">
              {new Date(toMillis(message.createdAt)).toLocaleTimeString([], {
                hour: 'numeric',
                minute: '2-digit'
              })}
            </time>
          ) : null}
          {onDismiss ? (
            <button
              aria-label="Dismiss"
              className="hex-focus -my-1 -mr-1.5 grid size-6 place-items-center rounded-full text-muted transition-colors duration-[var(--hex-motion-fast)] hover:bg-foreground/[0.06] hover:text-foreground"
              onClick={onDismiss}
              title="Dismiss"
              type="button"
            >
              <X size={14} />
            </button>
          ) : null}
        </span>
      </div>
      <p className="text-[length:var(--text-secondary)] break-words">{reason}</p>
      {(connector && onFix) || onRetry ? (
        <div className="flex gap-2">
          {connector && onFix ? (
            <Button onClick={() => onFix(connector)} size="sm" variant="primary">
              Fix {connectorName}
            </Button>
          ) : null}
          {onRetry ? (
            <Button onClick={onRetry} size="sm">
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/**
 * A failure the chat has moved past: one muted line in the history, the
 * reason on hover. The live one floats above the composer.
 */
export function StoppedLine({ message, name }: { message: TranscriptMessage; name: string }) {
  const reason = plainError(message.error ?? '')

  return (
    <div
      className="hex-fade my-2 flex items-center justify-center gap-1.5 px-6 text-[length:var(--text-meta)] text-muted"
      data-testid="stopped-line"
      title={reason}
    >
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-danger/70" />
      <span className="shrink-0">{message.request ? "Didn't go through" : `${name} stopped`}</span>
      <span aria-hidden>·</span>
      <span className="min-w-0 truncate">{reason}</span>
      {message.createdAt > 0 ? (
        <>
          <span aria-hidden>·</span>
          <time className="shrink-0">
            {new Date(toMillis(message.createdAt)).toLocaleTimeString([], {
              hour: 'numeric',
              minute: '2-digit'
            })}
          </time>
        </>
      ) : null}
    </div>
  )
}

export const MessageRow = memo(function MessageRow({
  bot,
  docked = false,
  failed = false,
  lined = false,
  message,
  mine = false,
  quiet = false,
  onDismiss,
  onFile,
  onFix,
  onImage,
  onRecall,
  onResend,
  onRetry,
  quoteIn,
  reactIn,
  retryMessage,
  fresh = false,
  joined = false,
  sessionId,
  showFace = false
}: {
  bot?: Bot
  /** A failure shown above the composer (`NoticeDock`): nothing here. */
  docked?: boolean
  /** Your message that did not reach the bot: the red mark beside it, its line under it. */
  failed?: boolean
  /** A failure line already shows under your message: draw no second one. */
  lined?: boolean
  message: TranscriptMessage
  /** An error row right after your message: a failed request is its Not sent line. */
  mine?: boolean
  /** A failure line a newer one replaces: kept for screen readers only. */
  quiet?: boolean
  onDismiss?: (message: TranscriptMessage) => void
  /** Opens a file beside the chat; a bot's own chat only. */
  onFile?: (file: FileTarget) => void
  onFix?: (connector: string) => void
  onImage: ImageOpener
  /** Your latest message, while the bot is on it or after its turn stopped. */
  onRecall?: (message: TranscriptMessage) => void
  /** Sends your message again when it is late or its outcome is unknown. */
  onResend?: (message: TranscriptMessage) => void
  onRetry?: (input: TranscriptMessage) => void
  /** The composer's chat, where a reply to this message waits; not where you can only read. */
  quoteIn?: null | string
  /** The chat's section, where reactions are kept; a bot's own chat only. */
  reactIn?: string
  retryMessage?: TranscriptMessage
  /** Arrived while this chat was open: each of its bubbles springs in as it appears. */
  fresh?: boolean
  /** Follows a bubble from the same side: it sits 4 px under it, one stack. */
  joined?: boolean
  /** A chat reads files once live. Null while opening from cache, omitted in rooms. */
  sessionId?: null | string
  /** Rooms draw a face beside every bot bubble; a bot's own chat does not. */
  showFace?: boolean
}) {
  const assistant = message.role === 'assistant'
  const settled = useRef<number>(undefined)
  const color = useFaceColor(bot, bot ? bot.display_name : null)
  // A live face shows what the bot feels over what it is doing.
  const emotion = useEmotion(assistant && message.streaming ? bot?.name : undefined)
  // Only a bubble sent from here carries its send; history is sent by definition.
  const source = !assistant && message.createdAt ? message.submission : undefined
  const late = useLate(source?.status === 'sending' ? source.since : undefined)

  const delivery =
    source?.status === 'sending'
      ? late
        ? 'failed'
        : 'sending'
      : (source && ['unknown', 'rejected', 'unavailable'].includes(source.status)) ||
          (!assistant && failed)
        ? 'failed'
        : undefined

  // A refused send has its card, with the reason and Retry; a late or unknown
  // one gets Retry here.
  const resend =
    onResend && (source?.status === 'sending' || source?.status === 'unknown')
      ? () => onResend(message)
      : undefined

  // The red mark retries whatever the Not sent line under it does.
  const retryMark = resend ?? (onRetry && retryMessage ? () => onRetry(retryMessage) : undefined)

  if (message.error) {
    if (docked) {
      return null
    }

    // An earlier failure stays in the history as one quiet line.
    if (!(mine && (quiet || message.request))) {
      return <StoppedLine message={message} name={bot?.display_name ?? 'The bot'} />
    }

    return (
      <StoppedCard
        message={message}
        mine={mine}
        name={bot?.display_name ?? 'The bot'}
        onDismiss={onDismiss ? () => onDismiss(message) : undefined}
        onFix={onFix}
        onRetry={onRetry && retryMessage ? () => onRetry(retryMessage) : undefined}
        quiet={quiet}
      />
    )
  }

  if (message.role === 'system' || message.role === 'tool') {
    return null
  }

  // Show the current words in the same bubble they will settle into. Only
  // finished bubbles have a history row the person can react to.
  const words: { row?: string; text: string; streaming?: boolean }[] = assistant
    ? [
        ...(message.parts ?? []).map((text, index) => ({ row: message.partIds?.[index], text })),
        {
          row: message.streaming ? undefined : message.textId,
          text: message.text,
          streaming: message.streaming
        }
      ]
    : [{ row: message.id, text: message.text }]

  const said = words.filter(word => word.text.trim())
  const bubbles = said.map(word => word.text)

  // Bubbles drawn when the row first rendered stay still; later ones spring in.
  const still = settled.current ?? (settled.current = fresh ? 0 : bubbles.length)

  // A bot's bubbles stand alone, like a text; only yours can be copied.
  const actions = assistant
    ? []
    : [
        {
          icon: <Copy size={14} />,
          label: 'Copy',
          onClick: () => void navigator.clipboard.writeText(ownWords(bubbles.join('\n\n')))
        },
        ...(onRecall
          ? [{ icon: <Undo2 size={14} />, label: 'Recall', onClick: () => onRecall(message) }]
          : [])
      ]

  // Files with no words: nothing to copy, but Recall still applies.
  const recallOnly = actions.filter(action => action.label !== 'Copy')
  const last = bubbles.length - 1
  const name = bot?.display_name ?? 'Bot'
  const from = { name: assistant ? name : 'Me' }

  // Give the first words a chance to arrive before starting the bot's
  // downloads. A reply containing only media shows it when the turn ends.
  const showMedia = assistant && (!message.streaming || bubbles.length > 0)
  const visuals = showMedia ? visualsOf(message) : []

  const replied = assistant && Boolean(message.text.trim())

  const column = said.map(({ row, streaming, text }, index) => (
    <div
      className={cn(
        'group/bubble flex gap-1',
        visuals.length ? 'max-w-[min(85%,40rem)]' : 'max-w-full',
        !assistant && 'flex-row-reverse'
      )}
      key={index}
    >
      <div className={cn('min-w-0 max-w-full', delivery === 'sending' && 'hex-pending')}>
        <MessageMenu
          chat={quoteIn}
          from={from}
          more={recallOnly.map(({ label, onClick }) => ({ label, onSelect: onClick }))}
          reactIn={assistant ? reactIn : undefined}
          row={row}
          text={text}
        >
          <div
            className={cn(
              assistant ? bubbleClass : userBubbleClass,
              index >= still && 'hex-message',
              index >= still && !assistant && 'hex-message-mine'
            )}
            data-outgoing-text={!assistant || undefined}
            style={assistant ? botBubbleStyle(color) : undefined}
          >
            {text ? (
              <div className="hex-prose" {...saidBy(from)}>
                <Markdown streaming={streaming} text={text} />
              </div>
            ) : null}
          </div>
        </MessageMenu>
        {/* Yours on what the bot said; the bot's on what you said. */}
        <BubbleReactions
          botName={name}
          inputId={assistant ? undefined : message.inputId}
          messageId={row}
          mine={!assistant}
          sectionId={reactIn}
        />
      </div>
      {index === last && delivery ? <DeliveryMark delivery={delivery} onRetry={retryMark} /> : null}
      {index === last && delivery !== 'sending' && actions.length > 0 && !message.streaming ? (
        <BubbleActions actions={actions} />
      ) : null}
      {assistant && reactIn && row ? <ReactButton messageId={row} sectionId={reactIn} /> : null}
    </div>
  ))

  // One keyed child in a flat list: when the final reply lands under it, the
  // frame stays put instead of reloading the page.
  if (visuals.length) {
    column.splice(
      replied ? last : bubbles.length,
      0,
      <Visuals color={color} fresh={fresh} key="visuals" visuals={visuals} />
    )
  }

  // What the message carries sits above its words, outside the bubble. A
  // message of files alone keeps its delivery mark and Recall beside them.
  if (message.attachments.length) {
    column.unshift(
      <div
        className={cn(
          'flex max-w-full gap-1',
          !assistant && 'flex-row-reverse',
          delivery === 'sending' && 'hex-pending'
        )}
        key="attachments"
      >
        <Attachments
          attachments={message.attachments}
          mine={!assistant}
          onFile={onFile}
          onImage={onImage}
          sessionId={sessionId}
        />
        {!bubbles.length && delivery ? (
          <DeliveryMark delivery={delivery} onRetry={retryMark} />
        ) : null}
        {!bubbles.length &&
        delivery !== 'sending' &&
        recallOnly.length > 0 &&
        !message.streaming ? (
          <BubbleActions actions={recallOnly} />
        ) : null}
      </div>
    )

    // Files alone have no bubble: the bot's reaction sits under them.
    if (!bubbles.length && !assistant) {
      column.splice(
        1,
        0,
        <BubbleReactions
          botName={name}
          inputId={message.inputId}
          key="attachment-reactions"
          messageId={message.id}
          mine
          sectionId={reactIn}
        />
      )
    }
  }

  // Under the reply: the files the bot shared and what its media tools made. A
  // picture, video or audio file shows or plays there; any other is a card.
  const shared = showMedia && (onFile || sessionId === null) ? sharedAttachments(message) : []

  if (shared.length) {
    column.push(
      <Attachments
        attachments={shared}
        key="shared"
        mine={false}
        onFile={onFile}
        onImage={onImage}
        sessionId={sessionId}
      />
    )
  }

  // A step that only used tools shows nothing, so it takes no room: its
  // padding would push the card after it away from the message before.
  if (
    !column.length &&
    !(assistant && asks(message).length) &&
    !(delivery === 'failed' && resend && !lined)
  ) {
    return null
  }

  // The column reads in order: the bot's messages. Nothing stays for how it
  // got there, and the live status is `TurnStatus`, under the whole
  // conversation. The bots it asked get their own row under the turn, two
  // faces turned toward each other.
  return (
    <TagScope onFile={onFile} speaker={assistant ? (bot?.name ?? null) : null}>
      <article
        className={cn(
          'group flex gap-2',
          joined ? 'pt-1' : 'pt-4',
          assistant ? 'justify-start' : 'flex-row-reverse'
        )}
        data-send-id={!assistant ? message.id : undefined}
        data-testid={assistant ? 'bot-message' : 'user-message'}
      >
        {assistant &&
        showFace &&
        (bubbles.length > 0 || visuals.length > 0 || message.streaming) ? (
          <Avatar
            className="mt-1"
            {...botFace(bot)}
            mood={emotion ?? liveMood(message)}
            name={name}
            size="sm"
          />
        ) : null}
        <div
          className={cn(
            'flex min-w-0 flex-col gap-1',
            visuals.length ? 'w-full' : 'max-w-[min(85%,40rem)]',
            assistant ? 'items-start' : 'items-end'
          )}
        >
          {column}
          {/* A refused send has its own Not sent line under this; a failed turn, its Stopped card. */}
          {delivery === 'failed' && resend && !lined ? (
            <NotSent
              label="Delivery unconfirmed"
              onRetry={resend}
              reason={
                source?.status === 'sending'
                  ? 'The daemon has not answered yet.'
                  : source?.reason && plainError(source.reason)
              }
            />
          ) : null}
        </div>
      </article>
      {assistant ? <AskingRow fresh={fresh} message={message} sender={bot?.name ?? null} /> : null}
    </TagScope>
  )
})

/**
 * The one live line of a running turn, under everything else in the chat: a
 * card the bot waits on or one you answered sits above it, never below. It
 * says what the running step does, and "Working…" between steps or when the
 * chat opened partway through a turn.
 */
export function TurnStatus({
  bot,
  checking,
  compacting,
  messages,
  working
}: {
  bot?: Bot
  checking?: string
  compacting?: boolean
  messages: TranscriptMessage[]
  working?: boolean
}) {
  // The newest message still at work says what the bot is doing.
  const live = messages.findLast(message => message.role === 'assistant' && isWorking(message))

  // A live face shows what the bot feels over what it is doing.
  const emotion = useEmotion(live?.streaming ? bot?.name : undefined)
  const name = bot?.display_name ?? 'Bot'

  const face = (
    <Avatar
      {...botFace(bot)}
      mood={(live && (emotion ?? liveMood(live))) ?? 'working'}
      name={name}
      size="sm"
    />
  )

  if (compacting && (live || working)) {
    return (
      <div className="flex pt-1">
        <StatusLine face={face} label={phaseLabel('summarising')} name={name} />
      </div>
    )
  }

  if (live) {
    return (
      <div className="flex pt-1">
        <LiveStatus face={face} message={live} name={name} />
      </div>
    )
  }

  // A turn that only waits on a teammate leaves the line to its ask row.
  if (
    !(checking || working) ||
    messages.some(
      message =>
        message.role === 'assistant' && message.toolCalls.some(call => call.status === 'running')
    )
  ) {
    return null
  }

  return (
    <div className="flex pt-1">
      <StatusLine face={face} label={phaseLabel('working')} name={name} />
    </div>
  )
}

/**
 * A card the bot is waiting on, in the same row as its bubbles. Rooms pass the
 * bot so its face leads the card; a bot's own chat has no faces in the column.
 * Like a bubble, it sits 4 px under the bot's bubble or card before it
 * (`joined`) and a full step under yours.
 */
export function CardRow({
  bot,
  children,
  joined = true
}: {
  bot?: Bot
  children: React.ReactNode
  joined?: boolean
}) {
  return (
    <div className={cn('flex gap-2', joined ? 'pt-1' : 'pt-4')}>
      {bot ? <Avatar className="mt-1" {...botFace(bot)} name={bot.display_name} size="sm" /> : null}
      {children}
    </div>
  )
}

const APPROVAL_BUTTONS: Record<ApprovalChoice, string> = {
  always: 'Always allow',
  deny: 'Deny',
  once: 'Allow once',
  session: 'Allow for now'
}

const APPROVAL_CHOICES: Record<ApprovalChoice, string> = {
  always: 'Always allowed',
  deny: 'Denied',
  once: 'Allowed once',
  session: 'Allowed for now'
}

export function ApprovalCard({ approval }: { approval: ApprovalRequest }) {
  if (approval.form?.kind === 'plugin') {
    return <PluginCard approval={approval} form={approval.form} />
  }

  if (approval.form?.kind === 'email_draft') {
    return <EmailDraftCard approval={approval} form={approval.form} />
  }

  if (approval.form?.kind === 'vault_secret') {
    return <VaultSecretCard approval={approval} form={approval.form} />
  }

  if (approval.form) {
    return <SignInCard approval={approval} form={approval.form} />
  }

  return <ChoiceCard approval={approval} />
}

function ChoiceCard({ approval }: { approval: ApprovalRequest }) {
  const summaryId = useId()
  const [open, setOpen] = useState(false)
  const [showCommand, setShowCommand] = useState(false)
  const card = useCardMotion(Boolean(approval.decision), 'choice')
  const [sending, setSending] = useState<ApprovalChoice | null>(null)
  const [error, setError] = useState<null | string>(null)

  const choose = async (choice: ApprovalChoice) => {
    if (sending) {
      return
    }

    setSending(choice)
    setError(null)

    try {
      await approvalRespond(approval.sessionId, approval.requestId, choice)
      transcriptActions().resolveApproval(approval.sessionId, approval.requestId, choice)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
      setSending(null)
    }
  }

  const commandBlock = approval.command ? (
    <pre className="overflow-auto rounded-[12px] bg-background/75 px-3 py-2 font-mono text-[length:var(--text-meta)] leading-[1.5] text-foreground/90 ring-1 ring-inset ring-foreground/[0.06]">
      {approval.command}
    </pre>
  ) : null

  // Once answered, the card leaves one small line under the message: a record
  // of what you chose, not something the bot said. The line is the start of its
  // own details: it unrolls in place, so the first line never moves. The button
  // lies under the text, which is selectable once open.
  if (approval.decision) {
    const denied = approval.decision === 'deny'
    const command = approval.command?.trim()
    const summary = approval.title || command || approval.reason
    const Mark = denied ? X : Check

    return (
      <div
        className="group/approval relative isolate my-2 grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3 px-3.5 text-[length:var(--text-meta)] leading-[1.5] text-muted"
        ref={card}
      >
        <button
          aria-describedby={summaryId}
          aria-expanded={open}
          className="hex-focus col-span-full row-start-1 grid grid-cols-subgrid content-start items-center rounded-md"
          onClick={() => setOpen(!open)}
          type="button"
        >
          <span
            className={cn(
              'flex items-center gap-1.5',
              denied ? 'text-danger' : 'text-foreground/85'
            )}
          >
            <Mark
              aria-hidden
              className={cn('shrink-0', !denied && 'text-success')}
              size={13}
              strokeWidth={2.5}
            />
            {APPROVAL_CHOICES[approval.decision]}
          </span>
          <ChevronDown
            aria-hidden
            className={cn(
              'col-start-3 opacity-60 transition-transform duration-[var(--hex-motion-panel)] ease-[var(--hex-ease-out)]',
              open && 'rotate-180'
            )}
            size={12}
          />
        </button>
        <div
          className={cn(
            'hex-unroll col-start-2 row-start-1',
            open ? 'text-foreground' : 'pointer-events-none group-hover/approval:text-foreground'
          )}
          data-card-title
          data-open={open || undefined}
          // A click closes it again; a drag selects text to copy.
          onClick={() => window.getSelection()?.isCollapsed && setOpen(false)}
        >
          <div>
            <p
              className={cn(
                'whitespace-pre-wrap [overflow-wrap:anywhere]',
                !approval.title && command && 'font-mono'
              )}
              id={summaryId}
            >
              {summary}
            </p>
            <div className="space-y-2 pt-2 text-muted" inert={!open}>
              {approval.title && command ? (
                <p className="whitespace-pre-wrap font-mono text-foreground/90 [overflow-wrap:anywhere]">
                  {command}
                </p>
              ) : null}
              {approval.reason && approval.reason !== summary ? <p>{approval.reason}</p> : null}
              {approval.decision === 'always' && approval.rule ? (
                <p>Saved rule: {approval.rule}</p>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    )
  }

  // When a plain-English title is provided (Auto mode), keep raw commands
  // tucked behind a quiet disclosure so the user rarely has to read shell syntax.
  const hideCommandByDefault = Boolean(approval.title && approval.command)

  return (
    <div
      className="hex-bubble my-0.5 w-full min-w-0 max-w-[min(85%,28rem)] rounded-[20px] bg-bubble px-4 py-3.5 ring-1 ring-inset ring-foreground/[0.09]"
      ref={card}
    >
      <div
        className="text-[length:var(--text-body)] font-semibold leading-[1.35] tracking-[-0.01em]"
        data-card-title
      >
        {approval.title || 'Approval needed'}
      </div>
      {hideCommandByDefault ? (
        <>
          {approval.reason ? (
            <p className="mt-1.5 text-[length:var(--text-secondary)] leading-[1.45] text-muted">
              {approval.reason}
            </p>
          ) : null}
          <button
            aria-expanded={showCommand}
            className="hex-focus mt-2.5 inline-flex items-center gap-1 rounded-md text-[length:var(--text-meta)] font-medium text-muted transition-colors duration-[var(--hex-motion-fast)] hover:text-foreground"
            onClick={() => setShowCommand(!showCommand)}
            type="button"
          >
            <span>{showCommand ? 'Hide command' : 'Show command'}</span>
            <ChevronDown
              aria-hidden
              className={cn(
                'transition-transform duration-[var(--hex-motion-fast)]',
                showCommand && 'rotate-180'
              )}
              size={12}
            />
          </button>
          {showCommand && commandBlock ? <div className="mt-2">{commandBlock}</div> : null}
        </>
      ) : (
        <div className="mt-2.5 space-y-2">
          {commandBlock}
          {approval.reason ? (
            <p className="text-[length:var(--text-secondary)] leading-[1.45] text-muted">
              {approval.reason}
            </p>
          ) : null}
        </div>
      )}
      {approval.choices.includes('always') && approval.rule ? (
        <p className="mt-2.5 text-[length:var(--text-meta)] leading-[1.4] text-muted">
          Always allow saves: {approval.rule}
        </p>
      ) : null}
      {error ? (
        <p className="mt-2 text-[length:var(--text-meta)] text-danger" role="alert">
          {error}
        </p>
      ) : null}
      <div className="mt-3.5 flex flex-wrap items-center gap-2">
        {approval.choices.map(choice => (
          <Button
            busy={sending === choice}
            className={cn(
              'h-[32px] rounded-full',
              choice === 'deny' ? 'px-3 text-muted hover:bg-danger/10 hover:text-danger' : 'px-3.5'
            )}
            disabled={sending !== null}
            key={choice}
            onClick={() => void choose(choice)}
            size="sm"
            variant={choice === 'once' ? 'primary' : choice === 'deny' ? 'ghost' : 'secondary'}
          >
            {APPROVAL_BUTTONS[choice]}
          </Button>
        ))}
      </div>
    </div>
  )
}

export function suggestedPrompts(description: string, name = 'this bot'): string[] {
  const first = description.trim()
    ? `What can you help me with, ${name}? Give me two examples.`
    : `What can you help me with, ${name}?`

  return [
    first,
    'Tell me what you remember about me so far.',
    'Suggest three things we could do together right now.'
  ]
}

/**
 * Reopen and resend once only after an explicit rejection before acceptance.
 *
 * `resend` tries an input whose outcome is unknown again under its own
 * `input_id`. The daemon reserves that key on first sight, so a copy that did
 * arrive answers "already reserved" and is never taken twice.
 */
async function submitOrReopen(
  sessionId: string,
  sectionId: string | null,
  text: string,
  retry: {
    current: () => boolean
    draft?: SentDraft
    onLegacyFailure?: (status: 'failed' | 'unconfirmed') => void
    pending: TranscriptMessage
    /** Undefined only when an older daemon did not return upload IDs. */
    uploads: string[] | undefined
    resend?: boolean
  }
): Promise<boolean> {
  const { current, draft, uploads = [] } = retry
  const files = draft?.files ?? []
  let pending = retry.pending
  const identified = useConnection.getState().daemon?.transcript_identity === true
  // An unconfirmed floating screenshot can stay staged even after leaving
  // and reopening a chat. Select only this message's uploads on desktop,
  // including an empty list for text-only messages.
  const selectUploads = identified || (getBridge()?.floatingBot && retry.uploads !== undefined)
  // A new message interrupts a reply but waits for a summary. A resend
  // may already be the turn the bot is working on, so it never stops one.
  const interrupt = !retry.resend

  if (!current()) {
    return false
  }

  if (identified && draft && pending.inputId) {
    sentDrafts.set(pending.inputId, draft)
  }

  const { target, epoch } = useConnection.getState()
  let active = sessionId
  let staged: string[] | null = uploads
  let failure: unknown

  const begin = () => {
    if (identified) {
      transcriptActions().inputSubmitting(active, pending.id, staged ?? [])
    }
  }

  const accepted = () => {
    if (pending.inputId) {
      settleDraft(pending.inputId)
    }

    if (identified) {
      transcriptActions().inputSettled(
        active,
        pending.submission?.row ?? pending.id,
        pending.inputId,
        'accepted',
        []
      )
    }
  }

  begin()

  try {
    await promptSubmit(sessionId, text, {
      ...(identified && { input_id: pending.inputId, interrupt }),
      ...(selectUploads && { attachments: uploads })
    })

    accepted()

    return current()
  } catch (error) {
    failure = error

    if (!current()) {
      return false
    }

    // Network failures and provider errors leave acceptance unknown. Only
    // the gateway's missing-live-session rejection is safe to resend.
    if (
      sectionId &&
      error instanceof JsonRpcGatewayError &&
      error.code === 4001 &&
      /^session not found$/i.test(error.message)
    ) {
      staged = null

      try {
        const reopened = await sectionsActions().open(sectionId)

        if (!current()) {
          return false
        }

        if (reopened.liveSessionId) {
          active = reopened.liveSessionId

          // open keeps an optimistic row ahead of history on a reused ID.
          // A replacement ID, or a replaced snapshot, needs that row once.
          if (
            pending &&
            !useTranscripts
              .getState()
              .bySession[active]?.messages.some(message => message.id === pending.id)
          ) {
            pending = transcriptActions().appendUserMessage(active, text, pending.attachments)
            rekeyDraft(retry.pending.inputId, pending.inputId!)
          }

          // Closing a process can discard its staged uploads. Send the
          // original bytes again and name only these uploads on the retry.
          begin()
          const attachments: string[] = []

          for (const { file } of files) {
            const upload = await attachFile(active, file)

            if (!current()) {
              return false
            }

            if (typeof upload.id !== 'string') {
              throw new Error('The daemon did not return an attachment ID. Attach the file again.')
            }

            attachments.push(upload.id)
          }

          if (identified) {
            const inputId = newInputId()
            transcriptActions().setInputId(active, pending.id, inputId)
            rekeyDraft(pending.inputId, inputId)
            pending = { ...pending, inputId }
          }

          staged = attachments
          begin()
          await promptSubmit(active, text, {
            attachments,
            ...(identified && { input_id: pending.inputId, interrupt })
          })

          accepted()
          failure = undefined

          return current()
        }
      } catch (retryError) {
        failure = retryError
      }
    }

    return false
  } finally {
    if (
      failure !== undefined &&
      target === useConnection.getState().target &&
      epoch === useConnection.getState().epoch
    ) {
      const message = failure instanceof Error ? failure.message : String(failure)

      // Another try under this key reached the daemon first, but Pi may
      // still refuse it: the outcome stays unknown, with Retry, until the
      // stored row or its turn shows it was taken.
      const reserved =
        failure instanceof JsonRpcGatewayError &&
        failure.code === 4202 &&
        /already reserved/i.test(failure.message)

      // A refused resend under the same key proves nothing either: the daemon
      // checks that it is free and has the uploads before it looks at the
      // key, so the first try may still be waiting or already taken. It stays
      // unknown, under its key, until history shows which.
      const settles = !reserved && !retry.resend

      // 5201 is Pi's refusal. 5200 can be a bot lost before it answered or a
      // title-save error after acceptance. Transport failures and arbitrary
      // error objects also prove nothing about whether Pi took input.
      const rejected =
        settles &&
        failure instanceof JsonRpcGatewayError &&
        [4002, 4200, 4202, 5201].includes(failure.code ?? 0)

      const unavailable =
        settles &&
        (staged === null ||
          (failure instanceof JsonRpcGatewayError && [4001, 4204].includes(failure.code ?? 0)))

      const status = unavailable ? 'unavailable' : rejected ? 'rejected' : 'unknown'

      const detail =
        status === 'unavailable' && (files.length || uploads.length)
          ? `${message}. Attach the files again before sending.`
          : message

      if (identified) {
        // An unknown outcome keeps its uploads: Retry sends them again under
        // the same input_id, which the daemon refuses if the first try landed.
        transcriptActions().inputSettled(
          active,
          pending.submission?.row ?? pending.id,
          pending.inputId,
          status,
          status === 'rejected' || status === 'unknown' ? staged : null,
          current() ? detail : undefined
        )
      } else if (retry.onLegacyFailure) {
        // A floating question has its own retry notice. Remove its local
        // echo so retrying does not leave a second bubble behind.
        transcriptActions().dismiss(active, pending.id)
        retry.onLegacyFailure(status === 'unknown' ? 'unconfirmed' : 'failed')
      } else if (current()) {
        // Legacy events cannot prove which input failed. Keep the draft for
        // manual resend without changing an answer already running.
        transcriptActions().requestFailed(active, detail)
      }
    }
  }
}

/**
 * What the composer held for each message it sent, by input key. The field
 * clears when the bubble appears; a send that ends where neither its bubble
 * nor its card can retry it comes back to edit from here. The saved draft
 * stays until the bot takes the message, so a reload never loses one that did
 * not send.
 */
type SentDraft = {
  comments: FileComment[]
  files: DraftAttachment[]
  section: null | string
  text: string
}

const sentDrafts = new Map<string, SentDraft>()

/** The bot took it: its saved draft goes, unless something new was typed since. */
function settleDraft(key: string) {
  const held = sentDrafts.get(key)

  if (!held) {
    return
  }

  sentDrafts.delete(key)

  if (held.section && draftsActions().byId[held.section] === held.text) {
    draftsActions().clear(held.section)
  }
}

/** The same message sent under a new key keeps its saved draft. */
function rekeyDraft(from: string | undefined, to: string) {
  const held = from ? sentDrafts.get(from) : undefined

  if (held && from !== to) {
    sentDrafts.delete(from!)
    sentDrafts.set(to, held)
  }
}

/** A send that failed where neither its bubble nor its card can retry it. */
function stranded(message: TranscriptMessage): boolean {
  const source = message.submission

  return (
    source?.status === 'unavailable' || (source?.status === 'rejected' && source.uploads === null)
  )
}

type DropFiles = (transfer: DataTransfer, current: () => boolean) => void

function Composer({
  accessory,
  bot,
  dock,
  draftVersion,
  dropRef,
  onFile,
  onImage,
  onScreenshot,
  sectionId,
  sessionId,
  status,
  streaming
}: {
  accessory?: React.ReactNode
  bot?: Bot
  /** The chat's notices, just above the field. */
  dock?: React.ReactNode
  /** Changes when the draft was written outside the composer, as by Recall. */
  draftVersion?: number
  dropRef: React.Ref<DropFiles>
  /** Opens an uploaded file beside the chat. */
  onFile: (file: FileTarget) => void
  /** Opens an uploaded picture over the chat. */
  onImage: ImageOpener
  onScreenshot: () => void
  sectionId: string | null
  sessionId: string | null
  status?: BotStatus
  streaming: boolean
}) {
  const [text, setText] = useState(() => {
    const saved = (sectionId ? draftsActions().byId[sectionId] : '') ?? ''

    const shown = (sessionId && useTranscripts.getState().bySession[sessionId]?.messages) || []

    // A message still in its bubble shows there, not here as well.
    return [...sentDrafts].some(
      ([key, held]) =>
        held.section === sectionId &&
        held.text === saved &&
        shown.some(message => message.inputId === key)
    )
      ? ''
      : saved
  })

  const [attachmentError, setAttachmentError] = useState('')
  const mini = useUi(state => state.miniChat)

  const question = useUi(state =>
    state.miniMessages.find(item => item.section === sectionId && item.status === 'queued')
  )

  const [sending, setSending] = useState(false)
  // While a message is on its way its files stay as they are; a reopen that
  // sends them again does so for that message.
  const draft = useDraftFiles(sending ? null : sessionId)
  const { add, files } = draft
  const [readingDrops, setReadingDrops] = useState(0)
  const ready = !readingDrops && draft.ready

  // The whole chat accepts drops. Keep the read and its result with this draft.
  useImperativeHandle(
    dropRef,
    () => async (transfer, current) => {
      setReadingDrops(count => count + 1)

      try {
        const { files, refused } = await droppedFiles(transfer)

        if (current()) {
          add(files)
          setAttachmentError(refused ?? '')
        }
      } finally {
        setReadingDrops(count => count - 1)
      }
    },
    [add]
  )
  // Quotes and comments left on files beside the chat go with the next message.
  const chat = sectionId ?? sessionId
  const [resource, setResource] = useState<'device' | 'folder' | null>(null)
  const comments = useChatComments(chat)

  // A quote alone says nothing yet.
  const empty =
    !text.trim() && !files.length && comments.every(comment => comment.message)

  const outbox = useFileComments(state => (chat ? (state.outbox[chat]?.length ?? 0) : 0))

  // One page copy per file, so opening it again goes back to its tab.
  const copies = useRef(new Map<string, string>())

  const copyOf = (id: string, file: File) => {
    const kept = copies.current.get(id)
    const url = kept && stillHeld(kept) ? kept : holdCopy(file)
    copies.current.set(id, url)

    return url
  }

  // Sent while the chat was still opening: it goes the moment the chat opens.
  const [queued, setQueued] = useState(false)
  // The newest send owns `sending`: an earlier one ending never unlocks it.
  const sends = useRef(0)
  const [flushing, setFlushing] = useState(false)
  const picker = useRef<HTMLInputElement>(null)

  useInterruptedFiles(
    sectionId,
    () =>
      files.length && !sending && !queued && !flushing ? files.map(item => item.file) : undefined,
    add
  )

  useEffect(() => {
    if (mini?.section === sectionId) {
      document.getElementById('conversation-composer')?.focus({ preventScroll: true })
    }
  }, [mini, sectionId])

  // A screenshot arriving during an earlier Send waits for the next draft.
  useEffect(() => {
    if (chat && outbox) {
      const busy = sending || queued || flushing

      const incoming = fileCommentsActions().takeFiles(
        chat,
        busy ? file => !(file instanceof Screenshot) : undefined
      )

      add(incoming)

      if (incoming.some(file => file instanceof Screenshot)) {
        setAttachmentError('')
        onScreenshot()
        const field = document.getElementById('conversation-composer')
        // Wait for the + menu to finish returning focus to its trigger.
        requestAnimationFrame(() => field?.focus({ preventScroll: true }))
      }
    }
  }, [add, chat, flushing, onScreenshot, outbox, queued, sending])

  // The send that runs once open files are saved, with what the composer holds then.
  const sendRef = useRef<() => Promise<void>>(async () => {})

  const send = async (flushed = false, quick?: MiniMessage) => {
    // A floating question has its own text and screenshot. Never include or
    // clear files, quotes or text from the chat's unfinished draft.
    if (sending || (quick ? !quick.current() : empty || !ready)) {
      return
    }

    if (!sessionId) {
      setQueued(true)

      return
    }

    // The bot reads each open file as it is on screen: its edit saves first.
    // One that cannot save is shown, saying why, and the message waits. A
    // second Send while the files save does nothing; the send itself then
    // takes what the composer holds, typing done while it waited included.
    if (!flushed && !quick) {
      if (flushing) {
        return
      }

      setFlushing(true)
      const saved = await flushOpenFiles().finally(() => setFlushing(false))

      // Only while this composer is still on screen: leaving the chat drops it.
      if (saved && picker.current?.isConnected) {
        await sendRef.current()
      }

      return
    }

    const own = ++sends.current
    setSending(true)

    // Capture the sender: a route or daemon can change before the bot takes it.
    const { target, epoch, daemon } = useConnection.getState()
    const source = picker.current
    // A retry starts a new attempt. A late upload from a dropped connection
    // cannot submit the question on the replacement socket.
    const attempt = connectionRead()

    const sameDaemon = () =>
      target === useConnection.getState().target &&
      epoch === useConnection.getState().epoch &&
      daemon?.install_id === useConnection.getState().daemon?.install_id &&
      daemon?.one_chat === useConnection.getState().daemon?.one_chat &&
      daemon?.transcript_identity === useConnection.getState().daemon?.transcript_identity

    const current = () =>
      sameDaemon() && Boolean(source?.isConnected) && (!quick || (attempt() && quick.current()))

    const staged: string[] = []
    // Until the transcript takes over, even leaving during upload must
    // leave an explicit retry in the original chat.
    let questionResult: MiniMessage['status'] | null = 'failed'

    try {
      const identified = useConnection.getState().daemon?.transcript_identity === true

      // Screenshots and files kept for an older daemon only upload on Send.
      const outgoingText = quick?.text ?? text
      const outgoing: DraftAttachment[] = quick ? [] : files

      if (quick?.image) {
        outgoing.push({
          file: new Screenshot(quick.image),
          id: newInputId(),
          preview: quick.image,
          upload: { state: 'kept' }
        })
      }

      const answers: AttachResult[] = []

      for (const item of outgoing) {
        if (item.upload.state === 'ready') {
          answers.push(item.upload.result)

          continue
        }

        const uploaded = await attachFile(sessionId, item.file)

        if (typeof uploaded.id === 'string') {
          staged.push(uploaded.id)
        } else if (identified || (quick && files.some(file => file.upload.state !== 'kept'))) {
          // Without an ID the only fallback is to send every staged file.
          // Never do that with another draft's uploads in the same session.
          throw new Error('The daemon did not return an attachment ID. Attach the file again.')
        }

        if (!current() || (quick && !useUi.getState().miniMessages.includes(quick))) {
          return
        }

        answers.push(uploaded)
      }

      const uploads = answers.map(answer => (typeof answer.id === 'string' ? answer.id : undefined))

      const attachments: Attachment[] = outgoing.map((item, index) => {
        const kind = sentKind(item.file)

        return {
          dataUrl: item.preview,
          dimensions: answers[index]?.dimensions,
          id: uploads[index] ?? item.id,
          kind,
          mime: item.file.type,
          name: item.file.name,
          // Keep the daemon path for history sizes and as a fallback for a lost local preview.
          path: answers[index]?.path,
          size: item.file.size,
          url:
            kind === 'pdf' || kind === 'video' || kind === 'audio' ? holdCopy(item.file) : undefined
        }
      })

      // Files sent without words say what the mobile app says for them; the
      // comments on files beside the chat follow the words.
      const sentComments = chat && !quick ? fileCommentsActions().take(chat) : []
      const said = withComments(attachmentPrompt(outgoingText, outgoing.length > 0), sentComments)

      const lift =
        identified && !quick
          ? sendOrigin(document.getElementById('conversation-composer'))
          : undefined

      const pending = transcriptActions().appendUserMessage(sessionId, said, attachments)
      lift?.(pending.id)

      if (sectionId) {
        sectionsActions().markTouched(sectionId, outgoingText)
      }

      const clear = () => {
        setText('')
        draft.take()

        if (sectionId) {
          draftsActions().clear(sectionId)
        }
      }

      // The bubble holds the message now, greyed until the bot takes it and
      // with Retry if it does not, so the field clears at once. Older daemons
      // cannot say which send failed and keep the draft until one is taken.
      if (identified && !quick) {
        setText('')
        draft.take()
        setSending(false)
      }

      // Identified messages own their uploads and retry in the transcript.
      // Older daemons need the original floating question if submission fails.
      questionResult = null

      if (identified || !quick) {
        staged.length = 0
      }

      const sent = await submitOrReopen(sessionId, sectionId, said, {
        current,
        draft: {
          comments: sentComments,
          files: outgoing,
          section: quick ? null : sectionId,
          text: outgoingText
        },
        onLegacyFailure: quick
          ? status => {
              questionResult = status
            }
          : undefined,
        pending,
        uploads: uploads.every(id => id !== undefined) ? uploads : undefined
      })

      if (questionResult !== 'failed') {
        staged.length = 0
      }

      if (!sent) {
        // An older daemon keeps the draft in the composer to send again; its
        // comments come back with it.
        if (!identified && chat && !quick) {
          fileCommentsActions().restore(chat, sentComments)
        }

        return
      }

      if (!identified && !quick) {
        clear()
      }
    } catch (error) {
      // Nothing was sent, as when a kept file failed to upload. The files stay
      // in the composer, and a turn already running keeps its stream and Stop.
      if (quick) {
        questionResult = 'failed'
      } else if (current()) {
        transcriptActions().requestFailed(
          sessionId,
          error instanceof Error ? error.message : String(error)
        )
      }
    } finally {
      if (quick) {
        useUi.getState().updateMiniMessage(quick, questionResult)
      }

      // A later upload failed or the chat closed before we could submit.
      if (staged.length && sameDaemon()) {
        await Promise.all(staged.map(id => attachmentRemove(sessionId, id)))
      }

      if (sends.current === own) {
        setSending(false)
      }

      if (sectionId && current()) {
        void sectionsActions().settleTitle(sectionId)
      }
    }
  }

  sendRef.current = () => send(true)

  const insert = (spoken: string) => {
    const field = document.getElementById('conversation-composer') as HTMLTextAreaElement | null
    const now = field?.value ?? text
    const next = insertIntoDraft(now, spoken, field?.selectionStart, field?.selectionEnd)

    setText(next.text)

    if (sectionId) {
      draftsActions().set(sectionId, next.text)
    }

    placeCaret(field, next.caret)
  }

  const voice = useVoice(sectionId ?? sessionId, insert)

  // Enter in the isolated bar already confirmed this message. Consume it
  // exactly once, after the primary bot's own live session has been verified.
  useEffect(() => {
    if (!question || !sessionId || sending || queued || flushing || !question.current()) {
      return
    }

    const claimed = useUi.getState().updateMiniMessage(question, 'sending')

    if (claimed) {
      onScreenshot()
      void send(false, claimed)
    }
    // As for a queued Send, read the current composer when the chat opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [question, sessionId, sending, queued, flushing, onScreenshot])

  const speaking = voice.phase !== 'idle'

  // A message sent while the chat opened goes once it is open and any file
  // added meanwhile is up.
  useEffect(() => {
    if (queued && sessionId && ready) {
      setQueued(false)
      void send()
    }
    // `send` reads the latest text and files when the chat opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queued, sessionId, ready])

  // A chat you switch to takes your typing at once. A touch screen keeps its
  // keyboard down until you tap the field.
  useEffect(() => {
    if (window.matchMedia?.('(pointer: fine)').matches) {
      document.getElementById('conversation-composer')?.focus({ preventScroll: true })
    }
  }, [])

  useEffect(() => {
    const node = document.getElementById('conversation-composer') as HTMLTextAreaElement | null

    // Out of sight behind the recording bar, it would measure 0 tall.
    if (!speaking) {
      fitField(node)
    }
  }, [speaking, text])

  // A message sent from here that nothing can retry comes back to edit,
  // whole, once the composer is empty: never mixed into a newer draft.
  const strandedId = useTranscripts(state =>
    sessionId
      ? state.bySession[sessionId]?.messages.find(
          message => message.inputId && sentDrafts.has(message.inputId) && stranded(message)
        )?.inputId
      : undefined
  )

  // One history now holds lets its saved draft go too.
  const takenId = useTranscripts(state =>
    sessionId
      ? state.bySession[sessionId]?.messages.find(
          message =>
            message.role === 'user' &&
            !message.createdAt &&
            message.inputId &&
            sentDrafts.has(message.inputId)
        )?.inputId
      : undefined
  )

  useEffect(() => {
    if (takenId) {
      settleDraft(takenId)
    }
  }, [takenId])

  useEffect(() => {
    const held = strandedId ? sentDrafts.get(strandedId) : undefined

    if (!strandedId || !held || !empty) {
      return
    }

    sentDrafts.delete(strandedId)
    setText(held.text)
    draft.restore(held.files)

    if (chat) {
      fileCommentsActions().restore(chat, held.comments)
    }

    if (sectionId) {
      draftsActions().set(sectionId, held.text)
    }
    // `draft.restore` is new each render; the files come back once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [empty, sectionId, strandedId])

  useEffect(() => {
    if (draftVersion && sectionId) {
      setText(draftsActions().byId[sectionId] ?? '')
      document.getElementById('conversation-composer')?.focus()
    }
  }, [draftVersion, sectionId])

  return (
    <ComposerShell
      above={
        files.length || comments.length ? (
          <>
            {chat && comments.length ? <CommentChips chat={chat} comments={comments} /> : null}
            {files.length ? (
              <DraftFiles
                compactWindows={mini?.section === sectionId}
                files={files}
                onOpen={({ file, id, preview, upload }) => {
                  const kind = sentKind(file)

                  if (kind === 'image' && preview) {
                    onImage(preview, file.name)
                  } else if (upload.state === 'ready' || upload.state === 'kept') {
                    // As the message will open it: a file the daemon keeps from
                    // there, a PDF, video or audio file, or one not sent yet,
                    // from this page's copy.
                    const local =
                      upload.state === 'kept' ||
                      kind === 'pdf' ||
                      kind === 'video' ||
                      kind === 'audio'

                    onFile({
                      mime: file.type || mimeOf(file.name),
                      name: file.name,
                      path: upload.state === 'ready' && !local ? upload.result.path : undefined,
                      url: local ? copyOf(id, file) : undefined
                    })
                  }
                }}
                onRemove={id => {
                  // Its tab beside the chat goes with it: the daemon's copy is gone.
                  const item = files.find(file => file.id === id)
                  const copy = copies.current.get(id)

                  if (item?.upload.state === 'ready' && item.upload.result.path) {
                    visualsActions().close(`file:${item.upload.result.path}`)
                  }

                  if (copy) {
                    visualsActions().close(`file:${copy}`)
                    copies.current.delete(id)
                  }

                  draft.remove(id)
                }}
                onRetry={draft.retry}
              />
            ) : null}
          </>
        ) : null
      }
      accessory={accessory}
      addMenu={
        <AddMenu
          bot={bot?.name}
          onAttach={() => picker.current?.click()}
          onError={setAttachmentError}
          onRequest={insert}
          onResource={bot ? setResource : undefined}
          onScreen={files => {
            if (!(files[0] instanceof Screenshot)) {
              add(files)

              return
            }

            if (chat && picker.current?.isConnected) {
              for (const file of files) {
                fileCommentsActions().attach(chat, file)
              }
            }
          }}
        />
      }
      canSend={!empty && ready}
      dock={
        <>
          {dock}
          {readingDrops > 0 && <p role="status">Reading files…</p>}
          {attachmentError ? (
            <button
              className="mb-2 text-danger"
              onClick={() => setAttachmentError('')}
              role="alert"
              type="button"
            >
              {attachmentError} ×
            </button>
          ) : null}
        </>
      }
      onSend={() => void send()}
      sending={sending || queued}
      status={status}
      streaming={streaming}
      voice={voice}
    >
      {resource && bot && (
        <ResourceDialog
          bot={bot}
          close={() => setResource(null)}
          insert={hint => {
            const next = (text.trim() ? text.trimEnd() + ' ' : '') + hint
            setText(next)

            if (sectionId) {
              draftsActions().set(sectionId, next)
            }

            setResource(null)
            document.getElementById('conversation-composer')?.focus()
          }}
          key={bot.name}
          kind={resource}
        />
      )}
      <input
        className="hidden"
        multiple
        onChange={event => {
          draft.add([...(event.target.files ?? [])])
          // The same file chosen again is a new attachment.
          event.target.value = ''
        }}
        ref={picker}
        type="file"
      />
      <textarea
        aria-label="Message"
        className={composerFieldClass}
        id="conversation-composer"
        onChange={event => {
          setText(event.target.value)

          if (sectionId) {
            draftsActions().set(sectionId, event.target.value)
          }
        }}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            void send()
          }
        }}
        onPaste={event => {
          const pasted = [...event.clipboardData.files].filter(
            file => file.type.startsWith('image/') || file.type.startsWith('text/')
          )

          if (pasted.length) {
            event.preventDefault()
            draft.add(pasted)
          }
        }}
        placeholder={`Message ${bot?.display_name ?? 'bot'}`}
        rows={1}
        value={text}
      />
    </ComposerShell>
  )
}

/** A time separator before `message`; see `separates`. */
const separatedFrom = (previous: TranscriptMessage | undefined, message: TranscriptMessage) =>
  separates(previous && sentAt(previous), sentAt(message))

const bubbleShown = (message: TranscriptMessage) =>
  !message.error &&
  (message.role === 'assistant' || message.role === 'user') &&
  Boolean(message.text || message.attachments.length)

/** Two bubbles from the same side, one after the other, read as one run. */
const joins = (a: TranscriptMessage, b: TranscriptMessage) =>
  a.role === b.role && bubbleShown(a) && bubbleShown(b) && !a.streaming

/**
 * Whether the last thing drawn before `position` is the bot's own bubble or
 * card, which a card or a bot bubble then joins. A step that only used
 * tools draws nothing, so the search looks past it.
 */
const botBefore = (timeline: TimelineItem<TranscriptMessage>[], position: number) => {
  for (let index = position - 1; index >= 0; index--) {
    const item = timeline[index]!

    if (item.kind !== 'message') {
      return true
    }

    const { message } = item

    if (message.role !== 'assistant' || message.error) {
      return false
    }

    // Earlier words stay in parts when the last step only used a tool.
    if (bubbleShown(message) || message.parts?.some(part => part.trim())) {
      return !message.streaming
    }
  }

  return false
}

/** Messages drawn when a chat opens, and how many more each page adds. */
const FIRST_PAINT = 10
const PAGE = 60

function BotConversation() {
  const params = useParams({ strict: false }) as { bot?: string; section?: string }
  const mini = useUi(state => state.miniChat)
  const questions = useUi(state => state.miniMessages)
  const navigate = useNavigate()
  const router = useRouter()
  const location = useSyncExternalStore(router.history.subscribe, () => router.history.location)
  const target = useConnection(state => state.target)
  const epoch = useConnection(state => state.epoch)
  const capability = useConnection(state => state.daemon?.one_chat)
  const installation = useConnection(state => state.daemon?.install_id)
  // A reconnect checks the chat again even when the daemon info stays the same.
  const connected = useConnection(state => state.status === 'connected')
  const identified = useConnection(state => state.daemon?.transcript_identity === true)
  const [openAttempt, setOpenAttempt] = useState(0)

  // Validation belongs to this route entry, even if the same URL or live ID is reused.
  const entry = useMemo(
    () => ({
      bot: params.bot,
      section: params.section,
      target,
      epoch,
      capability,
      installation,
      connected,
      location,
      openAttempt
    }),
    [
      params.bot,
      params.section,
      target,
      epoch,
      capability,
      installation,
      connected,
      location,
      openAttempt
    ]
  )

  const [resolved, setResolved] = useState<{
    entry: typeof entry
    peer: boolean
    peerBot?: string
  } | null>(null)

  const bot = useBot(params.bot ?? null)
  const missingBot = useBots(state => Boolean(params.bot && botMissing(state, params.bot)))
  const section = useSection(params.section ?? null)

  const cached = useSections(state =>
    params.section ? state.cachedMessages[params.section] : undefined
  )

  const loadedLiveId = useLiveSessionId(params.section ?? null)
  const ready = resolved?.entry === entry
  const ownerInput = ready && !resolved.peer
  const liveId = ready ? loadedLiveId : null

  // Stable, so a streaming reply re-renders only its own row.
  // A thread between bots is read-only for the user: its files open, but
  // without comments that would post into it.
  const openBeside = useCallback(
    (file: FileTarget) => {
      if (liveId) {
        openFile(liveId, file, ownerInput, params.section)
      }
    },
    [liveId, ownerInput, params.section]
  )

  // While the owner chat validated here is checked again (a reconnect, a
  // daemon restart, the same URL), its composer stays, so staged files and
  // typing survive; a send waits for the chat. Another daemon, bot, chat or
  // a peer thread starts without one.
  const composer = ready
    ? !resolved.peer
    : Boolean(
        resolved &&
        !resolved.peer &&
        resolved.entry.target === target &&
        resolved.entry.bot === params.bot &&
        resolved.entry.section === params.section &&
        (!installation ||
          !resolved.entry.installation ||
          resolved.entry.installation === installation)
      )

  // So does what it showed, with the reading position, until the check ends;
  // and a report reload or turn end, which clear the live ID, keep it too.
  const kept = !ready && composer
  const [shownLive, setShownLive] = useState({ section: params.section, live: loadedLiveId })

  if (loadedLiveId && (shownLive.section !== params.section || shownLive.live !== loadedLiveId)) {
    setShownLive({ section: params.section, live: loadedLiveId })
  }

  const lastLive = shownLive.section === params.section ? shownLive.live : null

  const transcript = useTranscript(
    liveId ?? (ready || kept ? lastLive : null) ?? (ready ? section?.live_session_id : null) ?? null
  )

  // Connector tools are named from the bot's catalog ("Connecting to Project tools").
  useEffect(() => {
    if (params.bot) {
      void connectorsActions().load(params.bot)
    }
  }, [params.bot])

  // A picture shown over the chat, with its name for Mark up.
  const [lightbox, setLightbox] = useState<null | {
    name?: string
    src: string
    whole?: () => Promise<string | undefined>
    /** Mark up could not read the picture whole; it says so and stays. */
    failed?: boolean
  }>(null)

  const showImage = useCallback<ImageOpener>(
    (src, name, whole) => setLightbox({ name, src, whole }),
    []
  )

  const closeImage = useCallback(() => setLightbox(null), [])

  // Files dragged over the chat, on their way to the composer. Enters and
  // leaves are counted: every child the drag crosses sends both, and Safari
  // gives no `relatedTarget` to tell them apart.
  const [dropping, setDropping] = useState(false)
  const dragDepth = useRef(0)
  const dropRef = useRef<DropFiles>(null)
  // A chat opens on its newest messages, so switching paints in one frame;
  // the rest of the first page follows without holding up input.
  const [historyWindow, setWindow] = useState({ section: params.section, count: FIRST_PAINT })
  const visible = historyWindow.section === params.section ? historyWindow.count : FIRST_PAINT

  if (historyWindow.section !== params.section) {
    setWindow({ section: params.section, count: FIRST_PAINT })
  }

  // Where the reader was before older messages went in above, in the chat it was taken in.
  const earlierAnchor = useRef<{ height: number; section?: string; top: number } | null>(null)

  useEffect(() => {
    if (visible >= PAGE) {
      return
    }

    let timer: ReturnType<typeof setTimeout> | undefined

    // After the frame that shows the chat.
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => {
        const node = viewport.current

        if (node) {
          earlierAnchor.current = {
            height: node.scrollHeight,
            section: params.section,
            top: node.scrollTop
          }
        }

        startTransition(() =>
          setWindow(window =>
            window.section === params.section && window.count < PAGE
              ? { section: params.section, count: PAGE }
              : window
          )
        )
      })
    })

    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
    }
  }, [params.section, visible])

  const [atBottom, setAtBottom] = useState(true)
  const viewport = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = viewport.current
    const anchor = earlierAnchor.current

    if (node && anchor && anchor.section === params.section) {
      node.scrollTop = anchor.top + node.scrollHeight - anchor.height
    }

    earlierAnchor.current = null
  }, [visible, params.section])
  const togglePanel = useUi(state => state.toggleRightPanel)
  const panelOpen = useUi(state => state.rightPanelOpen)
  const filesShown = useVisuals(state => state.shown && state.tabs.length > 0)
  const hasTabs = useVisuals(state => state.tabs.length > 0)
  // The side panel holds the bot's details, from the name pill, or the files
  // beside the chat, from the panel button. Open files stay open beneath the details.
  const detailsShown = panelOpen && !filesShown

  const toggleDetails = () => {
    if (filesShown) {
      visualsActions().hide()
      togglePanel(true)
    } else {
      togglePanel()
    }
  }

  const showFiles = () => {
    if (hasTabs) {
      visualsActions().show()
    } else {
      visualsActions().openRecent()
    }
  }

  const [composerBox, composerHeight] = useHeight<HTMLDivElement>()
  // The header grows when a notice joins the name pill; the chat clears it.
  const [headerBox, headerHeight] = useHeight<HTMLElement>()
  const clearTop = Math.max(60, headerHeight + 8)
  // Messages that arrive after the section opened spring in; history is drawn still.
  const opened = useRef({ at: Date.now(), id: liveId })

  if (opened.current.id !== liveId) {
    opened.current = { at: Date.now(), id: liveId }
  }

  const openedAt = opened.current.at

  // The transcript's real end, past the padding the floating composer covers;
  // `scrollIntoView` on the last row would leave it under the composer.
  const toEnd = (behavior: ScrollBehavior = 'auto') => {
    const node = viewport.current

    if (node && behavior === 'smooth') {
      node.scrollTo({ behavior, top: node.scrollHeight })
    } else if (node) {
      node.scrollTop = node.scrollHeight
    }
  }

  const messages = useMemo<TranscriptMessage[]>(
    () => (ready || kept ? (transcript?.messages ?? cached ?? []) : []),
    [ready, kept, cached, transcript?.messages]
  )

  // A long chat holds only its newest messages; the daemon has the rest.
  const earlierOnDaemon = useSections(state =>
    Boolean(params.section && state.earlierById[params.section])
  )

  const [fetchingEarlier, setFetchingEarlier] = useState<string | null>(null)

  const fetching = fetchingEarlier === params.section
  const more = messages.length > visible || (earlierOnDaemon && messages.length > 0)

  const showEarlier = () => {
    const id = params.section
    setWindow({ section: id, count: Math.min(visible, messages.length) + PAGE })

    if (messages.length > visible || !id) {
      return
    }

    setFetchingEarlier(id)
    void useSections
      .getState()
      .loadEarlier(id)
      .catch(() => undefined)
      .finally(() => setFetchingEarlier(current => (current === id ? null : current)))
  }

  // A search result older than the shown part widens the window to reach it.
  const jump = useJump(params.section)

  // One reply can hold several of the daemon's rows, the found one among them.
  const jumpIndex = jump
    ? messages.findIndex(
        message => message.id === jump.id || message.fragmentIds?.includes(jump.id)
      )
    : -1

  // At least a page, even for one already shown: filling the page later would move the jump.
  if (jumpIndex >= 0 && (visible < PAGE || messages.length - jumpIndex > visible)) {
    setWindow({ section: params.section, count: Math.max(PAGE, messages.length - jumpIndex + 20) })
  }

  // One older than this window holds is read from the daemon first.
  useWholeChat(params.section ?? null, Boolean(jump) && jumpIndex < 0, jump)
  useSearchJump(viewport, jump, messages[jumpIndex]?.id, visible, node =>
    setAtBottom(nearEnd(node))
  )

  const approvals = useMemo(() => transcript?.approvals ?? [], [transcript?.approvals])
  const clarifies = useMemo(() => transcript?.clarifies ?? [], [transcript?.clarifies])
  const streaming = Boolean(transcript?.streamingMessageId)

  // A failed read counts the chat's reads that succeeded before it; any read
  // that succeeds after it, such as a send's reopen, loaded the chat after all.
  const [failed, setFailed] = useState<{ section: string; message: string; reads: number } | null>(
    null
  )

  const historyReads = useSections(state =>
    params.section ? (state.historyReads[params.section] ?? 0) : 0
  )

  const setOpenFailure = (failure: { section: string; message: string } | null) =>
    setFailed(
      failure && { ...failure, reads: useSections.getState().historyReads[failure.section] ?? 0 }
    )

  const openFailure = failed?.reads === historyReads ? failed : null
  // A Stopped card the owner closed stays closed while the bot's state catches up.
  const [dismissedSince, setDismissedSince] = useState<number>()
  // The message whose stopped turn's card was closed: still yours to recall.
  const [closedOn, setClosedOn] = useState<string>()
  // The bot's chat also shows failures with nowhere else to show, such as a dream's.
  const chat = Boolean(section && !section.peer_bot && !section.purpose)
  // Reactions live in the bot's chat with you, on a daemon that keeps them.
  // Where the composer keeps what waits for the next message.
  const quoteIn = composer ? (params.section ?? liveId) : null
  const reactIn = useChatReactions(chat ? params.section : null)
  const notificationsNotice = useNotificationsNotice()
  const toolsNotice = useToolsNotice(params.section ?? '')
  const stoppedCard = stoppedCardFor(bot, params.section ?? null, messages, chat)
  const stoppedHere = stoppedCard?.createdAt === dismissedSince ? null : stoppedCard

  const status = sectionStatusOf(
    bot,
    params.section ?? null,
    transcript && liveId ? liveSectionsOf({ [liveId]: transcript }) : {},
    chat
  )

  // An explicit completion or idle read wins over a slower sidebar refresh.
  const working =
    (status === 'idle' || status === 'working') && (transcript?.turnActive ?? status === 'working')

  // The header wears the face the reply wears, as the sidebar does.
  const liveFace =
    transcript && liveId && params.section
      ? liveMoodsOf({ [liveId]: transcript })[params.section]
      : undefined

  useLayoutEffect(() => {
    let cancelled = false

    const current = () =>
      !cancelled &&
      router.history.location === location &&
      target === useConnection.getState().target &&
      epoch === useConnection.getState().epoch &&
      capability === useConnection.getState().daemon?.one_chat &&
      installation === useConnection.getState().daemon?.install_id

    const cancel = () => {
      cancelled = true
      const choice = sectionsActions().choosing

      if (choice && !choice.current()) {
        choice.pick(null)
      }
    }

    const offHistory = router.history.subscribe(cancel)
    const offNavigate = router.subscribe('onBeforeNavigate', cancel)
    setOpenFailure(null)
    const botName = params.bot
    const sectionId = params.section

    const destination = router.matchRoutes(location.pathname).at(-1)?.params as
      { bot?: string; section?: string } | undefined

    if (
      botName &&
      sectionId &&
      destination?.bot === botName &&
      destination?.section === sectionId
    ) {
      // The chat the daemon named on this connection opens at once; the check
      // below still runs and moves to another chat if the daemon names one.
      const known = knownChat(botName)?.id === sectionId
      const clicks = selectionsSettled()

      if (known) {
        setResolved({ entry, peer: false })
      }

      void (async () => {
        // A bookmark can name an owner chat that survived a conservative upgrade,
        // or an explicit teammate thread. Missing metadata must be read before
        // choosing either policy; a failed read is never evidence of deletion.
        const row =
          section ??
          (
            await sectionsList({ bot: botName, include_archived: true, include_threads: true })
          ).sections.find(s => s.id === sectionId)

        if (!current()) {
          return
        }

        if (row && row.bot !== botName) {
          throw new Error('This conversation belongs to another bot.')
        }

        // A teammate thread or a section with its own purpose, such as the
        // Check-ins from before the heartbeat, opens as itself; anything else is the chat.
        const chat =
          row?.peer_bot || row?.purpose
            ? row
            : await sectionsActions().chat(botName, current, known)

        if (!current()) {
          return
        }

        // A known chat stays open when its check gets no answer; the next entry checks again.
        if (!chat) {
          if (!known) {
            setOpenFailure({ section: sectionId, message: 'Choose a chat to continue.' })
          }

          return
        }

        if (chat.id !== sectionId) {
          // A click on another bot that finds its chat after this opened goes there instead.
          if (known && ((await openedElsewhere(clicks)) || !current())) {
            return
          }

          void navigate({
            to: '/b/$bot/s/$section',
            params: { bot: chat.bot, section: chat.id },
            replace: true
          })

          return
        }

        setResolved({
          entry,
          peer: Boolean(chat.peer_bot),
          ...(chat.peer_bot ? { peerBot: chat.peer_bot } : {})
        })
      })().catch(error => {
        // Not connected: the chat is checked again when a daemon answers.
        // Connected without daemon info, Retry is the way forward.
        const connection = useConnection.getState()

        if (
          error instanceof NotConnectedError &&
          !connection.daemon &&
          connection.status !== 'connected'
        ) {
          return
        }

        if (current() && !known) {
          setOpenFailure({
            section: sectionId,
            message: error instanceof Error ? error.message : String(error)
          })
        }
      })
    }

    return () => {
      cancel()
      offHistory()
      offNavigate()
    }
    // Catalog/history updates do not reselect a chat. Retry and a new route entry do.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry, router])

  // Each route entry (opening the chat, a reconnect, Retry) reads the history
  // again, even when the live session is still known: events may have been missed.
  const readFor = useRef<typeof entry | null>(null)
  // The route entry whose history read has finished, kept even when the
  // effect re-runs as the read names the live session.
  const [readEntry, setReadEntry] = useState<typeof entry | null>(null)

  const peerBot = ready && resolved.peer ? (resolved.peerBot ?? null) : null
  const overlayThreadOpen = useUi(state => Boolean(state.thread))

  useEffect(() => {
    useUi.getState().setPeerRoute(peerBot ? (params.section ?? null) : null)

    return () => useUi.getState().setPeerRoute(null)
  }, [params.section, peerBot])

  useEffect(() => {
    if (!ready || peerBot || !params.section || (liveId && readFor.current === entry)) {
      return
    }

    readFor.current = entry
    let cancelled = false

    const current = () =>
      !cancelled &&
      router.history.location === location &&
      target === useConnection.getState().target &&
      epoch === useConnection.getState().epoch

    const sectionId = params.section
    void sectionsActions()
      .open(sectionId)
      .then(() => {
        // A slower read of a chat left since must not mark the one shown now.
        if (readFor.current === entry) {
          setReadEntry(entry)
        }
      })
      .catch(error => {
        if (current()) {
          setOpenFailure({
            section: sectionId,
            message: error instanceof Error ? error.message : String(error)
          })
        }
      })

    return () => {
      cancelled = true
    }
  }, [ready, peerBot, entry, params.section, liveId, router, location, target, epoch])
  // Keep the destination in view before the outgoing bubble or shrinking card paints.
  useLayoutEffect(() => {
    if (atBottom) {
      toEnd()
    }
  }, [approvals, atBottom, clarifies, composerHeight, filesShown, messages, openFailure, working])
  // The turn, not its bubble: a card closes the bubble while the turn runs on.
  const busy = Boolean(transcript?.turnActive) || streaming
  // A finished reply notifies from lib/events.ts, for every bot's chat.
  useConversationFeelings(bot?.name, section?.id, messages, ready, busy)
  const emotion = useEmotion(bot?.name)
  const shown = messages.slice(-visible)

  const history = useHistoryScroll(
    viewport,
    params.section,
    shown[0]?.id,
    visible >= PAGE && more ? showEarlier : undefined,
    fetching
  )

  // Messages, question cards and approval cards in the order they happened,
  // each question or card right under the message that asked it.
  const timeline = useMemo(() => {
    const items: TimelineItem<TranscriptMessage>[] = shown.flatMap((message, index) => {
      const at = message.createdAt > 0 ? toMillis(message.createdAt) : 0

      return [
        // A card whose message isn't shown goes by time, so history counts when it was sent.
        { at: at || sentAt(message), index, kind: 'message' as const, message },
        ...(message.clarifies ?? []).map(clarify => ({ at, clarify, kind: 'clarify' as const })),
        // A tool's id can repeat across turns; its message's can't.
        ...(message.approvals ?? []).map(approval => ({
          at,
          approval,
          key: cardKey(approval, message.id),
          kind: 'approval' as const
        }))
      ]
    })

    return placeCards(
      items,
      [
        ...clarifies.map(clarify => ({
          at: clarify.receivedAt,
          clarify,
          kind: 'clarify' as const
        })),
        ...approvals.map(approval => ({
          at: approval.receivedAt,
          approval,
          kind: 'approval' as const
        }))
      ],
      more
    )
  }, [approvals, clarifies, more, shown])

  // Where each failure shows. One that holds your message's Retry draws under
  // that message even when history put something between them; any other
  // under the message it follows. A message shows one line: the failure that
  // holds its Retry, else the newest, and none older than its latest try.
  const ownerOf = new Map<string, TranscriptMessage>()
  const lineFor = new Map<string, TranscriptMessage>()
  const moved = new Map<string, TranscriptMessage[]>()
  let follows: TranscriptMessage | undefined

  for (const item of timeline) {
    if (item.kind !== 'message') {
      follows = undefined

      continue
    }

    const card = item.message

    if (!card.error) {
      follows = card.role === 'user' ? card : undefined

      continue
    }

    const bound = messages.find(
      input => input.role === 'user' && input.submission?.card === card.id
    )

    // A request that failed on its own (an upload, a Recall) is not the turn
    // of the message before it: only its bound input owns it.
    const owner = bound ?? (card.request ? undefined : follows)

    if (!owner) {
      continue
    }

    ownerOf.set(card.id, owner)

    if (bound && bound !== follows) {
      moved.set(owner.id, [...(moved.get(owner.id) ?? []), card])
    }

    // The failure that holds its Retry keeps the line; otherwise the newest.
    const current = lineFor.get(owner.id)

    if (bound || !current || current.id !== owner.submission?.card) {
      lineFor.set(owner.id, card)
    }
  }

  // The bot's stopped state is about your last message only when it is about
  // this chat and that message came before it: its Retry sends that message
  // again. A failed dream or a send since then retries nothing of yours.
  const stoppedOwner =
    follows &&
    stoppedHere &&
    bot?.status_detail?.section_id === params.section &&
    toMillis(follows.createdAt) <= toMillis(stoppedHere.createdAt)
      ? follows
      : undefined

  const quietLine = (card: TranscriptMessage) => {
    const owner = ownerOf.get(card.id)
    const since = owner?.submission?.since

    // A later try of the same message replaces what an earlier one said,
    // unless this is the failure that holds its Retry or one history keeps.
    const superseded =
      since !== undefined &&
      owner?.submission?.card !== card.id &&
      card.createdAt > 0 &&
      toMillis(card.createdAt) < since

    return Boolean(owner) && (lineFor.get(owner!.id) !== card || superseded)
  }

  // Your message whose failure line shows already: the bubble draws no second one.
  const lined = (input: TranscriptMessage) => {
    const card = lineFor.get(input.id)

    return Boolean(card) && !quietLine(card!)
  }

  // Your message that never reached the bot: a red ! beside it. A turn that
  // failed on it got the message, so its Stopped card says so instead.
  const unsent = (input: TranscriptMessage) =>
    lined(input) && Boolean(lineFor.get(input.id)?.request)

  const canPrompt = useCallback(
    () =>
      ownerInput &&
      router.history.location === location &&
      target === useConnection.getState().target &&
      epoch === useConnection.getState().epoch &&
      capability === useConnection.getState().daemon?.one_chat &&
      identified === (useConnection.getState().daemon?.transcript_identity === true) &&
      installation === useConnection.getState().daemon?.install_id,
    [ownerInput, router, location, target, epoch, capability, identified, installation]
  )

  const recallable = useConnection(state => state.daemon?.recall === true)
  const [draftVersion, setDraftVersion] = useState(0)

  // Your latest message, while the bot is on it or after its turn stopped,
  // with or without its closed card. One the daemon refused never reached the
  // bot and goes from here alone.
  const canRecall = (message: TranscriptMessage): boolean => {
    const index = messages.findLastIndex(item => item.role === 'user')
    const submitted = message.submission?.status ?? 'accepted'
    const after = messages.slice(index + 1)

    const stopped =
      status === 'working' ||
      streaming ||
      Boolean(stoppedHere) ||
      after.some(item => item.error) ||
      !after.some(item => item.role === 'assistant') ||
      message.id === closedOn

    if (
      !ownerInput ||
      !recallable ||
      section?.purpose ||
      messages[index] !== message ||
      !stopped ||
      !['accepted', 'rejected'].includes(submitted)
    ) {
      return false
    }

    return true
  }

  const recall = useCallback(
    (message: TranscriptMessage) => {
      const submitted = message.submission?.status ?? 'accepted'
      const sectionId = params.section

      if (!canPrompt() || !liveId || !sectionId) {
        return
      }
      void (async () => {
        try {
          if (submitted !== 'rejected') {
            await sessionRecall(liveId, {
              inputId: message.inputId,
              rowId: message.submission ? undefined : message.id
            })
          }
        } catch (error) {
          transcriptActions().requestFailed(
            liveId,
            error instanceof Error ? error.message : String(error)
          )

          return
        }

        if (submitted === 'rejected') {
          // It never reached the bot: a turn still running keeps its replies.
          for (const id of [message.id, message.submission?.card]) {
            if (id) {
              transcriptActions().dismiss(liveId, id)
            }
          }
        } else {
          transcriptActions().recallFrom(liveId, message.id)
        }

        // It comes back to edit, ahead of anything typed since. A refused
        // send may already have put it back.
        const typed = (draftsActions().byId[sectionId] ?? '').trim()

        draftsActions().set(
          sectionId,
          typed && typed !== message.text.trim() ? `${message.text}\n\n${typed}` : message.text
        )

        if (canPrompt()) {
          setDraftVersion(version => version + 1)
        }
      })()
    },
    [canPrompt, liveId, params.section]
  )

  // Closing a card closes the bot's Stopped state for this chat too, or the
  // card would come back from it.
  const lastUserId = messages.findLast(item => item.role === 'user')?.id

  const dismiss = useCallback(
    (card: TranscriptMessage) => {
      setClosedOn(lastUserId)

      if (liveId) {
        transcriptActions().dismiss(liveId, card.id)
      }

      const detail = bot?.status === 'stopped' ? bot.status_detail : null

      if (bot && detail && statusIsHere(bot, params.section ?? null, chat)) {
        setDismissedSince(detail.since)
        void botsClearStatus(bot.name).catch(() => undefined)
      }
    },
    [lastUserId, liveId, bot, params.section, chat]
  )

  const retryInput = (card: TranscriptMessage) => {
    // Retry requires durable input ownership. Legacy bubble order and error
    // timing cannot establish it, even after a history read or a later send.
    if (!ownerInput || !identified) {
      return undefined
    }

    const input = messages.find(message => message.submission?.row === card.retryRow)
    const source = input?.submission

    if (
      !input ||
      !source ||
      source.card !== card.id ||
      source.target !== target ||
      source.epoch !== epoch ||
      source.installation !== installation ||
      !['rejected', 'accepted'].includes(source.status) ||
      source.uploads === null
    ) {
      return undefined
    }

    return input
  }

  const retry = useCallback(
    (input: TranscriptMessage) => {
      const source = input.submission

      if (!source || !canPrompt() || !liveId) {
        return
      }

      // Recheck the store: a second click or an old card cannot send again.
      const held = useTranscripts
        .getState()
        .bySession[liveId]?.messages.find(message => message.submission?.row === source.row)

      if (held?.submission !== source) {
        return
      }

      const pending =
        source.status === 'accepted'
          ? transcriptActions().appendUserMessage(liveId, input.text)
          : input

      const inputId = newInputId()
      transcriptActions().setInputId(liveId, pending.id, inputId)
      rekeyDraft(pending.inputId, inputId)
      void submitOrReopen(liveId, null, input.text, {
        current: canPrompt,
        pending: { ...pending, inputId },
        uploads: source.uploads ?? []
      })
    },
    [canPrompt, liveId]
  )

  // A late or unknown send goes again under its own input_id and uploads, so a
  // first try that did land is refused as already reserved, never doubled.
  const resend = useCallback(
    (input: TranscriptMessage) => {
      const source = input.submission

      if (
        !source ||
        !input.inputId ||
        !['sending', 'unknown'].includes(source.status) ||
        !canPrompt() ||
        !liveId
      ) {
        return
      }

      void submitOrReopen(liveId, null, input.text, {
        current: canPrompt,
        pending: input,
        resend: true,
        uploads: source.uploads ?? []
      })
    },
    [canPrompt, liveId]
  )

  // A turn that failed on your latest message: Recall takes the message and
  // the failed turn back, then the same bubble goes again. One message stays,
  // here and in history.
  const resendInPlace = useCallback(
    (input: TranscriptMessage) => {
      const source = input.submission
      const sectionId = params.section

      if (!canPrompt() || !liveId || !sectionId) {
        return
      }

      // One sent from here and still as it was, or one history holds.
      const held = useTranscripts
        .getState()
        .bySession[liveId]?.messages.find(message => message.id === input.id)

      if (
        !held ||
        (source
          ? source.status !== 'accepted' || held.submission !== source
          : held.submission || held.createdAt)
      ) {
        return
      }

      const key = newInputId()
      const undo = transcriptActions().resendInPlace(liveId, input.id, key)
      transcriptActions().inputSubmitting(liveId, input.id, [])

      // Recall takes the stored copy away: the saved draft holds the message
      // until the bot takes it again, so a reload in between keeps it.
      if (!draftsActions().byId[sectionId]?.trim()) {
        sentDrafts.set(key, { comments: [], files: [], section: sectionId, text: input.text })
        draftsActions().set(sectionId, input.text)
      }
      void (async () => {
        try {
          await sessionRecall(liveId, {
            inputId: input.inputId,
            rowId: source ? undefined : input.id
          })
        } catch (error) {
          if (error instanceof JsonRpcGatewayError) {
            // Refused: history still has it.
            settleDraft(key)
          } else {
            // It may have been taken back: the draft keeps it, in view.
            sentDrafts.delete(key)
            setDraftVersion(version => version + 1)
          }

          undo()
          transcriptActions().requestFailed(
            liveId,
            error instanceof Error ? error.message : String(error)
          )

          return
        }

        const pending = useTranscripts
          .getState()
          .bySession[liveId]?.messages.find(message => message.id === input.id)

        if (pending && canPrompt()) {
          void submitOrReopen(liveId, sectionId, input.text, {
            current: canPrompt,
            pending,
            uploads: []
          })

          return
        }

        // Taken back, but you left the chat: it waits in the draft, as Recall
        // leaves it, ahead of anything typed there since.
        sentDrafts.delete(key)
        transcriptActions().recallFrom(liveId, input.id)
        const typed = (draftsActions().byId[sectionId] ?? '').trim()

        draftsActions().set(
          sectionId,
          typed && typed !== input.text.trim() ? `${input.text}\n\n${typed}` : input.text
        )
      })()
    },
    [canPrompt, liveId, params.section]
  )

  // What a failure's Retry sends: its own input again, in place when it can be
  // recalled, or, with no Retry of its own, your message whose outcome is
  // unknown under the same key.
  const retryFor = (
    card: TranscriptMessage
  ): [(input: TranscriptMessage) => void, TranscriptMessage] | undefined => {
    const input = retryInput(card)

    if (input) {
      // Uploads the bot took are gone: one with files goes again as text.
      return input.submission?.status === 'accepted' &&
        !input.attachments.length &&
        canRecall(input)
        ? [resendInPlace, input]
        : [retry, input]
    }

    const owner = ownerOf.get(card.id) ?? (card === stoppedHere ? stoppedOwner : undefined)

    // After a reload history holds it: Recall still takes it back to go again.
    if (owner && !owner.createdAt && !owner.submission) {
      return !owner.attachments.length && canRecall(owner) ? [resendInPlace, owner] : undefined
    }

    return owner && ownerInput && owner.createdAt && owner.submission?.status === 'unknown'
      ? [resend, owner]
      : undefined
  }

  const botName = bot?.name

  const fixConnector = useCallback(
    (connector: string) => {
      if (botName) {
        void navigate({
          params: { bot: botName, tab: 'connectors' },
          search: { connector },
          to: '/b/$bot/settings/$tab'
        })
      }
    },
    [botName, navigate]
  )

  // A stopped turn's fix: the bot's model, or the providers in Settings.
  const openFix = useCallback(
    (fix: 'model' | 'providers') => {
      if (fix === 'providers') {
        void navigate({ params: { tab: 'providers' }, to: '/settings/$tab' })
      } else if (botName) {
        void navigate({ params: { bot: botName, tab: 'model' }, to: '/b/$bot/settings/$tab' })
      }
    },
    [botName, navigate]
  )

  const send = (prompt: string) => {
    if (canPrompt() && liveId && section) {
      const pending = transcriptActions().appendUserMessage(liveId, prompt)
      sectionsActions().markTouched(section.id, prompt)

      void submitOrReopen(liveId, section.id, prompt, {
        current: canPrompt,
        pending,
        uploads: []
      }).finally(() => void sectionsActions().settleTitle(section.id))
    }
  }

  // An answer on a question card the bot stopped waiting on. Right after a
  // daemon restart the chat has no live session for a moment, so the answer
  // waits for it, as the composer's message does.
  // It belongs to its chat: switching chats meanwhile drops it.
  const [cardReply, setCardReply] = useState<{ section?: string; text: string } | null>(null)
  const sendRef = useRef(send)
  sendRef.current = send

  useEffect(() => {
    if (cardReply && cardReply.section !== params.section) {
      setCardReply(null)
    } else if (cardReply && liveId) {
      setCardReply(null)
      sendRef.current(cardReply.text)
    }
  }, [cardReply, liveId, params.section])

  // The bot was deleted, here or on another device: no face, prompts, or composer for it.
  if (missingBot) {
    return (
      <div className="hex-rise grid h-full place-content-center gap-1 bg-background p-8 text-center">
        <h2 className="text-[length:var(--text-title)] font-semibold">This bot no longer exists</h2>
        <p className="text-muted">Choose another bot, or create a new one.</p>
      </div>
    )
  }

  // Direct peer-thread URLs (notifications, bookmarks, deep links) use the same
  // full-pane bot-to-bot view as opening a thread inline from a chat or room.
  if (peerBot && params.bot && params.section) {
    const closePeer = () => {
      const own = knownChat(params.bot!)

      if (own) {
        void navigate({ to: '/b/$bot/s/$section', params: { bot: params.bot!, section: own.id } })

        return
      }

      const lookup = useUi.getState().beginThreadLookup()

      const stillHere = () =>
        router.history.location === location &&
        useConnection.getState().target === target &&
        useConnection.getState().epoch === epoch &&
        useUi.getState().threadNav === lookup

      void sectionsActions()
        .chat(params.bot!, stillHere)
        .then(chat => {
          if (!stillHere() || !chat) {
            return
          }

          return navigate({ to: '/b/$bot/s/$section', params: { bot: chat.bot, section: chat.id } })
        })
        .catch(() => {
          if (!stillHere()) {
            return
          }

          void navigate({ to: '/' })
        })
    }

    return (
      <ThreadView
        active={!overlayThreadOpen}
        key={`${params.bot}/${peerBot}/${params.section}`}
        onClose={closePeer}
        thread={{ bot: params.bot, peer: peerBot, sectionId: params.section }}
      />
    )
  }

  const name = bot?.display_name ?? params.bot ?? 'Bot'

  // Until its history arrives a chat with messages would look empty, so the
  // bot's face whirls instead; it fades in late enough that a quick read never shows it.
  const opening = ready
    ? !messages.length && !clarifies.length && readEntry !== entry
    : !(kept && transcript)

  // A failed read covers the chat only when nothing of it is on screen.
  const failure = openFailure?.section === params.section ? openFailure : null
  const retryOpen = () => setOpenAttempt(attempt => attempt + 1)

  // Failures float above the composer, not in the chat: the bot's Stopped
  // state, an error row the chat ends on, and any failure whose Retry still
  // sends your message. A failed send stays as its message's "Not sent" line;
  // a failure the chat moved past is a quiet line in the history.
  const tailError = (() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const item = messages[index]

      if (!item) {
        continue
      }

      if (item.error) {
        return item
      }

      if (item.role === 'user' || (item.role === 'assistant' && bubbleShown(item))) {
        return undefined
      }
    }

    return undefined
  })()

  const docked = messages.filter(
    item =>
      item.error &&
      !(ownerOf.get(item.id) && (item.request || quietLine(item))) &&
      (item === tailError || retryFor(item))
  )

  const dockedCards = stoppedHere ? [...docked, stoppedHere] : docked

  const dockNotices: Notice[] = [
    ...dockedCards.map(card => {
      const retryWith = retryFor(card)
      const connector = card.errorDetail?.connector ?? null

      return stoppedNotice({
        connectorName: card.errorDetail?.connectorName ?? humanConnector(connector),
        message: card,
        name: bot?.display_name ?? 'The bot',
        onDismiss: () => dismiss(card),
        onFix: connector ? () => fixConnector(connector) : undefined,
        onOpen: openFix,
        onRetry: retryWith ? () => retryWith[0](retryWith[1]) : undefined
      })
    }),
    // With nothing on screen the failure fills the chat instead (below).
    ...(failure && messages.length ? [loadFailureNotice(failure.message, retryOpen)] : []),
    ...(status === 'needs_you' ? [waitingNotice(undefined, () => toEnd('smooth'))] : []),
    ...(toolsNotice ? [toolsNotice] : []),
    ...(notificationsNotice && !mini ? [notificationsNotice] : [])
  ]

  for (const question of questions) {
    const unconfirmed = question.status === 'unconfirmed'

    if (
      (!unconfirmed && question.status !== 'failed') ||
      question.section !== params.section ||
      !question.current()
    ) {
      continue
    }

    dockNotices.push({
      id: question.id,
      title: unconfirmed
        ? 'Delivery unconfirmed. Check the chat before sending again.'
        : question.image
          ? 'Couldn’t send the screenshot'
          : 'Couldn’t send the question',
      detail: question.text,
      tone: 'warning',
      actions: [
        {
          label: 'Try again',
          primary: true,
          onSelect: () => useUi.getState().updateMiniMessage(question, 'queued')
        }
      ],
      onDismiss: () => useUi.getState().updateMiniMessage(question, null)
    })
  }

  const dock = <NoticeDock notices={dockNotices} />

  return (
    <div
      className="@container relative h-full min-h-0 overflow-hidden bg-background"
      onDragEnter={event => {
        if (canPrompt() && event.dataTransfer.types.includes('Files')) {
          dragDepth.current += 1
          setDropping(true)
        }
      }}
      onDragLeave={() => {
        if (dragDepth.current > 0 && --dragDepth.current === 0) {
          setDropping(false)
        }
      }}
      onDragOver={event => event.preventDefault()}
      onDrop={event => {
        event.preventDefault()
        dragDepth.current = 0
        setDropping(false)

        if (
          canPrompt() &&
          (event.dataTransfer.files?.length || event.dataTransfer.types?.includes('Files'))
        ) {
          dropRef.current?.(event.dataTransfer, canPrompt)
        }
      }}
    >
      {dropping ? (
        <div
          className="pointer-events-none absolute inset-3 z-40 grid place-items-center rounded-panel border-2 border-dashed border-accent/60 bg-background/70"
          data-testid="drop-target"
        >
          <p className="hex-glass rounded-full px-4 py-2 font-medium">
            Drop files or folders to attach
          </p>
        </div>
      ) : null}
      {/* Messages fade out under the header and the composer, as every
          scroller does (`.hex-fade-mask`), and are whole where they end. */}
      <div
        {...history.edgeProps}
        className="hex-fade-mask absolute inset-0 overflow-y-auto"
        onScroll={event => {
          const node = event.currentTarget
          setAtBottom(nearEnd(node))
          history.onScroll(node)
        }}
        ref={viewport}
        style={{
          ...fadeLengths({ bottom: composerHeight + 8, top: clearTop }),
          paddingBottom: composerHeight + 8,
          paddingTop: clearTop,
          scrollPaddingBottom: composerHeight + 8,
          scrollPaddingTop: clearTop
        }}
      >
        {failure && !messages.length ? (
          <div
            className="grid h-full place-content-center justify-items-center gap-4 p-8 text-center"
            role="alert"
          >
            <p>{failure.message}</p>
            <Button onClick={retryOpen} size="sm">
              Retry
            </Button>
          </div>
        ) : opening && !failure ? (
          <div
            aria-label={`Opening ${name}'s chat`}
            className="hex-fade grid h-full place-content-center [animation-delay:150ms]"
            role="status"
          >
            <Avatar {...botFace(bot)} mood="loading" name={name} size="xl" />
          </div>
        ) : messages.length === 0 && clarifies.length === 0 && !working ? (
          <div className="hex-rise grid h-full place-content-center justify-items-center gap-6 p-8 text-center">
            <Avatar {...botFace(bot)} name={name} size="xl" />
            <div>
              <h2 className="text-[22px] font-semibold tracking-[-0.01em]">{bot?.display_name}</h2>
              {bot?.title || bot?.description ? (
                <p className="mx-auto mt-1.5 max-w-sm text-muted">{bot.title || bot.description}</p>
              ) : null}
            </div>
            {ownerInput ? (
              <div className="flex max-w-lg flex-col items-center gap-2">
                {suggestedPrompts(bot?.description ?? '', bot?.display_name).map(prompt => (
                  <button
                    className="hex-glass-press hex-focus rounded-full bg-bubble [--hex-press-scale:1.04] px-4 py-2 text-[length:var(--text-secondary)] text-foreground/85 hover:bg-surface-2 hover:text-foreground"
                    key={prompt}
                    onClick={() => send(prompt)}
                    type="button"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : (
          <Transcript chat={quoteIn} className={transcriptClass} key={params.section}>
            {earlierOnDaemon ? (
              <div
                className="h-6 text-center text-[length:var(--text-secondary)] text-muted"
                role="status"
              >
                {fetching ? 'Loading earlier messages…' : null}
              </div>
            ) : null}
            {timeline.map((item, position) => {
              if (item.kind === 'clarify') {
                // A question the bot stopped waiting on, say across a daemon
                // restart, still takes your answer as a message until you
                // write something after it.
                const answeredBelow = timeline
                  .slice(position + 1)
                  .some(later => later.kind === 'message' && later.message.role === 'user')

                return (
                  <CardRow joined={botBefore(timeline, position)} key={item.clarify.requestId}>
                    <ClarifyCard
                      bot={bot}
                      clarify={item.clarify}
                      onReply={
                        ownerInput && !answeredBelow
                          ? text => setCardReply({ section: params.section, text })
                          : undefined
                      }
                    />
                  </CardRow>
                )
              }

              if (item.kind === 'approval') {
                return (
                  <CardRow
                    joined={botBefore(timeline, position)}
                    key={item.key ?? cardKey(item.approval)}
                  >
                    <ApprovalCard approval={item.approval} />
                  </CardRow>
                )
              }

              const { index, message } = item
              const previous = shown[index - 1]
              const separator = separatedFrom(previous, message)
              const before = timeline[position - 1]

              // The bot's words after its card join the card, as they join a bubble.
              const joined =
                !separator &&
                (before?.kind === 'message'
                  ? joins(before.message, message)
                  : before !== undefined &&
                    message.role === 'assistant' &&
                    bubbleShown(message) &&
                    botBefore(timeline, position))

              // A failure that holds your message's Retry draws under it.
              if (
                message.error &&
                moved.get(ownerOf.get(message.id)?.id ?? '')?.includes(message)
              ) {
                return null
              }

              const row = (shownMessage: TranscriptMessage) => {
                const owner = ownerOf.get(shownMessage.id)
                const lineCard = lineFor.get(shownMessage.id)

                // Your message's red mark retries what its Not sent line does.
                const failure = shownMessage.error
                  ? shownMessage
                  : shownMessage.role !== 'user'
                    ? undefined
                    : lineCard && !quietLine(lineCard)
                      ? lineCard
                      : stoppedOwner === shownMessage
                        ? (stoppedHere ?? undefined)
                        : undefined

                const retryWith = failure ? retryFor(failure) : undefined

                return (
                  <MessageRow
                    bot={bot}
                    docked={docked.includes(shownMessage)}
                    failed={unsent(shownMessage)}
                    fresh={toMillis(shownMessage.createdAt) > openedAt}
                    joined={shownMessage === message && joined}
                    key={shownMessage.id}
                    lined={shownMessage.role === 'user' && lined(shownMessage)}
                    message={shownMessage}
                    mine={Boolean(owner)}
                    onDismiss={shownMessage.error ? dismiss : undefined}
                    onFile={liveId ? openBeside : undefined}
                    onFix={fixConnector}
                    onImage={showImage}
                    onRecall={canRecall(shownMessage) ? recall : undefined}
                    onResend={shownMessage.role === 'user' && ownerInput ? resend : undefined}
                    onRetry={retryWith?.[0]}
                    quiet={shownMessage.error ? quietLine(shownMessage) : false}
                    quoteIn={quoteIn}
                    reactIn={reactIn}
                    retryMessage={retryWith?.[1]}
                    sessionId={liveId}
                  />
                )
              }

              return (
                <div key={message.id}>
                  {separator ? <DaySeparator time={sentAt(message)} /> : null}
                  {/* Search marks the message, not the day above it. */}
                  {[message, ...(moved.get(message.id) ?? [])].map(shown => (
                    <div data-search-id={shown.id} key={shown.id}>
                      {row(shown)}
                    </div>
                  ))}
                </div>
              )
            })}
            <TurnStatus
              bot={bot}
              checking={transcript?.checking}
              compacting={transcript?.context?.compacting}
              messages={shown}
              working={working}
            />
            <div className="h-2" />
          </Transcript>
        )}
      </div>
      <header
        className="hex-chrome hex-drag absolute inset-x-0 top-0 z-20 flex flex-col items-center gap-2 pt-2.5 pr-[max(6rem,calc(var(--hex-overlay,0px)+1rem))] pl-[max(1rem,calc(6rem-var(--hex-overlay,0px)))] max-[700px]:pl-[max(3.5rem,calc(6rem-var(--hex-overlay,0px)))] transition-[padding] duration-[var(--hex-motion-panel)] ease-[var(--hex-ease-out)]"
        ref={headerBox}
      >
        <button
          aria-expanded={detailsShown}
          aria-label={name}
          className="hex-pill hex-glass hex-glass-press hex-focus hex-no-drag pointer-events-auto flex h-9 max-w-[min(100%,30rem)] [--hex-press-scale:1.04] min-w-0 items-center gap-2 rounded-full pr-4 pl-1.5"
          onClick={toggleDetails}
          title={detailsShown ? 'Hide details' : 'Show details'}
          type="button"
        >
          <span className="relative shrink-0">
            <Avatar
              {...botFace(bot)}
              mood={emotion ?? moodForStatus(status, liveFace)}
              name={name}
              size="sm"
            />
            <StatusDot size="sm" status={status} />
          </span>
          <span className="min-w-0 truncate text-[length:var(--text-secondary)] font-semibold">
            {name}
          </span>
          {/* Hovering says the pill opens something: a chevron slides in after the name. */}
          <ChevronRight
            aria-hidden
            className={cn('hex-pill-cue shrink-0 text-muted', detailsShown && 'hex-pill-cue-open')}
            size={14}
            strokeWidth={2.4}
          />
        </button>
      </header>
      <div className="hex-no-drag absolute top-2.5 right-3 z-30 flex items-center gap-1.5">
        {filesShown ? null : (
          <button
            aria-label="Show files"
            className="hex-glass hex-glass-press hex-focus hex-fade grid size-9 place-items-center rounded-full text-foreground/70 hover:text-foreground"
            onClick={showFiles}
            title="Files"
            type="button"
          >
            <PanelRight size={16} />
          </button>
        )}
      </div>
      {!atBottom ? (
        <button
          aria-label="Jump to latest"
          className="hex-glass hex-glass-press hex-focus hex-fade absolute left-[calc((100%-var(--hex-overlay,0px))/2)] z-20 grid size-9 -translate-x-1/2 place-items-center rounded-full text-foreground/80"
          onClick={() => {
            toEnd('smooth')
            setAtBottom(true)
          }}
          style={{ bottom: composerHeight + 8 }}
          type="button"
        >
          <ArrowDown size={16} />
        </button>
      ) : null}
      {/* Messages fade out under the composer instead of meeting the card's edge. */}
      <div className="hex-chrome absolute inset-x-0 bottom-0 z-20" ref={composerBox}>
        {!composer && dockNotices.length ? (
          <div className="relative mx-auto max-w-[52rem] px-5 pb-4">{dock}</div>
        ) : null}
        {composer ? (
          <div className="relative mx-auto max-w-[52rem] px-1">
            {providerGone(bot) ? <ProviderGoneCard bot={bot} /> : null}
            <Composer
              bot={bot}
              dock={dock}
              draftVersion={draftVersion}
              dropRef={dropRef}
              key={params.section}
              onFile={openBeside}
              onImage={showImage}
              onScreenshot={closeImage}
              sectionId={params.section ?? null}
              sessionId={liveId}
              // A stopped turn is its card above the field; the field stays calm.
              status={status === 'stopped' ? 'idle' : status}
              // The bot works for the whole turn, tools and cards included.
              streaming={busy}
            />
          </div>
        ) : null}
      </div>
      <Dialog
        onOpenChange={open => !open && closeImage()}
        open={Boolean(lightbox)}
        toolbar={
          <>
            {lightbox && liveId ? (
              <button
                className="hex-glass hex-glass-press hex-focus flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[length:var(--text-secondary)] font-medium text-foreground"
                onClick={() =>
                  void (async () => {
                    // Marked up beside the chat, then added to the next message. A
                    // streamed picture is read whole first: the editor draws its bytes.
                    const shown = lightbox

                    const src = await markupSource(shown.src, shown.whole)

                    // The stream link alone can't be exported from the editor: say so, and stay.
                    if (!src) {
                      setLightbox(current => (current === shown ? { ...shown, failed: true } : current))

                      return
                    }

                    const named = shown.name ? mimeOf(shown.name) : ''

                    const mime =
                      /^data:([^;,]+)/.exec(src)?.[1] ??
                      (named.startsWith('image/') ? named : 'image/png')

                    openBeside({
                      mime,
                      name: shown.name ?? `Picture.${mime.split('/')[1] ?? 'png'}`,
                      url: src
                    })
                    setLightbox(null)
                  })()
                }
                type="button"
              >
                <Pencil size={14} />
                {lightbox.failed ? 'Try Mark up again' : 'Mark up'}
              </button>
            ) : null}
            {lightbox?.failed ? (
              <span
                className="hex-glass flex h-9 items-center rounded-full px-3.5 text-[length:var(--text-secondary)] text-foreground"
                role="alert"
              >
                Couldn't read the picture.
              </span>
            ) : null}
            <button
              aria-label="Close image"
              className="hex-glass hex-glass-press hex-focus grid size-9 shrink-0 place-items-center rounded-full text-foreground/70 hover:text-foreground"
              onClick={closeImage}
              type="button"
            >
              <X size={16} />
            </button>
          </>
        }
      >
        <div className="grid max-h-[85dvh] place-items-center bg-black p-2">
          {lightbox ? (
            <img
              alt="Attachment preview"
              className="max-h-[78dvh] max-w-full object-contain"
              src={lightbox.src}
            />
          ) : null}
        </div>
      </Dialog>
    </div>
  )
}

export function ConversationColumn() {
  const params = useParams({ strict: false }) as { bot?: string; room?: string; section?: string }
  const router = useRouter()
  const shown = `${params.bot}/${params.section}/${params.room}`
  const asked = useUi(state => state.openingBot)
  // A bot clicked in the roster opens here once the daemon names its chat.
  // Until then its face loads, as on the phone; the chat it leaves waits
  // unseen, so it cannot show up in the meantime and stays as it was if the
  // click comes to nothing. The roster lets go as it navigates, so the face
  // stays until the new route renders.
  const [held, setHeld] = useState<null | { bot: string; path: string; shown: string }>(null)

  if (asked && held?.bot !== asked) {
    setHeld({ bot: asked, path: router.history.location.pathname, shown })
  } else if (
    !asked &&
    held &&
    (shown !== held.shown || router.history.location.pathname === held.path)
  ) {
    setHeld(null)
  }

  const opening = held && held.bot !== params.bot ? held.bot : null

  // The profile panel shows the bot opening here, and lets go with it.
  useEffect(() => {
    useUi.getState().setOpeningShown(opening)

    return () => useUi.getState().setOpeningShown(null)
  }, [opening])

  return (
    <div className="relative h-full">
      <div className={cn('h-full', opening && 'invisible')} inert={Boolean(opening)}>
        {params.room ? <RoomConversation /> : <BotConversation />}
      </div>
      {opening ? <OpeningChat name={opening} /> : null}
    </div>
  )
}

function OpeningChat({ name: botName }: { name: string }) {
  const bot = useBot(botName)
  const name = bot?.display_name ?? botName

  return (
    <div className="absolute inset-0 bg-background">
      <div
        aria-label={`Opening ${name}'s chat`}
        className="hex-fade grid h-full place-content-center [animation-delay:150ms]"
        role="status"
      >
        <Avatar {...botFace(bot)} mood="loading" name={name} size="xl" />
      </div>
      <header className="hex-drag pointer-events-none absolute inset-x-0 top-0 z-20 flex justify-center pt-2.5 pr-[max(6rem,calc(var(--hex-overlay,0px)+1rem))] pl-[max(1rem,calc(6rem-var(--hex-overlay,0px)))] max-[700px]:pl-[max(3.5rem,calc(6rem-var(--hex-overlay,0px)))] transition-[padding] duration-[var(--hex-motion-panel)] ease-[var(--hex-ease-out)]">
        <div className="hex-glass flex h-9 max-w-[min(100%,30rem)] min-w-0 items-center gap-2 rounded-full pr-4 pl-1.5">
          <Avatar {...botFace(bot)} name={name} size="sm" />
          <span className="min-w-0 truncate text-[length:var(--text-secondary)] font-semibold">
            {name}
          </span>
        </div>
      </header>
    </div>
  )
}
