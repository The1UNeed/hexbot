import { Ionicons } from '@expo/vector-icons'
import { useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'

import type { FoundEverywhere, FoundPlace } from '../../../web/src/lib/types'
import { BotFace, formatListTime, Group, RoomFace, Row, Text, useTheme } from '../ui'
import type { ConversationSummary } from './types'

/** Typing settles this long before the daemon searches. */
const SETTLE_MS = 250

export interface Everywhere {
  error: string | null
  /** What the last answered search found; it stays while the next one runs. */
  found: FoundEverywhere | null
  searching: boolean
}

/**
 * What `query` finds in every chat and room. Without `search`, on an older
 * daemon or offline, the search box finds names only.
 */
export function useEverywhere(
  query: string,
  search?: (query: string) => Promise<FoundEverywhere>
): Everywhere {
  const wanted = search ? query.trim() : ''
  const [answer, setAnswer] = useState<Omit<Everywhere, 'searching'> & { query: string }>()

  useEffect(() => {
    if (!wanted || !search) {
      setAnswer(undefined)
      return
    }
    let live = true
    const timer = setTimeout(() => {
      search(wanted).then(
        found => live && setAnswer({ error: null, found, query: wanted }),
        (e: unknown) =>
          live &&
          setAnswer({ error: e instanceof Error ? e.message : String(e), found: null, query: wanted })
      )
    }, SETTLE_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [search, wanted])

  return {
    error: (wanted && answer?.error) || null,
    found: (wanted && answer?.found) || null,
    searching: !!wanted && answer?.query !== wanted
  }
}

export const foundCount = (found: FoundEverywhere | null) =>
  found ? found.messages.length + found.files.length + found.visuals.length : 0

/**
 * What search finds inside every chat and room, under the ones whose names
 * match. A result opens its chat or room on that message.
 */
export function FoundEverywhereList({
  conversations,
  everywhere: { error, found, searching },
  listed,
  me,
  onOpen
}: {
  conversations: ConversationSummary[]
  everywhere: Everywhere
  /** Names match above, so the empty list does not say that the search still runs. */
  listed: boolean
  /** Your id on this daemon, for what you said in a room. */
  me?: string | null
  onOpen: (place: FoundPlace) => void
}) {
  const theme = useTheme()
  const of = (place: FoundPlace) =>
    conversations.find(c =>
      place.room_id ? c.kind === 'room' && c.id === place.room_id : c.kind === 'bot' && c.id === place.bot
    )
  const where = (place: FoundPlace) => of(place)?.name ?? place.bot ?? 'Room'
  const said = (place: FoundPlace) => {
    if (!place.room_id) return place.author === null ? 'You: ' : ''
    if (place.author === me) return 'You: '
    const name =
      place.author_name ??
      conversations.find(c => c.kind === 'bot' && c.id === place.author)?.name
    return name ? `${name}: ` : ''
  }
  const face = (place: FoundPlace) => {
    const c = of(place)
    return c?.kind === 'room' ? (
      <RoomFace discord={c.discord} members={c.members ?? []} name={c.name} size={36} />
    ) : (
      <BotFace {...(c?.face ?? { name: where(place) })} size={36} />
    )
  }
  const icon = (name: 'document-outline' | 'easel-outline') => (
    <View style={styles.icon}>
      <Ionicons color={theme.muted} name={name} size={22} />
    </View>
  )
  const row = (place: FoundPlace, index: number, kind: string, title: string, subtitle: string) => (
    <Row
      key={`${kind}-${index}`}
      leading={
        kind === 'message'
          ? face(place)
          : icon(kind === 'file' ? 'document-outline' : 'easel-outline')
      }
      meta={place.at ? formatListTime(place.at * 1000) : null}
      onPress={() => onOpen(place)}
      subtitle={subtitle}
      subtitleLines={2}
      testID={`found-${kind}-${index}`}
      title={title}
    />
  )
  const groups = found
    ? [
        {
          rows: found.messages.map((hit, i) =>
            row(hit, i, 'message', where(hit), said(hit) + hit.snippet)
          ),
          title: 'Messages'
        },
        { rows: found.files.map((hit, i) => row(hit, i, 'file', hit.name, where(hit))), title: 'Files' },
        {
          rows: found.visuals.map((hit, i) =>
            row(hit, i, 'visual', hit.title || 'Visual', [where(hit), hit.snippet].filter(Boolean).join(' · '))
          ),
          title: 'Visuals'
        }
      ].filter(group => group.rows.length)
    : []

  if (!groups.length && !error) {
    return listed && searching ? (
      <View style={styles.searching} testID="found-searching">
        <Text tone="muted" variant="footnote">
          Searching…
        </Text>
      </View>
    ) : null
  }

  return (
    <View style={styles.groups} testID="found-everywhere">
      {groups.map(group => (
        <Group key={group.title} separatorInset={64} title={group.title}>
          {group.rows}
        </Group>
      ))}
      {found?.more ? (
        <Text tone="muted" variant="footnote">
          Showing the latest. Add a word to narrow it.
        </Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" testID="found-error" tone="danger" variant="callout">
          {error}
        </Text>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  groups: { gap: 20, paddingBottom: 12, paddingHorizontal: 16, paddingTop: 12 },
  icon: { alignItems: 'center', width: 36 },
  searching: { alignItems: 'center', paddingVertical: 16 }
})
