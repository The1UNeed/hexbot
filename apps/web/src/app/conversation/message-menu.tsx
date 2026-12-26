import { Plus } from 'lucide-react'
import { type ReactElement, type ReactNode, useEffect, useRef, useState } from 'react'

import { ContextMenu, type MenuItem } from '../../components/ui/menu'
import { cn } from '../../lib/cn'
import { ownWords, quoteOf, replyWords, type Speaker } from '../../lib/quotes'
import { useBots } from '../../stores/bots'
import { fileCommentsActions } from '../../stores/file-comments'

import { ReactionItems } from './reactions'
import { copyText } from './thread-view'

/** Marks a bubble's words with who said them, for a selection to quote. */
export const saidBy = ({ handle, name }: Speaker) => ({ 'data-handle': handle, 'data-said': name })

/** The part of the selection inside each bubble of `root`, in order. */
function selectedIn(root: Element | null): { node: HTMLElement; range: Range }[] {
  const selection = document.getSelection()

  if (!root || !selection?.rangeCount || selection.isCollapsed) {
    return []
  }

  const whole = selection.getRangeAt(0)

  return [...root.querySelectorAll<HTMLElement>('[data-said]')].flatMap(node => {
    if (!whole.intersectsNode(node)) {
      return []
    }

    const range = document.createRange()
    range.selectNodeContents(node)

    if (whole.compareBoundaryPoints(Range.START_TO_START, range) > 0) {
      range.setStart(whole.startContainer, whole.startOffset)
    }

    if (whole.compareBoundaryPoints(Range.END_TO_END, range) < 0) {
      range.setEnd(whole.endContainer, whole.endOffset)
    }

    return range.toString().trim() ? [{ node, range }] : []
  })
}

/** Puts words above the composer for the next message, ready to type. */
function quote(chat: string, from: Speaker, words: string) {
  fileCommentsActions().add(
    chat,
    quoteOf(from, words, handle => useBots.getState().byName[handle]?.display_name)
  )
  // After a menu has given the focus back.
  requestAnimationFrame(() =>
    document
      .querySelector<HTMLElement>('.hex-composer-dock textarea')
      ?.focus({ preventScroll: true })
  )
}

/** Quotes what is selected in the transcript, one quote per message, and lets the selection go. */
function quoteSelection(chat: string, root: Element | null) {
  const selection = document.getSelection()

  for (const { node, range } of selectedIn(root)) {
    // Only a selection reads as the page shows it, line breaks included.
    selection?.removeAllRanges()
    selection?.addRange(range)
    quote(
      chat,
      { handle: node.dataset.handle, name: node.dataset.said! },
      selection?.toString() ?? ''
    )
  }

  selection?.removeAllRanges()
}

/**
 * Right click on a bubble: a row of emoji on a bot's message, Reply, Copy and
 * what else the message offers. With words of it selected, Reply and Copy
 * take those words. On a touch screen a long press selects text instead.
 */
export function MessageMenu({
  chat,
  children,
  from,
  more = [],
  reactIn,
  row,
  text
}: {
  /** The composer's chat or room. Without it, as where you can only read, there is no Reply. */
  chat?: null | string
  children: ReactElement
  from: Speaker
  more?: MenuItem[]
  /** The chat that keeps reactions, and the message's row in it. */
  reactIn?: string
  row?: string
  text: string
}) {
  const [link, setLink] = useState<null | string>(null)
  // The selection the click landed on. Read before the click: macOS then selects
  // the word under it, and pressing an item lets the selection go.
  const selected = useRef<null | Range>(null)
  const bubble = useRef<HTMLElement>(null)

  if (window.matchMedia?.('(hover: none)').matches) {
    return children
  }

  const reselect = (range: Range) => {
    const selection = document.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }

  const items: MenuItem[] = [
    ...(chat
      ? [
          {
            label: 'Reply',
            onSelect: () => {
              if (selected.current) {
                reselect(selected.current)
                quoteSelection(chat, bubble.current!.closest('[data-transcript]'))
              } else {
                quote(chat, from, replyWords(text))
              }
            }
          }
        ]
      : []),
    {
      label: 'Copy',
      onSelect: () => {
        if (selected.current) {
          reselect(selected.current)
          document.execCommand('copy')
        } else {
          copyText(ownWords(text))
        }
      }
    },
    ...(link ? [{ label: 'Copy link', onSelect: () => copyText(link) }] : []),
    ...more
  ]

  return (
    <ContextMenu
      above={
        reactIn && row ? (
          <div className="mb-1 flex gap-0.5 border-b border-foreground/[0.08] pb-1">
            <ReactionItems messageId={row} sectionId={reactIn} />
          </div>
        ) : null
      }
      items={items}
      onContextMenu={event => {
        const anchor = (event.target as Element).closest<HTMLAnchorElement>('a[href]')
        setLink(anchor && /^https?:/.test(anchor.href) ? anchor.href : null)
        bubble.current = event.currentTarget

        if (!selected.current) {
          document.getSelection()?.removeAllRanges()
        }
      }}
      onPointerDown={event => {
        selected.current = selectedIn(event.currentTarget).length
          ? document.getSelection()!.getRangeAt(0).cloneRange()
          : null
      }}
    >
      {children}
    </ContextMenu>
  )
}

const BUTTON = { height: 32, width: 144 }

/**
 * The transcript column. Selecting words in it shows a plus that adds them to
 * the next message, so the bot knows what you mean.
 */
export function Transcript({
  chat,
  children,
  className
}: {
  /** The composer's chat or room; without it nothing can be quoted. */
  chat?: null | string
  children: ReactNode
  className?: string
}) {
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const [at, setAt] = useState<null | { left: number; top: number }>(null)

  useEffect(() => {
    if (!chat) {
      return
    }

    let pressed = false

    // Under the end of the selection, kept in sight between the header and the composer.
    const place = () => {
      const last = selectedIn(root.current).at(-1)

      if (pressed || !last) {
        setAt(null)

        return
      }

      const rects = last.range.getClientRects()
      const end = rects[rects.length - 1] ?? last.node.getBoundingClientRect()
      const box = root.current!.getBoundingClientRect()
      const dock = document.querySelector('.hex-composer-dock')?.getBoundingClientRect().top

      setAt({
        left: Math.max(8, Math.min(end.right - box.left, box.width - 8) - BUTTON.width),
        top:
          Math.max(64, Math.min(end.bottom + 6, (dock ?? Infinity) - BUTTON.height - 6)) - box.top
      })
    }

    const down = (event: PointerEvent) => {
      if (!button.current?.contains(event.target as Node)) {
        pressed = true
        setAt(null)
      }
    }

    const up = (event: PointerEvent) => {
      pressed = false

      // Once the browser has settled the selection. A right click has its menu.
      if (event.button === 0 && !button.current?.contains(event.target as Node)) {
        requestAnimationFrame(place)
      }
    }

    document.addEventListener('selectionchange', place)
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('pointerup', up, true)
    window.addEventListener('pointercancel', up, true)

    return () => {
      setAt(null)
      document.removeEventListener('selectionchange', place)
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('pointerup', up, true)
      window.removeEventListener('pointercancel', up, true)
    }
  }, [chat])

  return (
    <div className={cn('relative', className)} data-transcript ref={root}>
      {children}
      {chat && at ? (
        <button
          className="hex-glass hex-glass-press hex-focus hex-fade absolute z-10 flex items-center justify-center gap-1.5 rounded-full text-[length:var(--text-meta)] font-medium text-foreground shadow-card select-none"
          onClick={() => {
            quoteSelection(chat, root.current)
            setAt(null)
          }}
          // Keep the selection while the button is pressed.
          onMouseDown={event => event.preventDefault()}
          ref={button}
          style={{ ...at, ...BUTTON }}
          type="button"
        >
          <Plus size={14} />
          Add to message
        </button>
      ) : null}
    </div>
  )
}
