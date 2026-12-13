import { useLayoutEffect, useRef } from 'react'
import { type VisualFrameProps, visualHeight } from './core/visual'

// Metro selects VisualFrame.native on iOS and Android. Web uses an opaque sandbox.
export function VisualFrame({ background, document, title, onHeight }: VisualFrameProps) {
  const frame = useRef<HTMLIFrameElement>(null)
  useLayoutEffect(() => {
    if (!onHeight) return
    const receive = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return
      const height = visualHeight(event.data)
      if (height) onHeight(height)
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [onHeight])

  return (
    <iframe
      ref={frame}
      title={title}
      srcDoc={document}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      style={{ border: 0, width: '100%', height: '100%', flex: 1, background }}
    />
  )
}
