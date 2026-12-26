// Quotes: a message, or part of one, the user refers to in the next message.
// Shared by the desktop's composer and the phone's. A quote waits above the
// composer like a comment on a file and goes ahead of the user's words as a
// Markdown quote that names who said it, so the bot reads what it is about.

import type { FileComment } from './file-comments'
import { previewLine } from './preview'

/** Who said the quoted words. */
export interface Speaker {
  name: string
  /** A bot's handle, in a room: a reply to a bot is for that bot. */
  handle?: string
}

/** The bot still has the message, so replying to a long one sends only its start. */
const REPLY_MAX = 300
const SELECTION_MAX = 4000

/**
 * A handle the daemon calls, by its rule (`typed_handles` in rooms.rs): after
 * anything but a word, so also inside a path, where `splitMentions` sees none.
 */
const CALLED = /(?<![\p{L}\p{N}_-])@([\p{L}\p{N}_-]+)/gu

export const clip = (text: string, most: number) =>
  text.length > most ? `${text.slice(0, most - 1).trimEnd()}…` : text

/**
 * Words of a message as a quote for the next one. A bot named in them reads
 * as its name, never as `@handle`: quoting a mention must not call that bot.
 */
export function quoteOf(
  from: Speaker,
  words: string,
  nameOf: (handle: string) => string | undefined
): Omit<FileComment, 'id'> {
  const quote = words
    .trim()
    .replace(CALLED, (mention, handle: string) => nameOf(handle.toLowerCase()) ?? mention)

  return { ...from, message: true, note: '', quote: clip(quote, SELECTION_MAX) }
}

/** The start of a whole message, on one line, for a reply to it. */
export const replyWords = (text: string) => clip(previewLine(ownWords(text)), REPLY_MAX)

/**
 * The user's words with their quotes ahead of them. In a room a quoted bot is
 * mentioned, so it answers, unless the words already mention one of its `bots`.
 */
export function withQuotes(text: string, quotes: FileComment[], bots: string[] = []): string {
  const addressed = [...text.matchAll(CALLED)].some(([, handle]) =>
    bots.includes(handle!.toLowerCase())
  )

  const blocks = quotes.map(({ handle, name, quote = '' }) =>
    [handle && !addressed ? `@${handle}` : `**${name}**`, ...quote.split('\n')]
      .map(line => `> ${line}`.trimEnd())
      .join('\n')
  )

  return [...blocks, text].join('\n\n')
}

const QUOTE = /^> (?:\*\*(.+)\*\*|@([\w-]+))\n((?:>.*(?:\n|$))+)\n*/

/** A sent message's quotes and the words after them, for a client that draws them itself. */
export function splitQuotes(text: string): {
  quotes: { handle?: string; name: string; text: string }[]
  text: string
} {
  const quotes: { handle?: string; name: string; text: string }[] = []
  let rest = text

  for (let match = QUOTE.exec(rest); match; match = QUOTE.exec(rest)) {
    quotes.push({
      handle: match[2],
      name: match[1] ?? match[2]!,
      text: match[3]!.replace(/^> ?/gm, '').trim()
    })
    rest = rest.slice(match[0].length)
  }

  return { quotes, text: rest }
}

/** A sent message with the bots its quotes mention by name, for a client that draws them itself. */
export const nameQuotes = (text: string, nameOf: (handle: string) => string | undefined) =>
  splitQuotes(text).quotes.reduce(
    (shown, { handle }) =>
      handle ? shown.replace(`> @${handle}\n`, () => `> **${nameOf(handle) ?? handle}**\n`) : shown,
    text
  )

/** A message without the quotes it opens with. */
export const ownWords = (text: string) => splitQuotes(text).text || text
