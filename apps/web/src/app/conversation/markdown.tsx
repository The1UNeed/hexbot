import 'katex/dist/katex.min.css'

import { Copy } from 'lucide-react'
import { isValidElement, memo, type ReactElement, type ReactNode } from 'react'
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
 * Parsed messages by text, newest last. Switching back to a chat draws its
 * messages without parsing them again; the elements hold no state of their own.
 */
const parsed = new Map<string, ReactElement>()
const PARSED = 400

export const Markdown = memo(function Markdown({
  streaming = false,
  text
}: {
  /** Text still being written: each revision is drawn once, so none is kept. */
  streaming?: boolean
  text: string
}) {
  let element = parsed.get(text)

  if (element) {
    parsed.delete(text)
  } else {
    // react-markdown's sync renderer is a plain function of its options.
    element = ReactMarkdown({
      children: mathDelimiters(text),
      components: markdownComponents,
      rehypePlugins,
      remarkPlugins,
      urlTransform
    })

    if (streaming) {
      return element
    }

    if (parsed.size >= PARSED) {
      parsed.delete(parsed.keys().next().value!)
    }
  }

  parsed.set(text, element)

  return element
})
