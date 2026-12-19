import 'katex/dist/katex.min.css'

import { Copy } from 'lucide-react'
import { Fragment, isValidElement, memo, type ReactElement, type ReactNode } from 'react'
import ReactMarkdown, { type Components, defaultUrlTransform, type Options } from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'

import { cn } from '../../lib/cn'
import { mathDelimiters } from '../../lib/math'
import { tagOf } from '../../lib/tags'

import { MessageLink, remarkMentions } from './tags'

/** Inline code: a small chip in the sentence. Fenced blocks go through `Pre`. */
function InlineCode({ children }: { children?: ReactNode }) {
  return (
    <code className="rounded-[5px] bg-foreground/8 px-1.5 py-0.5 font-mono text-[0.9em]">
      {children}
    </code>
  )
}

/**
 * A fenced block, with or without a language: the `pre` is the signal, so a
 * plain ``` block is a block too and never a row of inline chips.
 */
function Pre({ children }: { children?: ReactNode }) {
  const code = isValidElement<{ children?: ReactNode; className?: string }>(children)
    ? children.props
    : { children, className: '' }

  return <CodeBlock className={code.className}>{code.children}</CodeBlock>
}

function CodeBlock({ children, className }: { children?: ReactNode; className?: string }) {
  const language = /language-([^ ]+)/.exec(className ?? '')?.[1]
  const text = String(children ?? '').replace(/\n$/, '')

  // The language sits in a quiet header when there is one; a bare block keeps
  // only the copy button, floating in its corner until hovered.
  return (
    <div className="group/code relative my-3 overflow-hidden rounded-[14px] bg-background/70">
      {language ? (
        <div className="px-3 pt-2 text-[length:var(--text-meta)] text-muted">{language}</div>
      ) : null}
      <button
        aria-label="Copy code"
        className="hex-focus absolute top-1.5 right-1.5 grid size-6 place-items-center rounded-full text-muted opacity-0 transition-[opacity,background-color,color] duration-[var(--hex-motion-fast)] group-hover/code:opacity-100 hover:bg-surface-2 hover:text-foreground focus-visible:opacity-100 touch:opacity-100"
        onClick={() => void navigator.clipboard.writeText(text)}
        type="button"
      >
        <Copy size={12} />
      </button>
      <pre
        className={cn(
          'overflow-auto px-3 pb-2.5 font-mono text-[length:var(--text-secondary)] leading-relaxed',
          language ? 'pt-1' : 'pt-2.5'
        )}
      >
        <code>{text}</code>
      </pre>
    </div>
  )
}

const markdownComponents: Components = {
  // A link that names a page, a bot, a file or a place in Hexbot is a tag (tags.tsx).
  a: MessageLink,
  code: InlineCode,
  pre: Pre,
  table: props => (
    <div className="overflow-x-auto">
      <table className="my-3 w-full border-collapse" {...props} />
    </div>
  ),
  // Tints of the text colour, not surface greys, so a table sits on any bubble:
  // a bot's wash or your own inverted one.
  td: props => <td className="border border-current/15 p-2" {...props} />,
  th: props => <th className="border border-current/15 bg-current/6 p-2 text-left" {...props} />
}

// A lone $ is too often money, so math needs $$ (or the \( \) and \[ \] mathDelimiters converts).
const remarkPlugins: Options['remarkPlugins'] = [
  remarkGfm,
  [remarkMath, { singleDollarTextMath: false }],
  remarkMentions
]

/** Tag targets (`hexbot:room/…`, a file's path) pass; any other link keeps the usual rules. */
const urlTransform: Options['urlTransform'] = url => (tagOf(url) ? url : defaultUrlTransform(url))

const rehypePlugins: Options['rehypePlugins'] = [rehypeKatex]

/**
 * Parsed messages and completed streamed blocks by text, newest last.
 * Switching back to a chat draws its messages without parsing them again;
 * the elements hold no state of their own.
 */
const parsed = new Map<string, ReactElement>()
const PARSED = 400

const REFERENCE_DEF = /^[ \t]{0,3}\[[^\]\n]+\]:/m
const FOOTNOTE_REF = /\[\^[^\]\s]+\]/
const BLANK_LINE = /^[ \t]*$/
const LIST_ITEM_START = /^ {0,3}(?:[*+-]|\d{1,9}[.)])(?:$|[ \t])/
const LIST_CONTINUATION = /^(?:[ \t]|[*+-](?:$|[ \t])|\d{1,9}(?:$|[.)](?:$|[ \t])))/
const INDENTED_CODE = /^(?: {4}|\t)/
const LIST_MARKER_STEP = /^ {0,3}(?:[*+-]|\d{1,9}[.)])[ \t]/
const BACKTICK_OPEN = /^(`{3,})[^`]*$/
const TILDE_OPEN = /^(~{3,})/
const DOLLAR_OPEN = /^(\${2,})[^$]*$/

interface OpenFence {
  char: '$' | '`' | '~'
  inList: boolean
  len: number
}

/** Detects a fenced code block (```` ``` ```` / `~~~`) or flow math (`$$`) opener at line start or after a list marker. */
function detectOpeningFence(
  rawLine: string,
  inList: boolean
): { fence: OpenFence; startedList: boolean } | null {
  let rest = rawLine
  let startedList = false

  if (inList) {
    rest = rest.trimStart()

    while (true) {
      const marker = LIST_MARKER_STEP.exec(rest)

      if (!marker) {
        break
      }

      rest = rest.slice(marker[0].length).trimStart()
    }
  } else {
    if (INDENTED_CODE.test(rest)) {
      return null
    }

    while (true) {
      const marker = LIST_MARKER_STEP.exec(rest)

      if (!marker) {
        break
      }

      startedList = true
      rest = rest.slice(marker[0].length)
    }

    if (INDENTED_CODE.test(rest)) {
      return null
    }

    rest = rest.replace(/^ {0,3}/, '')
  }

  const backtick = BACKTICK_OPEN.exec(rest)

  if (backtick) {
    return {
      fence: { char: '`', inList: inList || startedList, len: backtick[1]!.length },
      startedList
    }
  }

  const tilde = TILDE_OPEN.exec(rest)

  if (tilde) {
    return {
      fence: { char: '~', inList: inList || startedList, len: tilde[1]!.length },
      startedList
    }
  }

  const dollar = DOLLAR_OPEN.exec(rest)

  if (dollar) {
    return {
      fence: { char: '$', inList: inList || startedList, len: dollar[1]!.length },
      startedList
    }
  }

  return null
}

/** Tracks unescaped `\[` / `\]` display-math depth outside inline code spans and link URLs. */
function scanBracketMathLine(line: string, bracketDepth: number): number {
  let depth = bracketDepth
  let index = 0

  while (index < line.length) {
    const ch = line[index]!

    if (depth > 0) {
      if (ch === '\\') {
        const next = line[index + 1]

        if (next === '[') {
          depth += 1
        } else if (next === ']') {
          depth = Math.max(0, depth - 1)
        }

        index += 2

        continue
      }

      index += 1

      continue
    }

    // Outside math blocks, skip inline code spans (`...`, ``...``, etc.).
    if (ch === '`') {
      let ticks = 1

      while (line[index + ticks] === '`') {
        ticks += 1
      }

      const close = line.indexOf('`'.repeat(ticks), index + ticks)
      index = close >= 0 ? close + ticks : index + ticks

      continue
    }

    // Skip Markdown link destinations `](...)` so escaped brackets inside URLs don't open math.
    if (ch === ']' && line[index + 1] === '(') {
      index += 2

      while (index < line.length) {
        if (line[index] === '\\') {
          index += 2

          continue
        }

        if (line[index] === ')' || line[index] === ' ' || line[index] === '\t') {
          index += 1

          break
        }

        index += 1
      }

      continue
    }

    if (ch === '\\') {
      const next = line[index + 1]

      if (next === '[') {
        depth += 1
      } else if (next === ']') {
        depth = Math.max(0, depth - 1)
      }

      index += 2

      continue
    }

    index += 1
  }

  return depth
}

function isClosingFence(trimmed: string, char: '$' | '`' | '~', len: number): boolean {
  let count = 0

  while (count < trimmed.length && trimmed[count] === char) {
    count += 1
  }

  if (count < len) {
    return false
  }

  for (let index = count; index < trimmed.length; index += 1) {
    const ch = trimmed[index]

    if (ch !== ' ' && ch !== '\t') {
      return false
    }
  }

  return true
}

/**
 * Splits streaming Markdown into completed top-level blocks followed by the
 * active trailing block. Never splits inside fenced code blocks, display math
 * (`$$` or `\[...\]`), lists (including loose items and indented continuations),
 * indented code blocks, tables, or documents with reference definitions/footnotes.
 */
export function splitStreamingBlocks(text: string): string[] {
  if (!text.includes('\n\n') && !text.includes('\r\n\r\n')) {
    return [text]
  }

  if (REFERENCE_DEF.test(text) || FOOTNOTE_REF.test(text)) {
    return [text]
  }

  const blocks: string[] = []
  let blockStart = 0
  let contentEnd = 0
  const block: { kind: 'indented' | 'list' | 'none' | 'other' } = { kind: 'none' }
  let sawBlank = false
  let fence: OpenFence | null = null
  let bracketDepth = 0

  let pos = 0

  while (pos < text.length) {
    const nl = text.indexOf('\n', pos)
    const nextPos = nl === -1 ? text.length : nl + 1
    const lineEnd = nl === -1 ? text.length : nl > pos && text[nl - 1] === '\r' ? nl - 1 : nl
    const rawLine = text.slice(pos, lineEnd)

    if (fence) {
      const trimmed = fence.inList ? rawLine.trimStart() : rawLine.replace(/^ {0,3}/, '')

      if (isClosingFence(trimmed, fence.char, fence.len)) {
        fence = null
      }

      contentEnd = lineEnd
      pos = nextPos

      continue
    }

    if (bracketDepth > 0) {
      bracketDepth = scanBracketMathLine(rawLine, bracketDepth)
      contentEnd = lineEnd
      pos = nextPos

      continue
    }

    if (BLANK_LINE.test(rawLine)) {
      if (block.kind !== 'none') {
        sawBlank = true
      }

      pos = nextPos

      continue
    }

    if (sawBlank) {
      const continues =
        (block.kind === 'list' && LIST_CONTINUATION.test(rawLine)) ||
        (block.kind === 'indented' && INDENTED_CODE.test(rawLine))

      if (!continues) {
        blocks.push(text.slice(blockStart, contentEnd))
        blockStart = pos
        block.kind = 'none'
      }

      sawBlank = false
    }

    const opened = detectOpeningFence(rawLine, block.kind === 'list')

    if (opened) {
      fence = opened.fence

      if (opened.startedList) {
        block.kind = 'list'
      } else if (block.kind === 'none') {
        block.kind = 'other'
      }
    } else {
      if (block.kind === 'none') {
        block.kind = LIST_ITEM_START.test(rawLine)
          ? 'list'
          : INDENTED_CODE.test(rawLine)
            ? 'indented'
            : 'other'
      } else if (block.kind === 'other' && LIST_ITEM_START.test(rawLine)) {
        block.kind = 'list'
      }

      if (block.kind !== 'indented') {
        bracketDepth = scanBracketMathLine(rawLine, bracketDepth)
      }
    }

    contentEnd = lineEnd
    pos = nextPos
  }

  blocks.push(text.slice(blockStart))

  return blocks
}

function renderMarkdown(text: string): ReactElement {
  // react-markdown's sync renderer is a plain function of its options.
  return ReactMarkdown({
    children: mathDelimiters(text),
    components: markdownComponents,
    rehypePlugins,
    remarkPlugins,
    urlTransform
  })
}

function cachedMarkdown(text: string): ReactElement {
  let element = parsed.get(text)

  if (element) {
    parsed.delete(text)
  } else {
    element = renderMarkdown(text)

    if (parsed.size >= PARSED) {
      parsed.delete(parsed.keys().next().value!)
    }
  }

  parsed.set(text, element)

  return element
}

const CachedBlock = memo(function CachedBlock({ text }: { text: string }) {
  return cachedMarkdown(text)
})

export const Markdown = memo(function Markdown({
  streaming = false,
  text
}: {
  /** Text still being written: completed blocks reuse `parsed`; the trailing block is never kept. */
  streaming?: boolean
  text: string
}) {
  if (!streaming) {
    return cachedMarkdown(text)
  }

  const blocks = splitStreamingBlocks(text)

  if (blocks.length === 1) {
    return renderMarkdown(text)
  }

  const last = blocks.length - 1

  return (
    <>
      {blocks.slice(0, last).map((block, index) => (
        <CachedBlock key={index} text={block} />
      ))}
      <Fragment key={last}>{renderMarkdown(blocks[last]!)}</Fragment>
    </>
  )
})
