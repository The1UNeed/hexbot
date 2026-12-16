import { sampleRate, type SoundKind, soundSamples } from '@hermes/shared'

let audio: AudioContext | undefined
let preview: AudioBufferSourceNode | undefined

/** A browser can require interaction before the first sound, even after a reload. */
export function unlockSounds(): void {
  const unlock = () => {
    const context = audioContext()

    if (context?.state === 'suspended') {
      void context.resume().catch(() => undefined)
    }

    window.removeEventListener('pointerdown', unlock)
    window.removeEventListener('keydown', unlock)
  }

  window.addEventListener('pointerdown', unlock)
  window.addEventListener('keydown', unlock)
}

function audioContext() {
  try {
    return (audio ??= new window.AudioContext())
  } catch {
    return undefined
  }
}

/** A blocked audio context leaves the system's usual notification sound in place. */
export function canPlaySound(): boolean {
  return audioContext()?.state === 'running'
}

export function playSound(kind: SoundKind, id: number, audition = false): void {
  if (audition) {
    preview?.stop()
  }

  if (!id) {
    return
  }

  const context = audioContext()

  if (!context) {
    return
  }

  if (context.state === 'suspended') {
    if (!audition) {
      return
    }

    void context.resume().catch(() => undefined)
  }

  const samples = soundSamples(kind, id)

  if (!samples.length) {
    return
  }

  const buffer = context.createBuffer(1, samples.length, sampleRate)
  buffer.getChannelData(0).set(samples)
  const source = context.createBufferSource()
  source.buffer = buffer
  source.connect(context.destination)
  source.start()

  if (audition) {
    preview = source
  }
}
