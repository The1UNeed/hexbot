import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { crop, ScreenPanel } from './screen-panel'

afterEach(() => vi.restoreAllMocks())

it('crops only the selected rectangle in physical pixels on a Retina display', () => {
  const drawImage = vi.fn()
  const context = { drawImage } as unknown as CanvasRenderingContext2D

  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context)
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('selected')
  const img = { naturalHeight: 1800, naturalWidth: 2880 } as HTMLImageElement

  expect(crop(img, { x: 13, y: 20, width: 100, height: 80, name: 'App' }, 1440, 900)).toBe(
    'selected'
  )
  expect(drawImage).toHaveBeenCalledWith(img, 26, 40, 200, 160, 0, 0, 200, 160)
})

it('offers a native drag, then guides Hexbot through both permission panes', () => {
  const action = vi.fn()

  render(
    <ScreenPanel
      panel={{
        action,
        mount: receive => {
          receive({
            kind: 'permission',
            target: 'computer',
            icon: 'icon.png',
            name: 'Hexbot Computer Use'
          })

          return () => {}
        }
      }}
    />
  )
  fireEvent.dragStart(screen.getByText('Hexbot Computer Use'))
  expect(action).toHaveBeenCalledWith('drag')
  fireEvent.click(screen.getByText('Open Accessibility'))
  expect(action).toHaveBeenLastCalledWith('pane', 'accessibility')
  fireEvent.click(screen.getByText('Next · Screen Recording'))
  expect(action).toHaveBeenLastCalledWith('pane', 'screen')
  fireEvent.click(screen.getByText('Done'))
  expect(action).toHaveBeenLastCalledWith('finish')
})

it('attaches only after confirmation and allows a selection to be removed', () => {
  const action = vi.fn()

  render(
    <ScreenPanel
      panel={{
        action,
        mount: receive => {
          receive({ kind: 'capture', mac: true, image: 'example.png', windows: [] })

          return () => {}
        }
      }}
    />
  )
  fireEvent.load(screen.getByRole('presentation'))
  const attach = screen.getByText('Attach')
  expect(attach).toBeDisabled()
  fireEvent.click(screen.getByLabelText('Select entire screen'))
  expect(attach).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: 'Entire screen' }))
  expect(attach).toBeDisabled()
  fireEvent.click(screen.getByLabelText('Cancel'))
  expect(action.mock.calls).toEqual([['finish']])
})

it('highlights the initial window at display scale and sends its ID, never the preview', () => {
  const action = vi.fn()

  const { container } = render(
    <ScreenPanel
      panel={{
        action,
        mount: receive => {
          receive({
            kind: 'capture',
            mac: true,
            image: 'display.png',
            display: { width: innerWidth * 2, height: innerHeight * 2 },
            cursor: { x: 300, y: 240 },
            windows: [
              { x: 0, y: 0, width: 200, height: 200, name: 'Unavailable' },
              { x: 0, y: 0, width: 250, height: 250, name: 'Mail', id: 7, image: 'private.png' },
              {
                x: 0,
                y: 0,
                width: 400,
                height: 300,
                name: 'Notes',
                title: 'Travel',
                image: 'preview.png',
                id: 42
              }
            ]
          })

          return () => {}
        }
      }}
    />
  )

  expect(screen.getByText('Travel')).toBeVisible()
  expect(screen.getByText('Notes').parentElement?.parentElement).toHaveStyle({
    width: '200px',
    height: '150px'
  })
  fireEvent.load(screen.getByRole('presentation'))
  const layer = container.querySelector('.cursor-crosshair')!
  layer.setPointerCapture = vi.fn()

  const click = (x: number, y: number) => {
    const point = { button: 0, clientX: x, clientY: y }
    fireEvent.pointerDown(layer, point)
    fireEvent.pointerUp(layer, point)
  }

  click(40, 40)
  expect(screen.getByText('Attach')).toBeDisabled()
  click(150, 120)
  expect(container.querySelector('button img[src="preview.png"]')).not.toBeNull()
  expect(action).not.toHaveBeenCalled()
  fireEvent.click(screen.getByLabelText('Select entire screen'), { metaKey: true })
  fireEvent.click(screen.getByText('Attach'))
  expect(action).toHaveBeenCalledWith(
    'finish',
    expect.objectContaining({ images: [42, 'display.png'] })
  )
})
