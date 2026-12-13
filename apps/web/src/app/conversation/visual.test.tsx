import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ToolCall } from '../../lib/types'
import { useConnection } from '../../stores/connection'
import { useVisuals, visualsActions } from '../../stores/visuals'

import { readVisualTheme, visualDocument, visualsOf } from './visual'
import { VisualBubble, VisualPanel } from './visual-frame'

const call = (partial: Partial<ToolCall>): ToolCall => ({
  args: { html: '<p>chart</p>', title: 'Costs' },
  durationS: 0,
  name: 'hexbot_show_html',
  result: null,
  startedAt: 0,
  status: 'ok',
  toolId: 't1',
  ...partial
})

const theme = { appearance: 'dark' as const, variables: { '--background': '#0e0e0e' } }

describe('visualsOf', () => {
  it('keeps finished visuals, live or restored, and skips the rest', () => {
    const visuals = visualsOf({
      toolCalls: [
        call({}),
        call({ args: '{"html":"<svg></svg>","title":"Map"}', toolId: 't2' }),
        call({ status: 'error', toolId: 't3' }),
        call({ status: 'running', toolId: 't4' }),
        call({ args: { html: ' ', title: 'Empty' }, toolId: 't5' }),
        call({ name: 'terminal', toolId: 't6' })
      ]
    })

    expect(visuals).toEqual([
      { html: '<p>chart</p>', title: 'Costs', toolId: 't1' },
      { html: '<svg></svg>', title: 'Map', toolId: 't2' }
    ])
  })
})

describe('visualDocument', () => {
  it('puts the theme and bootstrap ahead of the page, under one doctype', () => {
    const document = visualDocument('<!DOCTYPE html><html><body>hi</body></html>', theme)

    expect(document.match(/<!doctype/gi)).toHaveLength(1)
    expect(document.startsWith('<!doctype html><style id="hexbot-theme">')).toBe(true)
    expect(document.endsWith('<html><body>hi</body></html>')).toBe(true)
  })

  it('keeps theme values from closing the bootstrap script', () => {
    const document = visualDocument('<p>hi</p>', {
      appearance: 'light',
      variables: { '--font-sans': '</script><script>alert(1)</script>' }
    })

    expect(document.match(/<\/script>/g)).toHaveLength(1)
  })

  it('shows scrollbars inside the page, so a capped list cannot hide its overflow', () => {
    const document = visualDocument('<ol style="max-height:480px;overflow:auto"></ol>', theme)
    const base = document.indexOf(':not(:root)::-webkit-scrollbar{')

    expect(base).toBeGreaterThan(-1)
    expect(base).toBeLessThan(document.indexOf('<ol'))
  })
})

describe('readVisualTheme', () => {
  afterEach(() => {
    delete document.documentElement.dataset.theme
    document.documentElement.style.cssText = ''
  })

  it('follows the theme the user chose and maps the app tokens', () => {
    document.documentElement.dataset.theme = 'dark'
    document.documentElement.style.setProperty('--hex-chart-1', '#8b85ff')

    expect(readVisualTheme()).toMatchObject({
      appearance: 'dark',
      variables: { '--chart-1': '#8b85ff' }
    })
  })
})

const costs = { html: '<p>chart</p>', title: 'Costs', toolId: 't1' }
const map = { html: '<svg></svg>', title: 'Map', toolId: 't2' }

describe('VisualBubble', () => {
  afterEach(() => visualsActions().closeAll())

  it('recovers from a lost frame and bounds retries if the bootstrap never loads', () => {
    vi.useFakeTimers()

    try {
      render(<VisualBubble visual={costs} />)
      const first = screen.getByTitle('Costs')

      const miss = () =>
        act(() => {
          vi.advanceTimersByTime(12_000)
        })

      miss()
      expect(screen.getByTitle('Costs')).not.toBe(first)
      miss()
      expect(screen.queryByTitle('Costs')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Reload visual' }))
      miss()
      miss()
      expect(screen.queryByTitle('Costs')).toBeNull()
      act(() => useConnection.getState().resumed())
      const recovered = screen.getByTitle('Costs') as HTMLIFrameElement
      expect(recovered).toHaveAttribute('sandbox', 'allow-scripts')
      // A drawing made of absolutely positioned elements can measure zero.
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { method: 'ui/notifications/size-changed', params: { height: 0 } },
            source: recovered.contentWindow
          })
        )
      })
      act(() => {
        vi.advanceTimersByTime(60_000)
      })
      act(() => useConnection.getState().resumed())
      expect(screen.getByTitle('Costs')).toBe(recovered)
      expect(recovered).toHaveClass('opacity-100')
    } finally {
      vi.useRealTimers()
    }
  })

  it('writes the page once the frame is ready and follows its height', () => {
    render(<VisualBubble visual={costs} />)
    const frame = screen.getByTitle('Costs') as HTMLIFrameElement
    const target = frame.contentWindow!
    const post = vi.spyOn(target, 'postMessage').mockImplementation(() => {})

    const send = (data: unknown, source: Window = target) =>
      act(() => {
        window.dispatchEvent(new MessageEvent('message', { data, source }))
      })

    send({ jsonrpc: '2.0', method: 'hexbot/visual/ready' })
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'hexbot/visual/show',
        params: { document: expect.stringContaining('<p>chart</p>') }
      }),
      '*',
      [expect.any(MessagePort)]
    )

    send({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 432.2 } })
    expect(frame.style.height).toBe('433px')

    send({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 9000 } })
    expect(frame.style.height).toBe('2000px')

    // A link the page asks for waits for the user to open it from the app;
    // anything but http(s) is never offered.
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    send({
      id: 'link-1',
      jsonrpc: '2.0',
      method: 'ui/open-link',
      params: { url: 'javascript:alert(1)' }
    })
    expect(screen.queryByRole('button', { name: /^Open example/ })).toBeNull()
    send({
      id: 'link-2',
      jsonrpc: '2.0',
      method: 'ui/open-link',
      params: { url: 'https://example.com/costs' }
    })
    expect(open).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Open example.com/costs' }))
    expect(open).toHaveBeenCalledWith('https://example.com/costs', '_blank', 'noopener,noreferrer')
    expect(screen.queryByRole('button', { name: /^Open example/ })).toBeNull()

    // Another window cannot resize the frame.
    send(
      { jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 10 } },
      window
    )
    expect(frame.style.height).toBe('2000px')
  })

  it('opens a link the user clicked at once, from the port only its bootstrap holds', async () => {
    render(<VisualBubble visual={costs} />)
    const target = (screen.getByTitle('Costs') as HTMLIFrameElement).contentWindow!
    const post = vi.spyOn(target, 'postMessage').mockImplementation(() => {})
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    const activation = { hasBeenActive: true, isActive: true }

    open.mockClear()
    Object.defineProperty(navigator, 'userActivation', { configurable: true, value: activation })

    try {
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { jsonrpc: '2.0', method: 'hexbot/visual/ready' },
            source: target
          })
        )
      })
      const port = ((post.mock.calls[0] as unknown[])[2] as MessagePort[])[0]!

      // A visual repeating the frame page's ready gets no page and no port.
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { jsonrpc: '2.0', method: 'hexbot/visual/ready' },
            source: target
          })
        )
      })
      expect(post).toHaveBeenCalledTimes(1)

      const click = (url: string) =>
        port.postMessage({ id: url, jsonrpc: '2.0', method: 'ui/open-link', params: { url } })

      click('https://example.com/video')
      await vi.waitFor(() =>
        expect(open).toHaveBeenCalledWith(
          'https://example.com/video',
          '_blank',
          'noopener,noreferrer'
        )
      )

      // Without the click's activation it waits for the app's button.
      activation.isActive = false
      click('https://example.com/later')
      expect(await screen.findByRole('button', { name: 'Open example.com/later' })).toBeTruthy()
      expect(open).toHaveBeenCalledTimes(1)
      port.close()
    } finally {
      Reflect.deleteProperty(navigator, 'userActivation')
      open.mockRestore()
    }
  })

  it("keeps the bot's colour on the icon and the page on a neutral background", () => {
    const root = document.documentElement.style
    root.setProperty('--hex-bubble', '#232326')
    root.setProperty('--hex-background', '#fff')
    root.setProperty('--hex-bot-muted', '#bebebe')
    render(<VisualBubble color="#ef4444" visual={costs} />)
    const frame = screen.getByTitle('Costs') as HTMLIFrameElement
    const post = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {})

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { jsonrpc: '2.0', method: 'hexbot/visual/ready' },
          source: frame.contentWindow
        })
      )
    })

    const card = screen.getByTestId('visual-bubble')
    expect(card.style.backgroundColor).toBe('')
    expect(card.querySelector('svg')?.parentElement?.style.backgroundColor).toContain('#ef4444')
    const page = post.mock.calls[0]?.[0] as { params: { document: string } }
    expect(page.params.document).toContain('"--background":"#fff"')
    expect(page.params.document).not.toContain('#bebebe')
    root.cssText = ''
  })

  it('stays live in the chat and expands beside it as a tab', () => {
    render(<VisualBubble visual={costs} />)

    expect(screen.queryByRole('button', { name: /HTML/ })).toBeNull()
    expect(screen.getByTitle('Costs')).toBeVisible()

    const expand = screen.getByRole('button', { name: 'Expand beside the chat' })
    fireEvent.click(expand)
    expect(useVisuals.getState()).toMatchObject({ active: 't1', tabs: [costs] })
    expect(expand).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTitle('Costs')).toBeVisible()
  })
})

describe('visual tabs', () => {
  afterEach(() => visualsActions().closeAll())

  it('open like browser tabs: once each, the closed one handing over to its neighbour', () => {
    const { activate, close, open } = visualsActions()
    open(costs)
    open(map)
    open(costs)
    expect(useVisuals.getState()).toMatchObject({ active: 't1', tabs: [costs, map] })

    activate('t2')
    close('t2')
    expect(useVisuals.getState()).toMatchObject({ active: 't1', tabs: [costs] })

    close('t1')
    expect(useVisuals.getState()).toMatchObject({ active: null, tabs: [] })
  })

  it('keep every page mounted and switch between them in the panel', () => {
    act(() => {
      visualsActions().open(costs)
      visualsActions().open(map)
    })
    render(<VisualPanel />)

    const first = screen.getByTitle('Costs')
    expect(first).not.toBeVisible()
    expect(screen.getByTitle('Map')).toBeVisible()

    fireEvent.click(screen.getByRole('tab', { name: 'Costs' }))
    expect(screen.getByRole('tab', { name: 'Costs' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTitle('Costs')).toBe(first)
    expect(first).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Close Costs' }))
    expect(screen.queryByTitle('Costs')).toBeNull()
    expect(screen.getByTitle('Map')).toBeVisible()
  })
})
