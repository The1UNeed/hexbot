import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { Avatar } from '../components/ui/avatar'
import type { FloatingFace } from '../lib/bridge'
import { applyTheme } from '../stores/ui'

interface Badge {
  mount(callback: (data: FloatingFace) => void): () => void
  action(kind: 'down' | 'drop' | 'move' | 'open' | 'width', width?: number): void
}

declare global {
  interface Window {
    hexbotBadge?: Badge
  }
}

/** An isolated, non-activating window. Only a click asks the app for a capture. */
export function FloatingBot({ badge }: { badge: Badge }) {
  const [face, setFace] = useState<FloatingFace>()
  const button = useRef<HTMLButtonElement>(null)
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null)
  useEffect(() => badge.mount(setFace), [badge])

  useLayoutEffect(() => {
    if (face && button.current) {
      applyTheme(face.theme)
      badge.action('width', Math.ceil(button.current.getBoundingClientRect().width) + 16)
    }
  }, [badge, face])

  if (!face) {
    return null
  }

  const label = `Chat with ${face.name} and attach the active window`

  return (
    <div className="grid h-[48px] place-items-center">
      <button
        aria-label={label}
        className="hex-glass-strong hex-glass-press hex-focus flex h-[32px] w-max max-w-[210px] cursor-grab touch-none items-center gap-1.5 rounded-full bg-background pr-3 pl-1 text-[13px] font-semibold text-foreground select-none active:cursor-grabbing"
        onClick={() => {
          if (!drag.current?.moved) {
            badge.action('open')
          }
        }}
        onPointerCancel={() => {
          drag.current = null
          badge.action('drop')
        }}
        onPointerDown={event => {
          if (event.button === 0) {
            event.currentTarget.setPointerCapture(event.pointerId)
            drag.current = { x: event.screenX, y: event.screenY, moved: false }
            badge.action('down')
          }
        }}
        onPointerMove={event => {
          const start = drag.current

          if (
            start &&
            event.currentTarget.hasPointerCapture(event.pointerId) &&
            (start.moved || Math.hypot(event.screenX - start.x, event.screenY - start.y) >= 4)
          ) {
            start.moved = true
            badge.action('move')
          }
        }}
        onPointerUp={() => {
          if (drag.current?.moved) {
            badge.action('drop')
          }
        }}
        ref={button}
        title={label}
        type="button"
      >
        <Avatar
          className="pointer-events-none"
          image={face.image}
          mood={face.mood}
          name={face.name}
          size="sm"
          style={face.style}
        />
        <span className="truncate">{face.name}</span>
      </button>
    </div>
  )
}
