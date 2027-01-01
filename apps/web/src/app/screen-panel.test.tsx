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

function quickPicker() {
  const action = vi.fn()

  const { container } = render(
    <ScreenPanel
      panel={{
        action,
        mount: receive => {
          receive({
            kind: 'capture',
            quick: true,
            mac: false,
            image: 'display.png',
            windows: [
              { x: 10, y: 10, width: 100, height: 80, name: 'Front', id: 9, image: 'front.png' },
              { x: 30, y: 40, width: 200, height: 80, name: 'Back', id: 2, image: 'back.png' }
            ]
          })

          return () => {}
        }
      }}
    />
  )

  const display = screen.getByRole('presentation')
  fireEvent.load(display)
  const layer = container.querySelector('.cursor-crosshair')!
  layer.setPointerCapture = vi.fn()

  const select = (x: number, y: number, width = 0, height = 0) => {
    fireEvent.pointerDown(layer, { button: 0, clientX: x, clientY: y })
    fireEvent.pointerUp(layer, { button: 0, clientX: x + width, clientY: y + height })
  }

  return { layer, action, select, display }
}

it('highlights the window under the crosshair and goes directly to a single-line question', () => {
  const { layer, action, select } = quickPicker()
  expect(screen.queryByText('Attach')).toBeNull()
  fireEvent.pointerMove(layer, { clientX: 130, clientY: 55 })
  expect(screen.getByText('Back')).toBeVisible()
  fireEvent.pointerMove(layer, { clientX: 60, clientY: 55 })
  expect(screen.getByText('Front')).toBeVisible()
  expect(screen.queryByRole('textbox')).toBeNull()
  select(60, 55)
  expect(screen.getByRole('img', { name: 'Front' })).toHaveAttribute('src', 'front.png')
  expect(layer).not.toBeInTheDocument()
  const field = screen.getByRole('textbox', { name: 'Message' })
  expect(field).toHaveFocus()
  expect(field.tagName).toBe('INPUT')
  fireEvent.change(field, { target: { value: '  ' } })
  fireEvent.keyDown(field, { key: 'Enter' })
  fireEvent.change(field, { target: { value: ' Which train? ' } })
  fireEvent.keyDown(field, { key: 'Enter', isComposing: true })
  expect(action.mock.calls).toEqual([['compose', 9]])
  fireEvent.keyDown(field, { key: 'Enter' })
  fireEvent.keyDown(field, { key: 'Enter' })
  expect(action.mock.calls).toEqual([
    ['compose', 9],
    ['finish', { text: 'Which train?', images: [9] }]
  ])
})

it('keeps a removed screenshot out of the message and restores keyboard focus', () => {
  const { action, select } = quickPicker()
  select(60, 55)
  const field = screen.getByRole('textbox')
  fireEvent.change(field, { target: { value: 'Hi' } })
  fireEvent.click(screen.getByRole('button', { name: 'Remove screenshot' }))
  expect(field).toHaveFocus()
  expect(screen.queryByRole('img')).toBeNull()
  expect(action).toHaveBeenLastCalledWith('discard')
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  expect(action).toHaveBeenLastCalledWith('finish', { text: 'Hi', images: [] })
})

it('only submits the selected crop, and clicking empty space never captures a display', () => {
  const { action, select, display } = quickPicker()
  select(300, 200)
  expect(action).not.toHaveBeenCalled()
  Object.defineProperties(display, {
    naturalWidth: { value: innerWidth },
    naturalHeight: { value: innerHeight }
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn()
  } as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('only-crop.png')
  select(60, 55, 120, 80)
  const field = screen.getByRole('textbox')
  fireEvent.change(field, { target: { value: 'Summarize' } })
  fireEvent.keyDown(field, { key: 'Enter' })
  expect(action).toHaveBeenLastCalledWith('finish', {
    text: 'Summarize',
    images: ['only-crop.png']
  })
})
