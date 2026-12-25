import type { ApprovalRequest, ClarifyRequest, Message } from '../../lib/types'
import { clarifyWaiting } from '../../stores/transcripts'

type CardItem =
  | { approval: ApprovalRequest; at: number; key?: string; kind: 'approval' }
  | { at: number; clarify: ClarifyRequest; kind: 'clarify' }

type MessageItem = { at: number; index: number; kind: 'message'; message: Message }

/** What a chat or thread draws, in order: its messages and the cards between them. */
export type TimelineItem<M extends Message = Message> =
  | CardItem
  | (Omit<MessageItem, 'message'> & { message: M })

const waiting = (card: CardItem) =>
  card.kind === 'approval' ? !card.approval.decision : clarifyWaiting(card.clarify)

/**
 * Puts each card right under the message that asked it. Messages keep the
 * order they came in; a card never sorts them. One whose message isn't shown
 * goes by time within its own turn, or anywhere when its turn isn't shown
 * either. With `more` messages above the first, an answered card from before
 * it is left out: it comes back with its own message.
 */
export function placeCards<M extends Message>(
  messages: TimelineItem<M>[],
  cards: CardItem[],
  more = false
): TimelineItem<M>[] {
  const items = [...messages]

  for (const card of [...cards].sort((a, b) => a.at - b.at)) {
    const { messageId, turnId } = card.kind === 'approval' ? card.approval : card.clarify

    const last = (matches: (message: M) => boolean | undefined) =>
      items.findLastIndex(item => item.kind === 'message' && matches(item.message))

    const source = messageId ? last(message => message.fragmentIds?.includes(messageId)) : -1
    const turnEnd = turnId && source < 0 ? last(message => message.turnId === turnId) : -1
    let position = source + 1

    if (turnEnd >= 0) {
      position = items.findIndex(
        (item, index) =>
          index > turnEnd ||
          (item.kind === 'message' && item.message.turnId === turnId && item.at > card.at)
      )
    } else if (source < 0) {
      position = items.findIndex(item => item.at > card.at)
    }

    if (position < 0) {
      position = items.length
    }

    if (
      source < 0 &&
      turnEnd < 0 &&
      more &&
      !waiting(card) &&
      position <= items.findIndex(item => item.kind === 'message')
    ) {
      continue
    }

    while (
      position < items.length &&
      items[position]!.kind !== 'message' &&
      items[position]!.at <= card.at
    ) {
      position++
    }

    items.splice(position, 0, card)
  }

  return items
}
