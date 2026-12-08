/**
 * The number on Hexbot's icon, counted the way the roster counts each row,
 * so the icon and the list always agree. The mobile app counts the same way
 * (apps/mobile/App.tsx) and the daemon too, for the phone's pushes
 * (heartbeat.rs, `unread_total`).
 */

import { useEffect } from 'react'

import { showUnreadOnIcon } from '../lib/app-badge'
import type { Bot, Room, RoomEvent, Section } from '../lib/types'
import { useMe } from '../stores/me'
import { roomUnreadCount, useRooms } from '../stores/rooms'

import { botUnreadCount } from './bot-mood'

const NO_EVENTS: RoomEvent[] = []

export interface UnreadInput {
  bots: Bot[]
  currentId?: string
  eventsByRoom: Record<string, RoomEvent[]>
  rooms: Room[]
  sections: Section[]
  /** The bot whose chat you are looking at: you have seen what lands there. */
  shownBot: null | string
  /** The room on screen, read as its messages land. */
  shownRoom: null | string
}

/** Every message in your bots' chats and rooms you have not seen. */
export function unreadTotal({
  bots,
  currentId,
  eventsByRoom,
  rooms,
  sections,
  shownBot,
  shownRoom
}: UnreadInput): number {
  const chats = bots.reduce(
    (total, bot) =>
      bot.name === shownBot
        ? total
        : total +
          botUnreadCount(
            bot,
            sections.filter(section => section.bot === bot.name)
          ),
    0
  )

  return rooms.reduce(
    (total, room) =>
      room.archived_at || room.id === shownRoom
        ? total
        : total + roomUnreadCount(room, eventsByRoom[room.id] ?? NO_EVENTS, currentId),
    chats
  )
}

/** Keeps the icon's number in step; it goes when the roster does, as you sign out. */
export function useAppBadge(input: Omit<UnreadInput, 'currentId' | 'eventsByRoom'>): void {
  const eventsByRoom = useRooms(state => state.eventsByRoom)
  const currentId = useMe(state => state.me?.id)
  const total = unreadTotal({ ...input, currentId, eventsByRoom })

  useEffect(() => showUnreadOnIcon(total), [total])
  useEffect(() => () => showUnreadOnIcon(0), [])
}
