// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import type { WeChatLogin, WeChatState } from '../../../web/src/lib/types'
import { WeChatSettings } from '../screens/WeChatSettings'

const asked = vi.hoisted(() => ({
  confirm: vi.fn(),
  copy: vi.fn(() => Promise.resolve(true))
}))

vi.mock('expo-clipboard', () => ({ setStringAsync: asked.copy }))
vi.mock('react-native', async () => {
  const { createElement } = await import('react')
  return {
    StyleSheet: { create: (styles: unknown) => styles },
    View: (p: { accessibilityLabel?: string; children?: ReactNode }) =>
      createElement('div', { 'aria-label': p.accessibilityLabel }, p.children)
  }
})
vi.mock('react-native-svg', async () => {
  const { createElement } = await import('react')
  return {
    default: (p: { children?: ReactNode }) => createElement('svg', null, p.children),
    Path: (p: { d: string }) => createElement('path', { d: p.d })
  }
})
vi.mock('../ui/confirm', () => ({ confirm: asked.confirm }))
vi.mock('../ui', async () => {
  const { createElement } = await import('react')
  type P = Record<string, unknown> & { children?: ReactNode }
  const press = (p: P, ...children: ReactNode[]) =>
    createElement(
      p.onPress ? 'button' : 'div',
      { 'data-testid': p.testID, disabled: p.disabled, onClick: p.onPress },
      ...children
    )
  return {
    Button: (p: P) => press(p, p.label as string),
    Field: (p: P) =>
      createElement('input', {
        'data-testid': p.testID,
        onChange: (event: { target: { value: string } }) =>
          (p.onChangeText as (text: string) => void)(event.target.value),
        value: p.value as string
      }),
    Group: (p: P) => createElement('div', null, p.children, p.footer as string),
    Row: (p: P) => press(p, p.title as string, ' ', p.subtitle as string),
    Text: (p: P) => createElement('p', null, p.children)
  }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const login = (patch: Partial<WeChatLogin>): WeChatLogin => ({
  error: null,
  qr: null,
  state: 'scan',
  url: 'https://liteapp.weixin.qq.com/q/1',
  ...patch
})

function page(first: WeChatState) {
  const at = { changes: 0, state: first }
  const rpc = vi.fn(() => Promise.resolve(at.state))
  const element = () =>
    createElement(WeChatSettings, {
      bot: 'owl',
      changes: at.changes,
      connected: true,
      name: 'Owl',
      onPlugins: vi.fn(),
      rpc: rpc as never
    })
  const view = render(element())
  return {
    rpc,
    change(next: Partial<WeChatState>) {
      at.state = { ...at.state, ...next }
      at.changes++
      view.rerender(element())
    }
  }
}

it('follows a scan from the code to the connection, and disconnects', async () => {
  const { change, rpc } = page({ enabled: true, login: null, wechat: null })
  fireEvent.click(await screen.findByTestId('wechat-connect'))
  expect(rpc).toHaveBeenLastCalledWith('hexbot.wechat.connect', { bot: 'owl' })

  change({ login: login({ qr: { path: 'M0 0h1v1h-1z', size: 29 } }) })
  expect(await screen.findByLabelText('WeChat QR code')).toBeTruthy()
  fireEvent.click(screen.getByTestId('wechat-copy-link'))
  expect(asked.copy).toHaveBeenCalledWith('https://liteapp.weixin.qq.com/q/1')

  change({ login: login({ state: 'code' }) })
  fireEvent.change(await screen.findByTestId('wechat-code'), { target: { value: '42' } })
  fireEvent.click(screen.getByTestId('wechat-verify'))
  expect(rpc).toHaveBeenLastCalledWith('hexbot.wechat.verify', { bot: 'owl', code: '42' })

  change({
    login: null,
    wechat: { bot: 'owl', connected_at: 1, error: null, status: 'online' }
  })
  expect((await screen.findByTestId('wechat-state')).textContent).toBe('Owl Online in WeChat')
  expect(screen.queryByTestId('wechat-connect')).toBeNull()
  fireEvent.click(screen.getByTestId('wechat-disconnect'))
  asked.confirm.mock.calls[0]![2]()
  expect(rpc).toHaveBeenLastCalledWith('hexbot.wechat.disconnect', { bot: 'owl' })
})

it('sends you to Plugins while WeChat is off for the bot', async () => {
  page({ enabled: false, login: null, wechat: null })
  expect(await screen.findByText(/WeChat is off for Owl/)).toBeTruthy()
  expect(screen.queryByTestId('wechat-connect')).toBeNull()
})
