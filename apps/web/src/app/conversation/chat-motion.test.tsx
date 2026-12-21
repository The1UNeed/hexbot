import { cleanup, render } from '@testing-library/react'

import type { ApprovalRequest } from '../../lib/types'

import { cardKey, useCardMotion } from './chat-motion'

const live: ApprovalRequest = {
  choices: ['once', 'deny'],
  form: { kind: 'sign_in', site: 'example.com', title: 'Example' },
  messageId: 'message',
  receivedAt: 1,
  requestId: 'request',
  sessionId: 'session',
  toolId: 'tool'
}

it('keeps the same form through history sync even when a tool ID repeats in another turn', () => {
  const stored = { ...live, requestId: 'tool', toolId: undefined }
  expect(cardKey(live)).toBe(cardKey(stored, 'merged-message'))
  expect(cardKey(live)).not.toBe(cardKey({ ...stored, messageId: 'other' }, 'other'))
  expect(cardKey({ ...live, form: undefined })).toBe('request')
})

function Card({ answered }: { answered: boolean }) {
  const ref = useCardMotion(answered, 'vault')

  return (
    <div ref={ref} style={{ '--hex-motion-panel': '.24s' } as React.CSSProperties}>
      {answered ? 'Saved' : <input defaultValue="fixture" type="password" />}
    </div>
  )
}

const original = Element.prototype.animate
afterEach(() => {
  cleanup()

  if (original) {
    Element.prototype.animate = original
  } else {
    Reflect.deleteProperty(Element.prototype, 'animate')
  }

  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('folds an already cleared vault once, with production CSS units, and leaves restored cards still', () => {
  const animate = vi.fn(() => ({ cancel: vi.fn() }))
  Element.prototype.animate = animate as unknown as typeof original
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return new DOMRect(0, 0, 240, this.querySelector('input') ? 200 : 60)
  })

  const view = render(<Card answered={false} />)
  view.rerender(<Card answered />)
  const result = view.getByText('Saved')
  expect(result).toHaveAttribute('data-settling', 'vault')
  expect(document.querySelector('input')).toBeNull()
  expect(animate).toHaveBeenCalledWith(
    [{ height: '200px' }, { height: '200px', offset: 0.32 }, { height: '60px' }],
    expect.objectContaining({ duration: 240 })
  )
  view.unmount()
  render(<Card answered />)
  expect(animate).toHaveBeenCalledTimes(1)
})

it('skips travel and folding when the device asks for reduced motion', () => {
  const animate = vi.fn()
  Element.prototype.animate = animate
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  const view = render(<Card answered={false} />)
  view.rerender(<Card answered />)
  expect(animate).not.toHaveBeenCalled()
  expect(view.getByText('Saved')).not.toHaveAttribute('data-settling')
})
