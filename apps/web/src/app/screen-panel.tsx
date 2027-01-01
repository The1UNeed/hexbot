import { ArrowUp, Check, GripVertical, Monitor, X } from 'lucide-react'
import { type PointerEvent, useEffect, useRef, useState } from 'react'

import { cn } from '../lib/cn'
import { applyTheme, type ThemePreference } from '../stores/ui'

type Point = { x: number; y: number }
type Rect = Point & {
  width: number
  height: number
  name: string
  image?: string
  icon?: string
  title?: string
  id?: number
}
type Permission = {
  kind: 'permission'
  name: string
  icon: string
  target: 'computer' | 'screen' | 'disk'
}
type Capture = {
  kind: 'capture'
  quick?: boolean
  theme?: ThemePreference
  windows: (Rect & ({ id: number; image: string } | { image?: never }))[]
  cursor?: Point
  display?: { width: number; height: number }
  image: string
  mac: boolean
}
type Question = { kind: 'question'; area?: Rect }
type Panel = {
  mount: (callback: (data: Permission | Capture) => void) => () => void
  action: (
    kind: 'compose' | 'discard' | 'drag' | 'finish' | 'pane',
    value?: { images: (number | string)[]; text?: string } | number | string
  ) => void
}

declare global {
  interface Window {
    hexbotPanel?: Panel
  }
}

const round =
  'hex-focus grid size-[30px] shrink-0 place-items-center rounded-full hover:bg-foreground/10'

export function ScreenPanel({ panel }: { panel: Panel }) {
  const [data, setData] = useState<Capture | Permission | Question>()
  useEffect(
    () =>
      panel.mount(value => {
        if (value.kind === 'capture' && value.theme) {
          applyTheme(value.theme)
        }

        setData(value)
      }),
    [panel]
  )

  if (!data) {
    return null
  }

  if (data.kind === 'permission') {
    return <PermissionGuide data={data} panel={panel} />
  }

  if (data.kind === 'question') {
    return (
      <QuestionBar
        area={data.area}
        onRemove={() => {
          panel.action('discard')
          setData({ kind: 'question' })
        }}
        panel={panel}
      />
    )
  }

  return (
    <Picker
      data={data}
      onSelect={area => {
        panel.action('compose', area.id)
        setData({ kind: 'question', area })
      }}
      panel={panel}
    />
  )
}

function PermissionGuide({ data, panel }: { data: Permission; panel: Panel }) {
  const [second, setSecond] = useState(false)
  const access = data.target === 'computer' && !second
  const pane = access ? 'accessibility' : data.target === 'disk' ? 'disk' : 'screen'

  const label = {
    accessibility: 'Accessibility',
    disk: 'Full Disk Access',
    screen: 'Screen Recording'
  }[pane]

  return (
    <div className="hex-glass-strong absolute inset-x-3 bottom-3 flex flex-col items-center gap-2 rounded-[22px] px-4 pb-3 text-center">
      <button
        aria-label="Close"
        className={cn(round, 'absolute right-2 top-2 text-muted')}
        onClick={() => panel.action('finish')}
        type="button"
      >
        <X size={15} />
      </button>
      <div
        className="-mt-5 flex cursor-grab items-center gap-2 rounded-[13px] border border-border bg-surface px-3 py-2 font-medium shadow-card select-none active:cursor-grabbing"
        draggable
        onDragStart={event => {
          event.preventDefault()
          panel.action('drag')
        }}
      >
        <img alt="" className="size-7" draggable={false} src={data.icon} />
        {data.name}
        <GripVertical className="text-muted" size={16} />
      </div>
      <strong className="font-semibold">Drag this app into the list and turn it on</strong>
      <button
        className="hex-focus text-[length:var(--text-secondary)] text-muted hover:underline"
        onClick={() => panel.action('pane', pane)}
        type="button"
      >
        Open {label}
      </button>
      <button
        className="hex-focus rounded-full bg-foreground px-4 py-1 text-[length:var(--text-secondary)] text-background"
        onClick={() => {
          if (!access) {
            return panel.action('finish')
          }

          panel.action('pane', 'screen')
          setSecond(true)
        }}
        type="button"
      >
        {access ? 'Next · Screen Recording' : 'Done'}
      </button>
    </div>
  )
}

export function crop(image: HTMLImageElement, area: Rect, width: number, height: number) {
  const scaleX = image.naturalWidth / width
  const scaleY = image.naturalHeight / height
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(area.width * scaleX)
  canvas.height = Math.round(area.height * scaleY)
  const context = canvas.getContext('2d')

  if (!context || !canvas.width || !canvas.height) {
    throw new Error('Could not capture this area.')
  }

  context.drawImage(
    image,
    Math.round(area.x * scaleX),
    Math.round(area.y * scaleY),
    canvas.width,
    canvas.height,
    0,
    0,
    canvas.width,
    canvas.height
  )

  return canvas.toDataURL('image/png')
}

/** The same isolated picker shrinks to this bar. Only Send releases the selection. */
function QuestionBar({
  panel,
  area,
  onRemove
}: {
  panel: Panel
  area?: Rect
  onRemove: () => void
}) {
  const [text, setText] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const submitted = useRef(false)

  useEffect(() => {
    input.current?.focus()
  }, [])

  const send = () => {
    if (!text.trim() || submitted.current) {
      return
    }

    submitted.current = true
    panel.action('finish', {
      text: text.trim(),
      images: area ? [area.id ?? area.image!] : []
    })
  }

  return (
    <div className="fixed inset-0 grid place-items-center px-3">
      <div className="hex-glass hex-glass-field flex h-14 w-full items-center gap-2 rounded-full bg-background px-3 shadow-card">
        {area && (
          <button
            aria-label="Remove screenshot"
            className="hex-focus relative shrink-0 rounded-lg"
            onClick={() => {
              onRemove()
              input.current?.focus()
            }}
            title="Remove screenshot"
            type="button"
          >
            <img
              alt={area.name}
              className="h-8 w-12 rounded-lg bg-foreground/5 object-contain ring-1 ring-border"
              draggable={false}
              src={area.image}
            />
            <X
              className="absolute -top-1 -right-1 rounded-full bg-foreground p-0.5 text-background"
              size={15}
            />
          </button>
        )}
        <input
          aria-label="Message"
          autoComplete="off"
          className="min-w-0 flex-1 bg-transparent px-1 text-foreground outline-none placeholder:text-muted"
          onChange={event => setText(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.repeat) {
              event.preventDefault()
              send()
            }
          }}
          placeholder="Ask your primary bot…"
          ref={input}
          type="text"
          value={text}
        />
        <button
          aria-label="Cancel"
          className={cn(round, 'text-muted')}
          onClick={() => panel.action('finish')}
          type="button"
        >
          <X size={16} />
        </button>
        <button
          aria-label="Send"
          className={cn(
            round,
            'size-8 bg-foreground text-background hover:bg-foreground/85 disabled:opacity-30'
          )}
          disabled={!text.trim()}
          onClick={send}
          type="button"
        >
          <ArrowUp size={18} />
        </button>
      </div>
    </div>
  )
}

function Picker({
  data,
  panel,
  onSelect
}: {
  data: Capture
  panel: Panel
  onSelect: (area: Rect) => void
}) {
  const image = useRef<HTMLImageElement>(null)
  const start = useRef<Point | null>(null)
  const sx = innerWidth / (data.display?.width ?? innerWidth)
  const sy = innerHeight / (data.display?.height ?? innerHeight)

  const [pointer, setPointer] = useState<Point | undefined>(
    () =>
      data.cursor && {
        x: data.cursor.x * sx,
        y: data.cursor.y * sy
      }
  )

  const [areas, setAreas] = useState<Rect[]>([])
  const [preview, setPreview] = useState<Rect>()
  const [error, setError] = useState('')
  const [ready, setReady] = useState(false)
  const hasWindows = data.windows.some(window => window.image)

  const whole = {
    x: 0,
    y: 0,
    width: innerWidth,
    height: innerHeight,
    name: 'Entire screen',
    image: data.image
  }

  const point = (event: PointerEvent) => ({
    x: Math.round(Math.max(0, Math.min(innerWidth, event.clientX))),
    y: Math.round(Math.max(0, Math.min(innerHeight, event.clientY)))
  })

  const selection = ({ x, y }: Point, from: Point | null): Rect | undefined => {
    if (from && Math.hypot(x - from.x, y - from.y) > 4) {
      const width = Math.abs(x - from.x),
        height = Math.abs(y - from.y)

      return {
        x: Math.min(x, from.x),
        y: Math.min(y, from.y),
        width,
        height,
        name: `${width} × ${height}`
      }
    }

    const hit = data.windows.find(
      w => x >= w.x * sx && x < (w.x + w.width) * sx && y >= w.y * sy && y < (w.y + w.height) * sy
    )

    return hit?.image && hit.id !== undefined
      ? { ...hit, x: hit.x * sx, y: hit.y * sy, width: hit.width * sx, height: hit.height * sy }
      : undefined
  }

  const [hover, setHover] = useState<Rect | undefined>(() => pointer && selection(pointer, null))

  const select = (area?: Rect, more = false) => {
    if (!area || area.width < 3 || area.height < 3) {
      return
    }

    if (!ready || (more && areas.length >= 8)) {
      return
    }

    try {
      // Capture a drag from the original image before drawing any controls.
      const selected = area.image
        ? area
        : { ...area, image: crop(image.current!, area, innerWidth, innerHeight) }

      if (data.quick) {
        onSelect(selected)

        return
      }

      setAreas(current => (more ? [...current, selected] : [selected]))
      setError('')
    } catch {
      setError('Could not capture this selection. Pick a smaller area.')
    }

    setHover(undefined)
    setPointer(undefined)
  }

  const submit = () => {
    if (!ready || !areas.length) {
      return
    }

    panel.action('finish', {
      images: areas.map(area => area.id ?? area.image!)
    })
  }

  return (
    <div className="fixed inset-0 select-none">
      <img
        alt=""
        className="absolute inset-0 size-full"
        draggable={false}
        onLoad={() => setReady(true)}
        ref={image}
        src={data.image}
      />
      <div
        className="absolute inset-0 cursor-crosshair touch-none"
        onPointerCancel={() => {
          start.current = null
          setHover(undefined)
        }}
        onPointerDown={event => {
          if (event.button !== 0) {
            return
          }

          event.preventDefault()
          event.currentTarget.setPointerCapture(event.pointerId)
          start.current = point(event)
        }}
        onPointerLeave={() => {
          setHover(undefined)
          setPointer(undefined)
        }}
        onPointerMove={event => {
          const at = point(event)
          setPointer(at)
          setHover(selection(at, start.current))
        }}
        onPointerUp={event => {
          if (!start.current) {
            return
          }

          select(selection(point(event), start.current), data.mac ? event.metaKey : event.ctrlKey)
          start.current = null
        }}
      />
      {[
        ...areas,
        ...(hover && !areas.some(a => a.id !== undefined && a.id === hover.id) ? [hover] : [])
      ].map((area, index) => (
        <div
          className={cn(
            'pointer-events-none absolute rounded-[10px] ring-2 ring-background shadow-popup outline outline-foreground/70',
            data.quick && 'outline-2 -outline-offset-2',
            index === areas.length && 'bg-foreground/10'
          )}
          key={index}
          style={{ left: area.x, top: area.y, width: area.width, height: area.height }}
        >
          <div className="hex-glass-strong absolute top-2 left-2 flex max-w-[min(320px,96%)] items-center gap-1.5 overflow-hidden rounded-[10px] px-2 py-1 text-[length:var(--text-secondary)]">
            {index < areas.length && <Check className="shrink-0" size={14} />}
            {area.icon && <img alt="" className="size-4" src={area.icon} />}
            <span className="shrink-0 font-semibold">{area.name}</span>
            {area.title && <span className="truncate text-muted">{area.title}</span>}
          </div>
        </div>
      ))}
      {pointer && !areas.length && (
        <div
          className="pointer-events-none absolute rounded-full bg-foreground px-2 py-1 text-[length:var(--text-meta)] text-background shadow-card"
          style={{
            left: Math.max(8, Math.min(pointer.x + 12, innerWidth - 202)),
            top: pointer.y > innerHeight - 60 ? pointer.y - 40 : pointer.y + 20
          }}
        >
          {hover?.image ? 'Click to select this window' : 'Drag to select an area'}
        </div>
      )}
      {preview && areas.includes(preview) && (
        <img
          alt={`Preview of ${preview.name}`}
          className="pointer-events-none absolute top-[calc(26vh+60px)] left-1/2 max-h-[55vh] max-w-[70vw] -translate-x-1/2 rounded-xl shadow-popup"
          src={preview.image}
        />
      )}
      {!data.quick && (
        <div className="absolute inset-x-0 top-[26vh] mx-auto flex w-fit max-w-[94vw] flex-col items-center gap-2">
          {areas.length > 0 && (
            <div className="hex-glass-strong absolute bottom-full mb-2 flex max-w-[94vw] gap-2 overflow-x-auto rounded-[15px] p-2">
              {areas.map((area, i) => (
                <button
                  aria-label={area.name}
                  className="hex-focus relative flex shrink-0 items-center gap-2 rounded-[8px] text-left"
                  key={i}
                  onBlur={() => setPreview(undefined)}
                  onClick={() => {
                    setPreview(undefined)
                    setAreas(areas.filter((_, j) => i !== j))
                  }}
                  onFocus={() => setPreview(area)}
                  onMouseEnter={() => setPreview(area)}
                  onMouseLeave={() => setPreview(undefined)}
                  title={`Remove ${area.name}`}
                  type="button"
                >
                  <img
                    alt=""
                    className="h-14 w-20 rounded-[8px] bg-foreground/5 object-contain"
                    src={area.image}
                  />
                  {areas.length === 1 && (
                    <span className="max-w-44 truncate pr-3 text-[length:var(--text-secondary)]">
                      <span className="block truncate font-medium">{area.name}</span>
                      {area.title && <span className="text-muted">{area.title}</span>}
                    </span>
                  )}
                  <X
                    className="absolute -top-1 -right-1 rounded-full bg-foreground p-0.5 text-background"
                    size={16}
                  />
                </button>
              ))}
            </div>
          )}
          <div className="hex-glass-field hex-glass flex items-center gap-2 rounded-full p-2">
            <span className="px-2 font-medium">
              {hasWindows
                ? 'Select a window or drag an area'
                : 'Drag an area or select the entire screen'}
            </span>
            <button
              aria-label="Select entire screen"
              className={round}
              onClick={event => select(whole, data.mac ? event.metaKey : event.ctrlKey)}
              title="Entire screen"
              type="button"
            >
              <Monitor size={17} />
            </button>
            <button
              className={cn(
                round,
                'bg-foreground text-background hover:bg-foreground/85 disabled:opacity-40',
                'w-auto px-3'
              )}
              disabled={!ready || !areas.length}
              onClick={submit}
              type="button"
            >
              Attach
            </button>
            <button
              aria-label="Cancel"
              className={round}
              onClick={() => panel.action('finish')}
              type="button"
            >
              <X size={16} />
            </button>
          </div>
        </div>
      )}
      <div className="hex-glass-strong pointer-events-none absolute inset-x-0 bottom-8 mx-auto w-fit rounded-full px-4 py-2 text-[length:var(--text-secondary)]">
        {error ||
          (data.quick
            ? `${hasWindows ? 'Click a window or drag an area' : 'Drag an area'} · Esc to cancel`
            : areas.length === 8
              ? 'Eight selections · Remove one to add another'
              : `${hasWindows ? 'Click a window or drag an area' : 'Drag an area'} · Hold ${data.mac ? '⌘' : 'Ctrl'} to add more · Esc to cancel`)}
      </div>
    </div>
  )
}
