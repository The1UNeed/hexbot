import Placeholder from '@tiptap/extension-placeholder'
import { Markdown } from '@tiptap/markdown'
import { type Editor, EditorContent, useEditor, useEditorState } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import {
  Bold,
  Code,
  Copy,
  Download,
  FileText,
  Italic,
  List,
  ListOrdered,
  MoreHorizontal,
  X
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'

import { Menu } from '../../components/ui/menu'
import { ScrollArea } from '../../components/ui/scroll-area'
import { cn } from '../../lib/cn'
import { errorText } from '../bot-settings/shared'
import { Markdown as MarkdownView } from '../conversation/markdown'

import { ViewSwitch } from './files/file-toolbar'

/** How long typing must pause before the file is saved. */
const SAVE_DELAY = 800

type SaveState = 'error' | 'idle' | 'saved' | 'saving'

const words = (text: string) => (text.match(/[\p{L}\p{N}]+/gu) ?? []).join(' ')

/**
 * Whether the formatted view would lose part of the file: a table, or words
 * (an image's address, raw HTML) the editor drops when it writes it back.
 * Such a file is edited as source only, and read formatted as the chat draws it.
 */
export function loses(original: string, formatted: string): boolean {
  return /^\s*\|.*\|\s*$/m.test(original) || words(original) !== words(formatted)
}

export interface DocumentEditorProps {
  /** What the file is, above it and not part of it. */
  about?: ReactNode
  /** Characters the file may hold; the daemon refuses more. */
  cap?: number
  /** The file name, for downloads and the PDF title. */
  fileName: string
  /** In the side panel, what the bar shows for a plain file instead of "Plain text". */
  label?: ReactNode
  /** In the side panel beside the chat, instead of over the whole window. */
  inline?: boolean
  onClose: () => void
  /** Set to the editor's save, so a caller can flush a pending edit first. */
  flushRef?: { current: (() => Promise<boolean>) | null }
  /** The editor took on a new `value`: what it shows is that version now. */
  onFollow?: () => void
  onSave: (text: string) => Promise<void>
  /** Code and data: edited as plain text, with no formatted view. */
  plain?: boolean
  title: string
  value: string
}

/**
 * Scrolls the nearest scroller just enough that the caret sits clear of its
 * scroll-padding, which `ScrollArea` sets to the floating chrome's height.
 */
function revealCaret(node: HTMLElement, caret: { bottom: number; top: number }): boolean {
  let scroller = node.parentElement

  while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) {
    scroller = scroller.parentElement
  }

  if (!scroller) {
    return false
  }

  const style = getComputedStyle(scroller)
  const box = scroller.getBoundingClientRect()
  const top = box.top + (parseFloat(style.scrollPaddingTop) || 0) + 8
  const bottom = box.bottom - (parseFloat(style.scrollPaddingBottom) || 0) - 8

  if (caret.top < top) {
    scroller.scrollTop -= top - caret.top
  } else if (caret.bottom > bottom) {
    scroller.scrollTop += caret.bottom - bottom
  }

  return true
}

// A round glass button, as every floating control is.
const glassCircle =
  'hex-glass hex-glass-press hex-focus grid size-9 place-items-center rounded-full text-foreground/70 hover:text-foreground'

const toolClass =
  'hex-focus grid h-8 min-w-8 place-items-center rounded-[9px] px-1.5 text-[13px] font-semibold text-muted transition-colors duration-[var(--hex-motion-fast)] hover:bg-foreground/[0.06] hover:text-foreground disabled:pointer-events-none disabled:opacity-40 aria-pressed:bg-foreground/[0.08] aria-pressed:text-foreground'

function Tool({
  active,
  children,
  disabled,
  label,
  onClick
}: {
  active: boolean
  children: ReactNode
  disabled: boolean
  label: string
  onClick: () => void
}) {
  return (
    <button
      aria-label={label}
      aria-pressed={active}
      className={toolClass}
      disabled={disabled}
      onClick={onClick}
      // Keep the selection in the editor while the toolbar is used.
      onMouseDown={event => event.preventDefault()}
      title={label}
      type="button"
    >
      {children}
    </button>
  )
}

function Toolbar({ disabled, editor }: { disabled: boolean; editor: Editor }) {
  const state = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      bold: current.isActive('bold'),
      bullet: current.isActive('bulletList'),
      h1: current.isActive('heading', { level: 1 }),
      h2: current.isActive('heading', { level: 2 }),
      h3: current.isActive('heading', { level: 3 }),
      italic: current.isActive('italic'),
      ordered: current.isActive('orderedList')
    })
  })

  const chain = () => editor.chain().focus()
  const divider = <span aria-hidden className="mx-1.5 h-4 w-px bg-foreground/[0.1]" />

  return (
    <div aria-label="Formatting" className="flex items-center gap-0.5" role="toolbar">
      <Tool
        active={state.bold}
        disabled={disabled}
        label="Bold"
        onClick={() => chain().toggleBold().run()}
      >
        <Bold size={15} strokeWidth={2.4} />
      </Tool>
      <Tool
        active={state.italic}
        disabled={disabled}
        label="Italic"
        onClick={() => chain().toggleItalic().run()}
      >
        <Italic size={15} />
      </Tool>
      {divider}
      {([1, 2, 3] as const).map(level => (
        <Tool
          active={state[`h${level}`]}
          disabled={disabled}
          key={level}
          label={`Heading ${level}`}
          onClick={() => chain().toggleHeading({ level }).run()}
        >
          H{level}
        </Tool>
      ))}
      {divider}
      <Tool
        active={state.bullet}
        disabled={disabled}
        label="Bulleted list"
        onClick={() => chain().toggleBulletList().run()}
      >
        <List size={16} />
      </Tool>
      <Tool
        active={state.ordered}
        disabled={disabled}
        label="Numbered list"
        onClick={() => chain().toggleOrderedList().run()}
      >
        <ListOrdered size={16} />
      </Tool>
    </div>
  )
}

function download(name: string, text: string) {
  const link = document.createElement('a')
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }))

  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"]/g,
    char => ({ '"': '&quot;', '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]!
  )

/**
 * Prints the formatted file from a frame of its own, so the system print
 * dialog offers it alone; Save as PDF is one of its choices on every system.
 */
function printDocument(title: string, html: string) {
  const frame = document.createElement('iframe')

  frame.setAttribute('aria-hidden', 'true')
  frame.style.cssText = 'position:fixed;width:0;height:0;border:0;opacity:0'
  document.body.append(frame)

  const page = frame.contentDocument

  if (!page || !frame.contentWindow) {
    frame.remove()

    return
  }

  page.open()
  page.write(
    `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>
      body{font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#111;max-width:42rem;margin:2.5rem auto;padding:0 1.5rem}
      h1{font-size:1.9em;margin:1.2em 0 .4em}h2{font-size:1.4em;margin:1.1em 0 .4em}h3{font-size:1.15em;margin:1em 0 .3em}
      p,ul,ol,blockquote{margin:.6em 0}ul,ol{padding-left:1.4em}blockquote{border-left:2px solid #ccc;margin-left:0;padding-left:1em;color:#555}
      code{font-family:ui-monospace,Menlo,monospace;font-size:.9em}pre{background:#f4f4f4;padding:.8em;border-radius:6px;white-space:pre-wrap}
      table{border-collapse:collapse;margin:.8em 0}th,td{border:1px solid #ccc;padding:.4em .6em;text-align:left}th{background:#f4f4f4}img{max-width:100%}button[aria-label='Copy code']{display:none}
    </style></head><body>${html}</body></html>`
  )
  page.close()
  frame.contentWindow.focus()
  frame.contentWindow.print()
  // Printing blocks until the dialog closes in most browsers; give the rest a moment.
  setTimeout(() => frame.remove(), 1000)
}

/** Markdown drawn as the chat draws it, as HTML, for printing. */
function formatted(text: string): string {
  const node = document.createElement('div')
  const root = createRoot(node)

  flushSync(() => root.render(<MarkdownView text={text} />))
  const html = node.innerHTML
  root.unmount()

  return html
}

/**
 * A soul or memory file, full window: formatted, edited in place with a few
 * tools, and saved a moment after typing stops and when it closes. The menu
 * shows the Markdown source, copies it, or saves it as Markdown or PDF.
 */
export function DocumentEditor({
  about,
  cap,
  fileName,
  flushRef,
  inline = false,
  label,
  onClose,
  onFollow,
  onSave,
  plain = false,
  title,
  value
}: DocumentEditorProps) {
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [error, setError] = useState<null | string>(null)
  const [length, setLength] = useState(value.length)
  const [copied, setCopied] = useState(false)
  // Set by typing in either view; opening or switching views alone saves nothing.
  const edited = useRef(false)
  const saved = useRef(value)
  // The latest text typed, for the save that runs when the editor goes away.
  const draft = useRef(value)
  const onSaveRef = useRef(onSave)
  onSaveRef.current = onSave
  const onFollowRef = useRef(onFollow)
  onFollowRef.current = onFollow

  // The text it opened on is the version its saves start from.
  useEffect(() => onFollowRef.current?.(), [])
  const timer = useRef<number>(undefined)

  const editor = useEditor({
    autofocus: inline ? false : 'end',
    content: value,
    contentType: 'markdown',
    editorProps: {
      attributes: { 'aria-label': title, class: 'hex-document outline-none' },
      // The caret keeps clear of the floating glass above and below it: the
      // scroller's scroll-padding is the measured height of that chrome.
      // ProseMirror reveals it first, nested and sideways scrollers included,
      // then the page scroller nudges it out from under the chrome.
      handleScrollToSelection: view => {
        requestAnimationFrame(() => {
          if (view.dom.isConnected) {
            revealCaret(view.dom, view.coordsAtPos(view.state.selection.head))
          }
        })

        return false
      }
    },
    extensions: [
      StarterKit.configure({ underline: false }),
      Markdown,
      Placeholder.configure({ placeholder: 'Nothing written yet. Start typing.' })
    ],
    immediatelyRender: true,
    onUpdate: ({ editor: updated, transaction }) => {
      // Focusing sends an update too; only a changed document is an edit.
      if (!transaction.docChanged) {
        return
      }

      edited.current = true
      draft.current = updated.getMarkdown()
      setLength(draft.current.length)
      schedule()
    }
  })

  // Computed once, as the file opens: a file the formatted view would damage opens as source.
  const [sourceOnly, setSourceOnly] = useState(() => plain || loses(value, editor.getMarkdown()))
  const [source, setSource] = useState<null | string>(sourceOnly ? value : null)
  // A file edited as source only still reads formatted, drawn as the chat
  // draws Markdown, until Markdown is chosen to edit it.
  const [reading, setReading] = useState(sourceOnly && !plain)
  // The formatted reading, for printing what it shows.
  const readingRef = useRef<HTMLDivElement>(null)
  // The source text as it was shown, to tell whether switching back needs to reload the editor.
  const shownSource = useRef(source)
  // The source field grows with its text, so the page scroller (and its
  // scroll-padding) keeps the caret clear of the chrome. Chromium does it in
  // CSS (`field-sizing`); Safari and Firefox are sized here.
  const sourceField = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const field = sourceField.current

    if (!field || (typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content'))) {
      return
    }

    const fit = () => {
      field.style.height = 'auto'
      field.style.height = `${field.scrollHeight}px`
    }

    fit()

    if (typeof ResizeObserver === 'undefined') {
      return
    }

    // A narrower panel wraps more lines, and a field first measured in a
    // hidden tab has no height yet: fit again when its width changes.
    let width = field.clientWidth

    const observer = new ResizeObserver(() => {
      if (field.clientWidth !== width) {
        width = field.clientWidth
        fit()
      }
    })

    observer.observe(field)

    return () => observer.disconnect()
  }, [source])

  // Until something is edited, the file is its own text, not the editor's rewrite of it.
  const current = useCallback(
    () => (source !== null ? source : edited.current ? editor.getMarkdown() : saved.current),
    [editor, source]
  )

  const write = useCallback(async () => {
    const text = current()

    if (!edited.current || text === saved.current) {
      return true
    }

    setSaveState('saving')

    try {
      await onSave(text)
      saved.current = text
      setError(null)
      setSaveState('saved')

      return true
    } catch (cause) {
      setError(errorText(cause))
      setSaveState('error')

      return false
    }
  }, [current, onSave])

  // Saves run one after another, each reading the draft when its turn comes, so an
  // earlier save cannot land after a later one.
  const queue = useRef(Promise.resolve(true))
  const writeRef = useRef(write)
  writeRef.current = write

  /** Saves an edit; false when the daemon refused it, so closing keeps the draft. */
  const save = useCallback(() => {
    window.clearTimeout(timer.current)
    queue.current = queue.current.then(() => writeRef.current())

    return queue.current
  }, [])

  const saveRef = useRef(save)

  useEffect(() => {
    if (!flushRef) {
      return
    }

    flushRef.current = save

    return () => {
      flushRef.current = null
    }
  }, [flushRef, save])

  function schedule() {
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => void saveRef.current(), SAVE_DELAY)
  }

  // The bot may change the file while it is open; the editor follows unless
  // it holds an edit not saved yet.
  useEffect(() => {
    if (value === saved.current || (edited.current && draft.current !== saved.current)) {
      return
    }

    edited.current = false
    draft.current = value

    // Both views take the new text, so switching from source back to formatted
    // shows it too. When the formatted view would drop part of it (the bot added
    // a table), the file stays in source from now on, so a later edit cannot
    // lose it; one that was open formatted reads formatted still.
    editor.commands.setContent(value, { contentType: 'markdown', emitUpdate: false })

    if (source !== null || loses(value, editor.getMarkdown())) {
      if (loses(value, editor.getMarkdown())) {
        setSourceOnly(true)

        if (source === null) {
          setReading(true)
        }
      }

      setSource(value)
      shownSource.current = value
    }

    saved.current = value
    setLength(value.length)
    onFollowRef.current?.()
  }, [editor, source, value])

  const close = useCallback(async () => {
    if (await saveRef.current()) {
      onClose()
    }
  }, [onClose])

  useEffect(() => {
    // In the side panel Escape belongs to the chat, and the file saves as it is typed.
    if (inline) {
      return
    }

    const keys = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault()
        void close()
      } else if (event.key === 's' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        void saveRef.current()
      }
    }

    window.addEventListener('keydown', keys)

    return () => window.removeEventListener('keydown', keys)
  }, [close, inline])

  // Leaving without closing (another bot's chat opened) still saves the draft, to
  // this file: the editor never outlives the file it was opened on.
  useEffect(
    () => () => {
      window.clearTimeout(timer.current)

      if (edited.current && draft.current !== saved.current) {
        const text = draft.current
        void queue.current.then(() => onSaveRef.current(text)).catch(() => undefined)
      }
    },
    []
  )

  const toggleSource = () => {
    if (source === null) {
      const text = current()
      shownSource.current = text
      setSource(text)

      return
    }

    if (source !== shownSource.current) {
      editor.commands.setContent(source, { contentType: 'markdown', emitUpdate: false })
    }

    setSource(null)
  }

  const copy = async () => {
    await navigator.clipboard.writeText(current())
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  const item = (icon: ReactNode, label: string) => (
    <span className="flex items-center gap-2.5">
      <span className="text-muted">{icon}</span>
      {label}
    </span>
  )

  const over = cap !== undefined && length > cap

  const status = copied
    ? 'Copied'
    : saveState === 'saving'
      ? 'Saving…'
      : saveState === 'saved'
        ? 'Saved'
        : ''

  // A file the formatting tools would damage switches between reading it and its Markdown.
  const viewSwitch =
    sourceOnly && !plain ? (
      <ViewSwitch
        onChange={mode => setReading(mode === 'formatted')}
        options={[
          { label: 'Formatted', value: 'formatted' },
          { label: 'Markdown', value: 'markdown' }
        ]}
        value={reading ? 'formatted' : 'markdown'}
      />
    ) : null

  const menu = (
    <Menu
      items={[
        ...(viewSwitch
          ? []
          : [
              {
                label: item(
                  source === null ? <Code size={14} /> : <FileText size={14} />,
                  source === null ? 'View source' : 'View formatted'
                ),
                disabled: sourceOnly,
                onSelect: toggleSource
              },
              { label: '', separator: true }
            ]),
        { label: item(<Copy size={14} />, 'Copy'), onSelect: () => void copy() },
        {
          label: item(<Download size={14} />, 'Download'),
          onSelect: () => download(fileName, current())
        },
        ...(plain
          ? []
          : [
              {
                label: item(<FileText size={14} />, 'Download as PDF'),
                onSelect: () => {
                  // A file the editor would damage prints as it reads, from either
                  // view; from Markdown, a copy drawn off the page, so the field stays.
                  if (sourceOnly) {
                    printDocument(title, readingRef.current?.innerHTML ?? formatted(current()))

                    return
                  }

                  if (source !== null) {
                    editor.commands.setContent(source, {
                      contentType: 'markdown',
                      emitUpdate: false
                    })
                  }

                  printDocument(title, editor.getHTML())
                }
              }
            ])
      ]}
      trigger={
        <button aria-label="More" className={inline ? toolClass : glassCircle} type="button">
          <MoreHorizontal size={16} />
        </button>
      }
    />
  )

  const body = (
    <>
      {error ? (
        <p
          className="mb-5 rounded-[12px] bg-danger/10 px-3.5 py-2.5 text-[length:var(--text-secondary)] text-danger"
          role="alert"
        >
          {error}
        </p>
      ) : null}
      {sourceOnly && !plain && !reading ? (
        <p className="mb-5 text-[length:var(--text-secondary)] text-muted">
          This file has a table, image or HTML that the formatting tools would drop, so it is edited
          as Markdown.
        </p>
      ) : null}
      {source !== null && reading ? (
        <div className="hex-document" data-testid="document-formatted" ref={readingRef}>
          <MarkdownView text={source} />
        </div>
      ) : source !== null ? (
        <textarea
          aria-label={`${title} source`}
          className="min-h-[60vh] w-full resize-none bg-transparent [field-sizing:content] font-mono text-[13px] leading-relaxed text-foreground outline-none"
          onChange={event => {
            edited.current = true
            draft.current = event.target.value
            setSource(event.target.value)
            setLength(event.target.value.length)
            schedule()
          }}
          ref={sourceField}
          spellCheck={false}
          value={source}
        />
      ) : (
        <EditorContent editor={editor} />
      )}
    </>
  )

  if (inline) {
    return (
      <div className="flex h-full min-h-0 flex-col" data-testid="document-editor">
        {/* The page runs under its floating toolbar. */}
        <ScrollArea
          className="flex-1"
          drag={false}
          top={
            <div className="p-2">
              <div className="hex-glass flex h-10 items-center gap-1 rounded-full px-1.5">
                {plain ? (
                  (label ?? (
                    <span className="truncate px-1.5 text-[length:var(--text-meta)] text-muted">
                      Plain text
                    </span>
                  ))
                ) : (
                  (viewSwitch ?? <Toolbar disabled={source !== null} editor={editor} />)
                )}
                <span
                  aria-live="polite"
                  className="ml-auto pr-1 text-[length:var(--text-meta)] text-muted"
                >
                  {status}
                </span>
                {menu}
              </div>
            </div>
          }
          viewportClassName="px-5 pb-8"
        >
          {body}
        </ScrollArea>
      </div>
    )
  }

  return createPortal(
    <div
      aria-label={title}
      aria-modal="true"
      className="hex-fade fixed inset-0 z-50 flex flex-col bg-background"
      data-testid="document-editor"
      role="dialog"
    >
      {/* The document scrolls under its floating header, as the chat does. */}
      <ScrollArea
        className="flex-1"
        hold
        top={
          <header className="grid h-14 grid-cols-[1fr_auto_1fr] items-center gap-2 px-3">
            <span className="truncate pl-[72px] text-[length:var(--text-secondary)] font-medium text-muted">
              {title}
            </span>
            <div className="hex-glass flex h-10 items-center rounded-full px-1.5">
              {viewSwitch ?? <Toolbar disabled={source !== null} editor={editor} />}
            </div>
            <div className="flex items-center justify-end gap-1">
              {cap !== undefined ? (
                <span
                  className={cn(
                    'mr-1 text-[length:var(--text-meta)] tabular-nums',
                    over ? 'text-danger' : 'text-muted'
                  )}
                >
                  {length.toLocaleString()} / {cap.toLocaleString()}
                </span>
              ) : null}
              <span aria-live="polite" className="mr-1 text-[length:var(--text-meta)] text-muted">
                {status}
              </span>
              {menu}
              <button
                aria-label="Close"
                className={glassCircle}
                onClick={() => void close()}
                type="button"
              >
                <X size={16} />
              </button>
            </div>
          </header>
        }
      >
        <div className="mx-auto w-full max-w-[46rem] px-8 pt-4 pb-24">
          <blockquote className="mb-9 border-l-2 border-foreground/15 pl-4 text-[length:var(--text-secondary)] leading-relaxed text-foreground/75 italic">
            {about}
          </blockquote>
          {body}
        </div>
      </ScrollArea>
    </div>,
    document.body
  )
}
