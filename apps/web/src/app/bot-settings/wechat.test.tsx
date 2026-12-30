import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { routeEvent } from '../../lib/events'
import { setActiveRpc } from '../../lib/rpc'
import type { Bot, WeChatLogin, WeChatState } from '../../lib/types'
import { usePlugins } from '../../stores/plugins'
import { useWeChat } from '../../stores/wechat'

import { WeChatTab } from './wechat'

const navigate = vi.fn()

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }))

const owl = { display_name: 'Owl', name: 'owl', primary: false } as Bot

const login = (patch: Partial<WeChatLogin> = {}): WeChatLogin => ({
  error: null,
  qr: { path: 'M0 0h1v1h-1z', size: 29 },
  state: 'scan',
  url: 'https://liteapp.weixin.qq.com/q/1',
  ...patch
})

const online: WeChatState['wechat'] = { bot: 'owl', connected_at: 1, error: null, status: 'online' }

/** A daemon whose answers the test changes. */
function daemon(state: WeChatState) {
  const at = { state }

  const call = vi.fn((method: string) => {
    if (method === 'hexbot.wechat.connect') {
      at.state = { ...at.state, login: login() }
    } else if (method === 'hexbot.wechat.disconnect') {
      at.state = { ...at.state, login: null, wechat: null }
    }

    return Promise.resolve(at.state)
  })

  setActiveRpc({ call } as never)

  return {
    call,
    change(next: Partial<WeChatState>) {
      at.state = { ...at.state, ...next }
      routeEvent({ payload: { bot: 'owl' }, type: 'hexbot.wechat.changed' } as never)
    }
  }
}

describe('a bot in WeChat', () => {
  beforeEach(() => {
    useWeChat.setState({ byBot: {}, errors: {} })
    navigate.mockReset()
  })

  it('stays off until WeChat is turned on for the bot in Plugins', async () => {
    daemon({ enabled: false, login: null, wechat: null })
    render(<WeChatTab bot={owl} />)
    expect(await screen.findByText('WeChat is off for Owl.')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Open Plugins' }))
    expect(navigate).toHaveBeenCalledWith({ params: { tab: 'plugins' }, to: '/settings/$tab' })
    expect(usePlugins.getState().sought).toEqual({ kind: 'plugin', name: 'WeChat' })
  })

  it('follows a scan from the code to the connection', async () => {
    const { call, change } = daemon({ enabled: true, login: null, wechat: null })

    render(<WeChatTab bot={owl} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show QR code' }))
    const code = await screen.findByRole('img', { name: 'WeChat QR code' })

    // The quiet zone a scanner needs around the code.
    expect(code).toHaveAttribute('viewBox', '-3 -3 35 35')
    expect(screen.getByRole('link', { name: 'Open in browser' })).toHaveAttribute(
      'href',
      login().url
    )

    change({ login: login({ qr: null, state: 'code' }) })
    fireEvent.change(await screen.findByLabelText('Digits from WeChat'), {
      target: { value: '42' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('hexbot.wechat.verify', { bot: 'owl', code: '42' })
    )

    change({ login: login({ qr: null, state: 'scanned' }) })
    expect(await screen.findByText('Confirm on your phone to finish.')).toBeVisible()
    change({ login: null, wechat: online })
    expect(await screen.findByText('Online in WeChat')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Show QR code' })).toBeNull()
  })

  it('offers a new code when a scan failed or WeChat signed the bot out', async () => {
    const { change } = daemon({
      enabled: true,
      login: login({ error: 'Nobody scanned the code.', qr: null, state: 'failed' }),
      wechat: null
    })

    render(<WeChatTab bot={owl} />)
    expect(await screen.findByText('Nobody scanned the code.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Show a new code' })).toBeVisible()
    change({
      login: null,
      wechat: { ...online!, error: 'WeChat signed this bot out.', status: 'error' }
    })
    expect(await screen.findByText('WeChat signed this bot out.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Show QR code' })).toBeVisible()
  })

  it('says when the daemon is too old', async () => {
    setActiveRpc({ call: vi.fn().mockRejectedValue(new Error('unknown method')) } as never)
    render(<WeChatTab bot={owl} />)
    expect(await screen.findByText('Update the daemon to connect bots to WeChat.')).toBeVisible()
  })
})
