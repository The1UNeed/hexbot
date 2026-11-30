import { toMono, toVoiceRate, VOICE_RATE, voiceAudio } from '../../../web/src/lib/voice'

/** A piece of sound as the microphone delivered it. */
export interface VoiceChunk {
  channels: number
  data: Float32Array
  rate: number
}

function joined(parts: Float32Array[]): Float32Array {
  const output = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    output.set(part, at)
    at += part.length
  }
  return output
}

/**
 * A recording as 16 kHz samples. The rate can change while it runs, as when
 * a headset connects, so each stretch is read at its own. A stretch is joined
 * before it is converted, so nothing is lost between its pieces.
 */
export function voiceSamples(chunks: VoiceChunk[]): Float32Array {
  const stretches: { parts: Float32Array[]; rate: number; channels: number }[] = []
  for (const { channels, data, rate } of chunks) {
    const last = stretches.at(-1)
    if (last && last.rate === rate && last.channels === channels) last.parts.push(data)
    else stretches.push({ channels, parts: [data], rate })
  }
  return joined(
    stretches.map(({ channels, parts, rate }) =>
      toVoiceRate(toMono(joined(parts), channels), rate)
    )
  )
}

/** A recording as `hexbot.voice.transcribe` takes it. */
export const voiceRecording = (chunks: VoiceChunk[]) =>
  voiceAudio(voiceSamples(chunks), VOICE_RATE)
