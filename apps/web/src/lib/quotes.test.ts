import { describe, expect, it } from 'vitest'

import { type FileComment, withComments } from './file-comments'
import { nameQuotes, ownWords, quoteOf, replyWords, splitQuotes } from './quotes'

const nameOf = (handle: string) => ({ fox: 'Fox', owl: 'Owl' })[handle]

const said = (name: string, words: string, handle?: string): FileComment => ({
  ...quoteOf({ handle, name }, words, nameOf),
  id: words
})

describe('quotes', () => {
  it('go ahead of your words, each naming who said it, and read back the same', () => {
    const text = withComments('Which is cheaper?', [
      said('Owl', ' The ferry costs $24.\n\nThe bus is $3. '),
      { id: 'c', name: 'plan.md', note: 'Shorter' },
      said('Me', 'I prefer the bus')
    ])

    expect(text).toBe(
      '> **Owl**\n> The ferry costs $24.\n>\n> The bus is $3.\n\n' +
        '> **Me**\n> I prefer the bus\n\n' +
        'Which is cheaper?\n\nMy comments:\n1. plan.md: Shorter\n\n' +
        'Where a comment asks for a change, edit the file in place.'
    )
    expect(splitQuotes(text)).toEqual({
      quotes: [
        { handle: undefined, name: 'Owl', text: 'The ferry costs $24.\n\nThe bus is $3.' },
        { handle: undefined, name: 'Me', text: 'I prefer the bus' }
      ],
      text: text.slice(text.indexOf('Which'))
    })
  })

  it('call the bot they quote in a room, unless your words call another, and never one named inside', () => {
    const quote = said('Owl', 'Ask @fox about lib/@fox/a, or me@owl.com.', 'owl')
    const bots = ['fox', 'owl']
    expect(withComments('What does @types/node do?', [quote], bots)).toBe(
      '> @owl\n> Ask Fox about lib/Fox/a, or me@owl.com.\n\nWhat does @types/node do?'
    )
    expect(nameQuotes(withComments('Can you?', [quote], bots), nameOf)).toMatch(/^> \*\*Owl\*\*\n/)
    expect(withComments('@fox can you?', [quote], bots)).toMatch(/^> \*\*Owl\*\*\n/)
    expect(withComments('Is lib/@fox/a yours?', [quote], bots)).toMatch(/^> \*\*Owl\*\*\n/)
  })

  it('leave a quote you typed yourself alone', () => {
    const typed = '> just a line\n\nHello'
    expect(splitQuotes(typed)).toEqual({ quotes: [], text: typed })
  })

  it('a reply takes the start of the message, without the quotes it opens with', () => {
    expect(replyWords('> **Owl**\n> Old words\n\n**New** words\n- one')).toBe('New words one')
    expect(replyWords('word '.repeat(200))).toHaveLength(300)
    expect(ownWords('> **Owl**\n> Only a quote')).toBe('> **Owl**\n> Only a quote')
  })
})
