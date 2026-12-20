/**
 * The face a bot wears wherever it stands for the bot as a whole: its roster
 * row and its profile (the side panel and Bot settings). One rule, so both
 * show the same feeling and the same work at the same moment.
 */
import { useParams } from '@tanstack/react-router'
import { useShallow } from 'zustand/react/shallow'

import type { DotStatus } from '../components/ui/status-dot'
import { type FaceEmotion, type FaceMood, moodForStatus } from '../lib/face'
import type { Bot, BotStatus, Section } from '../lib/types'
import { useEmotion } from '../stores/emotions'
import {
  botStatusWithLive,
  type LiveSections,
  liveSectionsFromActivity,
  useSections
} from '../stores/sections'
import { useTranscripts } from '../stores/transcripts'
import { useUi } from '../stores/ui'

import { type LiveMood, liveMoodsFromActivity } from './conversation/steps'

export interface BotRowState {
  /** The live store's sections, then the bot's recent ones it does not have yet. */
  available: Section[]
  /** The status, or done for a finished turn you have not seen while the chat is not on screen. */
  dot: DotStatus
  mood: FaceMood
  status: BotStatus
  /** Chats where a turn finished that you have not seen on any device. */
  unread: Section[]
  /** Messages in those chats you have not seen; none while the chat is on screen. */
  unreadCount: number
}

/**
 * Whether `bot`'s chat is on screen or opening: the bot whose chat is
 * `opening` while one opens, else the route's.
 */
export function chatShown(
  bot: string,
  opening: null | string,
  params: { bot?: string; section?: string }
): boolean {
  return opening ? opening === bot : Boolean(params.section) && params.bot === bot
}

/** The live store's sections, then the bot's recent ones it does not have yet. */
export const availableSections = (bot: Bot, sections: Section[]): Section[] => [
  ...sections,
  ...bot.sections_recent.filter(recent => !sections.some(section => section.id === recent.id))
]

/**
 * Threads with other bots, Check-ins and archived sections do not count:
 * opening the bot never clears them. The mobile app and the daemon's phone
 * pushes count the same chats.
 */
const unreadChats = (sections: Section[]) =>
  sections.filter(
    section => section.done_at && !section.archived_at && !section.purpose && !section.peer_bot
  )

/** A daemon from before the count marks a chat unread without one: that is one message. */
const unreadMessages = (unread: Section[]) =>
  unread.reduce((total, section) => total + (section.unread_count || 1), 0)

/** Messages in `bot`'s chat you have not seen, on screen or not. */
export const botUnreadCount = (bot: Bot, sections: Section[]): number =>
  unreadMessages(unreadChats(availableSections(bot, sections)))

/**
 * A bot's state for its row and its profile. `active` is whether its chat is
 * the one on screen or opening (`chatShown`); `emotion` what it feels right now.
 */
export function botRowState(
  bot: Bot,
  sections: Section[],
  live: LiveSections,
  moods: Record<string, LiveMood>,
  active: boolean,
  emotion: FaceEmotion | undefined
): BotRowState {
  // Prefer the live sections store; the bot row's recent list can lag behind.
  const available = availableSections(bot, sections)

  const status = botStatusWithLive(bot, available, live)

  const unread = unreadChats(available)

  const dot = status === 'idle' && !active && unread.length ? 'done' : status

  const mood =
    emotion ??
    moodForStatus(
      dot,
      moods[bot.status_detail?.section_id ?? ''] ??
        available.map(section => moods[section.id]).find(Boolean)
    )

  const unreadCount = active ? 0 : unreadMessages(unread)

  return { available, dot, mood, status, unread, unreadCount }
}

/** The face `bot` wears in its roster row right now, for its profile to wear too. */
export function useBotMood(bot: Bot): FaceMood {
  const params = useParams({ strict: false }) as { bot?: string; section?: string }
  // The roster's own `asking`, which it shares as `openingBot`.
  const opening = useUi(state => state.openingBot)
  const openThread = useUi(state => state.thread)
  const active = !openThread && chatShown(bot.name, opening, params)
  const emotion = useEmotion(bot.name)

  const sections = useSections(
    useShallow(state => Object.values(state.byId).filter(section => section.bot === bot.name))
  )

  // Derived from `sessionActivity`: stays completely quiet during streamed text deltas.
  const live = useTranscripts(useShallow(state => liveSectionsFromActivity(state.sessionActivity)))
  const moods = useTranscripts(useShallow(state => liveMoodsFromActivity(state.sessionActivity)))

  return botRowState(bot, sections, live, moods, active, emotion).mood
}
