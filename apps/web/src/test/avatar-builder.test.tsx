import { render, screen } from '@testing-library/react'

import { isSubscription } from '../components/provider-panel'
import { FaceChoices } from '../components/ui/avatar-builder'
import {
  AVATAR_COLORS,
  AVATAR_SHAPES,
  avatarSvg,
  avatarSvgDataUrl,
  BALL,
  botFace,
  CAPSULE_EYE,
  EYE_GAP,
  EYE_MOODS,
  eyePlacements,
  faceReadNow,
  faceReadsHeld,
  matchFace,
  randomStyle,
  readFace,
  READS_KEPT,
  styleForName
} from '../lib/avatar-builder'
import { FACE_EMOTIONS, FACE_MOODS, facePose } from '../lib/face'

/** A 100×100 picture filled with `hex`, with `dots` painted in other colours. */
function picture(hex: string, dots: [number, number, string][] = []) {
  const pixels = new Uint8ClampedArray(100 * 100 * 4)

  const paint = (at: number, color: string) => {
    const value = Number.parseInt(color.slice(1), 16)
    pixels.set([(value >> 16) & 255, (value >> 8) & 255, value & 255, 255], at * 4)
  }

  for (let at = 0; at < 100 * 100; at += 1) {
    paint(at, hex)
  }

  for (const [x, y, color] of dots) {
    paint(Math.floor(y) * 100 + Math.floor(x), color)
  }

  return pixels
}

// The round mask covers the whole picture; every other shape misses it all.
const masks = Object.fromEntries(
  AVATAR_SHAPES.map(shape => [
    shape.id,
    new Uint8ClampedArray(100 * 100 * 4).fill(shape.id === 'round' ? 255 : 0)
  ])
)

describe('avatar builder', () => {
  it('reads a saved face back into its shape and colour', () => {
    const round = AVATAR_SHAPES.find(item => item.id === 'round')!

    const eyes = [-1, 1].map(
      side => [50 + side * (EYE_GAP / 2), round.ball.cy, '#ffffff'] as [number, number, string]
    )

    expect(matchFace(picture('#f97316', eyes), masks)).toEqual({ color: 'orange', shape: 'round' })
  })

  it('reads a flat face from before the eyes moved, so it renders live too', () => {
    const pixels = picture('#3b82f6', [
      [41, 48, '#151517'],
      [59, 48, '#151517']
    ])

    expect(matchFace(pixels, masks)).toEqual({ color: 'blue', shape: 'round' })
  })

  it('leaves photos and other uploads alone', () => {
    expect(matchFace(picture('#123456'), masks)).toBeNull()
    expect(matchFace(picture('#f97316'), masks)).toBeNull()
  })

  it('draws the chosen shape in the chosen colour with a face', () => {
    const svg = avatarSvg({ color: 'pink', shape: 'hexagon' })
    const hexagon = AVATAR_SHAPES.find(item => item.id === 'hexagon')!
    const pink = AVATAR_COLORS.find(item => item.id === 'pink')!

    expect(svg).toContain(hexagon.path)
    expect(svg).toContain(pink.value)
    expect(svg.split(`d="${CAPSULE_EYE}"`)).toHaveLength(3)
    expect(svg).toContain('fill="#ffffff"')
    expect(svg).toContain(`translate(50 ${hexagon.ball.cy}) scale(${hexagon.ball.r / BALL})`)
    expect(avatarSvgDataUrl({ color: 'pink', shape: 'hexagon' })).toMatch(/^data:image\/svg\+xml/)
  })

  it('draws ink eyes on Chalk, where white ones would vanish', () => {
    expect(avatarSvg({ color: 'white', shape: 'round' })).toContain('fill="#151517"')
    expect(avatarSvg({ color: 'amber', shape: 'round' })).toContain('fill="#ffffff"')
  })

  it('falls back to the first shape and colour for unknown ids', () => {
    expect(avatarSvg({ color: 'nope', shape: 'nope' })).toContain(AVATAR_SHAPES[0]!.path)
  })

  it('draws both eyes as the same capsule, mirrored about the centre', () => {
    for (const mood of [...FACE_MOODS, ...FACE_EMOTIONS]) {
      const [left, right] = eyePlacements(mood)
      const { dx } = EYE_MOODS[mood]

      expect(left!.x - dx).toBeCloseTo(-(right!.x - dx))
      expect([left!.sx, left!.sy, left!.turn]).toEqual([right!.sx, right!.sy, right!.turn])
      expect(left!.y).toBeLessThan(BALL / 2)
    }
  })

  it('keeps every activity and neighbour pose inside the original ball', () => {
    for (const mood of [...FACE_MOODS, ...FACE_EMOTIONS]) {
      for (const look of [null, 'left', 'right'] as const) {
        const [tx, ty] = facePose(mood, look)
          .match(/-?[\d.]+/g)!
          .map(Number)

        for (const eye of eyePlacements(mood)) {
          // The capsule is 0.43 wide and 1 tall before its turn; 90 lays it on its side.
          const [wide, tall] = eye.turn === 90 ? [1, 0.4333] : [0.4333, 1]
          const [w, h] = [wide * eye.sx, tall * eye.sy]
          const lean = (eye.lean * Math.PI) / 180

          // The corner of its box, tipped by its lean, plus the most extreme
          // 5-unit activity movement.
          expect(
            Math.hypot(
              Math.abs(eye.x + tx!) +
                Math.abs(w * Math.cos(lean)) +
                Math.abs(h * Math.sin(lean)) +
                5,
              Math.abs(eye.y + ty!) +
                Math.abs(w * Math.sin(lean)) +
                Math.abs(h * Math.cos(lean)) +
                5
            ),
            `${mood} looking ${look ?? 'ahead'}`
          ).toBeLessThan(BALL)
        }
      }
    }
  })

  it('draws the face picked in an app live, and the picture only when there is none', () => {
    const avatar = { data: 'data:image/png;base64,iVBORw0KGgo=', mime: 'image/png' }
    const picked = { avatar, face: { color: 'orange', shape: 'pill' } }

    expect(botFace(picked)).toEqual({ image: null, style: { color: 'orange', shape: 'pill' } })
    expect(botFace({ avatar, face: null })).toEqual({ image: avatar.data })
    expect(botFace({ avatar: null })).toEqual({ image: null })
    expect(botFace(undefined)).toEqual({ image: null })
    // One result per bot, so a large picture is not rebuilt on every render.
    expect(botFace(picked)).toBe(botFace(picked))
  })

  it('offers every shape and colour as a pressable button', () => {
    const onChange = vi.fn()

    const { rerender } = render(
      <FaceChoices onChange={onChange} value={{ color: 'blue', shape: 'round' }} />
    )

    expect(screen.getAllByRole('button')).toHaveLength(AVATAR_SHAPES.length + AVATAR_COLORS.length)
    expect(screen.getByRole('button', { name: 'Round', pressed: true })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sky', pressed: true })).toBeInTheDocument()
    // The name of each pick shows beside its heading.
    expect(screen.getByRole('group', { name: 'Shape' })).toHaveTextContent('Round')
    expect(screen.getByRole('group', { name: 'Colour' })).toHaveTextContent('Sky')
    screen.getByRole('button', { name: 'Cloud' }).click()
    expect(onChange).toHaveBeenCalledWith({ color: 'blue', shape: 'cloud' })
    screen.getByRole('button', { name: 'Lemon' }).click()
    expect(onChange).toHaveBeenCalledWith({ color: 'yellow', shape: 'round' })

    // Behind a photo nothing is picked, and every choice still works.
    rerender(<FaceChoices onChange={onChange} photo value={{ color: 'blue', shape: 'round' }} />)
    expect(screen.queryByRole('button', { pressed: true })).toBeNull()
    screen.getByRole('button', { name: 'Star' }).click()
    expect(onChange).toHaveBeenCalledWith({ color: 'blue', shape: 'star' })
  })
})

describe('isSubscription', () => {
  it('treats any oauth auth type as a browser sign-in', () => {
    expect(isSubscription({ auth_type: 'oauth_external' })).toBe(true)
    expect(isSubscription({ auth_type: 'oauth_device_code' })).toBe(true)
    expect(isSubscription({ auth_type: 'api_key' })).toBe(false)
  })
})

describe('reading faces back from pictures', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('keeps only the last pictures it read and nothing still pending', async () => {
    // A picture that fails to load reads as no face, like a photo.
    vi.stubGlobal(
      'Image',
      class {
        onerror: (() => void) | null = null
        set src(_: string) {
          queueMicrotask(() => this.onerror?.())
        }
      }
    )

    const sources = Array.from(
      { length: READS_KEPT + 8 },
      (_, index) => `data:image/png;base64,${index}`
    )

    await Promise.all(sources.map(readFace))

    expect(faceReadsHeld()).toBe(READS_KEPT)
    expect(faceReadNow(sources[0]!)).toBeUndefined()
    expect(faceReadNow(sources.at(-1)!)).toBeNull()

    // A photo that is not a PNG is never kept.
    await expect(readFace('data:image/jpeg;base64,photo')).resolves.toBeNull()
    expect(faceReadNow('data:image/jpeg;base64,photo')).toBeNull()
    expect(faceReadsHeld()).toBe(READS_KEPT)
  })
})

describe('styleForName', () => {
  it('gives a name the face it always did, however many shapes and colours there are', () => {
    // The daemon's own cases (`faces.rs`).
    expect(styleForName('network')).toEqual({ color: 'violet', shape: 'square' })
    expect(styleForName('HexBot')).toEqual({ color: 'teal', shape: 'triangle' })
    expect(styleForName('Ünïcode 🦉')).toEqual({ color: 'orange', shape: 'square' })
    expect(styleForName('')).toEqual({ color: 'red', shape: 'round' })
  })
})

describe('randomStyle', () => {
  it('gives a new bot a face none of the others has while any is left', () => {
    const taken: { color: string; shape: string }[] = []
    const faces = AVATAR_SHAPES.length * (AVATAR_COLORS.length - 3)

    for (let index = 0; index < faces; index += 1) {
      const face = randomStyle(taken)
      expect(taken).not.toContainEqual(face)
      expect(['white', 'gray', 'brown']).not.toContain(face.color)
      taken.push(face)
    }

    expect(taken).toContainEqual(randomStyle(taken))
  })

  it('gives HexBot a hexagon in a colour of its own while any is left', () => {
    const taken = [{ color: 'blue', shape: 'hexagon' }]

    for (let index = 0; index < 50; index += 1) {
      const face = randomStyle(taken, 'hexagon')
      expect(face.shape).toBe('hexagon')
      expect(taken).not.toContainEqual(face)
    }
  })
})
