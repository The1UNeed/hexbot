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

const REFERENCE_DEF =
  /^(?:[ \t>]|(?:[*+-]|\d{1,9}[.)])[ \t])*\[(?:\\[^\r\n]|\\(?=\r?\n)|[^[\]\\\r\n]|\r?\n(?![ \t]*(?:\r?\n|$))){1,999}\]:/m

const FOOTNOTE_REF = /\[\^[^\]\s]+\]/
const BLANK_LINE = /^[ \t]*$/
const LIST_ITEM_START = /^ {0,3}(?:[*+-]|\d{1,9}[.)])(?:$|[ \t])/
const LIST_CONTINUATION = /^(?:[ \t]|[*+-](?:$|[ \t])|\d{1,9}[.)](?:$|[ \t]))/
const BLOCKQUOTE_LIST = /^ {0,3}>(?:[ \t]*>)*[ \t]*(?:[*+-]|\d{1,9}[.)])(?:$|[ \t])/
const PARTIAL_ORDERED_ITEM = /^ {0,3}\d{1,9}$/
const INDENTED_CODE = /^(?: {4}| {0,3}\t)/
const BACKTICK_OPEN = /^(`{3,})[^`]*$/
const TILDE_OPEN = /^(~{3,})/
const DOLLAR_OPEN = /^(\${2,})[^$]*$/
const LIST_FENCE_LINE = /^(?:[ \t>]|(?:[*+-]|\d{1,9}[.)])[ \t])*(?:`{3,}|~{3,}|\${2,})/

const LIST_MARKER_FENCE =
  /^ {0,3}(?:[*+-]|\d{1,9}[.)])[ \t]+(?:(?:[*+-]|\d{1,9}[.)])[ \t]+)*(?:`{3,}|~{3,}|\${2,})/

const HTML_BLOCK_START =
  /^(?:[ \t>]|(?:[*+-]|\d{1,9}[.)])[ \t])*<(?:!--|\?|![A-Za-z]|!\[CDATA\[|\/?[A-Za-z][A-Za-z0-9-]*(?:$|[\t />]))/

const MATH_CODE_SPLIT = /`|~~~|\]\(/
const INLINE_DOLLAR_FENCE = /\\\(\$+\\\)/
const BRACKET_OPEN_DOLLAR = /\\\[[ \t]*\$+[ \t]*(?:$|\\\])/
const CLEAN_BRACKET_OPEN = /^ {0,3}\\\[(?:[^\\]|\\[^[\]])*$/
const CLEAN_BRACKET_BODY = /^(?:[^\\]|\\[^[\]])*\\?$/
const CLEAN_BRACKET_CLOSE = /^(?: {0,3}|(?![ \t>]*\\\])(?:[^\\]|\\[^[\]])+)\\\][ \t]*$/

interface OpenFence {
  char: '$' | '`' | '~'
  len: number
}

/** Detects a top-level fenced code block (```` ``` ```` / `~~~`) or flow math (`$$`) opener. */
function detectTopLevelFence(rawLine: string): OpenFence | null {
  if (INDENTED_CODE.test(rawLine)) {
    return null
  }

  const rest = rawLine.replace(/^ {0,3}/, '')
  const backtick = BACKTICK_OPEN.exec(rest)

  if (backtick) {
    return { char: '`', len: backtick[1]!.length }
  }

  const tilde = TILDE_OPEN.exec(rest)

  if (tilde) {
    return { char: '~', len: tilde[1]!.length }
  }

  const dollar = DOLLAR_OPEN.exec(rest)

  if (dollar) {
    return { char: '$', len: dollar[1]!.length }
  }

  return null
}

function isListFenceLine(rawLine: string, inList: boolean): boolean {
  return inList ? LIST_FENCE_LINE.test(rawLine) : LIST_MARKER_FENCE.test(rawLine)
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
 * indented code blocks, tables, or documents with raw HTML blocks/comments,
 * reference definitions, or footnotes.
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
      const trimmed = rawLine.replace(/^ {0,3}/, '')

      if (fence.char === '$') {
        if (
          INLINE_DOLLAR_FENCE.test(rawLine) ||
          rawLine.includes('\\[') ||
          rawLine.includes('```') ||
          rawLine.includes('~~~')
        ) {
          break
        }

        if (isClosingFence(trimmed, '$', fence.len)) {
          fence = null
        }
      } else if (isClosingFence(trimmed, fence.char, fence.len)) {
        if (trimmed.startsWith(fence.char.repeat(6))) {
          break
        }

        fence = null
      } else if (rawLine.includes(fence.char.repeat(3))) {
        break
      }

      contentEnd = lineEnd
      pos = nextPos

      continue
    }

    if (bracketDepth > 0) {
      if (
        HTML_BLOCK_START.test(rawLine) ||
        LIST_FENCE_LINE.test(rawLine) ||
        MATH_CODE_SPLIT.test(rawLine) ||
        INLINE_DOLLAR_FENCE.test(rawLine)
      ) {
        break
      }

      if (CLEAN_BRACKET_CLOSE.test(rawLine)) {
        bracketDepth = 0
        block.kind = 'other'
      } else if (!CLEAN_BRACKET_BODY.test(rawLine)) {
        break
      }

      contentEnd = lineEnd
      pos = nextPos

      continue
    }

    if (BLANK_LINE.test(rawLine)) {
      if (block.kind !== 'none') {
        if ((block.kind === 'indented' || block.kind === 'list') && INDENTED_CODE.test(rawLine)) {
          contentEnd = lineEnd
        }

        sawBlank = true
      }

      pos = nextPos

      continue
    }

    if (sawBlank) {
      const continues =
        (block.kind === 'list' &&
          (LIST_CONTINUATION.test(rawLine) ||
            BLOCKQUOTE_LIST.test(rawLine) ||
            (nextPos === text.length && PARTIAL_ORDERED_ITEM.test(rawLine)))) ||
        (block.kind === 'indented' &&
          (INDENTED_CODE.test(rawLine) ||
            LIST_ITEM_START.test(rawLine) ||
            BLOCKQUOTE_LIST.test(rawLine)))

      if (!continues) {
        blocks.push(text.slice(blockStart, contentEnd))
        blockStart = pos
        block.kind = 'none'
      }

      sawBlank = false
    }

    // Conservatively stop splitting at raw HTML blocks/comments, list-scoped fences,
    // or inline math that rewrites to a pure `$` fence so earlier blocks stay cached safely.
    if (
      ((block.kind === 'list' || !INDENTED_CODE.test(rawLine)) && HTML_BLOCK_START.test(rawLine)) ||
      isListFenceLine(rawLine, block.kind === 'list') ||
      INLINE_DOLLAR_FENCE.test(rawLine)
    ) {
      break
    }

    const opened = detectTopLevelFence(rawLine)

    if (opened) {
      if (opened.char === '$') {
        if (
          rawLine.includes('\\(') ||
          rawLine.includes('\\[') ||
          rawLine.includes('```') ||
          rawLine.includes('~~~')
        ) {
          break
        }
      } else if (
        opened.len >= 6 ||
        rawLine.replace(/^ {0,3}/, '').slice(opened.len).includes(opened.char.repeat(3))
      ) {
        break
      }

      fence = opened

      if (block.kind === 'none' || block.kind === 'indented') {
        block.kind = 'other'
      }
    } else {
      if (rawLine.includes('```') || rawLine.includes('~~~')) {
        break
      }

      if (block.kind === 'none' || (block.kind === 'indented' && !INDENTED_CODE.test(rawLine))) {
        block.kind = LIST_ITEM_START.test(rawLine)
          ? 'list'
          : INDENTED_CODE.test(rawLine)
            ? 'indented'
            : 'other'
      } else if (block.kind === 'other') {
        if (LIST_ITEM_START.test(rawLine)) {
          block.kind = 'list'
        } else if (INDENTED_CODE.test(rawLine)) {
          block.kind = 'indented'
        }
      }

      if (
        rawLine.includes('\\[') &&
        (MATH_CODE_SPLIT.test(rawLine) || BRACKET_OPEN_DOLLAR.test(rawLine))
      ) {
        break
      }

      bracketDepth = scanBracketMathLine(rawLine, bracketDepth)

      if (
        bracketDepth > 0 &&
        (block.kind === 'list' ||
          block.kind === 'indented' ||
          bracketDepth > 1 ||
          !CLEAN_BRACKET_OPEN.test(rawLine))
      ) {
        break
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
