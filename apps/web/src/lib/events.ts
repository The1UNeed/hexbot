/**
 * Routes gateway notifications to store actions. The mapping table in
 * DESIGN.md, "Architecture" is the spec:
 *
 *   message.start          begin assistant message (streaming)
 *   message.delta          append text
 *   message.interim        append commentary when `already_streamed` is false
 *   message.complete       finalize, attach usage, `hexbot.sections.touch`
 *   reasoning.delta        append to the message's reasoning trace
 *   thinking.delta         replace the daemon's status line (a wait notice)
 *   tool.start/complete    add or resolve a tool call in the current message
 *   approval.request       push an approval card (session scoped) and notify
 *   approval.resolved      the card was answered, here or on another app: its choice shows
 *   approval.expire        the bot stopped waiting: an unanswered card goes
 *   clarify.request/expire push a question card the bot is waiting on; expire freezes it
 *   clarify.resolved       the question was answered, here or on another app
 *   status.update          header status line; `checking` marks the live message
 *   session.info           section model and provider chips
 *   session.usage          usage badge
 *   error                  inline error row
 *   hexbot.bots.incident   Stopped card in the section's transcript, notification
 *   hexbot.heartbeat.message a bot's heartbeat posted in its chat: notification
 *
 * Session-less `hexbot.*.changed` events refresh the cold stores.
 */

import { type GatewayEvent, messageSound } from '@hermes/shared'

import { refreshApprovalRulesIfLoaded } from '../stores/approval-rules'
import { useBots } from '../stores/bots'
import { useComputer } from '../stores/computer'
import { useComputers } from '../stores/computers'
import { useConnection } from '../stores/connection'
import { useConnectors } from '../stores/connectors'
import { useDiscord } from '../stores/discord'
import { useHeartbeat } from '../stores/heartbeat'
import { useJobs } from '../stores/jobs'
import { useMe } from '../stores/me'
import { refreshPluginsIfLoaded } from '../stores/plugins'
import { useReactions } from '../stores/reactions'
import { useRooms } from '../stores/rooms'
import { isThread, keepHistory, useSections } from '../stores/sections'
import { useSettings } from '../stores/settings'
import type {
  ApprovalRequestPayload,
  ToolCompletePayload,
  ToolStartPayload
} from '../stores/transcripts'
import { holdHeartbeatMessage, transcriptNotify, useTranscripts } from '../stores/transcripts'
import { useUi } from '../stores/ui'
import { useUpdateRun } from '../stores/update-run'
import { refreshVaultIfLoaded } from '../stores/vault'
import { refreshVoiceIfLoaded } from '../stores/voice'

import { handleAppUpdateRequest } from './app-reporter'
import { getBridge } from './bridge'
import { handleComputerRequest } from './computer-endpoint'
import { forgetUnsentDraft } from './draft-card'
import { pageFocused, sectionShown } from './page-visible'
import { roomNotification } from './room-notification'
import type { HexbotRpcClient } from './rpc'
import type {
  ApprovalChoice,
  ClarifyRequestPayload,
  ComputerStatus,
  ContextUsage,
  EmailDraft,
  ReactionsChanged,
  RoomEvent,
  RoomTurn,
  SessionInfo,
  Usage
} from './types'

export interface EventRouterDeps {
  refreshBots?: () => void
  refreshConnectors?: () => void
  refreshNetwork?: () => void
  refreshSections?: () => void
  refreshRooms?: () => void
}

const defaultDeps: Required<EventRouterDeps> = {
  refreshBots: () => {
    void useBots.getState().refresh()
    // A bot added or deleted elsewhere changes the bots each plugin can go to.
    refreshPluginsIfLoaded()
    refreshVaultIfLoaded()
  },
  refreshConnectors: () => {
    void useConnectors.getState().refreshAll()
    refreshPluginsIfLoaded()
  },
  refreshNetwork: () => {
    void useSettings.getState().refreshNetwork()
  },
  refreshSections: () => {
    void useSections.getState().refresh()
  },
  refreshRooms: () => void useRooms.getState().refresh()
}

function payloadOf(event: GatewayEvent): Record<string, unknown> {
  return (event.payload ?? {}) as Record<string, unknown>
}

function text(payload: Record<string, unknown>): string {
  return typeof payload.text === 'string' ? payload.text : ''
}

/** Fields the daemon adds to a bot for status; read loosely so older records still work. */
type BotSignals = Partial<{ notify: boolean; status: string }>

/** Per-bot "Notify me" switch; a bot without the field is treated as on. */
export function botNotifies(bot?: string | null): boolean {
  const record = bot ? (useBots.getState().byName[bot] as BotSignals | undefined) : undefined

  return record?.notify !== false
}

/**
 * A reply finished in a bot's own chat (`chat`, from the daemon), whichever
 * chat this page shows. A failed turn has its own Stopped notification, and
 * a stopped one needs none.
 */
function notifyReply(payload: Record<string, unknown>, sessionId: string): void {
  const chat = replyChat(payload, sessionId)

  if (
    !chat ||
    payload.partial ||
    payload.interrupted ||
    payload.status !== 'complete' ||
    payload.error ||
    !botNotifies(chat.bot)
  ) {
    return
  }

  transcriptNotify({
    kind: messageSound(payload),
    body: text(payload).trim() || 'Finished.',
    sectionId: chat.section,
    title: useBots.getState().byName[chat.bot]?.display_name ?? chat.bot
  })
}

/**
 * The bot's chat a reply finished in, or null. A daemon from before `chat`
 * names neither; then it is the session's own section, if that is a chat.
 */
function replyChat(
  payload: Record<string, unknown>,
  sessionId: string
): null | { bot: string; section: string } {
  if (payload.chat !== undefined) {
    return payload.chat === true &&
      typeof payload.bot === 'string' &&
      typeof payload.section_id === 'string'
      ? { bot: payload.bot, section: payload.section_id }
      : null
  }

  const id = useTranscripts.getState().bySession[sessionId]?.sectionId
  const section = id ? useSections.getState().byId[id] : undefined

  return section?.bot && !isThread(section) && !section.purpose && !section.archived_at
    ? { bot: section.bot, section: section.id }
    : null
}

function botOfSection(sectionId?: string | null): string | undefined {
  return sectionId ? useSections.getState().byId[sectionId]?.bot : undefined
}

/** Whose card this is: its section's bot, else the bot the daemon names (private threads are unlisted). */
function cardBot(payload: Record<string, unknown>, sectionId?: string | null): string | undefined {
  return botOfSection(sectionId) ?? (typeof payload.bot === 'string' ? payload.bot : undefined)
}

/** How long to let an answer catch up during a reconnect. */
export const ROOM_WAIT_SETTLE_MS = 1_000

/** Each question can notify, even when several bots share one room pause. */
function notifyRoom(roomId: string, event: RoomEvent): void {
  const actor = event.actor_id
  const sectionId = `room:${roomId}`
  const watching = () => sectionShown(sectionId) && pageFocused()

  if (
    !['message.bot', 'turn.failed', 'waiting.human'].includes(event.kind) ||
    event.payload.notification === 'none' ||
    !actor ||
    !botNotifies(actor) ||
    watching()
  ) {
    return
  }

  // Older daemons identify questions only when the room starts waiting.
  const question = event.kind === 'waiting.human' || event.payload.notification === 'ask'

  const deliver = async () => {
    if (!useRooms.getState().byId[roomId]) {
      await useRooms
        .getState()
        .refreshOne(roomId)
        .catch(() => undefined)
    }

    const { byId, eventsByRoom } = useRooms.getState()
    const room = byId[roomId]

    if (!room || room.archived_at || room.discord || !botNotifies(actor) || watching()) {
      return
    }

    const kind = question ? 'ask' : roomNotification(room, event)

    if (kind === 'none' || (!question && kind === 'ask')) {
      return
    }

    const bot = useBots.getState().byName[actor]?.display_name ?? actor
    let body = event.payload.text?.trim() || 'New message.'

    if (question) {
      const log = eventsByRoom[roomId] ?? []
      const trigger = event.kind === 'message.bot' ? event.seq : Number(event.payload.trigger_seq)

      if (log.some(item => item.kind === 'message.user' && item.seq > trigger)) {
        return
      }

      const asked = event.kind === 'message.bot' ? event : log.find(item => item.seq === trigger)
      body = asked?.payload.text?.trim() || 'A bot needs your answer.'
    } else if (kind === 'stopped') {
      body = String(event.payload.error || 'The bot stopped.')
    }

    transcriptNotify({
      body,
      kind,
      sectionId,
      title: kind === 'stopped' ? `${bot} stopped in ${room.name}` : `${bot} in ${room.name}`
    })
  }

  if (question) {
    window.setTimeout(deliver, ROOM_WAIT_SETTLE_MS)
  } else {
    void deliver()
  }
}

/** The open transcript for an incident: the section's live session, else the id as sent. */
function incidentSession(payload: Record<string, unknown>): null | string {
  const sections = useSections.getState()
  const transcripts = useTranscripts.getState().bySession
  const sectionId = typeof payload.section_id === 'string' ? payload.section_id : null
  const live = sectionId ? sections.liveSessionId[sectionId] : undefined

  if (live && transcripts[live]) {
    return live
  }

  const sent = typeof payload.session_id === 'string' ? payload.session_id : null

  return sent && transcripts[sent] ? sent : null
}

/** Dispatch one gateway event. Unknown types are ignored on purpose. */
export function routeEvent(event: GatewayEvent, deps: EventRouterDeps = {}): void {
  const effects = { ...defaultDeps, ...deps }
  const payload = payloadOf(event)
  const sessionId = event.session_id ?? ''
  const transcripts = useTranscripts.getState()
  const rooms = useRooms.getState()

  switch (event.type) {
    case 'warning':
      if (typeof payload.section_id === 'string' && typeof payload.message === 'string') {
        transcripts.setWarning(
          typeof payload.room_id === 'string'
            ? `room:${payload.room_id}:${payload.section_id}`
            : payload.section_id,
          payload.message
        )
      }

      return
    case 'hexbot.bots.changed': {
      effects.refreshBots()

      const resolved = Array.isArray(payload.resolved_incidents)
        ? payload.resolved_incidents.filter((id): id is string => typeof id === 'string')
        : []

      const resolvedSections = Array.isArray(payload.resolved_sections)
        ? payload.resolved_sections.filter((id): id is string => typeof id === 'string')
        : []

      if (resolved.length > 0 || resolvedSections.length > 0) {
        transcripts.dismissIncidents(resolved, resolvedSections)
      }

      return
    }

    case 'hexbot.users.changed':
      void useMe.getState().refresh()

      return

    case 'hexbot.memory.user.changed':
      return

    case 'hexbot.computer.changed':
      useComputer.getState().apply(payload as Partial<ComputerStatus>)

      return
    case 'hexbot.computers.cursor': {
      if (
        useConnection.getState().target?.kind === 'local' &&
        typeof payload.at === 'number' &&
        Math.abs(Date.now() / 1000 - payload.at) < 2 &&
        typeof payload.bot === 'string'
      ) {
        const bot = useBots.getState().byName[payload.bot]

        if (bot) {
          const face = bot.face ?? { png: bot.avatar?.data.split(',').pop() }

          void getBridge()?.computer?.cursor?.(face).catch(() => {})
        }
      }

      return
    }

    case 'hexbot.computers.changed':
      void useComputers.getState().refreshLoaded()

      return

    // Update everything: an app reported, or a run started or ended.
    case 'hexbot.apps.changed':
      void useUpdateRun.getState().refresh()

      return

    // A run's request for this app, sent on this connection only.
    case 'hexbot.apps.update_requested':
      void handleAppUpdateRequest(payload)

      return

    // Work for this app's own computer, sent on this connection only.
    case 'hexbot.computers.request':
      void handleComputerRequest(payload)

      return

    // A job was added, changed or removed, or a run ended.
    case 'hexbot.jobs.changed':

    case 'hexbot.scheduled.changed':
      void useJobs
        .getState()
        .refreshLoaded(typeof payload.bot === 'string' ? payload.bot : undefined)

      return

    case 'hexbot.heartbeat.changed':
      // A run started or ended, or the switch or a checklist changed elsewhere:
      // another app, the bot itself, or `hexbot heartbeat`.
      if (typeof payload.bot !== 'string') {
        void useSettings.getState().refresh()
      }

      void useHeartbeat
        .getState()
        .refreshLoaded(typeof payload.bot === 'string' ? payload.bot : undefined)

      return

    // A daemon from before the heartbeat sends check-in messages the same way.
    case 'hexbot.checkins.message':
    case 'hexbot.heartbeat.message': {
      const bot = typeof payload.bot === 'string' ? payload.bot : ''
      const whole = typeof payload.text === 'string' ? payload.text : ''
      const sectionId = typeof payload.section_id === 'string' ? payload.section_id : undefined
      // An open chat shows it at once; history has the same row id.
      const live = sectionId ? useSections.getState().liveSessionId[sectionId] : undefined

      if (sectionId && whole && typeof payload.row_id === 'string') {
        const row = {
          createdAt: typeof payload.timestamp === 'number' ? payload.timestamp * 1000 : Date.now(),
          id: payload.row_id,
          text: whole
        }

        // Opening as it arrives: it joins once the history is in (stores/sections.ts).
        if (live && transcripts.bySession[live]) {
          transcripts.heartbeatMessage(live, row)
        } else {
          holdHeartbeatMessage(sectionId, row)
        }
      }

      if (whole && botNotifies(bot)) {
        const title = useBots.getState().byName[bot]?.display_name ?? bot
        transcriptNotify({ body: whole, kind: messageSound(payload), sectionId, title })
      }

      return
    }

    case 'hexbot.connectors.changed':
      void useComputers.getState().refreshLoaded()
      effects.refreshConnectors()

      return

    // A bot's Discord app connected, went offline, joined a channel or a
    // server, or acts another way. Plugins shows each bot's Discord state.
    case 'hexbot.discord.changed':
      void useDiscord
        .getState()
        .refreshLoaded(typeof payload.bot === 'string' ? payload.bot : undefined)
      refreshPluginsIfLoaded()

      return

    case 'hexbot.vault.changed':
      refreshVaultIfLoaded()

      return

    case 'hexbot.voice.changed':
      refreshVoiceIfLoaded()

      return

    case 'hexbot.approvals.changed':
      refreshApprovalRulesIfLoaded()

      return

    case 'hexbot.reactions.changed':
      if (
        typeof payload.section_id === 'string' &&
        typeof payload.message_id === 'string' &&
        Array.isArray(payload.reactions)
      ) {
        useReactions.getState().apply(payload as unknown as ReactionsChanged)
      }

      return
    case 'hexbot.bots.incident': {
      const incident = (payload.incident ?? {}) as Record<string, unknown>
      const bot = typeof payload.bot === 'string' ? payload.bot : ''
      const message = typeof incident.text === 'string' ? incident.text : 'The bot stopped.'

      if (incident.resolved_at) {
        return
      }

      const target = incidentSession(payload)

      if (target) {
        transcripts.incidentEvent(target, message, {
          connector: typeof incident.connector === 'string' ? incident.connector : null,
          ...(typeof incident.id === 'string' ? { incidentId: incident.id } : {})
        })
      }

      if (payload.notification !== 'none' && botNotifies(bot)) {
        const name = useBots.getState().byName[bot]?.display_name ?? bot
        const sectionId = typeof payload.section_id === 'string' ? payload.section_id : undefined
        transcriptNotify({
          body: message,
          kind: 'stopped',
          sectionId: typeof payload.room_id === 'string' ? `room:${payload.room_id}` : sectionId,
          title: `${name} stopped`
        })
      }

      return
    }

    case 'hexbot.rooms.changed':
      if (typeof payload.id === 'string' && payload.deleted === true) {
        rooms.drop(payload.id)
      } else if (typeof payload.id === 'string') {
        void rooms.refreshOne(payload.id)
      } else {
        effects.refreshRooms()
      }

      return

    case 'hexbot.rooms.event':
      if (typeof payload.room_id === 'string' && payload.event) {
        rooms.handleEvent(payload.room_id, payload.event as RoomEvent)
        notifyRoom(payload.room_id, payload.event as RoomEvent)
      }

      return

    case 'hexbot.rooms.turn':
      if (typeof payload.room_id === 'string' && typeof payload.bot === 'string') {
        rooms.handleTurn(payload as unknown as RoomTurn)
      }

      return

    case 'hexbot.network.changed':
      effects.refreshNetwork()

      return

    case 'hexbot.sections.changed':
      // A dream report landed in the chat; an open view reads it again.
      if (payload.reload === true && typeof payload.id === 'string') {
        // A recalled message leaves every open view, with what followed it.
        const sections = useSections.getState()

        const live =
          sections.liveSessionId[payload.id] ?? sections.byId[payload.id]?.live_session_id

        const recalled = payload.recalled as { input_id?: unknown; row_id?: unknown } | undefined

        const shown = (live && recalled && transcripts.bySession[live]?.messages) || []

        // A message this client is sending again under a new key was taken
        // back to go again: it stays.
        const message = shown.find(
          item =>
            item.role === 'user' &&
            !(item.submission?.status === 'sending' && item.inputId !== recalled?.input_id) &&
            (item.id === recalled?.row_id ||
              (typeof recalled?.input_id === 'string' && item.inputId === recalled.input_id))
        )

        if (live && message) {
          transcripts.recallFrom(live, message.id)
        } else if (live) {
          // A view opened before it was sent shows only its turn's cards, last.
          const kept = shown.findLastIndex(item => !(item.createdAt && item.error))

          for (const card of shown.slice(kept + 1)) {
            transcripts.dismiss(live, card.id)
          }
        }

        sections.forgetLive(payload.id)
      }

      effects.refreshSections()
      effects.refreshBots()
      // Every ask touches its thread; an open thread panel reads it again (new live session,
      // first ask while the panel waited).
      useUi.getState().touchThread(typeof payload.id === 'string' ? payload.id : undefined)

      return

    // Hexbot named the session from its first prompt; the list adopts it.
    case 'session.title':
      effects.refreshSections()

      return

    default:
      break
  }

  if (!sessionId) {
    return
  }

  // A card from a thread no list names still carries its section, which a notification needs.
  if (
    (event.type === 'approval.request' || event.type === 'clarify.request') &&
    typeof payload.section_id === 'string' &&
    !transcripts.bySession[sessionId]?.sectionId
  ) {
    transcripts.setSectionId(sessionId, payload.section_id)
  }

  const active = transcripts.bySession[sessionId]

  const otherTurn =
    typeof payload.turn_id === 'string' &&
    active?.turnActive &&
    active.activeTurnId &&
    payload.turn_id !== active.activeTurnId

  if (/^(message\.|tool\.|reasoning\.|thinking\.|approval\.|clarify\.|error$)/.test(event.type)) {
    transcripts.eventIdentity(sessionId, {
      turnId: typeof payload.turn_id === 'string' ? payload.turn_id : undefined,
      messageId: typeof payload.message_id === 'string' ? payload.message_id : undefined
    })
  }

  if (otherTurn && event.type !== 'message.start') {
    // A delayed completion cannot settle a newer run. A known old tool may
    // still finish, but it must not create a bubble in the newer run.
    if (event.type === 'tool.complete') {
      transcripts.toolComplete(sessionId, payload as ToolCompletePayload)
    }

    return
  }

  switch (event.type) {
    case 'approval.request':
      transcripts.approvalRequest(sessionId, payload as ApprovalRequestPayload, {
        notify: botNotifies(cardBot(payload, transcripts.bySession[sessionId]?.sectionId))
      })

      return

    case 'clarify.request':
      transcripts.clarifyRequest(sessionId, payload as ClarifyRequestPayload, {
        notify: botNotifies(cardBot(payload, transcripts.bySession[sessionId]?.sectionId))
      })

      return

    case 'clarify.expire':
      if (typeof payload.request_id === 'string') {
        transcripts.clarifyExpire(sessionId, payload.request_id)
      }

      return

    case 'clarify.resolved':
      if (typeof payload.request_id === 'string' && payload.answers) {
        transcripts.clarifyResolved(
          sessionId,
          payload.request_id,
          payload.answers as Record<string, string>
        )
      }

      return

    case 'approval.resolved':
      if (typeof payload.request_id === 'string') {
        forgetUnsentDraft(payload.request_id)
      }

      if (typeof payload.request_id === 'string' && typeof payload.choice === 'string') {
        transcripts.resolveApproval(
          sessionId,
          payload.request_id,
          payload.choice as ApprovalChoice,
          (payload.mail_action === 'send' || payload.mail_action === 'save') &&
            payload.draft &&
            typeof payload.draft === 'object'
            ? { draft: payload.draft as EmailDraft, mail_action: payload.mail_action }
            : undefined
        )
      }

      return

    case 'approval.expire':
      if (typeof payload.request_id === 'string') {
        forgetUnsentDraft(payload.request_id)
        transcripts.approvalExpire(sessionId, payload.request_id)
      }

      return

    case 'error':
      transcripts.errorEvent(
        sessionId,
        typeof payload.message === 'string' ? payload.message : 'Unknown error',
        undefined,
        typeof payload.turn_id === 'string' ? payload.turn_id : undefined
      )
      useSections.getState().finished(sessionId)

      return

    case 'message.complete':
      transcripts.messageComplete(sessionId, {
        error: typeof payload.error === 'string' ? payload.error : undefined,
        partial: payload.partial === true,
        status: typeof payload.status === 'string' ? payload.status : undefined,
        text: text(payload),
        usage: (payload.usage as undefined | Usage) ?? undefined
      })
      useSections.getState().finished(sessionId)

      {
        const section = useTranscripts.getState().bySession[sessionId]?.sectionId

        if (section && !section.startsWith('room:')) {
          keepHistory(section, sessionId)
        }
      }

      notifyReply(payload, sessionId)

      return

    case 'message.delta':
      transcripts.messageDelta(sessionId, text(payload))

      return

    case 'message.interim':
      transcripts.messageInterim(sessionId, text(payload), payload.already_streamed === true)

      return

    case 'message.start':
      transcripts.messageStart(
        sessionId,
        typeof payload.input_id === 'string' ? payload.input_id : undefined
      )

      return

    case 'session.info':
      transcripts.sessionInfo(sessionId, payload as SessionInfo)

      return

    case 'session.usage':
      transcripts.sessionUsage(sessionId, ((payload.usage as Usage) ?? payload) as Usage)

      if (payload.context && typeof payload.context === 'object') {
        transcripts.sessionContext(sessionId, payload.context as ContextUsage)
      }

      return

    case 'status.update':
      transcripts.statusUpdate(sessionId, {
        kind: typeof payload.kind === 'string' ? payload.kind : 'status',
        text: text(payload)
      })

      return

    case 'reasoning.delta':
      transcripts.reasoningDelta(sessionId, text(payload))

      return

    case 'thinking.delta':
      transcripts.thinkingDelta(sessionId, text(payload))

      return

    case 'tool.complete':
      transcripts.toolComplete(sessionId, payload as ToolCompletePayload)

      return

    case 'tool.start':
      transcripts.toolStart(sessionId, payload as ToolStartPayload)

      return

    default:
      break
  }
}

/** Subscribe the router to a connected client; returns the unsubscribe. */
export function attachEventRouting(
  client: HexbotRpcClient,
  deps: EventRouterDeps = {}
): () => void {
  return client.onEvent(event => {
    routeEvent(event, deps)
  })
}
