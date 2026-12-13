import { type ReactNode, useEffect, useRef, useState } from 'react'

/**
 * Show the words first. Start the media request only when the user gets
 * near it, then leave the player or interactive page mounted as they scroll.
 */
export function WhenNearby({
  children,
  label,
  visual = false
}: {
  children: ReactNode
  label: string
  visual?: boolean
}) {
  const box = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined')

  useEffect(() => {
    if (!box.current || near) {
      return
    }

    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          setNear(true)
        }
      },
      { rootMargin: '300px' }
    )

    observer.observe(box.current)

    return () => observer.disconnect()
  }, [near])

  return near ? (
    children
  ) : (
    <div
      aria-busy
      aria-label={label}
      className={
        visual
          ? 'h-[120px] w-full'
          : 'aspect-video w-72 max-w-full rounded-panel bg-foreground/[0.06]'
      }
      ref={box}
    />
  )
}
