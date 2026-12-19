import { act, fireEvent, render } from '@testing-library/react'

import { Avatar, LiveFace } from '../components/ui/avatar'
import { HexbotMark } from '../components/ui/wordmark'

import { FACE_EMOTIONS, FACE_MOODS, moodForStatus } from './face'
import { AVATAR_SHAPES, CAPSULE_EYE } from './face-geometry'
import { FaceMotion, MORPHS, restFrame } from './face-motion'

const observations: {
  callback: IntersectionObserverCallback
  disconnect: ReturnType<typeof vi.fn<() => void>>
  element?: Element
}[] = []

beforeEach(() => {
  observations.length = 0
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      entry: (typeof observations)[number]
      constructor(callback: IntersectionObserverCallback) {
        this.entry = { callback, disconnect: vi.fn() }
        observations.push(this.entry)
      }
      observe(element: Element) {
        this.entry.element = element
      }
      disconnect() {
        this.entry.disconnect()
      }
    }
  )
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('original faces', () => {
  it('rests in every mood, with outline and colours, without scheduling frames while held', () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame')
    const { container, rerender } = render(<LiveFace color="pink" eyes="white" still />)
    const svg = container.querySelector('svg')!

    for (const mood of [...FACE_MOODS, ...FACE_EMOTIONS]) {
      rerender(
        <LiveFace color="blue" eyes="black" look="left" mood={mood} shape="triangle" still />
      )
      expect(svg).toHaveAttribute('data-mood', mood)
      expect(svg).toHaveAttribute('data-moving', 'false')
      expect(svg.querySelector('path')).toHaveAttribute(
        'd',
        AVATAR_SHAPES.find(s => s.id === 'triangle')!.path
      )
      expect(svg.querySelector('path')).toHaveAttribute('fill', 'blue')
      expect(svg.querySelector('.hex-eye-shape')).toHaveAttribute('fill', 'black')
      expect(svg.querySelector('.hex-eye-shape')).toHaveAttribute('d', CAPSULE_EYE)
      const rest = restFrame(mood, 'left')
      expect(svg.querySelector('.hex-eye')).toHaveAttribute('transform', rest.eyes[0])
      expect(svg.querySelector('[data-part="head"]')).toHaveAttribute('transform', rest.head)
      expect(svg.querySelector('[data-part="body"]')).toHaveAttribute(
        'display',
        MORPHS[mood] ? 'none' : 'inline'
      )
      expect(
        [...svg.querySelectorAll('[data-part="morph"]')]
          .filter(morph => morph.getAttribute('display') === 'inline')
          .map(morph => morph.getAttribute('data-morph'))
      ).toEqual(MORPHS[mood] ? [MORPHS[mood]] : [])
    }

    expect(raf).not.toHaveBeenCalled()
    raf.mockRestore()
  })

  it('stops offscreen motion and resumes with current props', () => {
    const { container, rerender, unmount } = render(
      <LiveFace color="pink" eyes="white" mood="working" />
    )

    const observation = observations[0]!

    const intersect = (visible: boolean) =>
      act(() =>
        observation.callback(
          [{ isIntersecting: visible } as IntersectionObserverEntry],
          {} as IntersectionObserver
        )
      )

    intersect(false)
    expect(container.querySelector('svg')).toHaveAttribute('data-moving', 'false')
    rerender(<LiveFace color="blue" eyes="black" mood="writing" />)
    expect(container.querySelector('svg')).toHaveAttribute('data-mood', 'writing')
    intersect(true)
    expect(container.querySelector('svg')).toHaveAttribute('data-moving', 'true')
    unmount()
    expect(observation.disconnect).toHaveBeenCalledOnce()
  })

  it('stops effects while the page is hidden and resumes when it returns', () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    const { container, unmount } = render(<LiveFace color="pink" eyes="white" mood="working" />)
    hidden.mockReturnValue(true)
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(container.querySelector('svg')).toHaveAttribute('data-moving', 'false')
    hidden.mockReturnValue(false)
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(container.querySelector('svg')).toHaveAttribute('data-moving', 'true')
    unmount()
    hidden.mockRestore()
  })

  it('keeps keyed faces and their acts together, then cleans all observers and timers on unmount', () => {
    vi.useFakeTimers()

    const rows = (names: string[]) => (
      <>
        {names.map(name => (
          <Avatar act={name === 'Scout' ? 'type' : null} key={name} name={name} />
        ))}
      </>
    )

    const { container, rerender, unmount } = render(rows(['Scout', 'Builder']))
    const scout = container.querySelector('[aria-label="Scout"]')!
    expect(scout.querySelector('[data-act]')).not.toBeNull()
    rerender(rows(['Builder', 'Scout']))
    expect(container.lastChild).toBe(scout)
    expect(scout.querySelector('[data-act]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Builder"] [data-act]')).toBeNull()
    unmount()
    expect(observations.every(item => item.disconnect.mock.calls.length === 1)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
  })

  it('pairs activity with status and preserves the original brand outline', () => {
    expect(
      ['working', 'needs_you', 'done', 'idle', 'stopped'].map(status => moodForStatus(status))
    ).toEqual(['working', 'listening', 'happy', 'idle', 'idle'])
    // While it works, the face of the reply it is writing; otherwise the status decides.
    expect(moodForStatus('working', 'thinking')).toBe('thinking')
    expect(moodForStatus('needs_you', 'writing')).toBe('listening')
    const { container } = render(<HexbotMark mood="loading" />)
    expect(container.querySelector('path')).toHaveAttribute('fill', 'currentColor')
    expect(container.querySelector('path')).toHaveAttribute(
      'd',
      AVATAR_SHAPES.find(s => s.id === 'hexagon')!.path
    )
    expect(container.querySelector('.hex-eye-shape')).toHaveAttribute(
      'fill',
      'var(--hex-background)'
    )
  })

  it('moves a visible face frame by frame and returns it to rest when held', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] })

    const { container, rerender, unmount } = render(
      <LiveFace color="pink" eyes="white" mood="working" />
    )

    const head = container.querySelector('[data-part="head"]')!
    const rest = restFrame('working').head
    expect(head).toHaveAttribute('transform', rest)
    act(() => vi.advanceTimersByTime(700))
    expect(head.getAttribute('transform')).not.toBe(rest)
    rerender(<LiveFace color="pink" eyes="white" mood="working" still />)
    expect(head).toHaveAttribute('transform', rest)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
  })

  it('folds into its morph and back, and throws sparks when it wakes', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] })
    const { container, rerender } = render(<LiveFace color="pink" eyes="white" mood="sleeping" />)
    const part = (name: string) => container.querySelector(`[data-part="${name}"]`)!
    const dots = container.querySelector('[data-morph="dots"]')!
    rerender(<LiveFace color="pink" eyes="white" mood="idle" />)
    act(() => vi.advanceTimersByTime(100))
    expect(part('sparks')).toHaveAttribute('display', 'inline')
    act(() => vi.advanceTimersByTime(1000))
    expect(part('sparks')).toHaveAttribute('display', 'none')
    rerender(<LiveFace color="pink" eyes="white" mood="thinking" />)
    act(() => vi.advanceTimersByTime(1000))
    expect(part('body')).toHaveAttribute('display', 'none')
    expect(dots).toHaveAttribute('display', 'inline')
    rerender(<LiveFace color="pink" eyes="white" mood="idle" />)
    act(() => vi.advanceTimersByTime(1000))
    expect(part('body')).toHaveAttribute('display', 'inline')
    expect(dots).toHaveAttribute('display', 'none')
    vi.useRealTimers()
  })

  it('rides beside a moving pointer while the bot uses the computer', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] })
    const { container, rerender } = render(<LiveFace color="pink" eyes="white" mood="working" />)
    const part = (name: string) => container.querySelector(`[data-part="${name}"]`)!
    expect(part('pointer')).toHaveAttribute('display', 'none')
    rerender(<LiveFace color="pink" eyes="white" mood="computer" />)
    act(() => vi.advanceTimersByTime(1000))
    expect(part('body')).toHaveAttribute('display', 'inline')
    expect(part('pointer')).toHaveAttribute('display', 'inline')
    const pointer = part('pointer').getAttribute('transform')
    const body = part('body').getAttribute('transform')
    act(() => vi.advanceTimersByTime(500))
    expect(part('pointer').getAttribute('transform')).not.toBe(pointer)
    expect(part('body').getAttribute('transform')).not.toBe(body)
    rerender(<LiveFace color="pink" eyes="white" mood="working" />)
    act(() => vi.advanceTimersByTime(1000))
    expect(part('pointer')).toHaveAttribute('display', 'none')
    expect(part('body')).toHaveAttribute('transform', restFrame('working').body)
    vi.useRealTimers()
  })

  it('unfolds for an emotion, and celebrates with a hop, a turn and sparks', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] })
    const { container, rerender } = render(<LiveFace color="pink" eyes="white" mood="thinking" />)
    const part = (name: string) => container.querySelector(`[data-part="${name}"]`)!
    expect(part('body')).toHaveAttribute('display', 'none')
    rerender(<LiveFace color="pink" eyes="white" mood="celebrating" />)
    act(() => vi.advanceTimersByTime(300))
    expect(part('sparks')).toHaveAttribute('display', 'inline')
    expect(part('trail')).toHaveAttribute('display', 'inline')
    expect(part('body')).toHaveAttribute('display', 'inline')
    expect(part('head').getAttribute('transform')).not.toBe(restFrame('celebrating').head)
    rerender(<LiveFace color="pink" eyes="white" mood="sad" />)
    act(() => vi.advanceTimersByTime(1500))
    expect(part('sparks')).toHaveAttribute('display', 'none')
    vi.useRealTimers()
  })

  it('hops when excited and sinks when sheepish', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] })
    const { container, rerender } = render(<LiveFace color="pink" eyes="white" mood="idle" />)
    const head = container.querySelector('[data-part="head"]')!
    // The head's lift, from `translate(x y)`: smaller is higher.
    const lift = () => Number(/translate\(\S+ (\S+)\)/.exec(head.getAttribute('transform')!)![1])

    const at = (mood: 'excited' | 'sheepish') => {
      rerender(<LiveFace color="pink" eyes="white" mood="idle" />)
      act(() => vi.advanceTimersByTime(2000))
      const before = lift()
      rerender(<LiveFace color="pink" eyes="white" mood={mood} />)
      act(() => vi.advanceTimersByTime(120))

      return lift() - before
    }

    expect(at('excited')).toBeLessThan(-2)
    expect(at('sheepish')).toBeGreaterThan(0.5)
    vi.useRealTimers()
  })

  it('rests under reduced motion', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      addEventListener: () => undefined,
      matches: query.includes('reduce'),
      removeEventListener: () => undefined
    }))
    const raf = vi.spyOn(window, 'requestAnimationFrame')
    const { container } = render(<LiveFace color="pink" eyes="white" mood="happy" />)
    expect(container.querySelector('svg')).toHaveAttribute('data-moving', 'false')
    expect(raf).not.toHaveBeenCalled()
    raf.mockRestore()
  })

  it('turns toward the face it looks at', () => {
    const { container, rerender } = render(<LiveFace color="pink" eyes="white" look="left" still />)
    const head = container.querySelector('[data-part="head"]')!
    expect(container.querySelector('svg')).toHaveAttribute('data-look', 'left')
    expect(head).toHaveAttribute('transform', restFrame('idle', 'left').head)
    rerender(<LiveFace color="pink" eyes="white" look={null} still />)
    expect(container.querySelector('svg')).not.toHaveAttribute('data-look')
    expect(head).toHaveAttribute('transform', restFrame('idle').head)
  })

  it('looks at a point it follows, unless its mood never glances', () => {
    const face = (mood: 'idle' | 'happy') => {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      const gaze = document.createElementNS('http://www.w3.org/2000/svg', 'g')
      gaze.dataset.part = 'gaze'
      svg.append(gaze)
      const motion = new FaceMotion(svg, { mood })
      motion.follow({ x: 8, y: -4 })

      for (let step = 0; step < 60; step++) {
        motion.advance(1 / 30)
      }

      return gaze.getAttribute('transform')
    }

    expect(face('idle')).toBe('translate(8 -4)')
    expect(face('happy')).toBe('translate(0 0)')
  })

  it('moves every face of one bot as one, however late each appeared', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] })

    const faces = (count: number, mood: 'thinking' | 'working') => (
      <>
        {Array.from({ length: count }, (_, index) => (
          <LiveFace color="pink" eyes="white" key={index} mood={mood} sync="Scout" />
        ))}
        {/* Mounted with the late ones, but on its own clock. */}
        {count > 1 ? <LiveFace color="pink" eyes="white" key="alone" mood={mood} /> : null}
      </>
    )

    const frame = (container: HTMLElement) =>
      [...container.querySelectorAll('svg')].map(svg =>
        [...svg.querySelectorAll('[data-part="head"], [data-part="eye"], [data-part="dot"]')]
          .map(part => `${part.getAttribute('transform')} ${part.getAttribute('opacity')}`)
          .join()
      )

    // The sidebar's face has moved for a while before the header's and the chat's appear.
    const { container, rerender, unmount } = render(faces(1, 'working'))
    act(() => vi.advanceTimersByTime(900))
    rerender(faces(3, 'working'))
    act(() => vi.advanceTimersByTime(450))
    const [sidebar, header, chat, alone] = frame(container)
    expect(header).toBe(sidebar)
    expect(chat).toBe(sidebar)
    expect(alone).not.toBe(sidebar)

    // A change of mood moves them together too.
    rerender(faces(3, 'thinking'))
    act(() => vi.advanceTimersByTime(1000))
    const thinking = frame(container)
    expect(new Set(thinking.slice(0, 3)).size).toBe(1)
    expect(container.querySelector('[data-morph="dots"]')).toHaveAttribute('display', 'inline')

    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('plays nothing when a face or the mark is clicked', () => {
    const { container, unmount } = render(
      <>
        <Avatar name="Scout" />
        <HexbotMark />
      </>
    )

    fireEvent.click(container.querySelector('[aria-label="Scout"]')!)
    fireEvent.click(container.querySelector('.hex-face[aria-hidden]')!)
    expect(container.querySelector('[data-act]')).toBeNull()
    unmount()
  })

  it('sleeps the frame loop while an idle face rests and wakes for blinks and glances', () => {
    vi.useFakeTimers()
    const raf = vi.spyOn(window, 'requestAnimationFrame')

    const { container, unmount } = render(<LiveFace color="pink" eyes="white" mood="idle" />)
    const gaze = container.querySelector('[data-part="gaze"]')!
    const eyes = [...container.querySelectorAll('[data-part="eye"]')]

    // Freshly settled idle face schedules a wake timer instead of spinning rAF at mount.
    expect(raf).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(1)

    // Advancing past the first idle blink/glance wakes the loop, animates, then returns to sleep.
    let sawMovement = false
    const restGaze = gaze.getAttribute('transform')
    const restEye = eyes[0]?.getAttribute('transform')

    for (let step = 0; step < 30; step++) {
      act(() => vi.advanceTimersByTime(150))

      if (
        gaze.getAttribute('transform') !== restGaze ||
        eyes[0]?.getAttribute('transform') !== restEye
      ) {
        sawMovement = true
      }
    }

    expect(sawMovement).toBe(true)
    expect(raf).toHaveBeenCalled()

    // While hidden, neither rAF nor wake timers continue firing.
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    const callsWhileHidden = raf.mock.calls.length
    act(() => vi.advanceTimersByTime(5000))
    expect(raf.mock.calls.length).toBe(callsWhileHidden)

    hidden.mockRestore()
    raf.mockRestore()
    unmount()
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
  })

  it('plays mood transitions after waking from an idle sleep longer than the gesture duration', () => {
    vi.useFakeTimers()
    // Keep random delays comfortably past the 1.5s sleep so the face stays asleep until mood changes.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.99)

    const { container, rerender, unmount } = render(
      <LiveFace color="pink" eyes="white" mood="idle" />
    )

    const part = (name: string) => container.querySelector(`[data-part="${name}"]`)!

    act(() => vi.advanceTimersByTime(1500))
    rerender(<LiveFace color="pink" eyes="white" mood="celebrating" />)
    act(() => vi.advanceTimersByTime(150))

    expect(part('sparks')).toHaveAttribute('display', 'inline')
    expect(part('trail')).toHaveAttribute('display', 'inline')

    random.mockRestore()
    unmount()
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
  })
})
