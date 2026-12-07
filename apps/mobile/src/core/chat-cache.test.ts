import { describe, expect, it } from 'vitest'

import { afterEarlier, afterRead, cursorFor, fingerprint, hasEarlierRows, keep, newestPart, prefetchOrder, READ_AHEAD, readAhead, trimmed, WHOLE, type HeldRows } from './chat-cache'
import type { Bot } from './types'

const row = (text: string) => ({ role: 'assistant', row_id: text, text })
const whole = (rows: unknown[], touched = 0, cursor = 'c'): HeldRows => ({ rows, cursor, complete: true, touched })

describe('a chat held for switching', () => {
  it('appends only a delta read with the cursor it sent, and replaces on a full read', () => {
    const held = whole([row('One')], 1, 'c1')

    const appended = afterRead(held, { messages: [row('Two')], history_cursor: 'c2', history_delta: true }, 'c1', 2)
    expect(appended).toEqual({ rows: [row('One'), row('Two')], cursor: 'c2', complete: true, touched: 2 })

    // The daemon could not use the cursor: everything came again.
    const replaced = afterRead(held, { messages: [row('Again')], history_cursor: 'c3', history_delta: false }, 'c1', 3)
    expect(replaced.rows).toEqual([row('Again')])

    // Nothing was sent, so nothing is appended to.
    expect(afterRead(held, { messages: [row('All')], history_delta: true }, undefined, 4).rows).toEqual([row('All')])
  })

  it('sends a cursor for only part of a history just to read ahead', () => {
    const part: HeldRows = { rows: [row('Late')], cursor: 'c', complete: false, touched: 0 }

    expect(cursorFor(part)).toBeUndefined()
    expect(cursorFor(part, true)).toBe('c')
    expect(cursorFor(whole([row('All')]))).toBe('c')
    expect(cursorFor(undefined, true)).toBeUndefined()
  })

  it('keeps whole histories for the chats opened last and the newest part of the rest', () => {
    const big = Array.from({ length: 600 }, (_, index) => row(`m${index}`))
    const map = new Map<string, HeldRows>()

    for (let index = 0; index < 6; index++) keep(map, `chat${index}`, whole(big, index))

    const kept = [...map].map(([id, item]) => [id, item.complete, item.rows.length])
    expect(kept.filter(([, complete]) => complete).map(([id]) => id)).toEqual(['chat2', 'chat3', 'chat4', 'chat5'])
    expect(map.get('chat0')!.rows).toEqual(newestPart(big))
    expect(map.get('chat0')!.rows.at(-1)).toEqual(row('m599'))
  })

  it('leaves small whole chats whole, however many', () => {
    const map = new Map<string, HeldRows>()

    for (let index = 0; index < 8; index++) keep(map, `chat${index}`, whole([row(`m${index}`)], index))

    expect([...map.values()].every(item => item.complete && item.fits)).toBe(true)
  })

  it('reads the primary bot first, then the list order, and notices a bot that wrote', () => {
    const bot = (name: string, extra: Partial<Bot> = {}) =>
      ({ name, last_activity_at: 1, sections_recent: [], status: 'idle', ...extra }) as unknown as Bot

    expect(prefetchOrder([bot('a'), bot('b', { primary: true }), bot('c')]).map(b => b.name)).toEqual(['b', 'a', 'c'])
    expect(fingerprint(bot('a'))).not.toBe(fingerprint(bot('a', { last_activity_at: 2 })))
    expect(fingerprint(bot('a'))).not.toBe(fingerprint(bot('a', { status: 'working' })))
  })

  it('reads ahead the primary bot and the next few, plus any chat it already holds', () => {
    const bots = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(name => ({ name, primary: name === 'f' }) as Bot)
    const names = readAhead(bots, bot => bot.name === 'h').map(bot => bot.name)
    expect(names).toEqual(['f', 'a', 'b', 'c', 'd', 'h'])
    expect(names.length).toBe(READ_AHEAD + 1)
  })
})

describe('a long chat read a page at a time', () => {
  it('holds the newest rows with the page before them, and takes deltas on them', () => {
    const tail = afterRead(undefined, { messages: [row('New')], history_cursor: 'c1', history_before: 'b1' }, undefined, 1)
    expect(tail).toMatchObject({ complete: false, before: 'b1', cursor: 'c1' })
    expect(hasEarlierRows(tail)).toBe(true)
    // Newest rows with a page back can take what follows them, on open too.
    expect(cursorFor(tail)).toBe('c1')
    const next = afterRead(tail, { messages: [row('Newer')], history_cursor: 'c2', history_delta: true }, 'c1', 2)
    expect(next).toMatchObject({ complete: false, before: 'b1', cursor: 'c2' })
    expect(next.rows).toEqual([row('New'), row('Newer')])
    // Too much since: the daemon sends the newest rows again with their own page back.
    const late = afterRead(next, { messages: [row('Latest')], history_cursor: 'c3', history_delta: false, history_before: 'b2' }, 'c2', 3)
    expect(late).toMatchObject({ rows: [row('Latest')], before: 'b2', complete: false })
  })
  it('puts the page before in front, whole once nothing is left', () => {
    const tail: HeldRows = { rows: [row('New')], cursor: 'c', complete: false, before: 'b1', touched: 1 }
    const more = afterEarlier(tail, { messages: [row('Mid')], history_before: 'b0' })
    expect(more).toMatchObject({ rows: [row('Mid'), row('New')], before: 'b0', complete: false })
    const all = afterEarlier(more, { messages: [row('Old')], history_before: null })
    expect(all.rows).toEqual([row('Old'), row('Mid'), row('New')])
    expect(all.complete).toBe(true)
    expect(all.before).toBeUndefined()
    expect(hasEarlierRows(all)).toBe(false)
  })
  it('forgets the page back once trimming takes rows from the front', () => {
    const tail: HeldRows = { rows: [row('A'), row('B')], cursor: 'c', complete: false, before: 'b', touched: 1 }
    const cut = trimmed(tail, [row('B')])
    expect(cut.before).toBeUndefined()
    // Neither whole nor able to page back: the next read starts from the newest rows.
    expect(cursorFor(cut)).toBeUndefined()
    // Rows that fit keep their page back.
    const map = new Map<string, HeldRows>()
    keep(map, 'chat', tail)
    expect(map.get('chat')?.before).toBe('b')
    // Rows past the budget keep it too while the chat is among the latest:
    // Load earlier puts pages in front of an open chat's rows.
    const big = { role: 'tool', text: 'x'.repeat(600 * 1024) }
    keep(map, 'chat', { ...tail, rows: [big, row('C')] })
    expect(map.get('chat')).toMatchObject({ rows: [big, row('C')], before: 'b' })
    // Chats opened since push it out of the latest few: then only its newest part stays.
    for (let index = 0; index < WHOLE; index++)
      keep(map, `later${index}`, { ...tail, rows: [big, row('D')], touched: 2 + index })
    expect(map.get('chat')).toMatchObject({ rows: [row('C')], complete: false })
    expect(map.get('chat')?.before).toBeUndefined()
  })
})
