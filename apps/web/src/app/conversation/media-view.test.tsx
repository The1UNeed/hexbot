import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import * as api from '../../lib/api'
import { useConnection } from '../../stores/connection'

import { markupSource, MediaView } from './media'

describe('media the daemon streams into the chat', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  const picture = (id: string) => ({
    mediaUrl: 'https://daemon.test/api/media/' + id.repeat(32),
    mime: 'image/png',
    modified: 0,
    name: 'shot.png',
    path: '/shot.png',
    size: 8,
    version: 'v'
  })

  const show = (onImage = vi.fn()) =>
    render(
      <MediaView
        fallback={null}
        kind="image"
        name="shot.png"
        onImage={onImage}
        path="/shot.png"
        sessionId="s"
      />
    )

  it('replaces a broken link after reconnect and leaves a decoded image in place', async () => {
    const read = vi
      .spyOn(api, 'filesRead')
      .mockResolvedValueOnce(picture('a'))
      .mockResolvedValueOnce(picture('b'))
      .mockResolvedValueOnce(picture('c'))

    const onImage = vi.fn()
    show(onImage)
    fireEvent.error(await screen.findByAltText('shot.png'))
    await act(async () => useConnection.getState().resumed())
    const image = screen.getByAltText('shot.png')
    expect(image).toHaveAttribute('src', picture('b').mediaUrl)
    fireEvent.load(image)
    await act(async () => useConnection.getState().resumed())
    expect(read).toHaveBeenCalledTimes(2)
    expect(screen.getByAltText('shot.png')).toBe(image)
    await act(async () => {
      fireEvent.click(image)
    })
    expect(onImage).toHaveBeenCalledWith(picture('c').mediaUrl, 'shot.png', expect.any(Function))
  })

  it('sets autoplay on tap and removes it from a replacement link after reconnect', async () => {
    vi.spyOn(api, 'videoThumbnail').mockResolvedValue(undefined)
    vi.spyOn(api, 'filesRead')
      .mockResolvedValueOnce({ ...picture('a'), mime: 'video/mp4' })
      .mockResolvedValueOnce({ ...picture('b'), mime: 'video/mp4' })

    render(
      <MediaView
        fallback={null}
        kind="video"
        name="clip.mp4"
        onImage={vi.fn()}
        path="/clip.mp4"
        sessionId="s"
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Load clip.mp4' }))
    const player = await screen.findByLabelText('clip.mp4')
    expect(player).toHaveAttribute('autoplay')
    fireEvent.loadedMetadata(player)
    await act(async () => useConnection.getState().resumed())
    expect(player).toHaveAttribute('src', picture('b').mediaUrl)
    expect(player).not.toHaveAttribute('autoplay')
  })

  it('retries a lost HTTP download only once on the same socket', async () => {
    const read = vi.spyOn(api, 'filesRead').mockResolvedValue(picture('a'))
    show()
    const image = await screen.findByAltText('shot.png')
    vi.useFakeTimers()
    fireEvent.error(image)
    await act(() => vi.advanceTimersByTimeAsync(1000))
    fireEvent.error(screen.getByAltText('shot.png'))
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(read).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: 'Reload shot.png' })).toBeEnabled()
  })

  it('hands Mark up a way to read it whole, as the editor draws bytes', async () => {
    const read = vi
      .spyOn(api, 'filesRead')
      .mockImplementation(async (_session, path, stream = true) => ({
        data_url: stream ? undefined : 'data:image/png;base64,iVBORw0KGgo=',
        mediaUrl: stream ? 'https://daemon.test/api/media/' + 'a'.repeat(32) : undefined,
        mime: 'image/png',
        modified: 0,
        name: 'shot.png',
        path,
        size: 8,
        version: 'v'
      }))

    const onImage = vi.fn()

    render(
      <MediaView
        fallback={null}
        kind="image"
        name="shot.png"
        onImage={onImage}
        path="/work/shot.png"
        sessionId="live-1"
      />
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Open shot.png' }))

    const [src, name, whole] = onImage.mock.calls[0]!

    expect([src, name]).toEqual(['https://daemon.test/api/media/' + 'a'.repeat(32), 'shot.png'])
    await expect(whole()).resolves.toBe('data:image/png;base64,iVBORw0KGgo=')
    expect(read).toHaveBeenLastCalledWith('live-1', '/work/shot.png', false)
    read.mockRestore()
  })
})

describe('Mark up on a picture', () => {
  it('opens bytes as they are, reads a streamed one whole, and opens nothing when that fails', async () => {
    await expect(markupSource('data:image/png;base64,AA')).resolves.toBe('data:image/png;base64,AA')
    await expect(
      markupSource('https://d/api/media/x', async () => 'data:image/png;base64,BB')
    ).resolves.toBe('data:image/png;base64,BB')
    await expect(
      markupSource('https://d/api/media/x', () => Promise.reject(new Error('gone')))
    ).resolves.toBeUndefined()
  })
})
