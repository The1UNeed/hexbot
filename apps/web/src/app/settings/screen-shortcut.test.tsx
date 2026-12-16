import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import type { HexbotBridge } from '../../lib/bridge'
import { useConnection } from '../../stores/connection'

import { ScreenShortcut } from './screen-shortcut'

afterEach(() => {
  delete window.hexbot
  useConnection.setState({ target: null })
})

it('shows Allowed only for confirmed Computer Use grants and refreshes when the guide closes or access changes', async () => {
  const note = 'Allow Hexbot Computer Use in Accessibility on this Mac.'
  const base = { failure: '', granted: true, shortcut: '' }
  const state = vi.fn().mockResolvedValue({ ...base, computerUseNote: note })
  const permissions = vi.fn().mockResolvedValue(undefined)

  let closed = () => {}

  window.hexbot = {
    screen: {
      state,
      permissions,
      onPermissionsChanged: (read: () => void) => {
        closed = read

        return () => {}
      }
    }
  } as unknown as HexbotBridge

  render(<ScreenShortcut />)
  expect(await screen.findByText(note)).toBeVisible()
  expect(screen.getAllByText('Allowed')).toHaveLength(1)
  fireEvent.click(screen.getByText('Open settings'))
  expect(permissions).toHaveBeenCalledWith('computer')

  state.mockResolvedValue({ ...base, computerUseNote: null })
  await act(async () => closed())
  expect(screen.getAllByText('Allowed')).toHaveLength(2)
  expect(screen.queryByText('Open settings')).toBeNull()

  state.mockResolvedValue({ ...base, granted: false, computerUseNote: null })
  fireEvent.focus(window)
  await waitFor(() => expect(screen.getAllByText('Allowed')).toHaveLength(1))
  fireEvent.click(screen.getByText('Open settings'))
  expect(permissions).toHaveBeenLastCalledWith('screen')

  state.mockResolvedValue({ ...base, computerUseNote: note })
  fireEvent.focus(window)
  expect(await screen.findByText(note)).toBeVisible()
})

it('checks the daemon’s helper on a local connection and never treats an unknown status as granted', async () => {
  const state = vi.fn().mockResolvedValue({ failure: '', granted: true, shortcut: '' })
  const permissions = vi.fn().mockResolvedValue(undefined)

  window.hexbot = { screen: { state, permissions } } as unknown as HexbotBridge
  useConnection.setState({ target: { kind: 'local' } })
  render(<ScreenShortcut />)
  await screen.findByText('Allowed')
  expect(state).toHaveBeenCalledWith(true)
  fireEvent.click(screen.getByText('Open settings'))
  expect(permissions).toHaveBeenCalledWith('host-computer')
})
