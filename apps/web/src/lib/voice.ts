/**
 * Voice, shared by both apps: the recording every daemon provider reads, and
 * where the words go in the message. Pure, so the mobile app uses it too.
 */

/** What the daemon reads: 16 kHz, one channel, 16 bits. */
export const VOICE_RATE = 16_000

/**
 * A long recording on a slow computer takes minutes, far past the usual
 * request timeout. The daemon limits each step itself.
 */
export const VOICE_TIMEOUT_MS = 20 * 60_000

/** One of a provider's settings. A saved secret shows its end at most. */
export interface VoiceField {
  hint: null | string
  key: string
  label: string
  optional: boolean
  secret: boolean
  set: boolean
  /** What is saved, unless it is secret. */
  value: null | string
}

/** The user's own server, or a cloud service. */
export interface VoiceProvider {
  configured: boolean
  fields: VoiceField[]
  id: string
  /** Where the user makes a key. */
  keys_url: null | string
  label: string
  /** The model it uses, as people know it. */
  model: null | string
}

/** A local model as one runtime runs it. */
export interface VoiceBuild {
  /** Bytes still to download: its files, and the runtime's engine if missing. */
  download: number
  installed: boolean
  /** Why it can't run here, or null. */
  reason: null | string
  runtime: string
  /** Bytes of its files. */
  size: number
}

export interface VoiceModel {
  /** Each runtime it runs in. Missing from daemons before runtimes. */
  builds?: VoiceBuild[]
  description: string
  id: string
  /** Its ONNX Runtime build is downloaded (what daemons before runtimes had). */
  installed: boolean
  label: string
  /** Bytes of its ONNX Runtime build. */
  size: number
}

/** Where a local model runs: an engine, or a Python runtime of its own. */
export interface VoiceRuntime {
  available: boolean
  description: string
  id: string
  installed: boolean
  label: string
  /** Why it can't run on the daemon's computer, or null. */
  reason: null | string
}

/** How long a local model stays in memory after a recording. */
export type VoiceUnload = 'after_use' | 'idle' | 'never'

export interface VoiceDownload {
  error: null | string
  model: string
  percent: number
  runtime?: string
  /** Packages install, or the model is prepared for this computer: no percent. */
  stage?: 'download' | 'packages' | 'preparing'
}

/** `hexbot.voice.status` */
export interface VoiceStatus {
  download: null | VoiceDownload
  idle_choices?: number[]
  idle_minutes?: number
  /** Installed from Plugins. Daemons from before had Voice always. */
  installed?: boolean
  /** The model in memory now, as `runtime/model`. */
  loaded?: null | string
  /** The chosen provider runs on the daemon's computer. */
  local: boolean
  max_seconds: number
  models: VoiceModel[]
  /** What the user chose; null until they set Voice up. */
  provider: null | string
  ready: boolean
  /** The runtime to offer first on the daemon's computer. */
  recommended?: string
  /** The runtime the chosen model runs in. */
  runtime?: string
  runtimes?: VoiceRuntime[]
  server: VoiceProvider
  services: VoiceProvider[]
  /** The daemon's computer can run the local models. */
  supported: boolean
  unload?: VoiceUnload
}

/** Voice is installed. Daemons from before Plugins had it always. */
export function voiceInstalled(status: null | VoiceStatus | undefined): boolean {
  return Boolean(status) && status!.installed !== false
}

/** Voice is installed and turned on: the microphone beside Send shows only then. */
export function voiceOn(status: null | VoiceStatus | undefined): boolean {
  return voiceInstalled(status) && Boolean(status!.provider)
}

const ONNX: VoiceRuntime = {
  available: true,
  description: 'Runs on the processor.',
  id: 'onnx',
  installed: true,
  label: 'ONNX Runtime',
  reason: null
}

/** Said when the daemon changed while a confirmation was open. */
export const DAEMON_CHANGED = "You're now connected to another daemon, so nothing was done."

/**
 * The runtimes the daemon's computer can use, in the order it lists them,
 * and any it can no longer use that still holds a downloaded model, so it
 * can be deleted. Engine files alone don't count: whisper.cpp and the
 * Neural Engine share theirs.
 */
export function voiceRuntimes(status: VoiceStatus): VoiceRuntime[] {
  return status.runtimes
    ? status.runtimes.filter(
        runtime =>
          runtime.available || status.models.some(model => voiceBuild(model, runtime.id)?.installed)
      )
    : [ONNX]
}

/** A model's build for a runtime. Daemons from before runtimes had ONNX alone. */
export function voiceBuild(model: VoiceModel, runtime: string): null | VoiceBuild {
  if (model.builds) {
    return model.builds.find(build => build.runtime === runtime) ?? null
  }

  return runtime === 'onnx'
    ? {
        download: model.installed ? 0 : model.size,
        installed: model.installed,
        reason: null,
        runtime: 'onnx',
        size: model.size
      }
    : null
}

/**
 * The runtime to show: the one the user picked while it is still offered,
 * then the one in use, then the one suggested for this computer, then the
 * first offered. One that can't run here goes with its last model, and so
 * does the user's pick.
 */
export function voiceRuntimeShown(status: VoiceStatus, picked?: null | string): string {
  const runtimes = voiceRuntimes(status)
  const wanted = status.local ? status.runtime : status.recommended

  return (
    runtimes.find(runtime => runtime.id === picked)?.id ??
    runtimes.find(runtime => runtime.id === wanted)?.id ??
    runtimes.find(runtime => runtime.id === status.recommended)?.id ??
    runtimes[0]?.id ??
    'onnx'
  )
}

export function voiceRuntimeLabel(status: VoiceStatus, id: string | undefined): string {
  return status.runtimes?.find(runtime => runtime.id === id)?.label ?? ONNX.label
}

/** How long the model stays in memory, as the user chose it. */
export function voiceUnloadText(status: VoiceStatus): string {
  switch (status.unload) {
    case 'never':
      return 'Always in memory'

    case 'idle':
      return `Leaves memory after ${status.idle_minutes ?? 30} minutes unused`

    default:
      return 'Leaves memory after each recording'
  }
}

/** The bytes as people read them. */
export function voiceSize(bytes: number): string {
  return bytes >= 1e9
    ? `${(bytes / 1e9).toFixed(1)} GB`
    : `${Math.max(1, Math.round(bytes / 1e6))} MB`
}

export type VoiceKind = 'cloud' | 'local' | 'server'

/** The kinds of provider, in the order Settings offers them. */
export const VOICE_KINDS: { about: string; id: VoiceKind; label: string }[] = [
  {
    about:
      "Runs on the daemon's computer. Recordings never go to a cloud service. A model downloads once.",
    id: 'local',
    label: 'Local'
  },
  {
    about:
      'Recordings go to a server you run. It needs an OpenAI-compatible transcription address, such as Ollama with a model that accepts audio.',
    id: 'server',
    label: 'Your server'
  },
  {
    about: 'Recordings go to the service you choose, which may charge for them.',
    id: 'cloud',
    label: 'Cloud'
  }
]

/** The kind in use, or the one to offer first. */
export function voiceKind(status: VoiceStatus): VoiceKind {
  if (status.provider === status.server.id) {
    return 'server'
  }

  return status.local || (!status.provider && status.supported) ? 'local' : 'cloud'
}

const hostOf = (address: string) => {
  try {
    return new URL(address.trim())
  } catch {
    return null
  }
}

/** What is in use, and where recordings go. */
export function voiceSummary(status: VoiceStatus): { detail: string; title: string } {
  if (!status.provider) {
    return {
      detail: 'Choose a local model, your own server or a cloud service to turn it on.',
      title: 'Voice is off'
    }
  }

  const blocked = voiceBlocked(status)
  const model = status.models.find(item => item.id === status.provider)

  if (model) {
    return {
      detail: blocked ?? "Recordings go to the daemon's computer and no further.",
      title: status.runtimes
        ? `${model.label} on ${voiceRuntimeLabel(status, status.runtime)}`
        : model.label
    }
  }

  if (status.provider === status.server.id) {
    const host = hostOf(status.server.fields[0]?.value ?? '')?.host

    return {
      detail: blocked ?? `Recordings go to ${host || 'your server'}.`,
      title: status.server.label
    }
  }

  const label = status.services.find(item => item.id === status.provider)?.label ?? status.provider

  return {
    detail: blocked ?? `Recordings go to ${label}, under its own terms.`,
    title: label
  }
}

/**
 * What to know about a server address as it is typed: that a key saved for
 * another server won't go to this one (`keyWaits`: one is saved and none is
 * typed), or that nothing on the way is encrypted.
 */
export function voiceAddressNote(
  address: string,
  saved: string,
  keyWaits: boolean
): null | string {
  const next = hostOf(address)

  if (!next) {
    return null
  }

  if (keyWaits && hostOf(saved) && hostOf(saved)!.origin !== next.origin) {
    return "This is another server, so the saved key won't be sent to it. Enter its own key if it needs one."
  }

  return next.protocol === 'http:' && !['127.0.0.1', '[::1]', 'localhost'].includes(next.hostname)
    ? "This address isn't encrypted. Use HTTPS beyond a network you trust."
    : null
}

/** What to know about one service before getting a key for it. */
export function voiceServiceNote(id: string): null | string {
  return id === 'openai' ? "A ChatGPT plan doesn't cover Voice." : null
}

/** How often the recording bar shows a new moment. */
export const VOICE_LEVEL_MS = 80

/**
 * How loud a moment is, from 0 to 1. It is 0 below -50 dB, which the daemon
 * calls silence too. Speech sits in the top few decibels of what is left, so
 * the curve spreads those out: a word's rise and fall shows.
 */
export function voiceLevel(samples: ArrayLike<number>): number {
  let sum = 0

  for (let index = 0; index < samples.length; index++) {
    sum += samples[index]! ** 2
  }

  const decibels = 10 * Math.log10(sum / Math.max(1, samples.length) || 1e-12)

  return Math.max(0, Math.min(1, (decibels + 50) / 40)) ** 1.7
}

/**
 * Samples at `rate` as samples at 16 kHz. A microphone gives the rate it
 * has, not always the one asked for, and speech labelled with the wrong rate
 * plays too fast or too slow. Going down, each sample is the average of the
 * ones it covers, which keeps high sounds from turning into noise.
 */
export function toVoiceRate(input: Float32Array, rate: number): Float32Array {
  if (rate === VOICE_RATE || !input.length) {
    return input
  }

  const step = rate / VOICE_RATE
  const output = new Float32Array(Math.floor(input.length / step))

  for (let index = 0; index < output.length; index++) {
    const start = index * step

    if (step < 1) {
      const left = Math.floor(start)
      const right = Math.min(left + 1, input.length - 1)

      output[index] = input[left]! + (input[right]! - input[left]!) * (start - left)

      continue
    }

    const from = Math.floor(start)
    const to = Math.min(Math.max(from + 1, Math.floor(start + step)), input.length)
    let sum = 0

    for (let at = from; at < to; at++) {
      sum += input[at]!
    }

    output[index] = sum / (to - from)
  }

  return output
}

/** Interleaved channels as one. */
export function toMono(input: Float32Array, channels: number): Float32Array {
  if (channels <= 1) {
    return input
  }

  const output = new Float32Array(Math.floor(input.length / channels))

  for (let index = 0; index < output.length; index++) {
    let sum = 0

    for (let channel = 0; channel < channels; channel++) {
      sum += input[index * channels + channel]!
    }

    output[index] = sum / channels
  }

  return output
}

/** 16 kHz samples as a WAV file. */
export function encodeWav(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(bytes.buffer)

  const word = (at: number, text: string) => {
    for (let index = 0; index < text.length; index++) {
      bytes[at + index] = text.charCodeAt(index)
    }
  }

  word(0, 'RIFF')
  view.setUint32(4, 36 + samples.length * 2, true)
  word(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, VOICE_RATE, true)
  view.setUint32(28, VOICE_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  word(36, 'data')
  view.setUint32(40, samples.length * 2, true)

  for (let index = 0; index < samples.length; index++) {
    const value = Math.max(-1, Math.min(1, samples[index]!))

    view.setInt16(44 + index * 2, Math.round(value * 0x7fff), true)
  }

  return bytes
}

export function toBase64(bytes: Uint8Array): string {
  const parts: string[] = []

  // In pieces: a whole recording is too many arguments for one call.
  for (let at = 0; at < bytes.length; at += 0x8000) {
    parts.push(String.fromCharCode(...bytes.subarray(at, at + 0x8000)))
  }

  return btoa(parts.join(''))
}

/**
 * The recording as `hexbot.voice.transcribe` takes it, all of it: apps stop
 * at the longest one, and the daemon refuses more rather than lose words.
 */
export function voiceAudio(samples: Float32Array, rate: number): string {
  return toBase64(encodeWav(toVoiceRate(samples, rate)))
}

/** Scripts written without spaces: Chinese and Japanese. */
const UNSPACED = /[\u3001-\u30ff\u3400-\u9fff\uff00-\uffef]/

/**
 * The message with the spoken words at the cursor, or over what is selected,
 * and where the cursor goes. A space is added only where one is missing.
 */
export function withSpoken(
  text: string,
  spoken: string,
  start = text.length,
  end = start
): { caret: number; text: string } {
  const words = spoken.trim()
  const from = Math.min(start, text.length)
  const before = text.slice(0, from)
  const after = text.slice(Math.max(from, Math.min(end, text.length)))

  const gap = (left: string, right: string) =>
    left && right && !/\s/.test(left + right) && !UNSPACED.test(left) && !UNSPACED.test(right)
      ? ' '
      : ''

  const lead = gap(before.slice(-1), words.slice(0, 1))
  // Punctuation that follows the words stays beside them.
  const tail = /^[.,!?;:)\]}]/.test(after) ? '' : gap(words.slice(-1), after.slice(0, 1))
  const head = before + lead + words

  return { caret: head.length, text: head + tail + after }
}

/** 67 seconds as 1:07. */
export function voiceTime(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`
}

/**
 * Why Voice can't record yet, in words, or null when it can. With nothing
 * chosen there is no microphone; one still on screen opens Voice's set-up.
 */
export function voiceBlocked(status: VoiceStatus): null | string {
  if (!voiceInstalled(status)) {
    return 'Install Voice in Settings, Plugins.'
  }

  if (status.ready) {
    return null
  }

  const label = status.models.find(model => model.id === status.provider)?.label

  const download =
    status.download?.model === status.provider &&
    (!status.download?.runtime || status.download.runtime === status.runtime)
      ? status.download
      : null

  if (download?.error) {
    return `${label} could not be downloaded. ${download.error}`
  }

  if (download) {
    return `${label} is ${voiceDownloadText(download)}. Voice works once it is here.`
  }

  const chosen = status.models.find(model => model.id === status.provider)
  const build = chosen ? voiceBuild(chosen, status.runtime ?? 'onnx') : null

  // Downloaded or not, it can't be downloaded again here.
  if (build?.reason) {
    return `${label} doesn't run on this computer. ${build.reason} Choose another model in Settings, Voice.`
  }

  return label
    ? `${label} isn't downloaded. Download it in Settings, Voice.`
    : 'Finish setting up Voice in Settings.'
}

/**
 * What deleting a downloaded model means, for its confirmation. One this
 * computer can't run can't be downloaded again here.
 */
export function voiceDeleteText(model: VoiceModel, runtime: string, inUse: boolean): string {
  const reason = voiceBuild(model, runtime)?.reason

  if (reason) {
    return `It doesn't run on this computer, so it can't be downloaded again here. ${reason}`
  }

  return inUse
    ? 'Voice stops working until you download it again or use something else.'
    : 'You can download it again later.'
}

/** A download in progress, in a few words: "downloading, 40% done". */
export function voiceDownloadText(download: VoiceDownload): string {
  switch (download.stage) {
    case 'packages':
      return 'installing its runtime'

    case 'preparing':
      return 'getting ready for this computer'

    default:
      return `downloading, ${download.percent}% done`
  }
}

/** A daemon from before Voice doesn't know its methods. */
export function voiceMissing(error: unknown): boolean {
  return /unknown method|method not found/i.test(error instanceof Error ? error.message : '')
}

/** A local model's state in a runtime, in a few words, for both apps' model lists. */
export function voiceModelText(model: VoiceModel, status: VoiceStatus, runtime = 'onnx'): string {
  const build = voiceBuild(model, runtime)

  const download =
    status.download?.model === model.id && (status.download.runtime ?? 'onnx') === runtime
      ? status.download
      : null

  if (!build) {
    return "Doesn't run here"
  }

  if (download?.error) {
    return download.error
  }

  if (download) {
    const text = voiceDownloadText(download)

    return text.charAt(0).toUpperCase() + text.slice(1)
  }

  if (build.installed) {
    // Downloaded before an update found this computer can't run it.
    return build.reason
      ? `Downloaded, ${voiceSize(build.size)}. ${build.reason}`
      : `Downloaded, ${voiceSize(build.size)}`
  }

  if (build.reason) {
    return build.reason
  }

  return `Not downloaded, ${voiceSize(build.download || build.size)}`
}
