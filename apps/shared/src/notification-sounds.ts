/** Each motif is a timbre, the spacing between attacks (ms) and MIDI notes.
 * A rest leaves space before the next note. Keep the order stable: phones
 * and saved preferences refer to each sound by its one-based number. */
const voices = {
  // attack (ms), ring (ms), second partial, strength, initial pitch bend
  bell: [5, 590, 2.76, 0.17, 0],
  felt: [16, 380, 2, 0.18, 0],
  glass: [6, 480, 3.01, 0.23, 0],
  harp: [4, 420, 2, 0.42, 0.015],
  marimba: [4, 255, 4.02, 0.27, 0.035],
  pop: [6, 195, 2, 0.09, -0.38],
  reed: [23, 310, 3, 0.12, -0.03],
  wood: [3, 155, 2.32, 0.33, 0.16]
} as const

type Motif = [name: string, voice: keyof typeof voices, spacing: number, ...notes: number[]]

export const soundGroups = {
  message: 'New message',
  done: 'Task complete',
  ask: 'Waiting for you',
  stopped: 'Bot stopped'
}
export type SoundKind = keyof typeof soundGroups
export const soundKinds = Object.keys(soundGroups) as SoundKind[]
export type SoundChoices = Record<SoundKind, number>

const scores: Record<SoundKind, Motif[]> = {
  message: [
    ['Droplet', 'pop', 85, 72, 79],
    ['Porcelain', 'bell', 0, 78],
    ['Pocket', 'wood', 70, 69, 76],
    ['Ripple', 'glass', 90, 81, 76],
    ['Bamboo', 'marimba', 0, 74],
    ['Velvet', 'felt', 70, 65, 72],
    ['Bubble', 'pop', 0, 83],
    ['Plectrum', 'harp', 55, 67, 74, 78],
    ['Snow', 'glass', 0, 84],
    ['Knock', 'wood', 115, 62, 62],
    ['Dew', 'bell', 48, 74, 81],
    ['Whistle', 'reed', 100, 79, 81],
    ['Skipping stone', 'pop', 70, 81, 74, 79],
    ['Teacup', 'marimba', 93, 76, 84],
    ['Moss', 'felt', 0, 68],
    ['Thread', 'harp', 75, 80, 75],
    ['Pinwheel', 'wood', 58, 75, 79, 82],
    ['Feather', 'reed', 0, 77],
    ['Silver', 'glass', 35, 78, 85],
    ['Pond', 'pop', 120, 67, 64]
  ],
  done: [
    ['Daybreak', 'harp', 105, 67, 71, 74, 79],
    ['Clear sky', 'bell', 115, 72, 79],
    ['Landing', 'felt', 135, 76, 74, 79],
    ['Sprout', 'pop', 85, 60, 67, 72],
    ['Lighthouse', 'glass', 105, 74, 81, 86],
    ['Sunbeam', 'marimba', 95, 69, 73, 76, 0, 81],
    ['Home', 'reed', 160, 67, 64, 72],
    ['Latch', 'wood', 70, 66, 73, 78],
    ['Breeze', 'felt', 80, 60, 67, 72, 76, 79],
    ['Cascade', 'harp', 75, 81, 76, 73, 76, 81, 85],
    ['Halo', 'bell', 50, 65, 72, 76],
    ['Summit', 'glass', 155, 71, 78, 83],
    ['Swing', 'marimba', 95, 72, 0, 76, 79, 76],
    ['Postcard', 'wood', 80, 72, 76, 0, 84],
    ['Meadow', 'reed', 125, 69, 71, 73, 76],
    ['Orchard', 'harp', 115, 64, 71, 0, 76],
    ['Confetti', 'pop', 64, 71, 76, 80, 83, 88],
    ['Moonrise', 'felt', 150, 62, 69, 74],
    ['Lantern', 'bell', 135, 76, 79, 84],
    ['Encore', 'marimba', 73, 67, 71, 74, 79, 0, 79]
  ],
  ask: [
    ['Nudge', 'marimba', 160, 76, 78],
    ['Doorbell', 'bell', 240, 79, 74],
    ['Curious', 'pop', 100, 74, 72, 0, 79],
    ['Echo', 'glass', 200, 81, 81],
    ['Pencil', 'wood', 85, 71, 71, 0, 78],
    ['Lift', 'felt', 175, 67, 72, 74],
    ['Kettle', 'reed', 210, 78, 81],
    ['Look up', 'harp', 95, 69, 76, 0, 83],
    ['Pebbles', 'marimba', 105, 78, 78, 0, 74],
    ['Hollow', 'wood', 190, 64, 69],
    ['Chirp', 'pop', 110, 79, 83, 0, 79, 83],
    ['Signal', 'glass', 95, 76, 79, 0, 86],
    ['Soft call', 'felt', 220, 72, 72],
    ['Compass', 'bell', 160, 69, 76, 78],
    ['Tap twice', 'wood', 135, 80, 80],
    ['Flutter', 'harp', 70, 74, 78, 74, 0, 81],
    ['Robin', 'reed', 120, 76, 74, 81],
    ['Pause', 'felt', 110, 65, 69, 0, 72],
    ['Ping back', 'pop', 200, 72, 84],
    ['Beacon', 'bell', 130, 83, 0, 83, 78]
  ],
  stopped: [
    ['Dusk', 'felt', 155, 69, 62],
    ['Low bell', 'bell', 190, 67, 60],
    ['Tumble', 'marimba', 92, 74, 69, 65, 62],
    ['Thud', 'wood', 95, 62, 55],
    ['Mist', 'reed', 180, 72, 70, 67],
    ['Drop', 'pop', 125, 76, 64],
    ['Slate', 'glass', 120, 72, 67, 63],
    ['Fold', 'harp', 75, 72, 68, 65, 60],
    ['Shadow', 'felt', 185, 64, 63],
    ['Gate', 'wood', 80, 69, 0, 62, 62],
    ['Ember', 'marimba', 165, 67, 63],
    ['Nightfall', 'bell', 150, 74, 70, 62],
    ['Sigh', 'reed', 140, 69, 65],
    ['Raindown', 'pop', 77, 74, 67, 62, 55],
    ['Cinder', 'harp', 135, 65, 60, 0, 60],
    ['Last light', 'glass', 205, 78, 71],
    ['Pendulum', 'felt', 105, 62, 69, 0, 62],
    ['Brake', 'wood', 62, 74, 72, 69, 64],
    ['Harbour', 'bell', 45, 57, 64],
    ['Afterglow', 'marimba', 140, 71, 66, 59]
  ]
}

export function soundNames(kind: SoundKind): string[] {
  return ['Silent', ...scores[kind].map(([name]) => name)]
}

export function soundChoices(value?: unknown): SoundChoices {
  const result: SoundChoices = { message: 6, done: 1, ask: 8, stopped: 1 }

  for (const kind of soundKinds) {
    const id = (value as Partial<SoundChoices> | null)?.[kind]

    if (typeof id === 'number' && Number.isInteger(id) && id >= 0 && id <= scores[kind].length) {
      result[kind] = id
    }
  }

  return result
}

/** Android channel and native resource basename. Zero is a silent channel. */
export const soundId = (kind: SoundKind, id: number) => `hex_${kind}_${id}`

export const sampleRate = 24000

/** Render the same short, soft notes for playback and native push sounds.
 * Each attack bends into pitch, with the brighter partial fading out first. */
export function soundSamples(kind: SoundKind, id: number): Float32Array {
  const motif = scores[kind][id - 1]

  if (!motif) {
    return new Float32Array()
  }

  const [, voice, spacing, ...notes] = motif
  const [attack, ring, partial, strength, bend] = voices[voice]
  const perMs = sampleRate / 1000
  const samples = new Float32Array(((notes.length - 1) * spacing + ring) * perMs)
  notes.forEach((note, n) => {
    if (!note) {
      return
    }

    const offset = n * spacing * perMs
    const rate = (2 * Math.PI * 440 * 2 ** ((note - 69) / 12)) / 1000

    for (let i = 0; i < ring * perMs; i++) {
      const t = i / perMs
      const phase = rate * (t + 23 * bend * (1 - Math.exp(-t / 23)))
      const decay = Math.exp(-5 * t / ring)
      const envelope = Math.min(1, t / attack, (ring - t) / 18) * decay
      samples[offset + i] = samples[offset + i]! + envelope * (Math.sin(phase) + strength * decay * Math.sin(partial * phase))
    }
  })
  // Match the peaks across timbres, including overlapping notes.
  let peak = 0

  for (const sample of samples) {
    peak = Math.max(peak, Math.abs(sample))
  }

  return samples.map(sample => sample * 0.32 / peak)
}

/** Mono PCM for Expo's native notification resources and phone previews. */
export function soundWav(kind: SoundKind, id: number): Uint8Array {
  const samples = soundSamples(kind, id)
  const bytes = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(bytes.buffer)

  const tag = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) {
      bytes[at + i] = text.charCodeAt(i)
    }
  }

  tag(0, 'RIFF')
  view.setUint32(4, bytes.length - 8, true)
  tag(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  tag(36, 'data')
  view.setUint32(40, bytes.length - 44, true)
  samples.forEach((s, i) => view.setInt16(44 + i * 2, Math.round(s * 32767), true))

  return bytes
}

/** Older daemons only distinguished chat replies from heartbeat messages. */
export function messageSound(payload: Record<string, unknown>): SoundKind {
  return payload.notification === 'done' || payload.notification === 'stopped'
    ? payload.notification
    : 'message'
}
