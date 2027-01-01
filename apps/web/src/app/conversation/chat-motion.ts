import { useLayoutEffect, useRef } from 'react'

import type { ApprovalRequest } from '../../lib/types'
import { visualsActions } from '../../stores/visuals'

const moving = () =>
  typeof Element.prototype.animate === 'function' &&
  !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

function timing(node: HTMLElement, token: 'rise' | 'panel' = 'panel') {
  const style = getComputedStyle(node)

  // The production CSS minifier can turn 240ms into .24s.
  const time = style.getPropertyValue('--hex-motion-' + token).trim()

  return {
    duration: parseFloat(time) * (time.endsWith('ms') ? 1 : 1000),
    easing: style.getPropertyValue('--hex-ease-out').trim()
  }
}

/** A live form and its stored result share a tool call within one message. */
export function cardKey(card: ApprovalRequest, message?: string) {
  const source = card.messageId ?? message
  const call = message ? card.requestId : card.toolId

  return source && call && card.form ? JSON.stringify([source, call]) : card.requestId
}

/** Keep only geometry between renders. A form may contain a visible secret. */
export function useCardMotion(answered: boolean, kind: 'choice' | 'connection' | 'vault') {
  const card = useRef<HTMLDivElement>(null)
  const before = useRef<{ height: number; width: number; x: number; y: number } | null>(null)
  useLayoutEffect(() => {
    const node = card.current

    if (!node || !moving()) {
      return
    }

    const title = node.querySelector<HTMLElement>('[data-card-title]')

    if (!answered) {
      const measure = () => {
        const box = node.getBoundingClientRect()
        const label = title?.getBoundingClientRect()
        before.current = {
          height: box.height,
          width: box.width,
          x: (label?.left ?? box.left) - box.left,
          y: (label?.top ?? box.top) - box.top
        }
      }

      measure()
      const observer = new ResizeObserver(measure)
      observer.observe(node)

      return () => observer.disconnect()
    }

    const start = before.current
    before.current = null

    if (!start?.height) {
      return
    }

    const end = node.getBoundingClientRect()
    const options = timing(node)
    // A different client can answer a Vault card that was never expanded here.
    const seal = kind === 'vault' && start.height > end.height
    node.style.setProperty('--card-before', start.width + 'px')
    node.dataset.settling = kind === 'vault' && !seal ? 'status' : kind
    let slide: Animation | undefined

    if (title) {
      const dest = title.getBoundingClientRect()
      const dx = start.x + end.left - dest.left
      const dy = start.y + end.top - dest.top
      slide = title.animate(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }],
        options
      )
    }

    const first = { height: start.height + 'px' }

    const fold = node.animate(
      [
        first,
        ...(seal ? [{ ...first, offset: 0.32, easing: options.easing }] : []),
        { height: end.height + 'px' }
      ],
      seal ? { duration: options.duration } : options
    )

    const clear = () => {
      delete node.dataset.settling
      node.style.removeProperty('--card-before')
    }

    fold.onfinish = clear

    return () => {
      slide?.cancel()
      fold.cancel()
      clear()
    }
  }, [answered, kind])

  return card
}

// The transcript and tab strip both clip their contents. Carry just a noninteractive
// copy of the destination across that boundary. Never copy a composer or form.
function travel(
  target: HTMLElement,
  from: DOMRect,
  token: 'panel' | 'rise',
  delay = 0,
  find?: () => HTMLElement | null
) {
  const prepare = (node: HTMLElement) => {
    if (node.hasAttribute('data-outgoing-text') && node.offsetHeight <= innerHeight / 2) {
      node.classList.add('hex-sent')
    }

    return node.getBoundingClientRect()
  }

  const end = prepare(target)
  // The tab is travelling in with the dock. Aim at the position where
  // the dock (including its gutters) meets the right edge of its track.
  const slide = target.closest('.hex-shell-slide')
  const overlay = target.closest('.hex-shell-panel')

  if (slide?.parentElement) {
    end.x += slide.parentElement.getBoundingClientRect().right - slide.getBoundingClientRect().right
  } else if (overlay instanceof HTMLElement) {
    end.x += overlay.offsetLeft - overlay.getBoundingClientRect().left
  }

  if (
    !end.width ||
    !from.width ||
    end.bottom <= 0 ||
    end.top >= innerHeight ||
    end.height > innerHeight / 2
  ) {
    return
  }

  const copy = target.cloneNode(true) as HTMLElement
  copy.removeAttribute('id')
  copy.removeAttribute('role')
  copy.removeAttribute('data-testid')
  copy.inert = true
  copy.setAttribute('aria-hidden', 'true')
  copy.classList.add('hex-flight')
  Object.assign(copy.style, {
    left: from.left + 'px',
    top: from.top + 'px',
    width: end.width + 'px',
    height: end.height + 'px'
  })
  document.body.append(copy)
  const options = { ...timing(target, token), delay, fill: 'both' as const }

  const scale = target.querySelector('img')
    ? Math.min(1, from.width / end.width, from.height / end.height)
    : 1

  const place = (box: DOMRect) => {
    copy.style.setProperty('--land-x', box.left - from.left + 'px')
    copy.style.setProperty('--land-y', box.top - from.top + 'px')
  }

  place(end)

  const flight = copy.animate(
    [{ transform: `scale(${scale})` }, { transform: 'translate(var(--land-x),var(--land-y))' }],
    options
  )

  const reveal = target.animate([{ opacity: 0 }, { opacity: 0 }], options)
  let frame = 0
  let last = end

  const stop = () => {
    if (cancelLanding === stop) {
      cancelLanding = undefined
    }

    cancelAnimationFrame(frame)
    copy.remove()
    flight.cancel()
    reveal.cancel()
    window.removeEventListener('resize', stop)
    document.removeEventListener('wheel', stop)
    document.removeEventListener('touchmove', stop)
  }

  // The composer can shrink and the working line can appear during a send.
  // A room also replaces its optimistic row with the daemon's copy.
  const follow = () => {
    if (!target.isConnected) {
      const next = find?.()

      if (!next || !(reveal.effect instanceof KeyframeEffect)) {
        stop()

        return
      }

      target = next
      reveal.effect.target = next
      prepare(next)
    }

    const box = target.getBoundingClientRect()

    if (box.left !== last.left || box.top !== last.top) {
      place(box)
      last = box
    }

    frame = requestAnimationFrame(follow)
  }

  if (find) {
    frame = requestAnimationFrame(follow)
  }

  window.addEventListener('resize', stop)
  document.addEventListener('wheel', stop, { passive: true })
  document.addEventListener('touchmove', stop, { passive: true })
  flight.onfinish = stop

  return stop
}

/** Capture the ready draft, just before the outgoing row takes its attachments. */
export function sendOrigin(field: HTMLElement | null) {
  if (!(field instanceof HTMLTextAreaElement) || !moving()) {
    return
  }

  const start = field.getBoundingClientRect()
  const hasText = Boolean(field.value.trim())

  const files = Array.from(
    field.closest('.hex-composer-dock')?.querySelectorAll('[data-draft-files] > *') ?? [],
    file => file.getBoundingClientRect()
  )

  return (id: string) => {
    const row = `[data-send-id="${CSS.escape(id)}"]`

    const lift = (first: boolean) => {
      if (!field.isConnected) {
        return
      }

      if (first && !document.querySelector(row)) {
        requestAnimationFrame(() => lift(false))

        return
      }

      const words = () => document.querySelector<HTMLElement>(row + ' [data-outgoing-text]')
      const text = hasText && words()

      if (text) {
        travel(text, start, 'panel', 0, words)
      }

      files.forEach((origin, i) => {
        const file = () =>
          document.querySelector<HTMLElement>(row + ` [data-outgoing-files] > :nth-child(${i + 1})`)

        const target = file()

        if (target && !target.querySelector('video,audio')) {
          travel(target, origin, 'panel', Math.min(i, 3) * 30, file)
        }
      })
    }

    // Hide the real tiles before the browser paints the newly committed row.
    queueMicrotask(() => lift(true))
  }
}

let cancelLanding: (() => void) | undefined

/** The first click opens the panel. Subsequent clicks only move to a new tab. */
export function openFromCard(source: HTMLElement, open: () => void) {
  const before = visualsActions()
  const origin = source.getBoundingClientRect()
  open()
  const { active } = visualsActions()
  cancelLanding?.()
  cancelLanding = undefined

  if (!active || !moving() || before.tabs.some(tab => tab.toolId === active)) {
    return
  }

  const frame = requestAnimationFrame(() => {
    if (active !== visualsActions().active) {
      return
    }

    const target = document.getElementById('visual-tab-' + active)

    if (target) {
      cancelLanding = travel(target, origin, before.shown ? 'rise' : 'panel')
    }
  })

  cancelLanding = () => cancelAnimationFrame(frame)
}
