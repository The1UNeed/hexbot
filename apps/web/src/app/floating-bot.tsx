import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { Avatar } from '../components/ui/avatar'
import type { FloatingFace } from '../lib/bridge'
import { applyTheme } from '../stores/ui'

interface Badge {
  mount(callback: (data: FloatingFace) => void): () => void
  action(kind: 'down' | 'drop' | 'move' | 'open' | 'painted'): void
}

declare global {
  interface Window {
    hexbotBadge?: Badge
  }
}

/** An isolated, non-activating window. Only a click asks the app for a capture. */
export function FloatingBot({ badge }: { badge: Badge }) {
  const [face, setFace] = useState<FloatingFace>()
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null)
  useEffect(() => badge.mount(setFace), [badge])

  useLayoutEffect(() => {
    if (face) {
      applyTheme(face.theme)
      badge.action('painted')
    }
  }, [badge, face])

  if (!face) {
    return null
  }

  const label = `Select a window or area to ask ${face.name}`

  return (
    <div className="grid h-[48px] place-items-center">
      <button
        aria-label={label}
        className="hex-focus grid size-10 cursor-pointer touch-none place-items-center rounded-full select-none active:cursor-grabbing motion-safe:transition-transform motion-safe:hover:scale-110 motion-safe:active:scale-95"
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
        type="button"
      >
        <Avatar
          className="pointer-events-none drop-shadow-md"
          image={face.image}
          mood={face.mood}
          name={face.name}
          size="lg"
          style={face.style}
        />
      </button>
    </div>
  )
}
