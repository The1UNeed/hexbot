import {
  ChartColumn,
  ChevronsRight,
  Clock,
  ExternalLink,
  FileText,
  Maximize2,
  Plus,
  X
} from 'lucide-react'
import {
  type KeyboardEvent,
  type MouseEventHandler,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'

import { Button } from '../../components/ui/button'
import { ScrollArea } from '../../components/ui/scroll-area'
import { getBridge } from '../../lib/bridge'
import { cn } from '../../lib/cn'
import { VISUAL_MAX_HEIGHT } from '../../lib/visual-style'
import { useConnection } from '../../stores/connection'
import { useUi } from '../../stores/ui'
import {
  isFileTab,
  isRecentTab,
  RECENT_TAB,
  useVisuals,
  visualsActions,
  type VisualsState
} from '../../stores/visuals'
import { RecentPage } from '../panel/files/recent-page'

import { openFromCard } from './chat-motion'
import { closeTabs, FileTabView } from './file-tab'
import {
  hostContext,
  readVisualTheme,
  type Visual,
  VISUAL_FRAME_SRC,
  visualDocument,
  type VisualTheme
} from './visual'
import { WhenNearby } from './when-nearby'

import { botBubbleStyle } from './index'

/** The height a visual's frame keeps, invisible, until its page reports its own. */
const FIRST_HEIGHT = 120

function subscribeToSystemTheme(onChange: () => void): () => void {
  const query = window.matchMedia?.('(prefers-color-scheme: dark)')
  query?.addEventListener('change', onChange)

  return () => query?.removeEventListener('change', onChange)
}

function systemDark(): boolean {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false
}

function useVisualTheme(): VisualTheme {
  const choice = useUi(state => state.theme)
  const dark = useSyncExternalStore(subscribeToSystemTheme, systemDark)

  // The store applies a theme to the document before its subscribers render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => readVisualTheme(), [choice, dark])
}

/** An http(s) URL the page asked to open, or null for anything else. */
function linkUrl(href: unknown): null | URL {
  try {
    const url = new URL(String(href))

    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

function openLink(url: URL) {
  const bridge = getBridge()

  if (bridge) {
    void bridge.openExternal(url.href)
  } else {
    window.open(url.href, '_blank', 'noopener,noreferrer')
  }
}

interface VisualPageProps {
  onLink: (url: URL) => void
  visual: Visual
}

/** A failed iframe navigation can fire load without ever running our bootstrap. */
export function VisualPage(props: VisualPageProps) {
  const [attempt, setAttempt] = useState(0)
  const failed = useCallback(() => setAttempt(value => value + 1), [])

  useEffect(() => {
    if (attempt < 2) {
      return
    }

    // A long outage may outlast both attempts. Only a failed visual needs
    // a new frame when the connection returns.
    return useConnection.subscribe((state, previous) => {
      if (state.connects !== previous.connects) {
        setAttempt(0)
      }
    })
  }, [attempt])

  return (
    <WhenNearby label={`Loading ${props.visual.title}`} visual>
      {attempt < 2 ? (
        <VisualFrame {...props} key={attempt} onFailure={failed} />
      ) : (
        <Button onClick={() => setAttempt(0)} variant="pill">
          Reload visual
        </Button>
      )}
    </WhenNearby>
  )
}

/**
 * A fresh, opaque sandbox per attempt. Only this instance's bootstrap
 * receives its link port, even if an earlier frame reports ready late.
 */
function VisualFrame({
  onFailure,
  onLink,
  visual
}: VisualPageProps & { onFailure: () => void }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [height, setHeight] = useState<number>()
  const theme = useVisualTheme()
  const current = useRef(theme)
  const link = useRef(onLink)
  const clicks = useRef<MessagePort | null>(null)

  useEffect(() => {
    if (height !== undefined) {
      return
    }

    const timer = window.setTimeout(onFailure, 12_000)

    return () => window.clearTimeout(timer)
  }, [height, onFailure])

  useEffect(() => {
    link.current = onLink
  }, [onLink])

  useEffect(() => () => clicks.current?.close(), [])

  useEffect(() => {
    current.current = theme
    frame.current?.contentWindow?.postMessage(
      {
        jsonrpc: '2.0',
        method: 'ui/notifications/host-context-changed',
        params: hostContext(theme)
      },
      '*'
    )
  }, [theme])

  // A layout effect listens before the frame can load and say it is ready;
  // a passive one could run after that message and leave the frame blank.
  useLayoutEffect(() => {
    function onMessage(event: MessageEvent) {
      const target = frame.current?.contentWindow

      const data = event.data as {
        id?: unknown
        method?: unknown
        params?: Record<string, unknown>
      }

      if (!target || event.source !== target || !data || typeof data !== 'object') {
        return
      }

      if (data.method === 'hexbot/visual/ready') {
        // The frame page says ready once, before the visual's own scripts
        // run; a later ready can only be the visual asking for a port.
        if (clicks.current) {
          return
        }

        // Only the frame's bootstrap can send on this port, and only a link
        // the user clicked, so it opens at once while that click's
        // activation of the app's window lasts.
        const channel = new MessageChannel()

        clicks.current = channel.port1

        clicks.current.onmessage = (message: MessageEvent<{ params?: { url?: unknown } }>) => {
          const url = linkUrl(message.data?.params?.url)

          if (url && navigator.userActivation?.isActive) {
            window.open(url.href, '_blank', 'noopener,noreferrer')
          } else if (url) {
            link.current(url)
          }
        }

        target.postMessage(
          {
            jsonrpc: '2.0',
            method: 'hexbot/visual/show',
            params: { document: visualDocument(visual.html, current.current) }
          },
          '*',
          [channel.port2]
        )
      } else if (data.method === 'ui/notifications/size-changed') {
        const next = Number(data.params?.height)

        // A hidden tab, or a page of only positioned content, measures 0.
        if (Number.isFinite(next) && next >= 0) {
          setHeight(previous =>
            next > 0 ? Math.min(Math.ceil(next), VISUAL_MAX_HEIGHT) : (previous ?? FIRST_HEIGHT)
          )
        }
      } else if (data.method === 'ui/open-link') {
        // A link the page's own script asks for only gets offered; opening
        // takes a click on the app's own button.
        const url = linkUrl(data.params?.url)

        if (url) {
          link.current(url)
        }

        target.postMessage({ id: data.id, jsonrpc: '2.0', result: {} }, '*')
      }
    }

    window.addEventListener('message', onMessage)

    return () => window.removeEventListener('message', onMessage)
  }, [visual.html])

  return (
    <iframe
      className={cn(
        'block w-full border-0 bg-transparent transition-[opacity,height] duration-[var(--hex-motion-panel)] ease-[var(--hex-ease-out)]',
        height === undefined ? 'opacity-0' : 'opacity-100'
      )}
      data-testid="visual"
      ref={frame}
      referrerPolicy="no-referrer"
      sandbox="allow-scripts"
      src={VISUAL_FRAME_SRC}
      style={{ colorScheme: theme.appearance, height: height ?? FIRST_HEIGHT }}
      title={visual.title}
    />
  )
}

/** A link the page asked to open, waiting for the user's click. */
function useLinkOffer() {
  const [link, setLink] = useState<null | URL>(null)

  const offer = link ? (
    <div className="hex-pop flex max-w-full items-center gap-1 text-[length:var(--text-meta)]">
      <button
        className="hex-focus flex min-w-0 items-center gap-1 rounded-full border border-border px-2 py-0.5 text-muted hover:text-foreground"
        onClick={() => {
          openLink(link)
          setLink(null)
        }}
        type="button"
      >
        <span className="truncate">Open {link.host + link.pathname.replace(/\/$/, '')}</span>
        <ExternalLink className="shrink-0" size={11} />
      </button>
      <button
        aria-label="Dismiss"
        className="hex-focus rounded-full p-1 text-muted hover:text-foreground"
        onClick={() => setLink(null)}
        type="button"
      >
        <X size={11} />
      </button>
    </div>
  ) : null

  return { offer, setLink }
}

const actionClass =
  'hex-focus grid size-7 place-items-center rounded-full text-muted transition-colors duration-[var(--hex-motion-fast)] hover:bg-foreground/[0.06] hover:text-foreground'

function Action({
  children,
  label,
  onClick,
  pressed
}: {
  children: ReactNode
  label: string
  onClick: MouseEventHandler<HTMLButtonElement>
  pressed?: boolean
}) {
  return (
    <button
      aria-label={label}
      aria-pressed={pressed}
      className={cn(actionClass, pressed && 'bg-foreground/[0.06] text-foreground')}
      onClick={onClick}
      title={label}
      type="button"
    >
      {children}
    </button>
  )
}

/** The page uses the same neutral background here and beside the chat. */
export function VisualBubble({
  color = null,
  fresh = false,
  visual
}: {
  color?: null | string
  fresh?: boolean
  visual: Visual
}) {
  const beside = useVisuals(state => state.tabs.some(tab => tab.toolId === visual.toolId))
  const { offer, setLink } = useLinkOffer()

  return (
    <div className="flex w-full flex-col items-start gap-1">
      <div
        className={cn('w-full rounded-[16px] border border-border bg-background pb-4', fresh && 'hex-message')}
        data-testid="visual-bubble"
      >
        <div className="flex h-12 items-center gap-2 pr-2.5 pl-4">
          <span
            className="grid size-6 shrink-0 place-items-center rounded-lg bg-bubble"
            style={botBubbleStyle(color)}
          >
            <ChartColumn size={14} />
          </span>
          <span className="min-w-0 flex-1 truncate text-[length:var(--text-body)] font-medium">
            {visual.title}
          </span>
          <Action
            label="Expand beside the chat"
            onClick={event =>
              openFromCard(event.currentTarget.parentElement ?? event.currentTarget, () =>
                visualsActions().open(visual)
              )
            }
            pressed={beside}
          >
            <Maximize2 size={14} />
          </Action>
        </div>
        <div className="px-4">
          <VisualPage onLink={setLink} visual={visual} />
        </div>
      </div>
      {offer}
    </div>
  )
}

/** The visuals of one bot message, each with its own title and expand button. */
export function Visuals({
  color,
  fresh,
  visuals
}: {
  color?: null | string
  fresh?: boolean
  visuals: Visual[]
}) {
  if (!visuals.length) {
    return null
  }

  return (
    <div className="flex w-full flex-col gap-1">
      {visuals.map(visual => (
        <VisualBubble color={color} fresh={fresh} key={visual.toolId} visual={visual} />
      ))}
    </div>
  )
}

/** One open tab's page; every tab stays mounted so switching keeps its state. */
function VisualTab({ shown, visual }: { shown: boolean; visual: Visual }) {
  const { offer, setLink } = useLinkOffer()

  return (
    <div
      aria-labelledby={`visual-tab-${visual.toolId}`}
      className="flex flex-col gap-2"
      hidden={!shown}
      id={`visual-tabpanel-${visual.toolId}`}
      role="tabpanel"
    >
      <div className="rounded-[16px] bg-background p-4 shadow-card">
        <VisualPage onLink={setLink} visual={visual} />
      </div>
      {offer}
    </div>
  )
}

/**
 * The side panel's view of the files and visuals opened beside the chat: one
 * tab each, like a browser's, and + for the Recent page, the chat's files to
 * open. Closing the last tab, or the panel, closes them all.
 */
export function VisualPanel({ closing }: { closing?: VisualsState }) {
  const { tabs, active } = useVisuals(state => closing ?? state)
  // Only scroll the tab strip. scrollIntoView can also move a containing chat.
  useLayoutEffect(() => {
    const pill = document.getElementById('visual-tab-' + active)?.parentElement
    const strip = pill?.parentElement

    if (!pill || !strip) {
      return
    }

    const area = strip.getBoundingClientRect()
    const tab = pill.getBoundingClientRect()

    if (tab.right > area.right) {
      strip.scrollLeft += tab.right - area.right + 3
    } else if (tab.left < area.left) {
      strip.scrollLeft -= area.left - tab.left + 3
    }
  }, [active, tabs])

  const step = (event: KeyboardEvent) => {
    const offset = { ArrowLeft: -1, ArrowRight: 1 }[event.key]

    if (!offset) {
      return
    }

    event.preventDefault()
    const index = tabs.findIndex(tab => tab.toolId === active)
    const next = tabs[(index + offset + tabs.length) % tabs.length]

    if (next) {
      visualsActions().activate(next.toolId)
      document.getElementById(`visual-tab-${next.toolId}`)?.focus()
    }
  }

  const fileShown = tabs.some(tab => tab.toolId === active && isFileTab(tab))

  return (
    // The tabs float as the chat's header does: visuals scroll under them, and an
    // open file is a card that fills the space below them and scrolls inside.
    <ScrollArea
      className="h-full"
      top={
        <div className="flex items-center gap-2 px-3 pt-2.5 pb-2">
          <div
            aria-label="Beside the chat"
            className="hex-glass flex min-w-0 gap-0.5 overflow-x-auto rounded-full p-[3px] [scrollbar-width:none]"
            onKeyDown={step}
            role="tablist"
          >
            {tabs.map(tab => {
              const shown = tab.toolId === active

              return (
                <div
                  className={cn(
                    'flex h-[30px] max-w-[13rem] shrink-0 items-center rounded-full transition-colors duration-[var(--hex-motion-fast)]',
                    shown
                      ? 'bg-background text-foreground shadow-card'
                      : 'text-muted hover:bg-foreground/[0.05] hover:text-foreground'
                  )}
                  key={tab.toolId}
                >
                  <button
                    aria-controls={`visual-tabpanel-${tab.toolId}`}
                    aria-selected={shown}
                    className="hex-focus flex h-full min-w-0 items-center gap-1.5 rounded-full pr-1 pl-3 text-[length:var(--text-secondary)] font-medium"
                    id={`visual-tab-${tab.toolId}`}
                    onClick={() => visualsActions().activate(tab.toolId)}
                    role="tab"
                    tabIndex={shown ? 0 : -1}
                    type="button"
                  >
                    {isFileTab(tab) ? (
                      <FileText className="shrink-0" size={13} />
                    ) : isRecentTab(tab) ? (
                      <Clock className="shrink-0" size={13} />
                    ) : (
                      <ChartColumn className="shrink-0" size={13} />
                    )}
                    <span className="truncate">{tab.title}</span>
                  </button>
                  <button
                    aria-label={`Close ${tab.title}`}
                    className="hex-focus mr-1 grid size-5 shrink-0 place-items-center rounded-full text-muted hover:bg-foreground/[0.08] hover:text-foreground"
                    onClick={() => void closeTabs([tab.toolId])}
                    type="button"
                  >
                    <X size={11} />
                  </button>
                </div>
              )
            })}
          </div>
          <button
            aria-label="New tab"
            className="hex-glass hex-glass-press hex-focus grid size-9 shrink-0 place-items-center rounded-full text-foreground/70 hover:text-foreground"
            onClick={() => visualsActions().openRecent()}
            title="Recent files"
            type="button"
          >
            <Plus size={16} />
          </button>
          <button
            aria-label="Close the side panel"
            className="hex-glass hex-glass-press hex-focus ml-auto grid size-9 shrink-0 place-items-center rounded-full text-foreground/70 hover:text-foreground"
            onClick={() => void closeTabs(tabs.map(tab => tab.toolId))}
            title="Close the side panel"
            type="button"
          >
            <ChevronsRight size={16} />
          </button>
        </div>
      }
      viewportClassName={cn('px-3 pb-3', fileShown && 'overflow-hidden')}
    >
      {/* Every open file stays mounted, hidden when another tab shows, so an
          edit that has not saved survives a switch of tabs. */}
      {tabs.map(tab =>
        isFileTab(tab) ? (
          <div
            className={cn(
              'h-full overflow-hidden rounded-[16px] bg-background shadow-card',
              tab.toolId === active ? 'hex-file-open' : 'hidden'
            )}
            key={tab.toolId}
          >
            <FileTabView shown={tab.toolId === active} tab={tab} />
          </div>
        ) : null
      )}
      <div className={cn(fileShown && 'hidden')}>
        {active === RECENT_TAB ? <RecentPage /> : null}
        {tabs.map(tab =>
          isFileTab(tab) || isRecentTab(tab) ? null : (
            <VisualTab key={tab.toolId} shown={tab.toolId === active} visual={tab} />
          )
        )}
      </div>
    </ScrollArea>
  )
}
