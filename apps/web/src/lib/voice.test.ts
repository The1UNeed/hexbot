import { expect, it } from 'vitest'

import {
  encodeWav,
  toBase64,
  toMono,
  toVoiceRate,
  voiceAddressNote,
  voiceAudio,
  voiceBlocked,
  voiceDeleteText,
  voiceKind,
  voiceLevel,
  voiceOn,
  type VoiceRuntime,
  voiceRuntimes,
  voiceRuntimeShown,
  type VoiceStatus,
  voiceSummary,
  voiceTime,
  withSpoken
} from './voice'

/** One second of a tone, as a microphone at `rate` hears it. */
const tone = (hertz: number, rate: number) =>
  Float32Array.from({ length: rate }, (_, at) => Math.sin((2 * Math.PI * hertz * at) / rate) / 2)

/** How many times the sound crosses zero going up: its pitch, over one second. */
const pitch = (samples: Float32Array) =>
  samples.reduce((sum, value, at) => sum + (at && samples[at - 1]! < 0 && value >= 0 ? 1 : 0), 0)

it.each([8_000, 16_000, 22_050, 44_100, 48_000])(
  'keeps the length and pitch of speech recorded at %i Hz',
  rate => {
    const output = toVoiceRate(tone(300, rate), rate)

    expect(Math.abs(output.length - 16_000)).toBeLessThanOrEqual(1)
    expect(Math.abs(pitch(output) - 300)).toBeLessThanOrEqual(1)
  }
)

it('writes the one WAV format the daemon reads', () => {
  const bytes = encodeWav(Float32Array.from([0, 1, -1, 2]))
  const view = new DataView(bytes.buffer)

  expect(String.fromCharCode(...bytes.slice(0, 4), ...bytes.slice(8, 16))).toBe('RIFFWAVEfmt ')
  expect([view.getUint16(20, true), view.getUint16(22, true), view.getUint16(34, true)]).toEqual([
    1, 1, 16
  ])
  expect(view.getUint32(24, true)).toBe(16_000)
  expect(view.getUint32(40, true)).toBe(8)
  // Too loud is clipped, never wrapped round into noise.
  expect([0, 1, 2, 3].map(at => view.getInt16(44 + at * 2, true))).toEqual([
    0, 32767, -32767, 32767
  ])
})

it('encodes a whole recording, however long', () => {
  const bytes = Uint8Array.from({ length: 100_001 }, (_, at) => at % 256)

  expect(Uint8Array.from(atob(toBase64(bytes)), char => char.charCodeAt(0))).toEqual(bytes)
  expect(atob(voiceAudio(new Float32Array(48_000 * 3), 48_000))).toHaveLength(44 + 96_000)
})

it('mixes channels into one', () => {
  expect([...toMono(Float32Array.from([1, 0, 0.5, 0.5]), 2)]).toEqual([0.5, 0.5])
})

it('puts the words at the cursor with only the spaces that are missing', () => {
  expect(withSpoken('', ' Hello. ')).toEqual({ caret: 6, text: 'Hello.' })
  expect(withSpoken('Hi.', 'Hello.')).toEqual({ caret: 10, text: 'Hi. Hello.' })
  expect(withSpoken('Hi ', 'there').text).toBe('Hi there')
  expect(withSpoken('Send to Ana', 'it', 4)).toEqual({ caret: 7, text: 'Send it to Ana' })
  expect(withSpoken('Call Bob, please', 'Ana', 5, 8).text).toBe('Call Ana, please')
  expect(withSpoken('你好。', '再见。').text).toBe('你好。再见。')
  // The message was sent or shortened while the words were on their way.
  expect(withSpoken('', 'Hello', 12, 20).text).toBe('Hello')
})

const status: VoiceStatus = {
  download: null,
  local: true,
  max_seconds: 300,
  models: [
    { description: 'Fast.', id: 'parakeet', installed: false, label: 'Parakeet v3', size: 1 }
  ],
  provider: 'parakeet',
  ready: false,
  server: {
    configured: true,
    fields: [
      {
        hint: null,
        key: 'URL',
        label: 'Address',
        optional: false,
        secret: false,
        set: true,
        value: 'http://studio.local:8000/v1'
      }
    ],
    id: 'server',
    keys_url: null,
    label: 'Your server',
    model: null
  },
  services: [
    {
      configured: true,
      fields: [],
      id: 'openai',
      keys_url: null,
      label: 'OpenAI',
      model: 'GPT Transcribe'
    }
  ],
  supported: true
}

it('says why Voice is not ready', () => {
  expect(voiceBlocked({ ...status, ready: true })).toBeNull()
  expect(voiceBlocked(status)).toContain("isn't downloaded")

  const download = { error: null, model: 'parakeet', percent: 40 }

  expect(voiceBlocked({ ...status, download })).toContain('40% done')
  expect(voiceBlocked({ ...status, download: { ...download, error: 'Disk full.' } })).toContain(
    'Disk full.'
  )
  expect(voiceBlocked({ ...status, provider: 'openai' })).toContain('Finish setting up')

  // Downloaded, but this computer can't run its runtime any more.
  const stranded = {
    ...status,
    models: [
      {
        ...status.models[0]!,
        builds: [
          {
            download: 0,
            installed: true,
            reason: 'Needs macOS 13.3 or later.',
            runtime: 'whisper_cpp',
            size: 1
          }
        ]
      }
    ],
    runtime: 'whisper_cpp'
  }

  const said =
    "Parakeet v3 doesn't run on this computer. Needs macOS 13.3 or later. Choose another model in Settings, Voice."

  expect(voiceBlocked(stranded)).toBe(said)

  // Deleted since, it still can't be downloaded again here.
  const deleted = {
    ...stranded,
    models: [
      { ...stranded.models[0]!, builds: [{ ...stranded.models[0]!.builds[0]!, installed: false }] }
    ]
  }

  expect(voiceBlocked(deleted)).toBe(said)

  // Deleting it warns that it can't come back here.
  const model = stranded.models[0]!
  const runtime = model.builds[0]!.runtime

  expect(voiceDeleteText(model, runtime, true)).toBe(
    "It doesn't run on this computer, so it can't be downloaded again here. Needs macOS 13.3 or later."
  )
  expect(voiceDeleteText(status.models[0]!, 'onnx', false)).toBe('You can download it again later.')
  expect(voiceTime(67)).toBe('1:07')
})

it('offers the runtimes this computer runs, and any it no longer runs that holds a model', () => {
  const runtime = (id: string, available: boolean, installed: boolean): VoiceRuntime => ({
    available,
    description: '',
    id,
    installed,
    label: id,
    reason: available ? null : 'Needs macOS 13.3 or later.'
  })

  const runtimes = [
    runtime('onnx', true, true),
    runtime('whisper_cpp', false, true),
    // Shares whisper.cpp's engine, so it reads as installed with no model of its own.
    runtime('neural_engine', false, true),
    runtime('mlx', false, false)
  ]

  const build = (runtime: string) => ({
    download: 0,
    installed: true,
    reason: 'Needs macOS 13.3 or later.',
    runtime,
    size: 1
  })

  const models = [{ ...status.models[0]!, builds: [build('whisper_cpp')] }]

  // whisper.cpp stays so its model can be deleted; the Neural Engine, with
  // engine files alone, and MLX, never downloaded, are not offered.
  expect(voiceRuntimes({ ...status, models, runtimes }).map(item => item.id)).toEqual([
    'onnx',
    'whisper_cpp'
  ])
  // With nothing downloaded in it, whisper.cpp goes too, even while picked.
  expect(voiceRuntimes({ ...status, runtimes }).map(item => item.id)).toEqual(['onnx'])
  expect(voiceRuntimeShown({ ...status, models, runtimes }, 'whisper_cpp')).toBe('whisper_cpp')
  expect(voiceRuntimeShown({ ...status, runtimes }, 'whisper_cpp')).toBe('onnx')
  // In use but gone, it falls to the one suggested for this computer.
  const suggested = [...runtimes, runtime('vllm', true, false)]
  expect(
    voiceRuntimeShown({
      ...status,
      local: true,
      recommended: 'vllm',
      runtime: 'whisper_cpp',
      runtimes: suggested
    })
  ).toBe('vllm')
})

it('shows the microphone only while Voice is installed and turned on', () => {
  expect(voiceOn(status)).toBe(true)
  expect(voiceOn({ ...status, provider: null })).toBe(false)
  expect(voiceOn({ ...status, installed: false })).toBe(false)
  expect(voiceOn(null)).toBe(false)
})

it('says what is in use and where recordings go', () => {
  const using = (provider: null | string) => ({
    ...status,
    local: provider === 'parakeet',
    provider,
    ready: Boolean(provider)
  })

  expect(voiceSummary(using(null)).title).toBe('Voice is off')
  expect(voiceSummary(using('parakeet')).detail).toContain("the daemon's computer and no further")
  expect(voiceSummary(using('server')).detail).toBe('Recordings go to studio.local:8000.')
  expect(voiceSummary(using('openai'))).toEqual({
    detail: 'Recordings go to OpenAI, under its own terms.',
    title: 'OpenAI'
  })
  // Chosen but missing, it says that and not where recordings would go.
  expect(voiceSummary(status).detail).toContain("isn't downloaded")

  expect([null, 'parakeet', 'server', 'openai'].map(item => voiceKind(using(item)))).toEqual([
    'local',
    'local',
    'server',
    'cloud'
  ])
  expect(voiceKind({ ...using(null), supported: false })).toBe('cloud')
})

it('warns about a key for another server and an address without encryption', () => {
  const saved = 'https://voice.test/v1'

  expect(voiceAddressNote('https://other.test/v1', saved, true)).toContain("won't be sent")
  expect(voiceAddressNote('https://voice.test/v2', saved, true)).toBeNull()
  expect(voiceAddressNote('https://other.test/v1', saved, false)).toBeNull()
  expect(voiceAddressNote('http://studio.local:8000/v1', saved, false)).toContain("isn't encrypted")
  expect(voiceAddressNote('http://127.0.0.1:11434/v1', '', false)).toBeNull()
  expect(voiceAddressNote('http://[::1]:11434/v1', '', false)).toBeNull()
  expect(voiceAddressNote('not an address', saved, true)).toBeNull()
})

it('measures loudness from a quiet room to a raised voice', () => {
  const at = (value: number) => voiceLevel(new Float32Array(1024).fill(value))

  expect([at(0), at(0.002), voiceLevel([])]).toEqual([0, 0, 0])
  expect(at(0.05)).toBeGreaterThan(0.4)
  expect(at(0.1)).toBeGreaterThan(at(0.05))
  expect(at(1)).toBe(1)

  // Speech at a usual level, and its quieter sounds: apart, and below the top.
  const [loud, soft] = [at(10 ** (-16 / 20)), at(10 ** (-30 / 20))]

  expect(loud).toBeLessThan(0.85)
  expect(loud - soft).toBeGreaterThan(0.4)
})
