import { soundChoices, soundKinds, soundNames, soundSamples, soundWav } from '@hermes/shared'

import { useUi } from '../stores/ui'

import { routeEvent } from './events'
import { notifyUser } from './notify'
import { setShownSection } from './page-visible'
import { playSound } from './sounds'

const play = vi.fn()
const stop = vi.fn()

class FakeAudio {
  state = 'running'
  createBuffer(_channels: number, size: number) {
    const data = new Float32Array(size)

    return { getChannelData: () => data }
  }
  createBufferSource() {
    return {
      buffer: null as null | { getChannelData(): Float32Array },
      connect: vi.fn(),
      start() {
        play(this.buffer!.getChannelData())
      },
      stop
    }
  }
}

beforeEach(() => {
  vi.stubGlobal('AudioContext', FakeAudio)
  play.mockClear()
  stop.mockClear()
  useUi.setState({ notificationSounds: soundChoices() })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  setShownSection(null)
})

it('renders 20 distinct, short, unclipped sounds per type plus silence', () => {
  const sounds = new Set<string>()

  for (const kind of soundKinds) {
    const names = soundNames(kind)
    expect(names[0]).toBe('Silent')
    expect(new Set(names).size).toBe(21)

    for (let id = 1; id <= 20; id++) {
      const samples = soundSamples(kind, id)
      const wav = soundWav(kind, id)
      expect(wav.length).toBe(44 + samples.length * 2)
      expect(samples.length).toBeLessThan(24000 * 1.5)
      expect(samples.some(x => Math.abs(x) > 0.1)).toBe(true)
      expect(samples.every(x => Math.abs(x) < 1)).toBe(true)
      expect(Math.abs(samples.at(-1)!)).toBeLessThan(0.001)
      sounds.add(samples.filter((_, i) => i % 100 === 0).join(','))
    }
  }

  expect(sounds.size).toBe(80)
})

it('lets you audition sounds without changing choices or overlapping previews', () => {
  playSound('ask', 12, true)
  playSound('ask', 15, true)
  expect(stop).toHaveBeenCalledOnce()
  expect(play.mock.calls[1]![0]).toEqual(soundSamples('ask', 15))
  expect(useUi.getState().notificationSounds.ask).toBe(8)
})

it('sounds once for a different bot in front and for the same bot behind another window', () => {
  const banners = vi.fn()
  vi.stubGlobal(
    'Notification',
    class {
      static permission = 'granted'
      constructor(title: string, options: unknown) {
        banners(title, options)
      }
    }
  )
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  useUi.getState().setSound('done', 7)
  setShownSection('chat-a')

  const reply = (bot: string) =>
    routeEvent({
      type: 'message.complete',
      session_id: 'live-' + bot,
      payload: {
        bot,
        section_id: 'chat-' + bot,
        chat: true,
        notification: 'done',
        text: 'Ready',
        status: 'complete'
      }
    })

  reply('a')
  expect(play).not.toHaveBeenCalled()
  expect(banners).not.toHaveBeenCalled()
  reply('b')
  expect(play).toHaveBeenCalledOnce()
  expect(play.mock.calls[0]![0]).toEqual(soundSamples('done', 7))
  expect(banners).toHaveBeenCalledExactlyOnceWith('b', { body: 'Ready', silent: true })
  focus.mockReturnValue(false)
  reply('a')
  expect(play).toHaveBeenCalledTimes(2)
  useUi.getState().setSound('done', 0)
  reply('b')
  expect(play).toHaveBeenCalledTimes(2)
  expect(banners).toHaveBeenCalledTimes(3)
})

it('follows Electron’s final delivery decision even when the page is hidden', async () => {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  const notify = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  vi.stubGlobal('hexbot', { notify })
  setShownSection('chat')

  const alert = () =>
    notifyUser({ body: 'Which one?', kind: 'ask', sectionId: 'chat', title: 'Fox' })

  alert()
  await Promise.resolve()
  expect(play).not.toHaveBeenCalled()
  alert()
  await Promise.resolve()
  expect(play).toHaveBeenCalledOnce()
  expect(notify).toHaveBeenCalledWith(
    expect.objectContaining({ silent: true, backgroundOnly: true })
  )
})
