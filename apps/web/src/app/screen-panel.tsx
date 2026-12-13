import { ArrowUp, Check, ChevronDown, GripVertical, Monitor, Scan, X } from 'lucide-react'
import { type PointerEvent, useEffect, useRef, useState } from 'react'

import { Avatar } from '../components/ui/avatar'
import { Menu } from '../components/ui/menu'
import { botFace } from '../lib/avatar-builder'
import type { ScreenBot, ScreenResult } from '../lib/bridge'
import { cn } from '../lib/cn'

type Rect = { x: number; y: number; width: number; height: number; name: string; image?: string }
type Permission = {
  kind: 'permission'
  name: string
  icon: string
  target: 'driver' | 'screen' | 'disk'
}
type Capture = {
  kind: 'capture'
  windows: Rect[]
  image: string
  bots: ScreenBot[]
  mac: boolean
}
type Panel = {
  mount: (callback: (data: Permission | Capture) => void) => () => void
  action: (kind: 'drag' | 'finish' | 'pane', value?: ScreenResult | string) => void
}

declare global {
  interface Window {
    hexbotPanel?: Panel
  }
}

const round =
  'hex-focus grid size-[30px] shrink-0 place-items-center rounded-full hover:bg-foreground/10'

export function ScreenPanel({ panel }: { panel: Panel }) {
  const [data, setData] = useState<Capture | Permission>()
  useEffect(() => panel.mount(setData), [panel])

  if (!data) {
    return null
  }

  return data.kind === 'permission' ? (
    <PermissionGuide data={data} panel={panel} />
  ) : (
    <Picker data={data} panel={panel} />
  )
}

function PermissionGuide({ data, panel }: { data: Permission; panel: Panel }) {
  const [second, setSecond] = useState(false)
  const access = data.target === 'driver' && !second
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

function Picker({ data, panel }: { data: Capture; panel: Panel }) {
  const image = useRef<HTMLImageElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const start = useRef<{ x: number; y: number } | null>(null)
  const [hover, setHover] = useState<Rect>()
  const [areas, setAreas] = useState<Rect[]>([])
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [bot, setBot] = useState(data.bots[0])
  const [ready, setReady] = useState(false)
  const hasWindows = data.windows.some(window => window.image)
  const whole = { x: 0, y: 0, width: innerWidth, height: innerHeight, name: 'Entire screen' }

  const selection = (event: PointerEvent) => {
    const x = Math.round(Math.max(0, Math.min(innerWidth, event.clientX)))
    const y = Math.round(Math.max(0, Math.min(innerHeight, event.clientY)))
    const from = start.current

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
      w => x >= w.x && x < w.x + w.width && y >= w.y && y < w.y + w.height
    )

    return hit?.image ? hit : undefined
  }

  const select = (area?: Rect, more = false) => {
    if (!area || area.width < 3 || area.height < 3) {
      return
    }

    setAreas(current => (more ? [...current, area].slice(0, 8) : [area]))
    setHover(undefined)
    field.current?.focus()
  }

  const submit = () => {
    if (!ready || (!areas.length && !text.trim())) {
      return
    }

    try {
      panel.action('finish', {
        text: text.trim(),
        bot: bot?.name,
        images: areas.map(area => area.image ?? crop(image.current!, area, innerWidth, innerHeight))
      })
    } catch {
      setError('Could not capture this selection. Pick a smaller area.')
    }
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
        className="absolute inset-0 cursor-crosshair bg-black/35 backdrop-blur-[3px]"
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
          start.current = { x: Math.round(event.clientX), y: Math.round(event.clientY) }
        }}
        onPointerLeave={() => setHover(undefined)}
        onPointerMove={event => setHover(selection(event))}
        onPointerUp={event => {
          if (!start.current) {
            return
          }

          select(selection(event), data.mac ? event.metaKey : event.ctrlKey)
          start.current = null
        }}
      />
      {[...areas, ...(hover ? [hover] : [])].map((area, index) => (
        <div
          className="pointer-events-none absolute overflow-hidden rounded-[6px] ring-1 ring-white"
          key={index}
          style={{ left: area.x, top: area.y, width: area.width, height: area.height }}
        >
          <img
            alt=""
            className={
              area.image
                ? 'size-full bg-black object-contain'
                : 'absolute h-screen w-screen max-w-none'
            }
            src={area.image ?? data.image}
            style={area.image ? undefined : { left: -area.x, top: -area.y }}
          />
          <div className="hex-glass-strong absolute top-2 left-2 flex max-w-full items-center gap-2 truncate rounded-[10px] px-3 py-1.5 text-[length:var(--text-secondary)]">
            {index < areas.length ? <Check size={14} /> : <Scan size={14} />}
            {area.name}
          </div>
        </div>
      ))}
      <div className="absolute inset-x-0 top-[8vh] mx-auto flex w-fit max-w-[94vw] flex-col items-center gap-2">
        <div className="hex-glass-field hex-glass flex items-center gap-2 rounded-full p-2">
          {bot ? (
            <Menu
              items={data.bots.map(item => ({
                label: (
                  <span className="flex items-center gap-2">
                    <Avatar {...botFace(item)} name={item.display_name} size="sm" />
                    {item.display_name}
                    {item.name === bot.name && <Check size={14} />}
                  </span>
                ),
                onSelect: () => setBot(item)
              }))}
              trigger={
                <button
                  aria-label={`Change bot, ${bot.display_name}`}
                  className="hex-focus flex items-center gap-1 rounded-full pl-1"
                  type="button"
                >
                  <Avatar {...botFace(bot)} name={bot.display_name} size="sm" />
                  <ChevronDown size={12} />
                </button>
              }
            />
          ) : null}
          {bot ? (
            <input
              aria-label="Message"
              autoFocus
              className="w-[clamp(180px,22vw,380px)] bg-transparent px-1 text-[16px] outline-none placeholder:text-muted"
              onChange={event => setText(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  submit()
                }
              }}
              placeholder={`Ask ${bot.display_name}`}
              ref={field}
              value={text}
            />
          ) : (
            <span className="px-2 font-medium">
              {hasWindows
                ? 'Select a window or drag an area'
                : 'Drag an area or select the entire screen'}
            </span>
          )}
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
            aria-label={bot ? 'Send' : 'Attach'}
            className={cn(
              round,
              'bg-foreground text-background hover:bg-foreground/85 disabled:opacity-40',
              !bot && 'w-auto px-3'
            )}
            disabled={!ready || (!areas.length && !text.trim())}
            onClick={submit}
            type="button"
          >
            {bot ? <ArrowUp size={18} /> : 'Attach'}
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
        <div className="flex flex-wrap justify-center gap-1.5">
          {areas.map((area, i) => (
            <button
              className="hex-focus hex-glass-strong flex items-center gap-2 rounded-full px-3 py-1.5"
              key={i}
              onClick={() => setAreas(areas.filter((_, j) => i !== j))}
              type="button"
            >
              {area.name}
              <X size={13} />
            </button>
          ))}
        </div>
      </div>
      <div className="hex-glass-strong pointer-events-none absolute inset-x-0 bottom-8 mx-auto w-fit rounded-full px-4 py-2 text-[length:var(--text-secondary)]">
        {error ||
          (areas.length === 8
            ? 'Eight selections · Remove one to add another'
            : `${hasWindows ? 'Click a window or drag an area' : 'Drag an area'} · Hold ${data.mac ? '⌘' : 'Ctrl'} to add more · Esc to cancel`)}
      </div>
    </div>
  )
}
