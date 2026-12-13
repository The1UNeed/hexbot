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

it('offers a native drag, then guides the driver through both permission panes', () => {
  const action = vi.fn()

  render(
    <ScreenPanel
      panel={{
        action,
        mount: receive => {
          receive({ kind: 'permission', target: 'driver', icon: 'icon.png', name: 'CuaDriver' })

          return () => {}
        }
      }}
    />
  )
  fireEvent.dragStart(screen.getByText('CuaDriver'))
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
          receive({ kind: 'capture', mac: true, image: 'example.png', windows: [], bots: [] })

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

it('previews and sends just the clicked window even when another app covers part of it', () => {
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
            bots: [],
            windows: [
              { x: 0, y: 0, width: 100, height: 100, name: 'Messages', image: 'private.png' },
              { x: 0, y: 0, width: 400, height: 300, name: 'Notes', image: 'notes.png' }
            ]
          })

          return () => {}
        }
      }}
    />
  )

  fireEvent.load(screen.getByRole('presentation'))
  const layer = container.querySelector('.cursor-crosshair')!
  const point = { button: 0, clientX: 130, clientY: 120 }
  layer.setPointerCapture = vi.fn()
  fireEvent.pointerDown(layer, point)
  fireEvent.pointerUp(layer, point)
  expect(container.querySelector('img[src="notes.png"]')).not.toBeNull()
  fireEvent.click(screen.getByText('Attach'))
  expect(action).toHaveBeenCalledWith('finish', expect.objectContaining({ images: ['notes.png'] }))
})