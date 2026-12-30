import { File, LayoutTemplate, type LucideIcon } from 'lucide-react'
import { useMemo } from 'react'

import { Avatar } from '../../components/ui/avatar'
import { RoomCluster } from '../../components/ui/room-cluster'
import { botFace } from '../../lib/avatar-builder'
import { cn } from '../../lib/cn'
import { queryTerms } from '../../lib/search'
import { toMillis } from '../../lib/time'
import type { FoundPlace } from '../../lib/types'
import { type Everywhere, foundKey } from '../../lib/use-everywhere'
import { useBots } from '../../stores/bots'
import { useMe } from '../../stores/me'
import { useRooms } from '../../stores/rooms'
import { headingClass, shortTime } from '../panel/rows'
import { Marked } from '../panel/search-panel'

interface Line {
  icon?: LucideIcon
  key: string
  place: FoundPlace
  /** Under the title, with the typed words marked. */
  text: string
  /** Named first: the file or visual. A message leads with where it was said. */
  title?: string
}

/**
 * What the search box finds inside every chat and room, under the bots and
 * rooms whose names match. A result opens its chat or room on that message.
 */
export function FoundEverywhereList({
  everywhere: { error, found },
  focused,
  onOpen,
  query,
  rowClass,
  rowFocus
}: {
  everywhere: Everywhere
  focused: string | null
  onOpen: (place: FoundPlace) => void
  query: string
  rowClass: string
  rowFocus: string
}) {
  const bots = useBots(state => state.byName)
  const rooms = useRooms(state => state.byId)
  const me = useMe(state => state.me?.id)
  const terms = useMemo(() => queryTerms(query), [query])

  const where = (place: FoundPlace) =>
    place.room_id
      ? (rooms[place.room_id]?.name ?? 'Room')
      : (bots[place.bot ?? '']?.display_name ?? place.bot ?? '')

  /** Who said it, when the line does not already say so. */
  const said = (place: FoundPlace) => {
    if (!place.room_id) {
      return place.author === null ? 'You: ' : ''
    }

    const id = place.author ?? ''

    const name =
      id === me
        ? 'You'
        : (place.author_name ??
          bots[id]?.display_name ??
          rooms[place.room_id]?.members.find(member => member.member_id === id)?.display_name ??
          id)

    return name ? `${name}: ` : ''
  }

  const groups: { label: string; lines: Line[] }[] = [
    {
      label: 'Messages',
      lines: (found?.messages ?? []).map(hit => ({
        key: foundKey(hit, 'message'),
        place: hit,
        text: hit.snippet
      }))
    },
    {
      label: 'Files',
      lines: (found?.files ?? []).map(hit => ({
        icon: File,
        key: foundKey(hit, hit.path),
        place: hit,
        text: '',
        title: hit.name
      }))
    },
    {
      label: 'Visuals',
      lines: (found?.visuals ?? []).map((hit, index) => ({
        icon: LayoutTemplate,
        key: foundKey(hit, `visual${index}`),
        place: hit,
        text: hit.snippet,
        title: hit.title || 'Visual'
      }))
    }
  ]

  return (
    <div data-testid="found-everywhere">
      {groups.map(({ label, lines }) =>
        lines.length ? (
          <section className="mt-3" key={label}>
            <h3 className={cn(headingClass, 'px-2.5')}>{label}</h3>
            {lines.map(({ icon: Icon, key, place, text, title }) => {
              const room = place.room_id ? rooms[place.room_id] : undefined
              const bot = bots[place.bot ?? '']

              return (
                <button
                  className={cn(rowClass, 'items-start', focused === key && rowFocus)}
                  data-roster-id={key}
                  key={key}
                  onClick={() => onOpen(place)}
                  type="button"
                >
                  {Icon ? (
                    <span className="grid size-10 shrink-0 place-items-center rounded-[13px] bg-foreground/[0.05] text-foreground/70">
                      <Icon size={17} />
                    </span>
                  ) : room ? (
                    <RoomCluster bots={bots} room={room} />
                  ) : (
                    <Avatar {...botFace(bot)} name={where(place)} size="lg" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-2">
                      <span className="min-w-0 flex-1 truncate font-semibold">
                        {title ? <Marked terms={terms} text={title} /> : where(place)}
                      </span>
                      <span className="shrink-0 text-[length:var(--text-meta)] text-muted">
                        {shortTime(toMillis(place.at))}
                      </span>
                    </span>
                    <span className="line-clamp-2 text-[length:var(--text-secondary)] break-words text-muted">
                      {title ? where(place) : said(place)}
                      {title && text ? ' · ' : null}
                      <Marked terms={terms} text={text} />
                    </span>
                  </span>
                </button>
              )
            })}
          </section>
        ) : null
      )}
      {found?.more ? (
        <p className="px-2.5 pt-2 text-[length:var(--text-meta)] text-muted">
          Showing the latest. Add a word to narrow it.
        </p>
      ) : null}
      {error ? (
        <p
          className="px-3 py-4 text-center text-[length:var(--text-secondary)] text-danger"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </div>
  )
}
