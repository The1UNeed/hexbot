import { expect, it } from 'vitest'

import type { ApprovalRequest, Message } from '../../lib/types'

import { placeCards } from './timeline'

const message = (id: string, at: number, patch: Partial<Message> = {}) => ({
  at,
  index: 0,
  kind: 'message' as const,
  message: { id, role: 'assistant', text: id, toolCalls: [], ...patch } as unknown as Message
})

const card = (requestId: string, at: number, patch: Partial<ApprovalRequest> = {}) => ({
  approval: { choices: [], receivedAt: at, requestId, sessionId: 's', ...patch } as ApprovalRequest,
  at,
  kind: 'approval' as const
})

const order = (items: ReturnType<typeof placeCards>) =>
  items.map(item =>
    item.kind === 'message'
      ? item.message.id
      : item.kind === 'approval'
        ? item.approval.requestId
        : item.clarify.requestId
  )

it('puts a card under the message that asked it, whatever the clocks say', () => {
  const messages = [message('asked', 50, { fragmentIds: ['f'] }), message('next', 60)]

  // This device's clock is far ahead of the daemon's, then far behind it.
  for (const at of [9_000, 1]) {
    expect(order(placeCards(messages, [card('card', at, { messageId: 'f' })]))).toEqual([
      'asked',
      'card',
      'next'
    ])
  }
})

it('keeps a card in its own turn when the message that asked it is not shown', () => {
  const messages = [
    message('before', 10, { turnId: 'one' }),
    message('first', 20, { turnId: 'two' }),
    message('second', 40, { turnId: 'two' }),
    message('after', 50, { turnId: 'three' })
  ]

  const placed = (at: number) =>
    order(placeCards(messages, [card('card', at, { messageId: 'gone', turnId: 'two' })]))

  expect(placed(30)).toEqual(['before', 'first', 'card', 'second', 'after'])
  expect(placed(9_000)).toEqual(['before', 'first', 'second', 'card', 'after'])
})

it('never moves a message, even one whose time is out of order', () => {
  const messages = [message('a', 30), message('b', 10), message('c', 0), message('d', 20)]

  expect(order(placeCards(messages, [])).join('')).toBe('abcd')
  expect(
    order(placeCards(messages, [card('x', 25)]))
      .filter(id => id !== 'x')
      .join('')
  ).toBe('abcd')
})
