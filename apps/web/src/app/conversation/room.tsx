import { useNavigate, useParams } from '@tanstack/react-router'
import { Info, Search } from 'lucide-react'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { Avatar, useFaceColor } from '../../components/ui/avatar'
import { RoomCluster } from '../../components/ui/room-cluster'
import { ScrollArea } from '../../components/ui/scroll-area'
import { SkeletonLines } from '../../components/ui/skeleton'
import { StatusDot } from '../../components/ui/status-dot'
import { newInputId, roomsSend, roomsStop } from '../../lib/api'
import { asksOf } from '../../lib/asks'
import { botFace } from '../../lib/avatar-builder'
import { cn } from '../../lib/cn'
import { usePageFocused } from '../../lib/page-visible'
import { plainError } from '../../lib/plain-error'
import { useRoomOrLeave } from '../../lib/room-or-leave'
import { toMillis } from '../../lib/time'
import type { Bot, RoomEvent, RoomMember, RoomTurn } from '../../lib/types'
import { useHeight } from '../../lib/use-height'
import { withSpoken } from '../../lib/voice'
import { phaseLabel } from '../../lib/work-label'
import { useBots } from '../../stores/bots'
import { connectorsActions } from '../../stores/connectors'
import { useEmotion, useEmotions, useRoomFeelings } from '../../stores/emotions'
import { fileCommentsActions, useChatComments, withComments } from '../../stores/file-comments'
import { useMe } from '../../stores/me'
import { roomFailure, type RoomsState, roomStatus, useRooms } from '../../stores/rooms'
import { useJump, useSearch } from '../../stores/search'
import { useTranscripts } from '../../stores/transcripts'
import { useUi } from '../../stores/ui'

import { AskRows } from './asking-row'
import { sendOrigin } from './chat-motion'
import { ClarifyCard } from './clarify-card'
import { CommentChips } from './comment-chips'
import { composerFieldClass, ComposerShell, fitField } from './composer'
import { useHistoryScroll } from './history-scroll'
import { useInterruptedRoomText } from './interrupted-draft'
import { MessageMenu, saidBy, Transcript } from './message-menu'
import { useNotificationsNotice, useToolsNotice, waitingNotice } from './notices/chat-notices'
import { NoticeDock } from './notices/notice-dock'
import { nearEnd, useSearchJump } from './search-jump'
import { type Ask, liveMood } from './steps'
import { TagScope } from './tags'
import { DeliveryMark, NotSent, useLate } from './unsent'
import { placeCaret, useVoice } from './voice'
import { StatusLine, WorkStatus } from './work-status'

import {
  ApprovalCard,
  botBubbleStyle,
  bubbleClass,
  CardRow,
  DaySeparator,
  Markdown,
  separates,
  transcriptClass,
  userBubbleClass
} from './index'

/** Your room message before the daemon stores it; it becomes a room event once it does. */
interface Unsent {
  /** The room's newest event when it was sent: its copy comes after. */
  after: number
  delivery: 'failed' | 'sending'
  id: string
  reason?: string
  roomId: string
  /** When it was first sent: a matching message of yours from then on is this one. */
  sentAt: number
  /** When this attempt went out, while it is sending. */
  since?: number
  text: string
}

// Stable empty values: a fresh [] or {} per render re-renders forever.
const NO_EVENTS: RoomEvent[] = []
const NO_TURNS: Record<string, RoomTurn> = {}
const NO_COMPLETING: RoomsState['completingByRoom'][string] = {}

function RoomBubble({
  bot,
  chat,
  fresh = false,
  handle,
  mine = false,
  name,
  streaming = false,
  text
}: {
  bot?: Bot
  /** The room, when it takes messages from here. */
  chat?: string
  fresh?: boolean
  /** The bot that spoke. */
  handle?: string
  mine?: boolean
  name?: string
  streaming?: boolean
  text: string
}) {
  const color = useFaceColor(bot, bot ? (name ?? 'Bot') : null)

  const from = { handle, name: mine ? 'Me' : (name ?? 'Bot') }

  return (
    <MessageMenu chat={chat} from={from} text={text}>
      <div
        className={cn(
          mine ? userBubbleClass : bubbleClass,
          'max-w-full',
          // Our bubble already entered on Send, even when confirmation comes much later.
          fresh && !mine && 'hex-message'
        )}
        data-outgoing-text={mine || undefined}
        style={mine ? undefined : botBubbleStyle(color)}
      >
        {!mine ? (
          <div className="mb-0.5 text-[length:var(--text-meta)] font-semibold text-muted">
            {name}
          </div>
        ) : null}
        <div className="hex-prose" {...saidBy(from)}>
          <Markdown streaming={streaming} text={text} />
        </div>
      </div>
    </MessageMenu>
  )
}

export const RoomEventRow = memo(function RoomEventRow({
  event,
  fresh = false,
  latest = false,
  quoteIn,
  showAsks = true
}: {
  event: RoomEvent
  fresh?: boolean
  /** The bot's latest message in the room: its face shows what the bot feels. */
  latest?: boolean
  /** The room, when it takes messages from here: its messages can be replied to. */
  quoteIn?: string
  /** False when RoomConversation lifts AskRows into the shared turn list to keep row identity. */
  showAsks?: boolean
}) {
  const bot = useBots(state => (event.actor_id ? state.byName[event.actor_id] : undefined))
  const emotion = useEmotion(latest ? event.actor_id : undefined)
  const text = typeof event.payload.text === 'string' ? event.payload.text : ''

  // Member events name the bot or person who came or went; other events their actor.
  const memberId = [event.payload.bot, event.payload.user, event.actor_id].find(
    (id): id is string => typeof id === 'string'
  )

  const memberKind = event.payload.bot ? 'bot' : event.payload.user ? 'human' : event.actor_kind
  const me = useMe(state => state.me)

  // The room's member rows keep names of bots and people who have since left.
  const memberName = useRooms(state =>
    memberId
      ? state.byId[event.room_id]?.members.find(
          item => item.member_kind === memberKind && item.member_id === memberId
        )?.display_name
      : undefined
  )

  const botName = useBots(state => (memberId ? state.byName[memberId]?.display_name : undefined))

  // Someone in a Discord channel is named as Discord showed them.
  const discordName =
    event.actor_kind === 'discord' && typeof event.payload.author?.name === 'string'
      ? event.payload.author.name
      : undefined

  const member =
    discordName ??
    (me && memberKind === 'human' && memberId === me.id ? me.display_name : undefined) ??
    (memberKind === 'bot' ? botName : undefined) ??
    memberName ??
    memberId

  const system = ['member.added', 'member.left', 'note'].includes(event.kind)

  const said = event.kind === 'message.bot'

  if (event.kind === 'turn.started') {
    return null
  }

  if (event.kind === 'turn.failed') {
    const error = typeof event.payload.error === 'string' ? plainError(event.payload.error) : ''

    return (
      <div
        className="hex-bubble my-3 flex items-center gap-2 rounded-bubble bg-danger/12 px-4 py-2.5 text-[length:var(--text-secondary)] text-danger"
        data-testid="room-event"
        role="alert"
      >
        <span aria-hidden className="size-2 shrink-0 rounded-full bg-danger" />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-semibold">{member} stopped</span>
          {error ? ` · ${error}` : ''}
        </span>
      </div>
    )
  }

  if (system) {
    const copy =
      event.kind === 'member.added'
        ? `${member} joined the room`
        : event.kind === 'member.left'
          ? `${member} left the room`
          : text

    return (
      <div
        className="py-2 text-center text-[length:var(--text-secondary)] text-muted"
        data-testid="room-event"
      >
        {copy}
      </div>
    )
  }

  // Waiting on a human is the banner under the header, not a transcript line.
  if (event.kind === 'waiting.human') {
    return null
  }

  if (event.kind === 'limit.tripped') {
    return (
      <div
        className="hex-bubble my-3 rounded-bubble bg-warning/12 px-4 py-2.5 text-[length:var(--text-secondary)] text-warning"
        data-testid="room-event"
      >
        {text || 'A room limit was reached.'}
      </div>
    )
  }

  // Your messages are the right-hand bubble; other people speak like the bots.
  // Without user accounts (or before you are known) every message is yours.
  const mine =
    event.kind === 'message.user' &&
    event.actor_kind !== 'discord' &&
    (!me || event.actor_id === me.id)

  const name = member
  // The teammates this bot asked during its turn, kept with its reply.
  const asked = event.kind === 'message.bot' ? storedAsks(event.payload.asks) : []

  return (
    <TagScope speaker={said ? (event.actor_id ?? null) : null}>
      <article
        className={`flex gap-2 py-1 ${mine ? 'flex-row-reverse' : ''}`}
        data-send-id={
          mine && typeof event.payload.input_id === 'string' ? event.payload.input_id : undefined
        }
        data-testid="room-event"
      >
        {mine ? null : (
          <Avatar
            className="mt-1"
            {...botFace(bot)}
            mood={emotion}
            name={name ?? 'Bot'}
            size="sm"
          />
        )}
        <div className="flex min-w-0 max-w-[80%] flex-col items-start">
          <RoomBubble
            bot={said ? bot : undefined}
            chat={quoteIn}
            fresh={fresh}
            handle={said ? (event.actor_id ?? undefined) : undefined}
            mine={mine}
            name={name}
            text={text}
          />
        </div>
      </article>
      {showAsks && asked.length ? (
        <AskRows asks={asked} fresh={false} sender={event.actor_id ?? null} />
      ) : null}
    </TagScope>
  )
})

/** A finished turn's asks from its `message.bot` payload: `[{to, section_id, waited?, failed?}]`. */
function storedAsks(value: unknown): Ask[] {
  return Array.isArray(value)
    ? value.flatMap(item =>
        item && typeof item.to === 'string'
          ? [
              {
                sectionId: typeof item.section_id === 'string' ? item.section_id : null,
                sent: item.waited === 0 || item.waited === false,
                status:
                  item.failed === 1 || item.failed === true ? ('error' as const) : ('ok' as const),
                target: item.to
              }
            ]
          : []
      )
    : []
}

/** The bot behind the latest "waiting on a human" event, for the banner. */
function waitingBot(
  events: RoomEvent[],
  bots: Record<string, Bot>,
  members: RoomMember[]
): string | undefined {
  const actor = events.findLast(event => event.kind === 'waiting.human')?.actor_id

  return actor
    ? (bots[actor]?.display_name ??
        members.find(member => member.member_kind === 'bot' && member.member_id === actor)
          ?.display_name ??
        actor)
    : undefined
}

export function RoomMentionPopover({
  bots,
  members,
  onSelect,
  query
}: {
  bots: Record<string, Bot>
  members: RoomMember[]
  onSelect: (name: string) => void
  query: string
}) {
  const suggestions = members.filter(member =>
    member.member_id.toLowerCase().includes(query.toLowerCase())
  )

  if (!suggestions.length) {
    return null
  }

  return (
    <div
      className="hex-glass-strong hex-menu-in absolute bottom-full left-14 mb-1 min-w-52 rounded-[14px] p-1"
      role="listbox"
    >
      {suggestions.map(member => (
        <button
          className="block w-full rounded-[10px] px-3 py-2 text-left text-[length:var(--text-secondary)] hover:bg-foreground/[0.06]"
          key={member.member_id}
          onClick={() => onSelect(member.member_id)}
          type="button"
        >
          @{member.member_id}{' '}
          <span className="text-muted">
            {bots[member.member_id]?.display_name ?? member.display_name}
          </span>
        </button>
      ))}
    </div>
  )
}

export function RoomConversation() {
  const { room: roomId } = useParams({ strict: false }) as { room: string }
  const navigate = useNavigate()
  const searching = useSearch(state => state.open)
  const setSearching = useSearch(state => state.setOpen)
  const room = useRoomOrLeave(roomId, 'open')
  const events = useRooms(state => state.eventsByRoom[roomId] ?? NO_EVENTS)
  const loaded = useRooms(state => roomId in state.eventsByRoom)
  const turns = useRooms(state => state.liveTurnsByRoom[roomId] ?? NO_TURNS)
  const completing = useRooms(state => state.completingByRoom[roomId] ?? NO_COMPLETING)
  const transcripts = useTranscripts(state => state.bySession)
  const bots = useBots(state => state.byName)
  const [text, setText] = useState('')
  useInterruptedRoomText(roomId, () => text || undefined, saved => {
    // The user may have resumed typing while the daemon was reconnecting.
    setText(current => (current ? `${saved}\n\n${current}` : saved))
  })
  const quotes = useChatComments(roomId)
  const [unsent, setUnsent] = useState<Unsent[]>([])
  const attempts = useRef(new Map<string, number>())
  // Each send's request still out, answering whether it posted.
  const inflight = useRef(new Map<string, Promise<boolean>>())
  // Room events a send's reply named, by room and seq: they belong to that
  // send, never another.
  const answered = useRef(new Set<string>())
  const me = useMe(state => state.me)
  const bottom = useRef<HTMLDivElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  const [composerBox, composerHeight] = useHeight<HTMLDivElement>()
  // Keep the first shown event while live events append, so reading older messages stays put.
  const [historyWindow, setWindow] = useState({ room: roomId, first: events.at(-60)?.seq })
  const first = historyWindow.room === roomId ? historyWindow.first : events.at(-60)?.seq

  // A live event can arrive before hydration prepends the history. Always
  // include at least the recent suffix once that earlier history arrives.
  const start =
    first === undefined
      ? 0
      : Math.min(
          Math.max(
            0,
            events.findIndex(event => event.seq >= first)
          ),
          Math.max(0, events.length - 60)
        )

  if (historyWindow.room !== roomId || (first === undefined && events.length)) {
    setWindow({ room: roomId, first: events.at(-60)?.seq ?? events[0]?.seq })
  } else if (first !== undefined && events[start] && events[start].seq !== first) {
    // Keep the window where hydration widened it, or the next event slides it.
    setWindow({ room: roomId, first: events[start].seq })
  }

  // A search result older than the shown part widens the window to reach it.
  const jump = useJump(roomId)
  const jumpSeq = jump ? Number(jump.id) : NaN

  const jumpHeld = events.some(event => event.seq === jumpSeq)

  if (jumpSeq < (events[start]?.seq ?? 0) && jumpHeld) {
    setWindow({ room: roomId, first: jumpSeq })
  }

  // One older than this window holds is read from the daemon first.
  const jumpOlder = jumpSeq < (events[0]?.seq ?? 0)
  useEffect(() => {
    if (jumpOlder) {
      void useRooms
        .getState()
        .loadBack(roomId, jumpSeq)
        .catch(() => undefined)
    }
    // The jump itself: choosing a result again reads on after a page failed.
  }, [jump, jumpOlder, jumpSeq, roomId])

  const shown = events.slice(start)
  useSearchJump(viewport, jump, jumpHeld ? String(jumpSeq) : undefined, start, node => {
    atBottom.current = nearEnd(node)
  })

  const loadEarlier = () => {
    setWindow({ room: roomId, first: events[Math.max(0, start - 60)]?.seq })
  }

  const history = useHistoryScroll(viewport, roomId, first, start > 0 ? loadEarlier : undefined)

  useLayoutEffect(() => {
    atBottom.current = true
  }, [roomId])
  // Messages that arrive after the room opened spring in; history is drawn still.
  const opened = useRef({ at: Date.now(), id: roomId })

  if (opened.current.id !== roomId) {
    opened.current = { at: Date.now(), id: roomId }
  }

  const openedAt = opened.current.at

  // Presence, not the room object: every read mark stores a fresh room.
  const present = Boolean(room)
  const focused = usePageFocused()
  // Hidden behind a clicked bot's loading face or a full-view thread, the room is not being read.
  const hidden = useUi(state => state.openingBot !== null || state.thread !== null)
  useEffect(() => {
    const seq = events.at(-1)?.seq

    if (seq && present && focused && !hidden) {
      void useRooms.getState().markRead(roomId, seq)
    }
  }, [events, focused, hidden, present, roomId])
  useLayoutEffect(() => {
    if (atBottom.current) {
      void bottom.current?.scrollIntoView({ block: 'end' })
    }
  }, [composerHeight, events, transcripts, unsent])

  // A room in Discord takes its messages there.
  const quoteIn = room && !room.discord ? roomId : undefined

  const members = useMemo(
    () => room?.members.filter(member => member.member_kind === 'bot' && !member.left_at) ?? [],
    [room?.members]
  )

  // Connector tools are named from each bot's catalog ("Connecting to Project tools").
  useEffect(() => {
    for (const member of members) {
      void connectorsActions().load(member.member_id)
    }
  }, [members])

  const mention = /(?:^|\s)@([\w-]*)$/.exec(text)?.[1]
  const speakers = Object.keys({ ...turns, ...completing })
  const streaming = Object.keys(turns).length > 0
  const status = roomStatus(events, turns)
  const failure = roomFailure(events)
  const notificationsNotice = useNotificationsNotice()
  const toolsNotice = useToolsNotice(`room:${roomId}`)

  useRoomFeelings(roomId, events, turns, transcripts, loaded)
  const feelings = useEmotions(state => state.feelings)

  // Each bot's latest message, whose face shows what it feels.
  const latestByBot = useMemo(() => {
    const latest: Record<string, number> = {}

    for (const event of events) {
      if (event.kind === 'message.bot' && event.actor_id) {
        latest[event.actor_id] = event.seq
      }
    }

    return latest
  }, [events])

  // A post keeps its key across retries. An older daemon gives us only the
  // words and time to match against, each event claimed once, oldest first.
  const landedIn = (list: RoomEvent[], items: Unsent[]) => {
    const claimed = new Set(answered.current)

    return new Set(
      items.flatMap(item => {
        const event = list.find(
          event =>
            !claimed.has(`${item.roomId}:${event.seq}`) &&
            event.kind === 'message.user' &&
            (!me || event.actor_id === me.id) &&
            (event.payload.input_id
              ? event.payload.input_id === item.id
              : event.payload.text === item.text &&
                event.seq > item.after &&
                toMillis(event.created_at) >= item.sentAt - 1000)
        )

        return event ? (claimed.add(`${item.roomId}:${event.seq}`), [item.id]) : []
      })
    )
  }

  // The room's copy can land before the send's reply: the bubble goes then.
  const landedHere = landedIn(
    events,
    unsent.filter(item => item.roomId === roomId)
  )

  const unsentHere = unsent.filter(item => item.roomId === roomId && !landedHere.has(item.id))

  const patch = (id: string, next: null | Partial<Unsent>) =>
    setUnsent(list =>
      next
        ? list.map(item => (item.id === id ? { ...item, ...next } : item))
        : list.filter(item => item.id !== id)
    )

  const deliver = async (item: Unsent) => {
    const attempt = (attempts.current.get(item.id) ?? 0) + 1
    const current = () => attempts.current.get(item.id) === attempt
    attempts.current.set(item.id, attempt)

    // A retry while an earlier try is still out waits for its answer: a
    // second request could post the message twice.
    const earlier = inflight.current.get(item.id)

    if (earlier) {
      patch(item.id, { delivery: 'sending', reason: undefined, since: Date.now() })

      if ((await earlier) || !current()) {
        return
      }
    }

    // A retry first looks for the first try in the room, as the list does.
    const landed = landedIn(
      useRooms.getState().eventsByRoom[item.roomId] ?? [],
      unsent.filter(other => other.roomId === item.roomId)
    ).has(item.id)

    if (attempt > 1 && landed) {
      attempts.current.delete(item.id)
      patch(item.id, null)

      return
    }

    // How long it may take is the bubble's to judge (`useLate`): the time
    // stops while the app waits for a new socket.
    patch(item.id, { delivery: 'sending', reason: undefined, since: Date.now() })

    const request = roomsSend(item.roomId, item.text, [], item.id).then(
      ({ event }) => {
        answered.current.add(`${item.roomId}:${event.seq}`)
        // Lands the event now, so the bubble never blinks out before the broadcast.
        useRooms.getState().handleEvent(item.roomId, event)
        attempts.current.delete(item.id)
        patch(item.id, null)

        return true
      },
      (error: unknown) => {
        if (current()) {
          patch(item.id, {
            delivery: 'failed',
            reason: plainError(error instanceof Error ? error.message : String(error))
          })
        }

        return false
      }
    )

    inflight.current.set(item.id, request)
    await request

    if (inflight.current.get(item.id) === request) {
      inflight.current.delete(item.id)
    }
  }

  // The bubble holds the message now, greyed until the room takes it and with
  // Retry if it does not, so the field clears at once.
  const send = () => {
    if (!text.trim()) {
      return
    }

    const item: Unsent = {
      after: events.reduce((newest, event) => Math.max(newest, event.seq), 0),
      delivery: 'sending',
      id: newInputId(),
      roomId,
      sentAt: Date.now(),
      text: withComments(
        text.trim(),
        fileCommentsActions().take(roomId),
        members.map(member => member.member_id)
      )
    }

    sendOrigin(field.current)?.(item.id)
    setUnsent(list => [...list, item])
    setText('')
    void deliver(item)
  }

  const field = useRef<HTMLTextAreaElement>(null)

  const voice = useVoice(roomId, spoken => {
    const node = field.current
    const next = withSpoken(node?.value ?? text, spoken, node?.selectionStart, node?.selectionEnd)

    setText(next.text)
    placeCaret(node, next.caret)
  })

  const speaking = voice.phase !== 'idle'

  useEffect(() => {
    // Out of sight behind the recording bar, it would measure 0 tall.
    if (!speaking) {
      fitField(field.current)
    }
  }, [speaking, text])

  // Index each bot's settled messages across the full log so a live turn's AskRows
  // shares the exact React key with the settled message.bot row that replaces it.
  const { botMessageTotal, turnIndexBySeq } = useMemo(() => {
    const counts: Record<string, number> = {}
    const bySeq = new Map<number, number>()

    for (const event of events) {
      if (event.kind === 'message.bot' && event.actor_id) {
        const index = counts[event.actor_id] ?? 0
        bySeq.set(event.seq, index)
        counts[event.actor_id] = index + 1
      }
    }

    return { botMessageTotal: counts, turnIndexBySeq: bySeq }
  }, [events])

  if (!room) {
    return (
      <div className="grid h-full place-content-center">
        <SkeletonLines className="w-64" label="Loading room" />
      </div>
    )
  }

  return (
    <div className="h-full min-h-0 bg-background">
      {/* The room runs under its floating header and composer, as a bot's chat does. */}
      <ScrollArea
        bottom={
          <div className="mx-auto max-w-[52rem] px-1" data-testid="room-composer" ref={composerBox}>
            <ComposerShell
              above={
                room.discord ? null : (
                  <>
                    {quotes.length ? <CommentChips chat={roomId} comments={quotes} /> : null}
                    {mention === undefined ? null : (
                      <RoomMentionPopover
                        bots={bots}
                        members={members}
                        onSelect={name =>
                          setText(value => value.replace(/@([\w-]*)$/, `@${name} `))
                        }
                        query={mention}
                      />
                    )}
                  </>
                )
              }
              canSend={!room.discord && Boolean(text.trim())}
              dock={
                <NoticeDock
                  notices={[
                    ...(status === 'stopped' && failure
                      ? [
                          {
                            detail: plainError(failure),
                            id: 'room-failure',
                            title: 'This turn stopped',
                            tone: 'danger' as const
                          }
                        ]
                      : []),
                    ...(status === 'needs_you'
                      ? [waitingNotice(waitingBot(events, bots, room.members))]
                      : []),
                    ...(toolsNotice ? [toolsNotice] : []),
                    ...(notificationsNotice ? [notificationsNotice] : [])
                  ]}
                />
              }
              onSend={room.discord ? undefined : send}
              onStop={() => void roomsStop(roomId)}
              status={status}
              streaming={streaming}
              voice={room.discord ? undefined : voice}
            >
              {room.discord ? (
                <p
                  className="flex min-h-[30px] items-center gap-3 py-1 text-[length:var(--text-secondary)] text-muted"
                  data-testid="room-discord"
                >
                  <span className="min-w-0 flex-1 truncate">
                    This room is in Discord. Reply there.
                  </span>
                  <a
                    className="shrink-0 font-medium text-foreground underline-offset-2 hover:underline"
                    href={room.discord.url}
                    rel="noreferrer"
                    target="_blank"
                  >
                    Open in Discord
                  </a>
                </p>
              ) : (
                <textarea
                  aria-label="Message room"
                  className={composerFieldClass}
                  onChange={event => setText(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault()
                      send()
                    }
                  }}
                  placeholder={`Message ${room.name}`}
                  ref={field}
                  rows={1}
                  value={text}
                />
              )}
            </ComposerShell>
          </div>
        }
        className="h-full"
        onScroll={event => {
          const node = event.currentTarget
          atBottom.current = nearEnd(node)
          history.onScroll(node)
        }}
        top={
          <>
            <header className="flex flex-col items-center gap-2 pt-2.5 pr-[max(6rem,calc(var(--hex-overlay,0px)+1rem))] pl-[max(1rem,calc(6rem-var(--hex-overlay,0px)))] max-[700px]:pl-[max(3.5rem,calc(6rem-var(--hex-overlay,0px)))] transition-[padding] duration-[var(--hex-motion-panel)] ease-[var(--hex-ease-out)]">
              <div className="hex-glass flex h-9 max-w-[min(100%,30rem)] min-w-0 items-center gap-2 rounded-full pr-4 pl-1.5">
                <RoomCluster bots={bots} room={room} size="sm" status={status} />
                <h2 className="truncate text-[length:var(--text-secondary)] font-semibold">
                  {room.name}
                </h2>
                <span className="shrink-0 text-[length:var(--text-secondary)] text-muted">
                  {members.length} bot{members.length === 1 ? '' : 's'}
                </span>
              </div>
            </header>
            <div className="absolute top-2.5 right-3 flex items-center gap-1.5">
              {searching ? null : (
                <button
                  aria-label="Search this room"
                  className="hex-glass hex-glass-press hex-focus hex-fade grid size-9 place-items-center rounded-full text-foreground/70 hover:text-foreground"
                  onClick={() => setSearching(true)}
                  title="Search"
                  type="button"
                >
                  <Search size={16} />
                </button>
              )}
              <button
                aria-label="Room settings"
                className="hex-glass hex-glass-press hex-focus grid size-9 place-items-center rounded-full text-foreground/70 hover:text-foreground"
                onClick={() => void navigate({ params: { room: roomId }, to: '/r/$room/settings' })}
                type="button"
              >
                <Info size={16} />
              </button>
            </div>
          </>
        }
        viewportProps={history.edgeProps}
        viewportRef={viewport}
      >
        <Transcript chat={quoteIn} className={transcriptClass}>
          {[
            ...shown.flatMap((event, index) => {
              const previous = shown[index - 1]

              const separator = separates(
                previous && toMillis(previous.created_at),
                toMillis(event.created_at)
              )

              const asked = event.kind === 'message.bot' ? storedAsks(event.payload.asks) : []
              const turnIndex = turnIndexBySeq.get(event.seq) ?? event.seq

              return [
                <div key={`event:${event.seq}`}>
                  {separator ? <DaySeparator time={event.created_at} /> : null}
                  <div data-search-id={event.seq}>
                    <RoomEventRow
                      event={event}
                      fresh={toMillis(event.created_at) > openedAt}
                      latest={event.actor_id ? latestByBot[event.actor_id] === event.seq : false}
                      quoteIn={quoteIn}
                      showAsks={false}
                    />
                  </div>
                </div>,
                ...(asked.length
                  ? [
                      <AskRows
                        asks={asked}
                        fresh={false}
                        key={`ask:${event.actor_id ?? 'bot'}:${turnIndex}`}
                        sender={event.actor_id ?? null}
                      />
                    ]
                  : [])
              ]
            }),
            ...unsentHere.map(item => (
              <UnsentBubble item={item} key={`unsent:${item.id}`} onRetry={() => void deliver(item)} />
            )),
            ...speakers.flatMap(speaker => {
              const turn = turns[speaker]
              const held = completing[speaker]

              // A refreshed log can overtake the saved event on a weak connection.
              if (!turn && held && (latestByBot[speaker] ?? 0) > held.after) {return []}

              const transcript = turn?.live_session_id
                ? transcripts[turn.live_session_id]
                : undefined

              const message = transcript?.messages.at(-1)
              const words = held?.text ?? (message?.role === 'assistant' ? message.text : '')
              const bot = bots[speaker]

              const name =
                bot?.display_name ??
                room.members.find(
                  member => member.member_kind === 'bot' && member.member_id === speaker
                )?.display_name ??
                speaker

              // Members see the bot wait while the owner answers an approval or
              // question; the daemon writes the text ("Waiting for Alice").
              const waiting = transcript?.status?.kind === 'waiting' ? transcript.status.text : ''
              // Keep the owner's result in place until this live turn ends.
              const approvals = transcript?.approvals ?? []

              const clarifies =
                transcript?.clarifies.filter(
                  clarify =>
                    !clarify.expired &&
                    Object.keys(clarify.answers).length < clarify.questions.length
                ) ?? []

              // Keep asks from every assistant message in the live turn so an approval or
              // clarify split mid-turn never drops and remounts the ask pill.
              const liveAsks =
                held?.asks ?? asksOf((transcript?.messages ?? []).flatMap(item => item.toolCalls))

              return [
                turn || words ? (
                  <article
                    className="flex gap-2 py-1"
                    data-testid="room-event"
                    key={`turn:${speaker}`}
                  >
                    <span className="relative mt-1 shrink-0">
                      <Avatar
                        {...botFace(bot)}
                        mood={
                          feelings[speaker] ??
                          (turn
                            ? message
                              ? (liveMood(message) ?? 'working')
                              : 'thinking'
                            : undefined)
                        }
                        name={name}
                        size="sm"
                      />
                      {turn ? <StatusDot size="sm" status="working" /> : null}
                    </span>
                    <div className="flex min-w-0 max-w-[80%] flex-col">
                      {waiting ? (
                        <p
                          className="py-1 text-[length:var(--text-secondary)] text-muted"
                          role="status"
                        >
                          {waiting}
                        </p>
                      ) : null}
                      {/* A bot that declines to speak sends (pass), sometimes in pieces. */}
                      {words && !'(pass)'.startsWith(words.trim().toLowerCase()) ? (
                        <TagScope speaker={speaker}>
                          <RoomBubble
                            bot={bot}
                            chat={quoteIn}
                            handle={speaker}
                            name={name}
                            streaming
                            text={words}
                          />
                        </TagScope>
                      ) : null}
                      {/* The live status sits at the foot of the turn until it is done. */}
                      {!turn ? null : (transcript?.context?.compacting ?? turn.compacting) ? (
                        <StatusLine label={phaseLabel('summarising')} name={name} />
                      ) : message ? (
                        <WorkStatus checking={transcript?.checking} message={message} name={name} />
                      ) : (
                        <StatusLine label={phaseLabel('thinking')} name={name} />
                      )}
                    </div>
                  </article>
                ) : null,
                ...(liveAsks.length
                  ? [
                      <AskRows
                        asks={liveAsks}
                        fresh={Boolean(turn)}
                        key={`ask:${speaker}:${botMessageTotal[speaker] ?? 0}`}
                        sender={speaker}
                      />
                    ]
                  : []),
                ...clarifies.map(clarify => (
                  <CardRow bot={bot} key={`clarify:${clarify.requestId}`}>
                    <ClarifyCard bot={bot} clarify={clarify} />
                  </CardRow>
                )),
                ...approvals.map(approval => (
                  <CardRow bot={bot} key={`approval:${approval.requestId}`}>
                    <ApprovalCard approval={approval} />
                  </CardRow>
                ))
              ]
            })
          ]}
          <div ref={bottom} />
        </Transcript>
      </ScrollArea>
    </div>
  )
}

/** Your room message until the room takes it: greyed while it goes, with Retry once late or refused. */
function UnsentBubble({ item, onRetry }: { item: Unsent; onRetry: () => void }) {
  const late = useLate(item.delivery === 'sending' ? item.since : undefined)
  const failed = item.delivery === 'failed' || late
  const reason = late ? 'The daemon has not answered yet.' : item.reason

  return (
    <article
      className="flex flex-col items-end gap-1 py-1"
      data-send-id={item.id}
      data-testid="room-unsent"
    >
      <div className="flex max-w-[80%] flex-row-reverse gap-1">
        <div className={cn('min-w-0 max-w-full', !failed && 'hex-pending')}>
          <div className={cn(userBubbleClass, 'hex-message hex-message-mine')} data-outgoing-text>
            <div className="hex-prose">
              <Markdown text={item.text} />
            </div>
          </div>
        </div>
        <DeliveryMark
          delivery={failed ? 'failed' : 'sending'}
          onRetry={failed ? onRetry : undefined}
        />
      </div>
      {failed ? <NotSent label="Not sent" onRetry={onRetry} reason={reason} /> : null}
    </article>
  )
}
