/**
 * Per live session transcript state: ordered messages, the streaming buffer,
 * tool calls, approvals and usage. This is the only hot store; everything
 * else in `src/stores` is small.
 *
 * Side effects the daemon contract requires (`hexbot.sections.touch` after a
 * turn, `approval.received` when an approval card appears, native
 * notifications) go through the injectable `TranscriptEffects` so tests can
 * observe them without a socket.
 */

import { create, type StateCreator } from 'zustand'

import {
  approvalReceived,
  clarifyAnswered,
  clarifyQuestions,
  newInputId,
  nextMessageId,
  sectionsTouch
} from '../lib/api'
import { ASKING_TOOL, askSameSignature, asksCompatible } from '../lib/asks'
import { type NotifyInput, notifyUser } from '../lib/notify'
import { agreedThenFailed } from '../lib/settled-cards'
import { toMillis } from '../lib/time'
import type {
  ApprovalChoice,
  ApprovalRequest,
  Attachment,
  ClarifyRequest,
  ClarifyRequestPayload,
  ContextUsage,
  EmailDraftForm,
  Message,
  PluginForm,
  SessionInfo,
  SignInForm,
  StatusLine,
  ToolCall,
  ToolCallStatus,
  Usage,
  VaultSecretForm
} from '../lib/types'
import { stepMood, type StepMood } from '../lib/work-label'

import { clearWaiting, resumeWaiting } from './bots'
import { useConnection } from './connection'
import type { ConnectionState } from './connection'
import { hydrateHistory } from './transcript-history'

/** Why an error row exists, when the daemon knows more than the text. */
export interface ErrorDetail {
  /** Connector catalog id, when the failure came from one (drives "Fix <name>"). */
  connector: null | string
  connectorName?: string
  incidentId?: string
}

/** An incident within this long of an error row is the same failure, not a new card. */
const INCIDENT_MERGE_MS = 15_000

/** A transcript message; error rows may carry a detail the daemon reported. */
export type TranscriptMessage = Message & {
  errorDetail?: ErrorDetail
  /** Local request provenance. Attachment display IDs alone never authorize a resend. */
  submission?: Pick<ConnectionState, 'target' | 'epoch'> & {
    installation?: string | null
    row: string
    status: 'sending' | 'accepted' | 'rejected' | 'unknown' | 'unavailable'
    uploads: string[] | null
    card?: string
    /** When the latest attempt started: a bubble still sending 15 s later offers Retry. */
    since?: number
    /** Why the latest attempt failed, for the bubble's Not sent line. */
    reason?: string
  }
  retryRow?: string
  /** A card for a request this client made, not for the bot's turn. */
  request?: true
}

export interface Transcript {
  /** Identity supplied on the current event, separate from UI bubble identity. */
  identity?: { turnId?: string; messageId?: string }
  /** The current run, independent of a late event from an earlier run. */
  activeTurnId?: string
  /** Room-turn row identifier (`room_turns.id`), stable across fallback continuations. */
  roomTurnId?: string
  /** Completed source fragments in the last authoritative snapshot. */
  durableFragments?: string[]
  approvals: ApprovalRequest[]
  /**
   * "Checking this step" while Auto mode reviews a step. It belongs to the
   * turn, not one message: a card can end the bubble that showed it while
   * another review still runs, so each new bubble takes it over.
   */
  checking?: string
  /** Questions the bot asked through the clarify tool, oldest first. */
  clarifies: ClarifyRequest[]
  /** Final text reported by `message.complete` for the latest turn (undefined while running). */
  completedText?: string
  /** The context meter; null until the daemon has reported it. */
  context: null | ContextUsage
  /** Inline error rows are also pushed as messages; this is the header copy. */
  error: null | string
  info: null | SessionInfo
  messages: TranscriptMessage[]
  /** The section this live session belongs to, when known. */
  sectionId?: string
  sessionId: string
  /**
   * Cards this session saw answered or stopped. A read or replay that still
   * names one is older than that event and cannot bring the card back.
   */
  settled?: string[]
  /** Still-open requests from the last read, including cards that weren't replayed. */
  pending?: string[]
  /**
   * Cards history rebuilt that already stood in for a live copy, as
   * `messageId:requestId`, so a later read never lets one stand in for
   * another card. One per card replaced in this session, so it stays small.
   */
  replaced?: string[]
  status: null | StatusLine
  /** Id of the assistant message currently receiving deltas. */
  streamingMessageId: null | string
  /** A turn can be active without a bubble, after opening mid-turn or showing a card. */
  turnActive?: boolean
  /**
   * Failed turns that may be this client's input, ended before a read showed
   * its durable row. The next history read binds each card's Retry once.
   */
  unproven?: { card: string; turnId: string }[]
  /**
   * Text of the bubbles a question or approval card closed during this
   * turn. `message.complete` carries the whole turn, so this much is cut
   * from its front before it lands in the bubble that followed the card.
   */
  turnPrefix?: string
  usage: null | Usage
}

export interface TranscriptEffects {
  ackApproval(sessionId: string, requestId: string): void
  notify(input: NotifyInput): void
  touchSection(sectionId: string): void
}

export interface MessageCompletePayload {
  error?: string
  partial?: boolean
  status?: string
  text?: string
  usage?: Usage
}

export interface ToolStartPayload {
  computer_name?: string
  parent_occurrence_id?: string
  parent_tool_call_id?: string
  args?: unknown
  args_text?: string
  context?: string
  name?: string
  occurrence_id?: string
  tool_id?: string
}

export interface ToolCompletePayload {
  parent_occurrence_id?: string
  parent_tool_call_id?: string
  args?: unknown
  context?: string
  duration_s?: number
  is_error?: boolean
  name?: string
  occurrence_id?: string
  result?: unknown
  result_text?: string
  summary?: string
  tool_id?: string
}

export interface ApprovalRequestPayload {
  message_id?: string
  turn_id?: string
  choices?: ApprovalChoice[]
  command?: string
  form?: EmailDraftForm | PluginForm | SignInForm | VaultSecretForm
  reason?: string
  request_id?: string
  /** Set for a card in a bot's conversation in a room: its notification opens the room. */
  room_id?: string
  rule?: string
  title?: string
  tool?: string
  /** The tool call that showed the card, when the daemon knows it. */
  tool_id?: string
}

/**
 * What the daemon said at a section read (`hexbot.sections.open`): whether a
 * turn runs and which cards still wait. `readAt` is when the read began.
 */
export interface OpenSnapshot {
  busy?: boolean
  pending?: string[]
  readAt: number
}

export interface TranscriptsState {
  eventIdentity: (sessionId: string, identity: { turnId?: string; messageId?: string }) => void
  setInputId: (sessionId: string, messageId: string, inputId: string) => void
  answerClarify: (sessionId: string, requestId: string, questionId: string, answer: string) => void
  approvalRequest: (
    sessionId: string,
    payload: ApprovalRequestPayload,
    options?: { notify?: boolean }
  ) => void
  /** The bot stopped waiting on an approval: an unanswered card goes. */
  approvalExpire: (sessionId: string, requestId: string) => void
  clarifyExpire: (sessionId: string, requestId: string) => void
  /** A question was answered, here or on another app. */
  clarifyResolved: (sessionId: string, requestId: string, answers: Record<string, string>) => void
  clarifyRequest: (
    sessionId: string,
    payload: ClarifyRequestPayload & { answers?: Record<string, string> },
    options?: { notify?: boolean }
  ) => void
  appendUserMessage: (sessionId: string, text: string, attachments?: Attachment[]) => Message
  warnings: Record<string, string>
  setWarning: (sectionId: string, message: string | null) => void
  bySession: Record<string, Transcript>
  /**
   * Low-frequency per-session summary derived from `bySession`. Updates only
   * when status, mood, running tool, or memory-write count transitions —
   * never on `message.delta` / `reasoning.delta` text growth.
   */
  sessionActivity: Record<string, SessionActivity>
  drop: (sessionId: string) => void
  dropAll: () => void
  /** Older messages, from Load earlier messages, go in front of what is shown. */
  prepend: (sessionId: string, messages: Message[]) => void
  /**
   * Merge asks from a running room-turn snapshot into an existing or cold live
   * transcript without regressing settled live calls or dropping live deltas.
   */
  mergeTurnCalls: (
    sessionId: string,
    sectionId: string,
    calls: ToolCall[],
    turnId?: string,
    snapshot?: OpenSnapshot,
    roomTurnId?: string
  ) => void
  errorEvent: (
    sessionId: string,
    message: string,
    detail?: ErrorDetail,
    turnId?: string | null
  ) => void
  inputSubmitting: (sessionId: string, messageId: string, uploads: string[]) => void
  inputSettled: (
    sessionId: string,
    row: string,
    inputId: string | undefined,
    status: 'accepted' | 'rejected' | 'unknown' | 'unavailable',
    uploads: string[] | null,
    error?: string
  ) => void
  /**
   * A request from this client failed before the bot took it. The card is the
   * whole notice: a turn already running keeps its stream, cards and Stop.
   */
  requestFailed: (sessionId: string, message: string) => void
  /** The owner closed a Stopped card. */
  dismiss: (sessionId: string, messageId: string) => void
  /** The daemon resolved these incidents across open transcripts. */
  dismissIncidents: (incidentIds: string[], resolvedSections?: string[]) => void
  /** The owner recalled this message: it and everything after it go. */
  recallFrom: (sessionId: string, messageId: string) => void
  /**
   * Your message goes again where it is: what followed it goes, and it waits
   * under `inputId`. Answers an undo for when the daemon keeps the first try.
   */
  resendInPlace: (sessionId: string, messageId: string, inputId: string) => () => void
  /**
   * A Stopped card from a daemon incident. Unlike `errorEvent` it leaves the
   * streaming message alone: the incident fires mid-turn (a tool refused) and
   * the reply keeps streaming after it.
   */
  /** A message the bot's heartbeat posted in this chat, once by its history row id. */
  heartbeatMessage: (sessionId: string, message: HeartbeatRow) => void
  incidentEvent: (sessionId: string, message: string, detail: ErrorDetail) => void
  messageComplete: (sessionId: string, payload?: MessageCompletePayload) => void
  messageDelta: (sessionId: string, text: string) => void
  messageInterim: (sessionId: string, text: string, alreadyStreamed?: boolean) => void
  messageStart: (sessionId: string) => void
  open: (
    sessionId: string,
    sectionId: string,
    messages: Message[],
    hydration?: { reports: string[]; inputsAtRead?: string[] },
    snapshot?: OpenSnapshot
  ) => void
  reasoningDelta: (sessionId: string, text: string) => void
  resolveApproval: (
    sessionId: string,
    requestId: string,
    choice: ApprovalChoice,
    outcome?: ApprovalRequest['outcome']
  ) => void
  sessionContext: (sessionId: string, context: ContextUsage) => void
  sessionInfo: (sessionId: string, info: SessionInfo) => void
  sessionUsage: (sessionId: string, usage: Usage) => void
  setSectionId: (sessionId: string, sectionId: string) => void
  /**
   * A read found no rows newer than the ones shown: what it says about the
   * turn and the cards still applies, as `open` would apply it, and the messages stay.
   */
  settle: (sessionId: string, sectionId: string, snapshot: OpenSnapshot) => void
  statusUpdate: (sessionId: string, status: StatusLine) => void
  thinkingDelta: (sessionId: string, text: string) => void
  toolComplete: (sessionId: string, payload: ToolCompletePayload) => void
  toolStart: (sessionId: string, payload: ToolStartPayload) => void
}

const defaultEffects: TranscriptEffects = {
  ackApproval(sessionId, requestId) {
    void approvalReceived(sessionId, requestId).catch(() => undefined)
  },
  notify(input) {
    notifyUser(input)
  },
  touchSection(sectionId) {
    void sectionsTouch(sectionId).catch(() => undefined)
  }
}

let effects: TranscriptEffects = defaultEffects

/** A heartbeat message for a chat whose transcript is still loading. */
export interface HeartbeatRow {
  createdAt: number
  id: string
  text: string
}
const heldHeartbeats = new Map<string, HeartbeatRow[]>()

/** Keeps a heartbeat message until its chat's history is in; a few per chat. */
export function holdHeartbeatMessage(sectionId: string, row: HeartbeatRow): void {
  heldHeartbeats.set(sectionId, [...(heldHeartbeats.get(sectionId) ?? []), row].slice(-20))
}

/** The heartbeat messages held for a chat, now that its transcript exists. */
export function releaseHeartbeatMessages(sectionId: string): HeartbeatRow[] {
  const rows = heldHeartbeats.get(sectionId) ?? []

  heldHeartbeats.delete(sectionId)

  return rows
}

/** Send a native notification through the same effect the store uses. */
export function transcriptNotify(input: NotifyInput): void {
  effects.notify(input)
}

/** Override one or more effects (tests, or the Electron notification path). */
export function setTranscriptEffects(next: Partial<TranscriptEffects>): void {
  effects = { ...effects, ...next }
}

export function resetTranscriptEffects(): void {
  effects = defaultEffects
}

export function emptyTranscript(sessionId: string, sectionId?: string): Transcript {
  return {
    approvals: [],
    clarifies: [],
    context: null,
    error: null,
    info: null,
    messages: [],
    sectionId,
    sessionId,
    status: null,
    streamingMessageId: null,
    usage: null
  }
}

function newAssistantMessage(checking?: string): Message {
  return {
    attachments: [],
    ...(checking && { checking }),
    createdAt: Date.now(),
    id: nextMessageId('a'),
    role: 'assistant',
    streaming: true,
    text: '',
    toolCalls: []
  }
}

/**
 * The face a bot wears while it works: thinking, searching, reading, writing,
 * listening for someone's answer, working, or on the computer.
 */
export type LiveMood = StepMood | 'thinking'

/**
 * The face a bot wears over a message while it streams: thinking before
 * anything happens; while a step runs, the face of that step (peering while
 * it searches, eyes down the page while it reads, a pencil while it writes,
 * a pointer on the computer); writing while its words stream. None once the
 * message is done.
 */
export function liveMood(message: Message): LiveMood | undefined {
  if (!message.streaming) {
    return undefined
  }

  const running = message.toolCalls.findLast(
    call => call.status === 'running' && call.name !== ASKING_TOOL
  )

  if (running && !message.checking) {
    return stepMood(running)
  }

  if (message.checking || message.activity) {
    return 'working'
  }

  if (message.text) {
    return 'writing'
  }

  if (message.thinking) {
    return 'thinking'
  }

  // Nothing has happened yet: the bot thinks until it does, whatever the model shows.
  return message.toolCalls.length ? 'working' : 'thinking'
}

/** Narrow summary of a live session for chrome that does not render token text. */
export interface SessionActivity {
  memoryWrites: number
  mood: LiveMood | undefined
  needsAnswer: boolean
  runningTool: ToolCall | null
  sectionId?: string
  streaming: boolean
}

function sessionActivityOf(transcript: Transcript): SessionActivity {
  const streamingMessage = transcript.streamingMessageId
    ? transcript.messages.findLast(item => item.id === transcript.streamingMessageId)
    : undefined

  let memoryWrites = 0

  for (let i = 0; i < transcript.messages.length; i++) {
    const calls = transcript.messages[i]!.toolCalls

    for (let j = 0; j < calls.length; j++) {
      const call = calls[j]!

      if (call.name === 'memory' && call.status === 'ok') {
        memoryWrites += 1
      }
    }
  }

  return {
    memoryWrites,
    mood: streamingMessage ? liveMood(streamingMessage) : undefined,
    needsAnswer: needsAnswer(transcript),
    runningTool:
      transcript.messages.at(-1)?.toolCalls.findLast(call => call.status === 'running') ?? null,
    sectionId: transcript.sectionId,
    streaming: Boolean(transcript.streamingMessageId)
  }
}

function sessionActivityEqual(a: SessionActivity | undefined, b: SessionActivity): boolean {
  return (
    a !== undefined &&
    a.sectionId === b.sectionId &&
    a.needsAnswer === b.needsAnswer &&
    a.streaming === b.streaming &&
    a.mood === b.mood &&
    a.runningTool === b.runningTool &&
    a.memoryWrites === b.memoryWrites
  )
}

function reconcileSessionActivity(
  prevBySession: Record<string, Transcript>,
  prevActivity: Record<string, SessionActivity>,
  nextBySession: Record<string, Transcript>
): Record<string, SessionActivity> {
  let changed = false
  let updates: Record<string, SessionActivity> | null = null

  for (const sessionId in nextBySession) {
    const nextTranscript = nextBySession[sessionId]!

    if (nextTranscript === prevBySession[sessionId] && sessionId in prevActivity) {
      continue
    }

    const nextEntry = sessionActivityOf(nextTranscript)

    if (!sessionActivityEqual(prevActivity[sessionId], nextEntry)) {
      changed = true
      updates ??= {}
      updates[sessionId] = nextEntry
    }
  }

  for (const sessionId in prevActivity) {
    if (!(sessionId in nextBySession)) {
      changed = true

      break
    }
  }

  if (!changed) {
    return prevActivity
  }

  const nextActivity: Record<string, SessionActivity> = {}

  for (const sessionId in nextBySession) {
    nextActivity[sessionId] =
      updates && sessionId in updates ? updates[sessionId]! : prevActivity[sessionId]!
  }

  return nextActivity
}

function withSessionActivity(
  config: StateCreator<TranscriptsState>
): StateCreator<TranscriptsState> {
  return (set, get, api) => {
    const wrappedSet: typeof set = (partial, replace) => {
      if (replace) {
        const prev = get()
        const resolved = (typeof partial === 'function' ? partial(prev) : partial) as TranscriptsState

        if (resolved?.bySession) {
          const sessionActivity = reconcileSessionActivity(
            prev.bySession,
            prev.sessionActivity,
            resolved.bySession
          )

          return set({ ...resolved, sessionActivity }, true)
        }

        return set(resolved, true)
      }

      return set(state => {
        const patch = typeof partial === 'function' ? partial(state) : partial

        if (!patch || patch === state || !('bySession' in patch) || !patch.bySession) {
          return patch
        }

        if (patch.bySession === state.bySession) {
          return patch
        }

        const sessionActivity = reconcileSessionActivity(
          state.bySession,
          state.sessionActivity,
          patch.bySession
        )

        return sessionActivity === state.sessionActivity ? patch : { ...patch, sessionActivity }
      })
    }

    api.setState = wrappedSet

    return config(wrappedSet, get, api)
  }
}

function replaceMessage(
  transcript: Transcript,
  id: string,
  patch: (message: Message) => Message
): Transcript {
  const { messages } = transcript
  const last = messages.length - 1

  const index =
    last >= 0 && messages[last]!.id === id
      ? last
      : messages.findIndex(message => message.id === id)

  if (index < 0) {
    return transcript
  }

  const current = messages[index]!
  const updated = patch(current)

  if (updated === current) {
    return transcript
  }

  const next = messages.slice()
  next[index] = updated

  return { ...transcript, messages: next }
}

/** Only an exact durable user binding connects a local input to an operation. */
function withRetryCard(transcript: Transcript, cardId: string, turnId?: string | null): Transcript {
  if (!turnId) {
    return transcript
  }

  const inputs = transcript.messages.filter(
    message => message.role === 'user' && !message.createdAt && message.turnId === turnId
  )

  const input = inputs.length === 1 ? inputs[0] : undefined
  const source = input?.submission

  if (
    !input?.inputId ||
    !source ||
    !['sending', 'accepted'].includes(source.status) ||
    transcript.messages.filter(
      message => message.role === 'user' && message.inputId === input?.inputId
    ).length !== 1 ||
    transcript.messages.some(
      message => message.retryRow === source.row && message.turnId === turnId
    )
  ) {
    return transcript
  }

  return {
    ...transcript,
    messages: transcript.messages.map(message =>
      message === input
        ? { ...message, submission: { ...source, card: cardId } }
        : message.id === cardId
          ? { ...message, retryRow: source.row, turnId }
          : message
    )
  }
}

/**
 * A terminal usually arrives before any read has shown its durable user row.
 * While an input from this client may own it, the card waits for that read.
 * An input whose row already names its turn cannot own another one.
 */
function withTerminalCard(
  transcript: Transcript,
  cardId: string,
  turnId?: string | null
): Transcript {
  const next = withRetryCard(transcript, cardId, turnId)

  if (
    !turnId ||
    next.messages.find(message => message.id === cardId)?.retryRow ||
    next.unproven?.some(entry => entry.turnId === turnId) ||
    !next.messages.some(
      message =>
        message.role === 'user' &&
        !message.turnId &&
        message.submission &&
        !message.submission.card &&
        ['sending', 'accepted'].includes(message.submission.status)
    )
  ) {
    return next
  }

  return { ...next, unproven: [...(next.unproven ?? []), { card: cardId, turnId }] }
}

/** After a read, bind waiting or folded cards with the same exact proof. */
function withProvenCards(transcript: Transcript): Transcript {
  let next: Transcript = { ...transcript, unproven: undefined }

  const shown = new Set(transcript.messages.map(message => message.id))

  // History can fold an already bound live bubble into a different durable row.
  // Revocation clears submission.card, so a later read cannot restore it.
  const folded = transcript.messages.flatMap(message =>
    message.role === 'user' &&
    message.turnId &&
    message.submission?.card &&
    !shown.has(message.submission.card)
      ? [{ card: message.submission.card, turnId: message.turnId }]
      : []
  )

  for (const { card, turnId } of [...(transcript.unproven ?? []), ...folded]) {
    // History can adopt a failed bubble into its stored row, which keeps the turn.
    const failed = next.messages.filter(message => message.error && message.turnId === turnId)

    const target =
      next.messages.find(message => message.id === card && message.error) ??
      (failed.length === 1 ? failed[0] : undefined)

    if (target) {
      next = withRetryCard(next, target.id, turnId)
    }
  }

  return next
}

function requestCard(error: string, retryRow?: string): TranscriptMessage {
  return {
    attachments: [],
    createdAt: Date.now(),
    error,
    id: nextMessageId('e'),
    request: true,
    ...(retryRow && { retryRow }),
    role: 'system',
    streaming: false,
    text: '',
    toolCalls: []
  }
}

/**
 * Hexbot's spinner copy, "(◔_◔) pondering...": a face without letters and one
 * verb. Wait notices ("⏳ waiting on the provider — 30s ...") are kept.
 */
const SPINNER_LINE = /^[^a-z]*[a-z]+\.\.\.$/i

/** A question the bot still waits on: not every answer is in and it has not expired. */
export const clarifyWaiting = (clarify: ClarifyRequest) =>
  !clarify.expired && !clarifyAnswered(clarify)

export function needsAnswer({
  approvals,
  clarifies,
  pending
}: Pick<Transcript, 'approvals' | 'clarifies' | 'pending'>) {
  return (
    clarifies.some(clarifyWaiting) ||
    approvals.some(item => !item.decision) ||
    Boolean(pending?.some(id => !clarifies.some(card => card.requestId === id)))
  )
}

/**
 * Remembers a settled card, the most recent hundred per session. It only has
 * to outlast one read or re-send in flight, so a hundred is plenty.
 */
function settledCard(transcript: Transcript, requestId: string): Transcript {
  return transcript.settled?.includes(requestId)
    ? transcript
    : {
        ...transcript,
        pending: transcript.pending?.filter(id => id !== requestId),
        settled: [...(transcript.settled ?? []), requestId].slice(-100)
      }
}

/**
 * History rebuilds an answered card under the message whose tool showed it.
 * Once it has, the live copy goes, so the card shows once. A live card names
 * the tool call that showed it, so it goes only for the card rebuilt from
 * that call in the same message (or turn). From a daemon that doesn't name
 * it, it goes only when one card of the same kind, answer and subject, from
 * the same message (or turn), is on each side. Each rebuilt card stands in
 * once, across reads. Anything else stays live: shown twice beats gone.
 */
function withoutRestoredCards(
  transcript: Pick<Transcript, 'approvals' | 'replaced'>,
  messages: Message[]
): Pick<Transcript, 'approvals' | 'replaced'> {
  const used = new Set(transcript.replaced)
  const occurrence = (card: ApprovalRequest) => `${card.messageId ?? ''}:${card.requestId}`

  const restored = messages
    .flatMap(message => message.approvals ?? [])
    .filter(card => !used.has(occurrence(card)))

  const answered = transcript.approvals.filter(live => live.decision && live.form)

  // From the same message, or the same turn when either doesn't know its message.
  const sameSource = (card: ApprovalRequest, live: ApprovalRequest) =>
    card.messageId && live.messageId
      ? card.messageId === live.messageId
      : Boolean(live.turnId) && card.turnId === live.turnId

  const alike = (card: ApprovalRequest, live: ApprovalRequest) =>
    !live.toolId &&
    card.form?.kind === live.form?.kind &&
    card.decision === (live.decision === 'deny' ? 'deny' : 'once') &&
    names(card) === names(live) &&
    sameSource(card, live)

  const covered = new Set<ApprovalRequest>()

  for (const live of answered) {
    const exact = live.toolId
      ? restored.filter(card => card.requestId === live.toolId && sameSource(card, live))
      : restored.filter(card => alike(card, live))

    const unique =
      exact.length === 1 &&
      (live.toolId || answered.filter(other => alike(exact[0]!, other)).length === 1)

    if (unique && !used.has(occurrence(exact[0]!))) {
      used.add(occurrence(exact[0]!))
      covered.add(live)
    }
  }

  return covered.size
    ? {
        approvals: transcript.approvals.filter(live => !covered.has(live)),
        replaced: [...used]
      }
    : { approvals: transcript.approvals, replaced: transcript.replaced }
}

/** What a card is for: the plugin and change, the sign-in's site, or the email's subject as it went. */
function names(card: ApprovalRequest) {
  const form = card.form

  return form?.kind === 'plugin'
    ? `${form.id} ${form.action}`
    : form?.kind === 'sign_in' || form?.kind === 'vault_secret'
      ? form.site || form.title
      : form?.kind === 'email_draft'
        ? (card.outcome?.draft.subject ?? form.subject)
        : undefined
}

/**
 * A read settles what was shown before it began and missed its ending, such
 * as an answer from another app during a disconnect: a card the daemon no
 * longer waits on goes, and a turn it says is over ends. Answered cards stay,
 * and so does anything that arrived during the read, which is newer.
 */
function reconcile(
  transcript: Transcript,
  { busy, pending: listed, readAt }: OpenSnapshot
): Transcript {
  const pending = listed?.filter(id => !transcript.settled?.includes(id))

  const stale = (card: { receivedAt: number; requestId: string }) =>
    pending !== undefined && card.receivedAt < readAt && !pending.includes(card.requestId)

  const approvals = transcript.approvals.filter(card => card.decision || !stale(card))
  const clarifies = transcript.clarifies.filter(card => !clarifyWaiting(card) || !stale(card))

  const stream = transcript.messages.find(message => message.id === transcript.streamingMessageId)

  const newer =
    (stream?.createdAt ?? 0) >= readAt ||
    [...approvals, ...clarifies].some(card => card.receivedAt >= readAt)

  if (busy !== false || newer || !(transcript.turnActive || stream)) {
    return { ...transcript, approvals, clarifies, pending }
  }

  return {
    ...transcript,
    approvals,
    checking: undefined,
    clarifies,
    pending,
    messages: transcript.messages.map(message =>
      message === stream ? { ...message, checking: undefined, streaming: false } : message
    ),
    status: null,
    streamingMessageId: null,
    turnActive: false,
    turnPrefix: undefined
  }
}

/**
 * Ends the message the bot is writing: its words become a finished part, and
 * whatever it writes next starts a new bubble.
 */
function closePart(message: Message): Message {
  return message.text.trim()
    ? {
        ...message,
        parts: [...(message.parts ?? []), message.text],
        partIds: [...(message.partIds ?? []), message.textId],
        text: '',
        textId: undefined
      }
    : message
}

/**
 * When the turn ends no step still runs, including one on a message an
 * approval card closed. A step left running would keep its message working.
 * If an untagged failure was previously absorbed onto an identical hydrated
 * settled sibling while this ask stayed running, settle this ask to `'error'`
 * rather than flipping it to `'ok'`.
 */
const stopSteps = <T extends Message>(messages: T[], status: ToolCallStatus): T[] => {
  const hasRunning = messages.some(message =>
    message.toolCalls.some(call => call.status === 'running')
  )

  const hasPendingMeta = messages.some(message =>
    message.toolCalls.some(
      call => call.absorbedError !== undefined || call.ambiguousOutcomes !== undefined
    )
  )

  if (!hasRunning && !hasPendingMeta) {
    return messages
  }

  const absorbedPool: { call: ToolCall; used: boolean }[] = []

  if (status === 'ok' && hasRunning && hasPendingMeta) {
    for (const message of messages) {
      for (const call of message.toolCalls) {
        if (
          call.name === ASKING_TOOL &&
          call.status === 'error' &&
          call.absorbedError !== undefined
        ) {
          absorbedPool.push({ call, used: false })
        }
      }
    }
  }

  return messages.map(message =>
    message.toolCalls.some(
      call =>
        call.status === 'running' ||
        call.absorbedError !== undefined ||
        call.ambiguousOutcomes !== undefined
    )
      ? {
          ...message,
          toolCalls: message.toolCalls.map(call => {
            if (call.status !== 'running') {
              return call.absorbedError !== undefined || call.ambiguousOutcomes !== undefined
                ? { ...call, absorbedError: undefined, ambiguousOutcomes: undefined }
                : call
            }

            if (status === 'ok' && call.name === ASKING_TOOL && absorbedPool.length) {
              const sibling = absorbedPool.find(
                entry =>
                  !entry.used &&
                  entry.call.toolId === call.toolId &&
                  (entry.call.parentToolCallId ?? '') === (call.parentToolCallId ?? '') &&
                  entry.call.messageId === call.messageId &&
                  askSameSignature(entry.call, call)
              )

              if (sibling) {
                sibling.used = true

                return {
                  ...call,
                  absorbedError: undefined,
                  ambiguousOutcomes: undefined,
                  result: sibling.call.absorbedError,
                  status: 'error' as const
                }
              }
            }

            if (call.ambiguousOutcomes && call.ambiguousOutcomes.failed > 0) {
              const { error, failed: failedCount, ok: okCount } = call.ambiguousOutcomes

              if (okCount === 0) {
                return {
                  ...call,
                  absorbedError: undefined,
                  ambiguousOutcomes: undefined,
                  result: call.result ?? error ?? 'Tool failed',
                  status: 'error' as const
                }
              }

              return {
                ...call,
                absorbedError: undefined,
                ambiguousOutcomes: undefined,
                result: {
                  ...(error !== undefined ? { error } : {}),
                  failed: failedCount,
                  ok: okCount,
                  unresolved: true
                },
                status: 'unresolved' as const
              }
            }

            return { ...call, absorbedError: undefined, ambiguousOutcomes: undefined, status }
          })
        }
      : message
  )
}

/**
 * A card that blocks the turn (a question, an approval) ends the bubble in
 * progress so the bot's next words start a new one under the card. The
 * closed bubble's text is remembered for `messageComplete`.
 */
function closeForCard(transcript: Transcript): Transcript {
  const currentId = transcript.streamingMessageId
  const current = currentId ? transcript.messages.find(item => item.id === currentId) : undefined

  if (!current) {
    return transcript
  }

  return {
    // Its words are done when the card arrives, so it was sent then.
    ...replaceMessage(transcript, current.id, message =>
      settle({ ...message, sentAt: Date.now(), streaming: false })
    ),
    streamingMessageId: null,
    turnPrefix: (transcript.turnPrefix ?? '') + [...(current.parts ?? []), current.text].join('')
  }
}

/**
 * A closed message's last words go in `text`, the parts before them stay
 * parts. `message.complete` carries the bot's last message, which is already
 * a part when the turn stopped right after a tool.
 */
function settle(message: Message, finalText?: string): Message {
  const text = finalText || message.text
  const last = message.parts?.at(-1)

  const lastId = message.partIds?.at(-1)

  return last !== undefined &&
    (!message.textId || message.textId === lastId) &&
    (!text.trim() || text.trim() === last.trim())
    ? {
        ...message,
        parts: message.parts?.slice(0, -1),
        partIds: message.partIds?.slice(0, -1),
        textId: lastId,
        text: last
      }
    : { ...message, text }
}

/**
 * The assistant message deltas and tool calls attach to. Hexbot can emit a
 * delta or a tool call without a preceding `message.start` (a resumed turn),
 * so one is opened on demand.
 */
function withCurrentAssistant(
  transcript: Transcript,
  patch: (message: Message) => Message
): Transcript {
  const currentId = transcript.streamingMessageId

  const current = currentId
    ? transcript.messages.find(message => message.id === currentId)
    : undefined

  const source = transcript.identity?.messageId

  const owners = source
    ? transcript.messages.filter(message => message.fragmentIds?.includes(source))
    : []

  if (owners.length === 1 && owners[0] !== current) {
    return replaceMessage(transcript, owners[0]!.id, message => ({
      ...patch(identifyMessage(message, transcript.identity)),
      streaming: message.streaming
    }))
  }

  if (current) {
    const crossed =
      source &&
      !current.fragmentIds?.includes(source) &&
      transcript.messages
        .slice(transcript.messages.indexOf(current) + 1)
        .some(message => !message.createdAt)

    if (!crossed) {
      return replaceMessage(transcript, current.id, message =>
        patch(identifyMessage(message, transcript.identity))
      )
    }

    // A newly identified fragment cannot inherit an earlier fragment's position
    // across history installed since the previous event. Its row is not here yet.
    transcript = replaceMessage(transcript, current.id, message =>
      settle({ ...message, streaming: false })
    )
  }

  const created = patch(
    identifyMessage(newAssistantMessage(transcript.checking), transcript.identity)
  )

  return {
    ...transcript,
    messages: [...transcript.messages, created],
    streamingMessageId: created.id,
    turnActive: true,
    activeTurnId: transcript.identity?.turnId ?? transcript.activeTurnId
  }
}

function identifyMessage(message: Message, identity: Transcript['identity']): Message {
  const id = identity?.messageId
  const sameTurn = !identity?.turnId || message.turnId === identity.turnId
  const sameFragment = !id || Boolean(message.fragmentIds?.includes(id))

  if (sameTurn && sameFragment) {
    return message
  }

  return {
    ...message,
    ...(identity?.turnId && { turnId: identity.turnId }),
    ...(id &&
      !sameFragment && {
        fragmentIds: [...(message.fragmentIds ?? []), id]
      })
  }
}

function textIdentity(message: Message, id: string | undefined): Message {
  const next =
    message.text && message.textId !== id && (message.textId || id) ? closePart(message) : message

  return next.textId === id ? next : { ...next, textId: id }
}

export const useTranscripts = create<TranscriptsState>()(
  withSessionActivity((set, get) => {
    const update = (sessionId: string, patch: (transcript: Transcript) => Transcript): void => {
      set(state => {
        const existed = sessionId in state.bySession
        const current = state.bySession[sessionId] ?? emptyTranscript(sessionId)
        const next = patch(current)

        if (existed && next === current) {
          return state
        }

        return { bySession: { ...state.bySession, [sessionId]: next } }
      })
    }

  const updateAnswer = (sessionId: string, patch: (transcript: Transcript) => Transcript) => {
    const before = get().bySession[sessionId]
    update(sessionId, patch)
    const transcript = get().bySession[sessionId]!

    // An answer to a card we never saw cannot settle the whole chat.
    if (before && needsAnswer(before) && !needsAnswer(transcript)) {
      clearWaiting(sessionId, transcript.sectionId)
    }
  }

  return {
    eventIdentity(sessionId, identity) {
      const previous = get().bySession[sessionId]?.identity

      if (previous?.turnId === identity.turnId && previous?.messageId === identity.messageId) {
        return
      }

      update(sessionId, transcript => ({ ...transcript, identity }))
    },
    setInputId(sessionId, messageId, inputId) {
      update(sessionId, transcript =>
        replaceMessage(transcript, messageId, message => ({ ...message, inputId }))
      )
    },
    warnings: {},
    setWarning(sectionId, message) {
      set(state => {
        const warnings = { ...state.warnings }

        if (message) {
          warnings[sectionId] = message
        } else {
          delete warnings[sectionId]
        }

        return { warnings }
      })
    },
    bySession: {},
    sessionActivity: {},

    open(sessionId, sectionId, messages, hydration, snapshot) {
      set(state => {
        const shown = state.bySession[sessionId]
        const existing = shown && snapshot ? reconcile(shown, snapshot) : shown

        // A chat opened mid-turn missed message.start. Keep the turn active
        // without making a streaming bubble or reusing a finished turn's ID.
        const activity =
          snapshot?.busy && !existing?.turnActive
            ? { activeTurnId: undefined, completedText: undefined, turnActive: true }
            : { turnActive: existing?.turnActive ?? snapshot?.busy }

        if (existing && hydration) {
          const restored = hydrateHistory(
            existing,
            messages,
            new Set(hydration.reports),
            hydration.inputsAtRead ? new Set(hydration.inputsAtRead) : undefined
          )

          return {
            bySession: {
              ...state.bySession,
              [sessionId]: withProvenCards({
                ...existing,
                ...restored,
                ...activity,
                sectionId,
                ...withoutRestoredCards(existing, restored.messages),
                clarifies: existing.clarifies.filter(clarifyWaiting)
              })
            }
          }
        }

        // A live transcript that is ahead of the stored history (a message
        // just sent, a reply streaming) wins over the snapshot.
        if (
          existing &&
          (existing.streamingMessageId || existing.messages.length > messages.length)
        ) {
          return {
            bySession: { ...state.bySession, [sessionId]: { ...existing, ...activity, sectionId } }
          }
        }

        // Cards that arrived while the snapshot was loading (a replayed
        // question, an approval) outlive the swap. Settled questions are in
        // the snapshot's messages, where they were asked.
        return {
          bySession: {
            ...state.bySession,
            [sessionId]: {
              ...emptyTranscript(sessionId, sectionId),
              ...activity,
              ...withoutRestoredCards(
                { approvals: existing?.approvals ?? [], replaced: existing?.replaced },
                messages
              ),
              clarifies: (existing?.clarifies ?? []).filter(clarifyWaiting),
              settled: existing?.settled,
              pending: snapshot && (existing?.pending ?? snapshot.pending),
              context: existing?.context ?? null,
              messages,
              status: existing?.status ?? null
            }
          }
        }
      })
    },

    setSectionId(sessionId, sectionId) {
      update(sessionId, transcript => ({ ...transcript, sectionId }))
    },

    settle(sessionId, sectionId, snapshot) {
      if (!get().bySession[sessionId]) {
        return
      }

      update(sessionId, transcript => {
        const next = reconcile(transcript, snapshot)

        return { ...next, sectionId, clarifies: next.clarifies.filter(clarifyWaiting) }
      })
    },

    mergeTurnCalls(sessionId, sectionId, calls, turnId, snapshot, roomTurnId) {
      set(state => {
        const shown = state.bySession[sessionId]
        const existing = shown && snapshot ? reconcile(shown, snapshot) : shown

        const hydratedMessage = (id: string, toolCalls: ToolCall[]): TranscriptMessage => ({
          attachments: [],
          createdAt: 0,
          id,
          role: 'assistant',
          streaming: false,
          text: '',
          toolCalls,
          ...(turnId ? { turnId } : {})
        })

        const existingTurnId =
          existing?.activeTurnId ?? existing?.messages.find(message => message.turnId)?.turnId

        const differentTurn = Boolean(
          roomTurnId && existing?.roomTurnId
            ? existing.roomTurnId !== roomTurnId
            : turnId && existingTurnId && existingTurnId !== turnId
        )

        if (!existing || !existing.messages.length || differentTurn) {
          const initial = calls.length ? [hydratedMessage(`hydrated-turn:${sessionId}`, calls)] : []

          return {
            bySession: {
              ...state.bySession,
              [sessionId]: {
                ...emptyTranscript(sessionId, sectionId),
                ...withoutRestoredCards(
                  { approvals: existing?.approvals ?? [], replaced: existing?.replaced },
                  initial
                ),
                ...(turnId ? { activeTurnId: turnId } : {}),
                ...(roomTurnId ? { roomTurnId } : {}),
                clarifies: (existing?.clarifies ?? []).filter(clarifyWaiting),
                settled: existing?.settled,
                pending: snapshot && (existing?.pending ?? snapshot.pending),
                context: existing?.context ?? null,
                messages: initial,
                status: existing?.status ?? null
              }
            }
          }
        }

        const nextActiveTurnId =
          existing.streamingMessageId && existing.activeTurnId
            ? existing.activeTurnId
            : (turnId ?? existing.activeTurnId)

        if (!calls.length) {
          return {
            bySession: {
              ...state.bySession,
              [sessionId]: {
                ...existing,
                ...(nextActiveTurnId ? { activeTurnId: nextActiveTurnId } : {}),
                ...(roomTurnId ? { roomTurnId } : {}),
                sectionId,
                clarifies: existing.clarifies.filter(clarifyWaiting)
              }
            }
          }
        }

        const nextMessages = existing.messages.map(message => ({
          ...message,
          toolCalls: [...message.toolCalls]
        }))

        const used = new Set<string>()
        const matchedPos: ({ callIdx: number; msgIdx: number } | null)[] = []

        for (const incoming of calls) {
          let found: { callIdx: number; msgIdx: number } | undefined

          for (let msgIdx = 0; msgIdx < nextMessages.length && !found; msgIdx++) {
            const msg = nextMessages[msgIdx]!

            for (let callIdx = 0; callIdx < msg.toolCalls.length; callIdx++) {
              const key = `${msgIdx}:${callIdx}`

              if (used.has(key)) {
                continue
              }

              const current = msg.toolCalls[callIdx]!

              if (
                current.toolId !== incoming.toolId ||
                current.name !== incoming.name ||
                (current.parentToolCallId ?? '') !== (incoming.parentToolCallId ?? '')
              ) {
                continue
              }

              if (
                current.parentOccurrenceId &&
                incoming.parentOccurrenceId &&
                current.parentOccurrenceId !== incoming.parentOccurrenceId
              ) {
                continue
              }

              const sameOcc = Boolean(
                current.occurrenceId &&
                incoming.occurrenceId &&
                current.occurrenceId === incoming.occurrenceId
              )

              if (current.occurrenceId && incoming.occurrenceId && !sameOcc) {
                continue
              }

              if (
                current.messageId &&
                incoming.messageId &&
                current.messageId !== incoming.messageId
              ) {
                continue
              }

              if (!sameOcc && !asksCompatible(current, incoming)) {
                continue
              }

              used.add(key)
              found = { callIdx, msgIdx }

              break
            }
          }

          if (found) {
            const msg = nextMessages[found.msgIdx]!
            const current = msg.toolCalls[found.callIdx]!

            msg.toolCalls[found.callIdx] =
              current.status !== 'running' && incoming.status === 'running'
                ? {
                    ...current,
                    args: current.args ?? incoming.args,
                    messageId: current.messageId ?? incoming.messageId,
                    occurrenceId: current.occurrenceId ?? incoming.occurrenceId,
                    parentOccurrenceId: current.parentOccurrenceId ?? incoming.parentOccurrenceId,
                    result: current.result ?? incoming.result,
                    summary: current.summary ?? incoming.summary
                  }
                : current.status === 'running' && incoming.status !== 'running'
                  ? {
                      ...current,
                      args: incoming.args ?? current.args,
                      messageId: current.messageId ?? incoming.messageId,
                      occurrenceId: current.occurrenceId ?? incoming.occurrenceId,
                      parentOccurrenceId: current.parentOccurrenceId ?? incoming.parentOccurrenceId,
                      result: incoming.result ?? current.result,
                      status: incoming.status,
                      summary: incoming.summary ?? current.summary
                    }
                  : {
                      ...current,
                      args: current.args ?? incoming.args,
                      messageId: current.messageId ?? incoming.messageId,
                      occurrenceId: current.occurrenceId ?? incoming.occurrenceId,
                      parentOccurrenceId: current.parentOccurrenceId ?? incoming.parentOccurrenceId,
                      result: current.result ?? incoming.result,
                      summary: current.summary ?? incoming.summary
                    }
          }

          matchedPos.push(found ?? null)
        }

        // Insert missing asks in snapshot order: before their next matched neighbor when
        // one follows, or immediately after the last matched snapshot call so missed asks
        // land ahead of newer live calls that arrived after the snapshot was sampled.
        let lastMatchedPos: { callIdx: number; msgIdx: number } | null = null

        for (const pos of matchedPos) {
          if (pos) {
            lastMatchedPos = pos
          }
        }

        const leading: ToolCall[] = []
        let nextMatch: { callIdx: number; msgIdx: number } | null = null

        for (let idx = calls.length - 1; idx >= 0; idx--) {
          const pos = matchedPos[idx]!

          if (pos) {
            nextMatch = pos
          } else if (nextMatch) {
            nextMessages[nextMatch.msgIdx]!.toolCalls.splice(nextMatch.callIdx, 0, calls[idx]!)
          } else if (lastMatchedPos) {
            nextMessages[lastMatchedPos.msgIdx]!.toolCalls.splice(
              lastMatchedPos.callIdx + 1,
              0,
              calls[idx]!
            )
          } else {
            leading.unshift(calls[idx]!)
          }
        }

        if (leading.length) {
          const existingPre = nextMessages.find(message => message.id.startsWith('hydrated-turn:'))

          if (existingPre) {
            existingPre.toolCalls = [...leading, ...existingPre.toolCalls]
          } else {
            nextMessages.unshift(hydratedMessage(`hydrated-turn:${sessionId}:pre`, leading))
          }
        }

        return {
          bySession: {
            ...state.bySession,
            [sessionId]: {
              ...existing,
              ...(nextActiveTurnId ? { activeTurnId: nextActiveTurnId } : {}),
              ...(roomTurnId ? { roomTurnId } : {}),
              sectionId,
              clarifies: existing.clarifies.filter(clarifyWaiting),
              messages: nextMessages
            }
          }
        }
      })
    },

    drop(sessionId) {
      set(state => {
        const next = { ...state.bySession }
        delete next[sessionId]

        return { bySession: next }
      })
    },

    dropAll() {
      set({ bySession: {}, warnings: {} })
    },

    prepend(sessionId, older) {
      set(state => {
        const transcript = state.bySession[sessionId]

        if (!transcript) {
          return state
        }

        const shown = new Set(transcript.messages.map(message => message.id))
        const added = older.filter(message => !shown.has(message.id))

        return added.length
          ? {
              bySession: {
                ...state.bySession,
                [sessionId]: { ...transcript, messages: [...added, ...transcript.messages] }
              }
            }
          : state
      })
    },

    appendUserMessage(sessionId, text, attachments = []) {
      const message: Message = {
        attachments,
        createdAt: Date.now(),
        id: nextMessageId('u'),
        inputId: newInputId(),
        role: 'user',
        streaming: false,
        text,
        toolCalls: []
      }

      update(sessionId, transcript => ({
        ...transcript,
        error: null,
        messages: [...transcript.messages, message]
      }))

      return message
    },

    messageStart(sessionId) {
      update(sessionId, transcript => {
        const message = identifyMessage(
          newAssistantMessage(transcript.checking),
          transcript.identity
        )

        return {
          ...transcript,
          completedText: undefined,
          error: null,
          messages: [
            ...transcript.messages.map(previous =>
              previous.id === transcript.streamingMessageId
                ? settle({ ...previous, streaming: false })
                : previous
            ),
            message
          ],
          streamingMessageId: message.id,
          turnActive: true,
          activeTurnId: transcript.identity?.turnId,
          turnPrefix: undefined
        }
      })
    },

    messageDelta(sessionId, text) {
      if (!text) {
        return
      }

      update(sessionId, transcript => {
        if (
          transcript.identity?.messageId &&
          transcript.durableFragments?.includes(transcript.identity.messageId)
        ) {
          return transcript
        }

        return withCurrentAssistant(transcript, message => {
          const next = textIdentity(message, transcript.identity?.messageId)

          return { ...next, activity: undefined, streaming: true, text: next.text + text }
        })
      })
    },

    messageInterim(sessionId, text, alreadyStreamed = false) {
      // Commentary the bot finished alongside tool calls: a message of its
      // own. When Hexbot already streamed it as deltas, it is closed as is.
      if (!alreadyStreamed && !text) {
        return
      }

      update(sessionId, transcript => {
        if (
          transcript.identity?.messageId &&
          transcript.durableFragments?.includes(transcript.identity.messageId)
        ) {
          return transcript
        }

        return withCurrentAssistant(transcript, message => {
          const next = textIdentity(message, transcript.identity?.messageId)

          return closePart({
            ...next,
            streaming: true,
            text: alreadyStreamed ? next.text : next.text + text
          })
        })
      })
    },

    reasoningDelta(sessionId, text) {
      if (!text) {
        return
      }

      update(sessionId, transcript =>
        withCurrentAssistant(transcript, message => ({
          ...message,
          streaming: true,
          thinking: (message.thinking ?? '') + text,
          thinkingId: transcript.identity?.messageId ?? message.thinkingId,
          thinkingByFragment: transcript.identity?.messageId
            ? {
                ...message.thinkingByFragment,
                [transcript.identity.messageId]:
                  (message.thinkingByFragment?.[transcript.identity.messageId] ?? '') + text
              }
            : message.thinkingByFragment,
          workUntil: Date.now()
        }))
      )
    },

    thinkingDelta(sessionId, text) {
      // Hexbot's status line, not reasoning: it fires before and between API
      // calls, so it only annotates a message that is already streaming.
      const activity = SPINNER_LINE.test(text.trim()) ? '' : text.trim()

      update(sessionId, transcript => {
        const id = transcript.streamingMessageId

        return id
          ? replaceMessage(transcript, id, message => ({
              ...message,
              activity: activity || undefined
            }))
          : transcript
      })
    },

    toolStart(sessionId, payload) {
      update(sessionId, transcript => {
        if (
          transcript.identity?.messageId &&
          transcript.messages.flatMap(message =>
            (message.fragmentIds ?? []).filter(id => id === transcript.identity?.messageId)
          ).length > 1
        ) {
          return transcript
        }

        const explicitParentOccurrenceId =
          typeof payload.parent_occurrence_id === 'string' && payload.parent_occurrence_id
            ? payload.parent_occurrence_id
            : undefined

        const allParents = payload.parent_tool_call_id
          ? transcript.messages.flatMap(message =>
              message.toolCalls
                .filter(
                  tool =>
                    !tool.parentToolCallId &&
                    tool.toolId === payload.parent_tool_call_id &&
                    (!explicitParentOccurrenceId ||
                      tool.occurrenceId === explicitParentOccurrenceId) &&
                    (!transcript.identity?.messageId ||
                      tool.messageId === transcript.identity.messageId) &&
                    (!transcript.identity?.turnId ||
                      !message.turnId ||
                      message.turnId === transcript.identity.turnId)
                )
                .map(tool => ({ message, tool }))
            )
          : []

        const exactParents = explicitParentOccurrenceId
          ? allParents.filter(({ tool }) => tool.occurrenceId === explicitParentOccurrenceId)
          : []

        const runningParents = allParents.filter(({ tool }) => tool.status === 'running')

        const parents = exactParents.length
          ? exactParents
          : explicitParentOccurrenceId
            ? []
            : runningParents.length
              ? runningParents
              : allParents

        const parent = parents.length === 1 ? parents[0] : undefined

        const occurrenceId =
          typeof payload.occurrence_id === 'string' && payload.occurrence_id
            ? payload.occurrence_id
            : undefined

        const parentOccurrenceId = explicitParentOccurrenceId ?? parent?.tool.occurrenceId

        const call: ToolCall = {
          messageId: transcript.identity?.messageId ?? parent?.tool.messageId,
          ...(occurrenceId && { occurrenceId }),
          args: payload.args ?? payload.args_text ?? null,
          ...(typeof payload.computer_name === 'string' && { computerName: payload.computer_name }),
          durationS: null,
          liveStarted: true,
          name: String(payload.name ?? 'tool'),
          result: null,
          startedAt: Date.now(),
          status: 'running',
          ...(payload.parent_tool_call_id && { parentToolCallId: payload.parent_tool_call_id }),
          ...(parentOccurrenceId && { parentOccurrenceId }),
          summary: payload.context,
          toolId: String(payload.tool_id ?? nextMessageId('t'))
        }

        // If a replayed `tool.start` carries an explicit occurrence, fragment, or parent ID that is
        // already settled on this transcript (for example hydrated from a room snapshot or nested
        // codemode ask), keep the settled call instead of appending a duplicate running entry,
        // consuming each untagged hydrated call at most once so a second parallel start upgrades any sibling.
        if (
          call.name === ASKING_TOOL &&
          (call.occurrenceId || call.messageId || call.parentToolCallId) &&
          payload.tool_id !== undefined
        ) {
          const exactOccSettled = call.occurrenceId
            ? transcript.messages.flatMap(message =>
                message.toolCalls
                  .filter(
                    tool =>
                      tool.status !== 'running' &&
                      tool.name === ASKING_TOOL &&
                      tool.toolId === call.toolId &&
                      (tool.parentToolCallId ?? '') === (call.parentToolCallId ?? '') &&
                      (!call.parentOccurrenceId ||
                        !tool.parentOccurrenceId ||
                        tool.parentOccurrenceId === call.parentOccurrenceId) &&
                      tool.occurrenceId === call.occurrenceId &&
                      (!transcript.identity?.turnId ||
                        !message.turnId ||
                        message.turnId === transcript.identity.turnId)
                  )
                  .map(tool => ({ message, tool }))
              )
            : []

          const settledMatch = exactOccSettled.length
            ? exactOccSettled
            : transcript.messages.flatMap(message =>
                message.toolCalls
                  .filter(
                    tool =>
                      tool.status !== 'running' &&
                      !tool.liveStarted &&
                      tool.name === ASKING_TOOL &&
                      tool.toolId === call.toolId &&
                      (tool.parentToolCallId ?? '') === (call.parentToolCallId ?? '') &&
                      (explicitParentOccurrenceId
                        ? tool.parentOccurrenceId === explicitParentOccurrenceId
                        : !call.parentOccurrenceId ||
                          !tool.parentOccurrenceId ||
                          tool.parentOccurrenceId === call.parentOccurrenceId) &&
                      (!call.occurrenceId ||
                        !tool.occurrenceId ||
                        tool.occurrenceId === call.occurrenceId) &&
                      (call.parentToolCallId
                        ? !call.messageId || !tool.messageId || tool.messageId === call.messageId
                        : Boolean(call.messageId) && tool.messageId === call.messageId) &&
                      asksCompatible(tool, call) &&
                      (!transcript.identity?.turnId ||
                        !message.turnId ||
                        message.turnId === transcript.identity.turnId)
                  )
                  .map(tool => ({ message, tool }))
              )

          const canReuseSettled =
            settledMatch.length === 1 ||
            (settledMatch.length > 1 &&
              settledMatch.every(
                item =>
                  item.tool.messageId === settledMatch[0]!.tool.messageId &&
                  (item.tool.parentToolCallId ?? '') ===
                    (settledMatch[0]!.tool.parentToolCallId ?? '') &&
                  askSameSignature(item.tool, settledMatch[0]!.tool)
              ))

          if (canReuseSettled) {
            const match = settledMatch[0]!

            return replaceMessage(transcript, match.message.id, message => ({
              ...message,
              toolCalls: message.toolCalls.map(tool =>
                tool === match.tool
                  ? {
                      ...tool,
                      args: tool.args ?? call.args,
                      liveStarted: true,
                      occurrenceId: tool.occurrenceId ?? call.occurrenceId,
                      parentOccurrenceId: tool.parentOccurrenceId ?? call.parentOccurrenceId,
                      summary: tool.summary ?? call.summary
                    }
                  : tool
              )
            }))
          }
        }

        // If a busy snapshot already hydrated this running `message_bot` declaration
        // (`startedAt === 0`), upgrade it in place so a replayed `tool.start` never
        // creates an ambiguous duplicate before `tool.complete`, without overwriting
        // a different ask target or wait mode reusing the same call ID.
        if (call.name === ASKING_TOOL && payload.tool_id !== undefined) {
          const exactOccRunning = call.occurrenceId
            ? transcript.messages.flatMap(message =>
                message.toolCalls
                  .filter(
                    tool =>
                      tool.status === 'running' &&
                      tool.name === ASKING_TOOL &&
                      tool.toolId === call.toolId &&
                      (tool.parentToolCallId ?? '') === (call.parentToolCallId ?? '') &&
                      (!call.parentOccurrenceId ||
                        !tool.parentOccurrenceId ||
                        tool.parentOccurrenceId === call.parentOccurrenceId) &&
                      tool.occurrenceId === call.occurrenceId &&
                      (!transcript.identity?.turnId ||
                        !message.turnId ||
                        message.turnId === transcript.identity.turnId)
                  )
                  .map(tool => ({ message, tool }))
              )
            : []

          const hydratedMatches = exactOccRunning.length
            ? exactOccRunning
            : transcript.messages.flatMap(message =>
                message.toolCalls
                  .filter(
                    tool =>
                      tool.startedAt === 0 &&
                      !tool.liveStarted &&
                      tool.status === 'running' &&
                      tool.name === ASKING_TOOL &&
                      tool.toolId === call.toolId &&
                      (tool.parentToolCallId ?? '') === (call.parentToolCallId ?? '') &&
                      (explicitParentOccurrenceId
                        ? tool.parentOccurrenceId === explicitParentOccurrenceId
                        : !call.parentOccurrenceId ||
                          !tool.parentOccurrenceId ||
                          tool.parentOccurrenceId === call.parentOccurrenceId) &&
                      (!call.occurrenceId ||
                        !tool.occurrenceId ||
                        tool.occurrenceId === call.occurrenceId) &&
                      (!call.messageId || !tool.messageId || tool.messageId === call.messageId) &&
                      (!transcript.identity?.turnId ||
                        !message.turnId ||
                        message.turnId === transcript.identity.turnId) &&
                      asksCompatible(tool, call)
                  )
                  .map(tool => ({ message, tool }))
              )

          const interchangeableHydrated =
            hydratedMatches.length === 1 ||
            (hydratedMatches.length > 1 &&
              hydratedMatches.every(
                item =>
                  item.tool.messageId === hydratedMatches[0]!.tool.messageId &&
                  item.tool.parentOccurrenceId === hydratedMatches[0]!.tool.parentOccurrenceId &&
                  askSameSignature(item.tool, hydratedMatches[0]!.tool)
              ))

          if (interchangeableHydrated) {
            const match = hydratedMatches[0]!

            return replaceMessage(transcript, match.message.id, message => ({
              ...message,
              toolCalls: message.toolCalls.map(tool =>
                tool === match.tool
                  ? {
                      ...tool,
                      args: call.args ?? tool.args,
                      liveStarted: true,
                      messageId: tool.messageId ?? call.messageId,
                      occurrenceId: tool.occurrenceId ?? call.occurrenceId,
                      parentOccurrenceId: tool.parentOccurrenceId ?? call.parentOccurrenceId,
                      startedAt: call.startedAt,
                      summary: call.summary ?? tool.summary
                    }
                  : tool
              ),
              workUntil: Date.now()
            }))
          }
        }

        const append = (message: TranscriptMessage) => ({
          ...closePart(message),
          toolCalls: [...message.toolCalls, call]
        })

        return parent
          ? replaceMessage(transcript, parent.message.id, append)
          : withCurrentAssistant(transcript, append)
      })
    },

    toolComplete(sessionId, payload) {
      const toolId = payload.tool_id === undefined ? null : String(payload.tool_id)
      const result = payload.result ?? payload.result_text ?? null

      const failed = Boolean(
        payload.is_error || (typeof result === 'object' && result !== null && 'error' in result)
      )

      // The card it showed says so when the work the user agreed to failed,
      // as the card rebuilt from history will.
      if (toolId && agreedThenFailed({ result, status: failed ? 'error' : 'ok' })) {
        update(sessionId, transcript => {
          // The card from this very call: a tool id can repeat in a later turn.
          const source = transcript.identity?.messageId
          const turn = transcript.identity?.turnId

          return {
            ...transcript,
            approvals: transcript.approvals.map(card =>
              card.toolId === toolId &&
              card.decision &&
              card.decision !== 'deny' &&
              (card.messageId && source
                ? card.messageId === source
                : Boolean(turn) && card.turnId === turn)
                ? { ...card, failed: true }
                : card
            )
          }
        })
      }

      update(sessionId, transcript => {
        const source = transcript.identity?.messageId
        const turn = transcript.identity?.turnId

        const otherTurn =
          turn &&
          transcript.turnActive &&
          transcript.activeTurnId &&
          turn !== transcript.activeTurnId

        if (
          source &&
          transcript.messages.flatMap(message =>
            (message.fragmentIds ?? []).filter(id => id === source)
          ).length > 1
        ) {
          return transcript
        }

        const incomingName =
          typeof payload.name === 'string' && payload.name ? payload.name : undefined

        const occurrenceId =
          typeof payload.occurrence_id === 'string' && payload.occurrence_id
            ? payload.occurrence_id
            : undefined

        const incomingAsk =
          !incomingName || incomingName === ASKING_TOOL
            ? {
                args: payload.args ?? null,
                name: ASKING_TOOL,
                ...(occurrenceId && { occurrenceId }),
                result,
                status: failed ? ('error' as const) : ('ok' as const),
                summary: payload.summary ?? (payload.context || undefined)
              }
            : null

        const explicitParentOccurrenceId =
          typeof payload.parent_occurrence_id === 'string' && payload.parent_occurrence_id
            ? payload.parent_occurrence_id
            : undefined

        const activeParents = payload.parent_tool_call_id
          ? transcript.messages.flatMap(message =>
              message.toolCalls
                .filter(
                  call =>
                    !call.parentToolCallId &&
                    call.toolId === payload.parent_tool_call_id &&
                    call.status === 'running' &&
                    (!explicitParentOccurrenceId ||
                      call.occurrenceId === explicitParentOccurrenceId) &&
                    (!source || call.messageId === source) &&
                    (!turn || !message.turnId || message.turnId === turn)
                )
                .map(call => ({ message, call }))
            )
          : []

        const activeParentOccurrenceId =
          explicitParentOccurrenceId ??
          (activeParents.length === 1 ? activeParents[0]!.call.occurrenceId : undefined)

        const candidates = transcript.messages.flatMap(message =>
          message.toolCalls
            .filter(call => {
              if (call.toolId !== toolId) {
                return false
              }

              if (incomingName && call.name !== incomingName) {
                return false
              }

              if (occurrenceId && call.occurrenceId && call.occurrenceId !== occurrenceId) {
                return false
              }

              if (
                payload.parent_tool_call_id
                  ? call.parentToolCallId !== payload.parent_tool_call_id ||
                    (activeParentOccurrenceId &&
                      call.parentOccurrenceId &&
                      call.parentOccurrenceId !== activeParentOccurrenceId) ||
                    (explicitParentOccurrenceId &&
                      call.status !== 'running' &&
                      call.parentOccurrenceId !== explicitParentOccurrenceId)
                  : Boolean(call.parentToolCallId) &&
                    (Boolean(occurrenceId) ||
                      call.name === ASKING_TOOL ||
                      incomingName === ASKING_TOOL)
              ) {
                return false
              }

              if (
                turn &&
                message.turnId !== turn &&
                !(!message.turnId && (!otherTurn || (source && call.messageId === source)))
              ) {
                return false
              }

              // A completion without matching occurrence_id (including parallel calls that
              // share call_0 and message_id in one fragment) must never bind to a
              // message_bot call with a different target, wait/send mode, outcome, or thread.
              if (
                !(occurrenceId && call.occurrenceId) &&
                call.name === ASKING_TOOL &&
                incomingAsk
              ) {
                if (!asksCompatible(call, incomingAsk)) {
                  return false
                }
              }

              return true
            })
            .map(call => ({ message, call }))
        )

        const exactParentOcc = activeParentOccurrenceId
          ? candidates.filter(({ call }) => call.parentOccurrenceId === activeParentOccurrenceId)
          : []

        const scopedCandidates = exactParentOcc.length ? exactParentOcc : candidates

        const exactOcc = occurrenceId
          ? scopedCandidates.filter(({ call }) => call.occurrenceId === occurrenceId)
          : []

        const exact = exactOcc.length
          ? exactOcc
          : source
            ? scopedCandidates.filter(({ call }) => call.messageId === source)
            : []

        const baseMatches = exact.length
          ? exact
          : scopedCandidates.filter(({ call }) => !source || !call.messageId)

        const incomingSummary = payload.summary ?? (payload.context || undefined)

        const contextMatches =
          !incomingAsk && !occurrenceId && baseMatches.length > 1 && incomingSummary
            ? baseMatches.filter(({ call }) => call.summary === incomingSummary)
            : []

        const matches = contextMatches.length ? contextMatches : baseMatches

        const settledUncompleted = matches.filter(
          ({ call }) =>
            call.status !== 'running' &&
            !call.liveCompleted &&
            (!explicitParentOccurrenceId || call.parentOccurrenceId === explicitParentOccurrenceId)
        )

        const runningMatches = matches.filter(({ call }) => call.status === 'running')

        const canPickSettledReplay =
          settledUncompleted.length >= 1 &&
          (settledUncompleted.length === 1 ||
            (Boolean(incomingAsk) &&
              !occurrenceId &&
              settledUncompleted.every(
                item =>
                  item.call.messageId === settledUncompleted[0]!.call.messageId &&
                  askSameSignature(item.call, settledUncompleted[0]!.call)
              )))

        const canPickRunning =
          settledUncompleted.length === 0 &&
          runningMatches.length >= 1 &&
          (runningMatches.length === 1 ||
            (Boolean(incomingAsk) &&
              !occurrenceId &&
              runningMatches.every(
                item =>
                  item.call.messageId === runningMatches[0]!.call.messageId &&
                  askSameSignature(item.call, runningMatches[0]!.call)
              )))

        const target =
          exactOcc.length === 1
            ? exactOcc[0]
            : canPickSettledReplay
              ? settledUncompleted[0]
              : canPickRunning
                ? runningMatches[0]
                : matches.length === 1
                  ? matches[0]
                  : undefined

        const absorbedWhileRunning =
          exactOcc.length !== 1 &&
          canPickSettledReplay &&
          failed &&
          runningMatches.length > 0 &&
          !occurrenceId &&
          Boolean(incomingAsk)

        if (target) {
          return replaceMessage(transcript, target.message.id, message => ({
            ...message,
            toolCalls: message.toolCalls.map(call =>
              call === target.call
                ? {
                    ...call,
                    ...(absorbedWhileRunning
                      ? { absorbedError: result }
                      : { absorbedError: undefined }),
                    ambiguousOutcomes: undefined,
                    liveCompleted: true,
                    messageId: call.messageId ?? source,
                    occurrenceId: call.occurrenceId ?? occurrenceId,
                    ...(call.parentOccurrenceId || activeParentOccurrenceId
                      ? { parentOccurrenceId: call.parentOccurrenceId ?? activeParentOccurrenceId }
                      : {}),
                    args: payload.args ?? call.args,
                    durationS: payload.duration_s ?? call.durationS,
                    result,
                    status: failed ? 'error' : 'ok',
                    summary: payload.summary ?? (payload.context || undefined) ?? call.summary
                  }
                : call
            ),
            workUntil: Date.now()
          }))
        }

        // An ambiguous completion cannot pick one call or create a duplicate, so record
        // the outcome counts on the colliding running siblings: if all succeeded they settle
        // to `ok`, if all failed they settle to `error`, and if mixed they stay `unresolved`
        // (neither falsely `ok` nor assigning the failure to every sibling) until history reconciles.
        if (matches.length || otherTurn) {
          if (!otherTurn && runningMatches.length > 1) {
            const collidingCalls = new Set(runningMatches.map(item => item.call))
            const failurePayload = failed ? (result ?? 'Tool failed') : undefined

            return {
              ...transcript,
              messages: transcript.messages.map(message =>
                message.toolCalls.some(call => collidingCalls.has(call))
                  ? {
                      ...message,
                      toolCalls: message.toolCalls.map(call => {
                        if (!collidingCalls.has(call)) {
                          return call
                        }

                        const prev = call.ambiguousOutcomes ?? { failed: 0, ok: 0 }

                        return {
                          ...call,
                          ambiguousOutcomes: {
                            error: prev.error ?? failurePayload,
                            failed: prev.failed + (failed ? 1 : 0),
                            ok: prev.ok + (failed ? 0 : 1)
                          }
                        }
                      })
                    }
                  : message
              )
            }
          }

          return transcript
        }

        const allParents = payload.parent_tool_call_id
          ? transcript.messages.flatMap(message =>
              message.toolCalls
                .filter(
                  call =>
                    !call.parentToolCallId &&
                    call.toolId === payload.parent_tool_call_id &&
                    (!explicitParentOccurrenceId ||
                      call.occurrenceId === explicitParentOccurrenceId) &&
                    (!source || call.messageId === source) &&
                    (!turn || !message.turnId || message.turnId === turn)
                )
                .map(call => ({ message, call }))
            )
          : []

        const exactParents = explicitParentOccurrenceId
          ? allParents.filter(({ call }) => call.occurrenceId === explicitParentOccurrenceId)
          : []

        const parents = exactParents.length
          ? exactParents
          : explicitParentOccurrenceId
            ? []
            : activeParents.length
              ? activeParents
              : allParents

        const parent = parents.length === 1 ? parents[0] : undefined

        const appendParentOccurrenceId = activeParentOccurrenceId ?? parent?.call.occurrenceId

        // A completion without a matching start (reconnect mid-tool) remains
        // a separate occurrence, keeping its explicit parent when supplied.
        const append = (message: Message): Message => ({
          ...message,
          toolCalls: [
            ...message.toolCalls,
            {
              messageId: source ?? parent?.call.messageId,
              ...(occurrenceId && { occurrenceId }),
              ...(payload.parent_tool_call_id && { parentToolCallId: payload.parent_tool_call_id }),
              ...(appendParentOccurrenceId && { parentOccurrenceId: appendParentOccurrenceId }),
              args: payload.args ?? null,
              durationS: payload.duration_s ?? null,
              liveCompleted: true,
              name: String(payload.name ?? 'tool'),
              result,
              startedAt: Date.now(),
              status: failed ? 'error' : 'ok',
              summary: payload.summary ?? (payload.context || undefined),
              toolId: toolId ?? nextMessageId('t')
            }
          ],
          workUntil: Date.now()
        })

        return parent
          ? replaceMessage(transcript, parent.message.id, append)
          : withCurrentAssistant(transcript, append)
      })
    },

    messageComplete(sessionId, payload = {}) {
      let sectionId: string | undefined

      update(sessionId, transcript => {
        sectionId = transcript.sectionId
        const prefix = transcript.turnPrefix ?? ''

        const finalText =
          payload.text && prefix && payload.text.startsWith(prefix)
            ? payload.text.slice(prefix.length).trimStart()
            : payload.text

        const currentStreaming = transcript.streamingMessageId
          ? transcript.messages.find(item => item.id === transcript.streamingMessageId)
          : undefined

        const completedText =
          typeof payload.text === 'string' ? payload.text : (currentStreaming?.text ?? '')

        const failed = Boolean(
          payload.error ||
          payload.partial === true ||
          payload.status === 'error' ||
          payload.status === 'interrupted'
        )

        const finishStatus: ToolCallStatus = failed ? 'error' : 'ok'

        if (!transcript.streamingMessageId && prefix && !finalText && !payload.error) {
          // The turn ended right after the card: the closed bubble already holds it all.
          return {
            ...transcript,
            completedText,
            messages: stopSteps(transcript.messages, finishStatus),
            turnActive: false,
            turnPrefix: undefined,
            usage: payload.usage ?? transcript.usage
          }
        }

        const finalize = (message: Message): Message => ({
          ...settle(
            finalText ? textIdentity(message, transcript.identity?.messageId) : message,
            finalText
          ),
          activity: undefined,
          checking: undefined,
          error: payload.error ?? message.error,
          sentAt: Date.now(),
          status: payload.status,
          streaming: false,
          usage: payload.usage ?? message.usage ?? null,
          workUntil: message.toolCalls.some(call => call.status === 'running')
            ? Date.now()
            : message.workUntil
        })

        // The daemon's incident can land just before message.complete for the
        // same failure. Its card and the failed reply are one failure: the
        // reply keeps it, with the incident's detail, and the card goes.
        const at = transcript.streamingMessageId
          ? transcript.messages.findIndex(item => item.id === transcript.streamingMessageId)
          : -1

        const incident = payload.error && at > 0 ? transcript.messages[at - 1] : undefined

        const merged =
          incident?.role === 'system' &&
          incident.errorDetail?.incidentId &&
          !incident.request &&
          !incident.retryRow &&
          Date.now() - toMillis(incident.createdAt) < INCIDENT_MERGE_MS
            ? incident
            : undefined

        let next = withCurrentAssistant(
          merged
            ? { ...transcript, messages: transcript.messages.filter(item => item !== merged) }
            : transcript,
          finalize
        )

        if (merged && next.streamingMessageId) {
          next = replaceMessage(next, next.streamingMessageId, message => ({
            ...message,
            errorDetail: merged.errorDetail
          }))
        }

        if (payload.error && next.streamingMessageId) {
          next = withTerminalCard(next, next.streamingMessageId, transcript.identity?.turnId)
        }

        // The turn is over, so no review is left; the daemon's clear may be lost.
        return {
          ...next,
          checking: undefined,
          completedText,
          messages: stopSteps(next.messages, finishStatus),
          turnPrefix: undefined,
          error: payload.error ?? null,
          status: null,
          streamingMessageId: null,
          turnActive: false,
          usage: payload.usage ?? next.usage
        }
      })

      if (sectionId) {
        effects.touchSection(sectionId)
      }
    },

    approvalRequest(sessionId, payload, options = {}) {
      const requestId = String(payload.request_id ?? nextMessageId('ap'))

      const approval: ApprovalRequest = {
        messageId: payload.message_id,
        turnId: payload.turn_id,
        choices: payload.choices ?? ['once', 'deny'],
        command: payload.command,
        ...((payload.form?.kind === 'sign_in' ||
          payload.form?.kind === 'vault_secret' ||
          payload.form?.kind === 'plugin' ||
          payload.form?.kind === 'email_draft') && {
          form: payload.form
        }),
        reason: payload.reason,
        receivedAt: Date.now(),
        requestId,
        ...(payload.rule && { rule: payload.rule }),
        sessionId,
        ...(payload.title && { title: payload.title }),
        ...(payload.tool_id && { toolId: payload.tool_id }),
        toolName: payload.tool
      }

      let added = false

      update(sessionId, transcript => {
        if (
          transcript.approvals.some(item => item.requestId === requestId) ||
          transcript.settled?.includes(requestId)
        ) {
          return transcript
        }

        added = true

        return { ...closeForCard(transcript), approvals: [...transcript.approvals, approval] }
      })

      const transcript = get().bySession[sessionId]

      if (added) {
        resumeWaiting(sessionId)
      }

      effects.ackApproval(sessionId, requestId)

      if (!added || options.notify === false) {
        return
      }

      effects.notify({
        kind: 'ask',
        body:
          payload.title ?? payload.command ?? payload.reason ?? 'A bot is asking for permission.',
        sectionId: payload.room_id ? `room:${payload.room_id}` : transcript?.sectionId,
        title:
          payload.form?.kind === 'sign_in'
            ? 'Sign-in needed'
            : payload.form?.kind === 'vault_secret'
              ? payload.form.type === 'ssh_key'
                ? 'SSH key needed'
                : 'API key needed'
              : payload.form?.kind === 'email_draft'
                ? 'Email draft ready'
                : 'Approval needed'
      })
    },

    clarifyRequest(sessionId, payload, options = {}) {
      const requestId = String(payload.request_id ?? nextMessageId('cl'))

      const questions = clarifyQuestions(payload)

      let added = false

      update(sessionId, transcript => {
        if (
          transcript.clarifies.some(item => item.requestId === requestId) ||
          transcript.settled?.includes(requestId)
        ) {
          return transcript
        }

        added = true

        const clarify: ClarifyRequest = {
          messageId: payload.message_id,
          turnId: payload.turn_id,
          answers: payload.answers ?? {},
          questions,
          receivedAt: Date.now(),
          requestId,
          sessionId
        }

        return { ...closeForCard(transcript), clarifies: [...transcript.clarifies, clarify] }
      })

      if (added) {
        resumeWaiting(sessionId)
      }

      if (!added || options.notify === false) {
        return
      }

      effects.notify({
        kind: 'ask',
        body: questions[0]?.question ?? 'A bot has a question for you.',
        sectionId: payload.room_id
          ? `room:${payload.room_id}`
          : get().bySession[sessionId]?.sectionId,
        title: 'Needs you'
      })
    },

    answerClarify(sessionId, requestId, questionId, answer) {
      updateAnswer(sessionId, transcript => ({
        ...transcript,
        clarifies: transcript.clarifies.map(item =>
          item.requestId === requestId
            ? { ...item, answers: { ...item.answers, [questionId]: answer } }
            : item
        )
      }))
    },

    clarifyExpire(sessionId, requestId) {
      updateAnswer(sessionId, transcript => ({
        ...settledCard(transcript, requestId),
        clarifies: transcript.clarifies.map(item =>
          item.requestId === requestId ? { ...item, expired: true } : item
        )
      }))
    },

    clarifyResolved(sessionId, requestId, answers) {
      updateAnswer(sessionId, transcript => ({
        ...settledCard(transcript, requestId),
        clarifies: transcript.clarifies.map(item =>
          item.requestId === requestId
            ? { ...item, answers: { ...item.answers, ...answers } }
            : item
        )
      }))
    },

    approvalExpire(sessionId, requestId) {
      updateAnswer(sessionId, transcript => ({
        ...settledCard(transcript, requestId),
        approvals: transcript.approvals.filter(
          approval => approval.requestId !== requestId || approval.decision
        )
      }))
    },

    resolveApproval(sessionId, requestId, choice, outcome) {
      updateAnswer(sessionId, transcript => ({
        ...settledCard(transcript, requestId),
        approvals: transcript.approvals.map(approval =>
          approval.requestId === requestId
            ? { ...approval, decision: choice, ...(outcome && { outcome }) }
            : approval
        )
      }))
    },

    statusUpdate(sessionId, status) {
      update(sessionId, transcript => {
        if (status.kind !== 'checking') {
          return { ...transcript, status }
        }

        // Only the daemon's own clear, an empty `checking` line, ends the
        // label; it goes once the last overlapping review ends. Until then
        // the bubble streaming now shows it, and so does every later one.
        const checking = status.text || undefined
        const id = transcript.streamingMessageId

        const next: Transcript = checking
          ? {
              ...(id
                ? replaceMessage(transcript, id, message => ({ ...message, checking }))
                : transcript),
              checking
            }
          : {
              ...transcript,
              checking: undefined,
              messages: transcript.messages.map(message =>
                message.checking ? { ...message, checking: undefined } : message
              )
            }

        return checking || transcript.status?.kind === 'checking' ? { ...next, status } : next
      })
    },

    sessionInfo(sessionId, info) {
      update(sessionId, transcript => ({ ...transcript, info }))
    },

    sessionUsage(sessionId, usage) {
      update(sessionId, transcript => ({ ...transcript, usage }))
    },

    sessionContext(sessionId, context) {
      update(sessionId, transcript => {
        // The daemon measures each report in its own task; one that finished
        // late must not overwrite a newer one.
        const held = transcript.context?.seq

        if (held != null && context.seq != null && context.seq < held) {
          return transcript
        }

        return { ...transcript, context }
      })
    },

    inputSubmitting(sessionId, messageId, uploads) {
      const { target, epoch, daemon } = useConnection.getState()
      update(sessionId, transcript => {
        const input = transcript.messages.find(message => message.id === messageId)

        if (!input) {
          return transcript
        }

        const row = input.submission?.row ?? input.id

        // A newer request takes Retry from every earlier card, waiting ones too.
        return {
          ...transcript,
          unproven: undefined,
          messages: transcript.messages.map(message => ({
            ...message,
            ...(message.submission && {
              submission: { ...message.submission, card: undefined }
            }),
            ...(message === input && {
              submission: {
                row,
                target,
                epoch,
                installation: daemon?.install_id,
                status: 'sending' as const,
                uploads,
                since: Date.now()
              }
            })
          }))
        }
      })
    },

    inputSettled(sessionId, row, inputId, status, uploads, error) {
      const input = get().bySession[sessionId]?.messages.find(
        message => (message.submission?.row ?? message.id) === row && message.inputId === inputId
      )

      const source = input?.submission
      const { target, epoch, daemon } = useConnection.getState()

      if (
        !input ||
        !source ||
        source.target !== target ||
        source.epoch !== epoch ||
        source.installation !== daemon?.install_id ||
        daemon?.transcript_identity !== true
      ) {
        return
      }

      // Another try under this key was taken: a lost answer cannot undo it.
      if (status === 'unknown' && source.status === 'accepted') {
        return
      }

      if (!input.createdAt && status === 'rejected') {
        status = 'accepted'
        uploads = []
      }

      update(sessionId, transcript => {
        // A prompt refusal says nothing about the operation currently
        // streaming. Its card belongs only to this request. An unknown outcome
        // draws no card: the bubble offers Retry under the same input key.
        const card = error && status !== 'unknown' ? requestCard(error, row) : undefined

        const messages = transcript.messages.map(message =>
          message.submission?.row === row
            ? {
                ...message,
                submission: {
                  ...message.submission,
                  status,
                  uploads,
                  reason: error,
                  card:
                    card?.id ??
                    message.submission.card ??
                    (status === 'rejected'
                      ? transcript.messages.findLast(card => card.retryRow === row)?.id
                      : undefined)
                }
              }
            : message
        )

        return { ...transcript, messages: card ? [...messages, card] : messages }
      })
    },

    errorEvent(sessionId, message, detail, turnId) {
      update(sessionId, transcript => {
        const existing = detail?.incidentId
          ? transcript.messages.findIndex(
              item => item.errorDetail?.incidentId === detail.incidentId
            )
          : -1

        const messages = stopSteps(transcript.messages, 'error').map(item =>
          item.id === transcript.streamingMessageId ? { ...item, streaming: false } : item
        )

        if (existing >= 0) {
          messages[existing] = { ...messages[existing]!, error: message, errorDetail: detail }
        } else {
          messages.push({
            attachments: [],
            createdAt: Date.now(),
            error: message,
            ...(detail ? { errorDetail: detail } : {}),
            id: nextMessageId('e'),
            role: 'system' as const,
            streaming: false,
            text: '',
            toolCalls: []
          })
        }

        return withTerminalCard(
          {
            ...transcript,
            error: message,
            messages,
            streamingMessageId: null,
            turnActive: false,
            turnPrefix: undefined
          },
          messages[existing >= 0 ? existing : messages.length - 1]!.id,
          turnId
        )
      })
    },

    requestFailed(sessionId, message) {
      update(sessionId, transcript => ({
        ...transcript,
        messages: [...transcript.messages, requestCard(message)]
      }))
    },

    dismiss(sessionId, messageId) {
      update(sessionId, transcript => {
        const messages = transcript.messages.filter(message => message.id !== messageId)

        return {
          ...transcript,
          error: messages.some(message => message.error) ? transcript.error : null,
          messages
        }
      })
    },

    dismissIncidents(incidentIds, resolvedSections = []) {
      if (incidentIds.length === 0 && resolvedSections.length === 0) {
        return
      }

      const resolved = new Set(incidentIds)
      const sections = new Set(resolvedSections)

      set(state => {
        let changed = false
        const next: Record<string, Transcript> = {}

        for (const [sessionId, transcript] of Object.entries(state.bySession)) {
          let sessionChanged = false

          const sectionResolved = Boolean(
            transcript.sectionId && sections.has(transcript.sectionId)
          )

          const messages: TranscriptMessage[] = []

          for (const message of transcript.messages) {
            const incidentId = message.errorDetail?.incidentId
            const matchesIncident = Boolean(incidentId && resolved.has(incidentId))

            const matchesOrphanSectionError =
              sectionResolved && !incidentId && !message.request && Boolean(message.error)

            if (!matchesIncident && !matchesOrphanSectionError) {
              messages.push(message)

              continue
            }

            sessionChanged = true

            const hasContent =
              message.role !== 'system' &&
              (Boolean(message.text) ||
                Boolean(message.parts?.length) ||
                message.attachments.length > 0 ||
                message.toolCalls.length > 0 ||
                Boolean(message.thinking) ||
                Boolean(message.approvals?.length) ||
                Boolean(message.clarifies?.length))

            if (hasContent) {
              const { error: _error, errorDetail: _detail, status, ...rest } = message
              messages.push(
                status === 'error' ? rest : { ...rest, ...(status !== undefined && { status }) }
              )
            }
          }

          if (sessionChanged) {
            changed = true
            next[sessionId] = {
              ...transcript,
              error: messages.some(message => message.error) ? transcript.error : null,
              messages
            }
          } else {
            next[sessionId] = transcript
          }
        }

        return changed ? { bySession: next } : state
      })
    },

    recallFrom(sessionId, messageId) {
      update(sessionId, transcript => {
        const index = transcript.messages.findIndex(message => message.id === messageId)

        return index < 0
          ? transcript
          : { ...transcript, error: null, messages: transcript.messages.slice(0, index) }
      })
    },

    resendInPlace(sessionId, messageId, inputId) {
      const before = get().bySession[sessionId]

      update(sessionId, transcript => {
        const index = transcript.messages.findIndex(message => message.id === messageId)
        const input = transcript.messages[index]

        // A row history holds has no time of its own; once taken back it is
        // this client's again, and a read keeps it until the new row lands.
        // The failed turn went with it: the next one binds it afresh.
        return input
          ? {
              ...transcript,
              error: null,
              messages: [
                ...transcript.messages.slice(0, index),
                {
                  ...input,
                  createdAt: input.createdAt || Date.now(),
                  inputId,
                  turnId: undefined
                }
              ]
            }
          : transcript
      })

      // Puts back the message and what followed it then; anything newer stays.
      return () =>
        update(sessionId, transcript => {
          const at = transcript.messages.findIndex(
            message => message.id === messageId && message.inputId === inputId
          )

          const was = before?.messages.findIndex(message => message.id === messageId) ?? -1

          return at < 0 || was < 0
            ? transcript
            : {
                ...transcript,
                error: before!.error,
                messages: [
                  ...transcript.messages.slice(0, at),
                  ...before!.messages.slice(was),
                  ...transcript.messages.slice(at + 1)
                ]
              }
        })
    },

    heartbeatMessage(sessionId, message) {
      update(sessionId, transcript => {
        if (transcript.messages.some(item => item.id === message.id)) {
          return transcript
        }

        const row: TranscriptMessage = {
          attachments: [],
          createdAt: message.createdAt,
          id: message.id,
          role: 'assistant',
          streaming: false,
          text: message.text,
          toolCalls: []
        }

        // A turn streaming in this section stays last.
        const streamingAt = transcript.streamingMessageId
          ? transcript.messages.findIndex(item => item.id === transcript.streamingMessageId)
          : -1

        const messages = [...transcript.messages]

        messages.splice(streamingAt >= 0 ? streamingAt : messages.length, 0, row)

        return { ...transcript, messages }
      })
    },

    incidentEvent(sessionId, message, detail) {
      update(sessionId, transcript => {
        const existing = detail.incidentId
          ? transcript.messages.findIndex(
              item => item.errorDetail?.incidentId === detail.incidentId
            )
          : -1

        const messages = [...transcript.messages]

        if (existing >= 0) {
          messages[existing] = { ...messages[existing]!, error: message, errorDetail: detail }

          return { ...transcript, messages }
        }

        // The gateway's own `error` event usually lands first for the same
        // failure; the incident then adds its detail to that card instead of
        // drawing a second one.
        const recent = messages.findLastIndex(
          item =>
            !item.request &&
            Boolean(item.error) &&
            !item.errorDetail?.incidentId &&
            Date.now() - toMillis(item.createdAt) < INCIDENT_MERGE_MS
        )

        if (recent >= 0) {
          messages[recent] = { ...messages[recent]!, error: message, errorDetail: detail }

          return { ...transcript, error: message, messages }
        }

        const card: TranscriptMessage = {
          attachments: [],
          createdAt: Date.now(),
          error: message,
          errorDetail: detail,
          id: nextMessageId('e'),
          role: 'system',
          streaming: false,
          text: '',
          toolCalls: []
        }

        const streamingAt = transcript.streamingMessageId
          ? messages.findIndex(item => item.id === transcript.streamingMessageId)
          : -1

        if (streamingAt >= 0) {
          messages.splice(streamingAt, 0, card)
        } else {
          messages.push(card)
        }

        return { ...transcript, messages }
      })
    }
  }
  })
)

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

export function selectTranscript(sessionId: null | string) {
  return (state: TranscriptsState): Transcript | undefined =>
    sessionId ? state.bySession[sessionId] : undefined
}

export function useTranscript(sessionId: null | string): Transcript | undefined {
  return useTranscripts(selectTranscript(sessionId))
}

export function selectSessionActivity(sessionId: null | string) {
  return (state: TranscriptsState): SessionActivity | undefined =>
    sessionId ? state.sessionActivity[sessionId] : undefined
}

export function useSessionActivity(sessionId: null | string): SessionActivity | undefined {
  return useTranscripts(selectSessionActivity(sessionId))
}

export function transcriptActions(): TranscriptsState {
  return useTranscripts.getState()
}
