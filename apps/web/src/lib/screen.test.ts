import { afterEach, expect, it, vi } from 'vitest'

import { pickScreen, screenFiles } from './screen'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('turns separate selected regions into separate PNG attachments', () => {
  const files = screenFiles(['data:image/png;base64,AQ==', 'data:image/png;base64,AgM='])

  expect(files.map(file => [file.name, file.type, file.size])).toEqual([
    ['Screenshot 1.png', 'image/png', 1],
    ['Screenshot 2.png', 'image/png', 2]
  ])
})

it('stops every display track even if the tab closes before the first frame', async () => {
  const tracks = [{ stop: vi.fn() }, { stop: vi.fn() }]
  const getDisplayMedia = vi.fn().mockResolvedValue({ getTracks: () => tracks })

  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } })
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValue(new Error('Tab closed'))
  await expect(pickScreen()).rejects.toThrow('Tab closed')
  expect(getDisplayMedia).toHaveBeenCalledWith({ video: true, audio: false })

  for (const track of tracks) {
    expect(track.stop).toHaveBeenCalledOnce()
  }
})
