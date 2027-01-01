import { useParams } from '@tanstack/react-router'
import { Maximize2, PanelLeft, X } from 'lucide-react'
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from 'react'

import { HexbotMark } from '../components/ui/wordmark'
import { getBridge } from '../lib/bridge'
import { cn } from '../lib/cn'
import { useBots } from '../stores/bots'
import { useMe } from '../stores/me'
import { searchActions, useSearch } from '../stores/search'
import { useUi } from '../stores/ui'
import { useVisuals, visualsActions } from '../stores/visuals'

import { ThreadView } from './conversation/thread-view'
import { VisualPanel } from './conversation/visual-frame'
import { RoomSearchPanel } from './panel/search-panel'
import { ConversationColumn, ProfilePanel, RosterColumn } from './slots'

/** The canvas gutter between the cards, and the exit times in ms. */
const GUTTER = 8
const PANEL_MOTION = 240
const THREAD_MOTION = 200

// Panels float over the chat on narrow windows and on a half-open foldable,
// where the fold rules in tokens.css hide the panel column.
const COMPACT =
  '(max-width: 1100px), (device-posture: folded) and (orientation: landscape), (horizontal-viewport-segments: 2)'

/**
 * Bots and you have come over, from the daemon or from this device's copy.
 * Until then every name and face would be a guess, so none is shown. A copy
 * counts only when it has the bot being opened.
 */
function useRosterReady(): boolean {
  const { bot } = useParams({ strict: false }) as { bot?: string }

  const bots = useBots(
    state => state.settled || (bot ? Boolean(state.byName[bot]) : state.order.length > 0)
  )

  const me = useMe(state => state.loaded || state.me !== null)

  return bots && me
}

export function AppShell({ children }: { children?: ReactNode }) {
  return useRosterReady() ? <Shell>{children}</Shell> : <ShellLoading />
}

function ShellLoading() {
  return (
    <main className="relative grid h-dvh place-items-center bg-canvas text-foreground">
      <div aria-hidden className="hex-drag absolute inset-x-0 top-0 h-11" />
      {/* Late enough that a quick start never shows it. Inline, since the
          unlayered .hex-fade outranks a utility's delay. */}
      <div
        aria-label="Loading Hexbot"
        className="hex-fade"
        role="status"
        style={{ animationDelay: '150ms' }}
      >
        <HexbotMark mood="loading" size={56} />
      </div>
    </main>
  )
}

function Shell({ children }: { children?: ReactNode }) {
  const [panelWidth, setPanelWidth] = useState(320)
  // Visuals beside the chat get a wider panel of their own: room for a chart.
  const [visualsWidth, setVisualsWidth] = useState(600)
  const [mobileRosterOpen, setMobileRosterOpen] = useState(false)
  const [resizing, setResizing] = useState(false)
  const sidebarWidth = useUi(state => state.sidebarWidth)
  const setSidebarWidth = useUi(state => state.setSidebarWidth)
  const panelOpen = useUi(state => state.rightPanelOpen)
  const togglePanel = useUi(state => state.toggleRightPanel)
  const thread = useUi(state => state.thread)
  const peerRoute = useUi(state => Boolean(state.peerRoute))
  const closeThread = useUi(state => state.closeThread)
  const [narrow, setNarrow] = useState(() => window.matchMedia(COMPACT).matches)
  const params = useParams({ strict: false }) as { bot?: string; room?: string; section?: string }
  const mini = useUi(state => Boolean(state.miniChat && state.miniChat.section === params.section))
  const compact = narrow || mini
  const roomMode = Boolean(params.room)
  // A bot-to-bot thread opens full-view over the main card, tucking the side panel away.
  const showThread = Boolean(thread) && !children
  // Files and visuals opened beside the chat stay open, as tabs, while the bot's
  // details are on top; on top themselves they take the slot, wider.
  const hasTabs = useVisuals(state => state.tabs.length > 0) && !children
  const files = useVisuals(state => (state.shown ? state : null))
  const showVisuals = files !== null && hasTabs
  // A room has no profile panel; its slot opens for search alone.
  const showSearch = useSearch(state => state.open) && roomMode && !children

  const showPanel =
    showVisuals ||
    (!showThread && !peerRoute && (showSearch || (panelOpen && !roomMode && !children)))

  // The last tab can close before the panel has slid away. Keep its content
  // and width through the exit, without putting closed tabs back in the store.
  const currentPanel = showVisuals ? files : showPanel ? 'details' : null
  const [lastPanel, setLastPanel] = useState<typeof currentPanel>(currentPanel)

  useEffect(() => {
    if (currentPanel) {
      setLastPanel(currentPanel)

      return
    }

    const timer = window.setTimeout(() => setLastPanel(null), PANEL_MOTION)

    return () => window.clearTimeout(timer)
  }, [currentPanel])

  const visiblePanel = currentPanel ?? lastPanel
  const showingFiles = visiblePanel !== null && visiblePanel !== 'details'
  const width = showingFiles ? visualsWidth : panelWidth

  // Keep a closing thread mounted briefly so it can animate out cleanly.
  const [closingThread, setClosingThread] = useState(showThread ? thread : null)
  const activeThread = showThread ? thread : closingThread
  const threadContainer = useRef<HTMLDivElement>(null)
  const opener = useRef<HTMLElement | null>(null)
  const wasThreadOpen = useRef(showThread)

  useEffect(() => {
    if (showThread && !wasThreadOpen.current) {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null

      const target =
        threadContainer.current?.querySelector<HTMLElement>('[data-testid="thread-view"]') ??
        threadContainer.current

      target?.focus({ preventScroll: true })
    } else if (!showThread && wasThreadOpen.current) {
      const currentFocus = document.activeElement

      const focusWasInThread =
        currentFocus === document.body ||
        currentFocus === null ||
        Boolean(threadContainer.current?.contains(currentFocus))

      if (
        focusWasInThread &&
        opener.current &&
        opener.current.isConnected &&
        !opener.current.closest('[inert]')
      ) {
        opener.current.focus({ preventScroll: true })
      }

      opener.current = null
    }

    wasThreadOpen.current = showThread
  }, [showThread])

  useEffect(() => {
    if (showThread && thread) {
      setClosingThread(thread)

      return
    }

    const timer = window.setTimeout(() => setClosingThread(null), THREAD_MOTION)

    return () => window.clearTimeout(timer)
  }, [showThread, thread])

  useEffect(() => {
    const media = window.matchMedia(COMPACT)

    const change = () => {
      setNarrow(media.matches)

      if (media.matches) {
        togglePanel(false)
      }
    }

    change()
    media.addEventListener('change', change)

    return () => media.removeEventListener('change', change)
  }, [togglePanel])

  useEffect(() => setMobileRosterOpen(false), [params.bot, params.room, params.section])
  // A thread belongs to the chat it was opened from; leaving that chat closes it at once.
  useEffect(() => {
    closeThread()
    setClosingThread(null)
  }, [closeThread, params.bot, params.room, params.section])
  useEffect(() => {
    visualsActions().closeAll()
    // Never carry a closing file into another chat.
    setLastPanel(previous => (previous === 'details' ? previous : null))
  }, [params.bot, params.room, params.section])
  useEffect(
    () => searchActions().reset(params.section ?? params.room),
    [params.bot, params.room, params.section]
  )

  // The tabs stay mounted beneath the details, so an edit not saved yet survives.
  const panel = (
    <>
      {hasTabs || showingFiles ? (
        <div className="h-full" hidden={!showingFiles}>
          <VisualPanel closing={!showPanel && showingFiles ? visiblePanel : undefined} />
        </div>
      ) : null}
      {visiblePanel === 'details' ? roomMode ? <RoomSearchPanel /> : <ProfilePanel /> : null}
    </>
  )

  const resize = (side: 'left' | 'right', start: number) => (event: React.PointerEvent) => {
    event.currentTarget.setPointerCapture(event.pointerId)
    const initial = side === 'left' ? sidebarWidth : width
    setResizing(true)

    const move = (next: PointerEvent) => {
      const delta = next.clientX - start

      if (side === 'left') {
        setSidebarWidth(initial + delta)
      } else if (showVisuals) {
        setVisualsWidth(Math.max(420, Math.min(960, initial - delta)))
      } else {
        setPanelWidth(Math.max(300, Math.min(520, initial - delta)))
      }
    }

    const up = () => {
      setResizing(false)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
    }

    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }

  // The handles sit in the gutters between the cards; a hairline shows on hover.
  const handle = 'hex-shell-handle group relative -mx-[3px] w-[6px] cursor-col-resize hex-no-drag'

  const handleLine =
    'absolute inset-y-6 left-[2px] w-px rounded-full bg-transparent transition-colors group-hover:bg-foreground/20'

  // The conversation and the panel are cards on the window's canvas.
  const card =
    'my-2 min-w-0 overflow-hidden rounded-[22px] max-[700px]:m-0 max-[700px]:rounded-none'

  // The track holds the panel and its gutters. Closed, only the outer gutter
  // remains, so the chat keeps its right margin and the track can animate.
  const panelTrack = showPanel && !compact ? width + 2 * GUTTER : GUTTER

  return (
    <main
      className="hex-shell relative grid h-dvh overflow-hidden bg-canvas text-foreground [grid-template-columns:var(--hex-app-columns)] max-[700px]:grid-cols-1"
      data-mini={mini || undefined}
      data-resizing={resizing || undefined}
      style={
        {
          '--hex-app-columns': `${sidebarWidth}px 0px minmax(0,1fr) ${panelTrack}px`,
          // How much of the chat the floating panel covers, so headers centre
          // their pills in what is left instead of under the panel's edge.
          '--hex-overlay':
            showPanel && compact ? (showVisuals ? 'min(92vw, 600px)' : 'min(92vw, 360px)') : '0px',
          // Centre the chat in its moving frame, but wrap its text only once.
          '--hex-chat-width': compact ? undefined : `calc(100vw - ${sidebarWidth + panelTrack}px)`
        } as CSSProperties
      }
    >
      {mini && (
        <>
          <button
            aria-label="Close mini chat"
            className="hex-glass hex-glass-press hex-focus hex-no-drag absolute top-2.5 left-3 z-30 grid size-9 place-items-center rounded-full text-foreground/70 hover:text-foreground"
            onClick={() => void getBridge()?.floatingBot?.chat('close')}
            title="Close mini chat"
            type="button"
          >
            <X size={16} />
          </button>
          <button
            aria-label="Open full chat"
            className="hex-glass hex-glass-press hex-focus hex-no-drag absolute top-2.5 right-14 z-30 grid size-9 place-items-center rounded-full text-foreground/70 hover:text-foreground"
            onClick={() => void getBridge()?.floatingBot?.chat('expand')}
            title="Open full chat"
            type="button"
          >
            <Maximize2 size={15} />
          </button>
        </>
      )}
      <button
        aria-expanded={mobileRosterOpen}
        aria-label="Show roster"
        className="hex-shell-toggle hex-glass hex-glass-press hex-focus hex-no-drag absolute top-2.5 left-3 z-40 hidden size-9 place-items-center rounded-full text-foreground/70 hover:text-foreground max-[700px]:grid"
        onClick={() => setMobileRosterOpen(true)}
        type="button"
      >
        <PanelLeft size={16} />
      </button>
      <button
        aria-hidden={!mobileRosterOpen}
        aria-label="Hide roster"
        className="hex-shell-scrim fixed inset-0 z-40 hidden bg-black/25 backdrop-blur-sm max-[700px]:block"
        disabled={!mobileRosterOpen}
        onClick={() => setMobileRosterOpen(false)}
        type="button"
      />
      <aside
        className="hex-shell-roster min-w-0 overflow-hidden max-[700px]:fixed max-[700px]:inset-y-2 max-[700px]:left-2 max-[700px]:z-50 max-[700px]:w-[min(86vw,320px)] max-[700px]:rounded-[22px] max-[700px]:bg-canvas max-[700px]:shadow-popup"
        data-open={mobileRosterOpen}
        data-testid="app-roster"
        onClick={event => {
          if (
            mobileRosterOpen &&
            (event.target as HTMLElement).closest(
              '[data-roster-id], [data-testid="roster-waiting"] button'
            )
          ) {
            setMobileRosterOpen(false)
          }
        }}
      >
        <RosterColumn />
      </aside>
      <div
        aria-label="Resize roster"
        className={cn(handle, 'max-[700px]:hidden')}
        onPointerDown={event => resize('left', event.clientX)(event)}
        role="separator"
      >
        <span className={handleLine} />
      </div>
      <section
        className={cn(
          card,
          'hex-shell-main relative flex justify-center bg-background shadow-card'
        )}
      >
        <div
          aria-hidden={showThread || undefined}
          className="h-full w-[var(--hex-chat-width,100%)] shrink-0"
          inert={showThread || undefined}
        >
          {children ?? <ConversationColumn />}
        </div>
        {activeThread && !children ? (
          <div
            aria-hidden={!showThread || undefined}
            className={cn(
              'absolute inset-0 z-30 overflow-hidden bg-background focus:outline-none',
              showThread ? 'hex-thread-in' : 'hex-thread-out'
            )}
            inert={!showThread || undefined}
            ref={threadContainer}
            tabIndex={-1}
          >
            <ThreadView
              active={showThread}
              key={`${activeThread.bot}/${activeThread.peer}`}
              thread={activeThread}
            />
          </div>
        ) : null}
      </section>
      {/* Keep one parent for the editors. In a narrow window the dock's
          wrappers have no boxes and the same panel floats over the chat. */}
      <div
        className={
          compact ? 'contents' : 'hex-shell-track relative flex min-w-0 overflow-hidden max-[700px]:hidden'
        }
      >
        {visiblePanel || hasTabs ? (
          <div
            className={compact ? 'contents' : 'hex-shell-slide flex min-w-full shrink-0'}
            style={compact ? undefined : { paddingInline: GUTTER }}
          >
            {!compact && (
              <div
                aria-label="Resize profile"
                className={cn(handle, 'absolute inset-y-0 left-[4px] z-10', !showPanel && 'hidden')}
                onPointerDown={event => resize('right', event.clientX)(event)}
                role="separator"
              >
                <span className={handleLine} />
              </div>
            )}
            <aside
              aria-hidden={!showPanel || undefined}
              className={cn(
                card,
                'hex-glass-strong',
                compact
                  ? 'hex-shell-panel fixed inset-y-2 right-2 z-40 max-[700px]:rounded-[22px]'
                  : 'hex-shell-dock grow',
                compact && (showingFiles ? 'w-[min(92vw,600px)]' : 'w-[min(92vw,360px)]'),
                !compact && (showPanel ? 'opacity-100' : 'opacity-0')
              )}
              inert={!showPanel || undefined}
              style={compact ? undefined : { width }}
            >
              {panel}
            </aside>
          </div>
        ) : null}
      </div>
    </main>
  )
}
