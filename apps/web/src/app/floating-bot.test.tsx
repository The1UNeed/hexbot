import { act, fireEvent, render, screen } from '@testing-library/react'

import type { FloatingFace } from '../lib/bridge'
import { useUi } from '../stores/ui'

import { FloatingBot } from './floating-bot'
import { AppearanceSettings } from './settings'

afterEach(() => {
  vi.unstubAllGlobals()
  useUi.getState().setFloatingBot(true)
})

it('shows only the primary face and a drag never starts selection', () => {
  let publish!: (face: FloatingFace) => void
  const action = vi.fn()
  const off = vi.fn()

  const badge = {
    action,
    mount(callback: typeof publish) {
      publish = callback

      return off
    }
  }

  const view = render(<FloatingBot badge={badge} />)

  const face = {
    name: 'Mika',
    style: { shape: 'hexagon', color: 'blue' },
    image: null,
    theme: 'system',
    mood: 'idle'
  } as const

  act(() => publish(face))
  const button = screen.getByRole('button', { name: /Mika/ })
  expect(screen.queryByText('Mika')).toBeNull()
  expect(screen.getByRole('img', { name: 'Mika' })).toBeVisible()
  button.setPointerCapture = vi.fn()
  button.hasPointerCapture = () => true
  fireEvent.pointerDown(button, { button: 0, pointerId: 1, screenX: 70 })
  fireEvent.pointerMove(button, { pointerId: 1, screenX: 120 })
  fireEvent.pointerUp(button, { pointerId: 1, screenX: 120 })
  fireEvent.click(button)
  expect(action).toHaveBeenCalledWith('move')
  expect(action).toHaveBeenCalledWith('drop')
  expect(action).not.toHaveBeenCalledWith('open')
  act(() => publish({ ...face, name: 'Rover', image: 'data:image/png;base64,AQID' }))
  expect(screen.getByRole('img', { name: 'Rover' }).querySelector('img')).toBeTruthy()
  fireEvent.pointerDown(button, { button: 0, pointerId: 2, screenX: 70 })
  fireEvent.pointerUp(button, { pointerId: 2, screenX: 70 })
  fireEvent.click(button)
  expect(action.mock.calls.filter(([kind]) => kind === 'open')).toHaveLength(1)
  view.unmount()
  expect(off).toHaveBeenCalledOnce()
})

it('offers the preference only in the desktop app and remembers both settings', () => {
  const view = render(<AppearanceSettings />)
  expect(screen.queryByRole('switch')).toBeNull()
  vi.stubGlobal('hexbot', { floatingBot: {} })
  view.rerender(<AppearanceSettings />)
  const toggle = screen.getByRole('switch', { name: 'Floating primary bot' })
  expect(toggle).toBeChecked()
  const saved = () => JSON.parse(localStorage.getItem('hexbot.ui')!).state
  fireEvent.click(toggle)
  expect(saved().floatingBot).toBe(false)
  fireEvent.click(toggle)
  expect(saved().floatingBot).toBe(true)
  act(() => useUi.getState().openMiniChat('c1'))
  expect(saved().miniChat).toBeUndefined()
  expect(saved().rightPanelOpen).toBe(true)
  act(() => useUi.getState().exitMiniChat())
  expect(useUi.getState().rightPanelOpen).toBe(true)
})
