import { expect, it } from 'vitest'

import { voiceRecording, voiceSamples, type VoiceChunk } from './voice'

/** `seconds` of a 300 Hz tone in 1,024-frame pieces, as a phone delivers it. */
function tone(rate: number, seconds: number, channels = 1): VoiceChunk[] {
  const all = new Float32Array(rate * seconds * channels)
  for (let at = 0; at < all.length; at++)
    all[at] = Math.sin((2 * Math.PI * 300 * Math.floor(at / channels)) / rate) / 2
  const chunks: VoiceChunk[] = []
  for (let at = 0; at < all.length; at += 1024 * channels)
    chunks.push({ channels, data: all.slice(at, at + 1024 * channels), rate })
  return chunks
}

const pitch = (samples: Float32Array) => {
  let count = 0
  for (let at = 1; at < samples.length; at++)
    if (samples[at - 1]! < 0 && samples[at]! >= 0) count++
  return count
}

it('loses nothing between the pieces of a recording', () => {
  const samples = voiceSamples(tone(44_100, 2))
  expect(Math.abs(samples.length - 32_000)).toBeLessThanOrEqual(1)
  expect(Math.abs(pitch(samples) - 600)).toBeLessThanOrEqual(1)
})

it('reads each stretch at its own rate when a headset connects', () => {
  // The phone's microphone for a second, then a stereo one, then a headset's.
  const samples = voiceSamples([...tone(48_000, 1), ...tone(44_100, 1, 2), ...tone(8_000, 1)])
  expect(Math.abs(samples.length - 48_000)).toBeLessThanOrEqual(3)
  for (const from of [0, 16_000, 32_000])
    expect(Math.abs(pitch(samples.slice(from, from + 16_000)) - 300)).toBeLessThanOrEqual(2)
})

it('sends all of it as a WAV', () => {
  const wav = atob(voiceRecording(tone(48_000, 3)))
  expect(wav.slice(0, 4)).toBe('RIFF')
  expect(wav).toHaveLength(44 + 3 * 32_000)
  expect(voiceSamples([])).toHaveLength(0)
})
