import { describe, expect, it, vi } from 'vitest'

import { type HexbotOSRow, watchHexbotOS } from './hexbotos'

const offer = {
  current: '0.1.3',
  version: '0.1.4',
  digest: 'sha256:' + 'a'.repeat(64),
  message: 'Available'
}

describe('HexbotOS Settings', () => {
  it('reads the daily check and sends the displayed release only once', async () => {
    const rpc = vi.fn().mockResolvedValueOnce(offer).mockResolvedValue({ installed: true })
    const show = vi.fn<(row: HexbotOSRow) => void>()
    const close = watchHexbotOS(rpc, show)
    await vi.waitFor(() => expect(show).toHaveBeenCalled())
    expect(rpc.mock.calls).toEqual([['hexbot.hexbotos.status']])
    const press = show.mock.lastCall![0].install!
    press()
    press()
    expect(show.mock.lastCall![0].busy).toBe(true)
    await vi.waitFor(() => expect(show.mock.lastCall![0].title).toBe('HexbotOS 0.1.4'))
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(rpc).toHaveBeenLastCalledWith(
      'hexbot.hexbotos.install',
      { version: '0.1.4', digest: offer.digest },
      180_000
    )
    expect(show.mock.lastCall![0].install).toBeUndefined()
    close()
  })

  it('refreshes a failed offer and hides Update without a checksum', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce(offer)
      .mockRejectedValueOnce(new Error('changed'))
      .mockResolvedValueOnce({ ...offer, digest: undefined })

    const show = vi.fn<(row: HexbotOSRow) => void>()
    const close = watchHexbotOS(rpc, show)
    await vi.waitFor(() => expect(show).toHaveBeenCalled())
    show.mock.lastCall![0].install!()
    await vi.waitFor(() => expect(show.mock.lastCall![0].message).toContain('Update failed'))
    expect(show.mock.lastCall![0].install).toBeUndefined()
    close()
  })

  it('discards the action when leaving the PC', async () => {
    const rpc = vi.fn().mockResolvedValue(offer)
    const show = vi.fn<(row: HexbotOSRow) => void>()
    const close = watchHexbotOS(rpc, show)
    await vi.waitFor(() => expect(show).toHaveBeenCalled())
    close()
    show.mock.lastCall![0].install!()
    expect(rpc).toHaveBeenCalledTimes(1)
  })
})
