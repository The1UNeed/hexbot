import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { setActiveRpc } from '../../lib/rpc'
import type { Bot } from '../../lib/types'
import { useComputers } from '../../stores/computers'

import { ResourceDialog } from './resource-dialog'

const bot = { display_name: 'Owl', name: 'owl' } as Bot

afterEach(() => {
  vi.useRealTimers()
  setActiveRpc(null)
  useComputers.setState(useComputers.getInitialState())
})

it('keeps offline devices searchable and follows their connection while the picker is open', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const insert = vi.fn()
  const phone = { name: 'Phone', platform: 'ios', current: false, id: 'one-111111' }
  const other = { ...phone, current: true, id: 'two-222222' }
  const call = vi.fn().mockResolvedValue({ computers: [], devices: [phone, other] })
  setActiveRpc({ call } as never)
  render(<ResourceDialog bot={bot} close={vi.fn()} insert={insert} kind="device" />)

  const offline = await screen.findByRole('button', { name: /Phone.*Offline/ })
  expect(offline).toBeDisabled()
  fireEvent.click(offline)
  expect(insert).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: /Phone.*This device/ })).toBeEnabled()

  const search = screen.getByLabelText('Find a device')
  fireEvent.change(search, { target: { value: 'missing' } })
  expect(screen.getByText('No matching devices')).toBeVisible()
  fireEvent.change(search, { target: { value: '111111' } })
  expect(screen.queryByText(/This device/)).toBeNull()
  expect(screen.getByRole('button', { name: /Phone/ })).toBeDisabled()

  const online = { ...phone, connections: [{ route: 'LAN', latency_ms: 5 }] }
  call.mockResolvedValueOnce({ devices: [online, other] })
  await act(() => vi.advanceTimersByTimeAsync(8000))
  fireEvent.click(screen.getByRole('button', { name: /Phone.*Online/ }))
  expect(insert).toHaveBeenCalledWith('Use "Phone" (device:one-111111) for this message. ')

  await act(() => vi.advanceTimersByTimeAsync(8000))
  expect(screen.getByRole('button', { name: /Phone.*Offline/ })).toBeDisabled()
})

it('clears the folder filter when opening a matching subfolder', async () => {
  const call = async (method: string, { path = '/' }: { path?: string }) =>
    method === 'hexbot.computers.list'
      ? { computers: [] }
      : { path, entries: path === '/' ? ['Documents/', 'Photos/'] : [], shareable: false }

  setActiveRpc({ call } as never)
  render(<ResourceDialog bot={bot} close={vi.fn()} insert={vi.fn()} kind="folder" />)
  await screen.findByRole('button', { name: 'Photos' })
  const search = screen.getByLabelText('Find a folder')
  fireEvent.change(search, { target: { value: 'doc' } })
  expect(screen.queryByRole('button', { name: 'Photos' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Documents' }))
  expect(await screen.findByText('/Documents')).toBeVisible()
  expect(search).toHaveValue('')
})
