import { useNavigate } from '@tanstack/react-router'
import { Check, Mic, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

import { useReducedMotion } from '../../components/ui/avatar'
import { Spinner } from '../../components/ui/spinner'
import { voiceStatus, voiceTranscribe } from '../../lib/api'
import { cn } from '../../lib/cn'
import {
  toMono,
  VOICE_LEVEL_MS,
  VOICE_RATE,
  voiceAudio,
  voiceBlocked,
  voiceLevel,
  voiceMissing,
  voiceTime
} from '../../lib/voice'
import { useConnection } from '../../stores/connection'

export type VoicePhase = 'idle' | 'recording' | 'starting' | 'transcribing'

export interface Voice {
  cancel: () => void
  clearError: () => void
  error: null | string
  /** How loud it is right now, from 0 to 1. Read as it is drawn, never kept in state. */
  level: () => number
  phase: VoicePhase
  seconds: number
  start: () => void
  stop: () => void
}

/** Why the browser gave no microphone, in words. */
function micError(cause: unknown): string {
  const name = cause instanceof DOMException ? cause.name : ''

  if (name === 'NotAllowedError') {
    return 'Hexbot may not use the microphone. Allow it in your browser or system settings, then try again.'
  }

  if (name === 'NotFoundError') {
    return 'No microphone was found.'
  }

  if (name === 'NotReadableError') {
    return 'The microphone is not working, or another app is using it.'
  }

  return cause instanceof Error ? cause.message : String(cause)
}

/** The recording as 16 kHz samples; the browser reads its own format. */
async function decode(recording: Blob): Promise<Float32Array> {
  // An offline context decodes at its own rate and opens no speaker.
  const context = new OfflineAudioContext(1, 1, VOICE_RATE)
  const audio = await context.decodeAudioData(await recording.arrayBuffer())
  const mixed = new Float32Array(audio.length * audio.numberOfChannels)

  for (let channel = 0; channel < audio.numberOfChannels; channel++) {
    const samples = audio.getChannelData(channel)

    for (let index = 0; index < samples.length; index++) {
      mixed[index * audio.numberOfChannels + channel] = samples[index]!
    }
  }

  return toMono(mixed, audio.numberOfChannels)
}

/**
 * Records for one composer. `scope` is the chat or room the words are for:
 * moving to another, switching daemon or leaving drops the recording and any
 * words still on their way, so they never land in the wrong message.
 */
export function useVoice(scope: null | string, onText: (text: string) => void): Voice {
  const navigate = useNavigate()
  const target = useConnection(state => state.target)
  const [phase, setPhase] = useState<VoicePhase>('idle')
  const [seconds, setSeconds] = useState(0)
  const [error, setError] = useState<null | string>(null)
  // Each recording's number. One that is no longer the latest does nothing.
  const latest = useRef(0)
  const recorder = useRef<MediaRecorder | null>(null)
  const timer = useRef<null | ReturnType<typeof setInterval>>(null)
  const insert = useRef(onText)

  const meter = useRef<null | {
    analyser: AnalyserNode
    context: AudioContext
    samples: Float32Array<ArrayBuffer>
  }>(null)

  useEffect(() => {
    insert.current = onText
  })

  /** Turns the microphone off, so its light goes out too. */
  const release = useCallback(() => {
    if (timer.current) {
      clearInterval(timer.current)
      timer.current = null
    }

    void meter.current?.context.close().catch(() => {})
    meter.current = null

    const current = recorder.current

    recorder.current = null

    if (current) {
      if (current.state !== 'inactive') {
        current.stop()
      }

      current.stream.getTracks().forEach(track => track.stop())
    }
  }, [])

  const cancel = useCallback(() => {
    latest.current++
    release()
    setPhase('idle')
  }, [release])

  useEffect(
    () => () => {
      cancel()
      setError(null)
    },
    [cancel, scope, target]
  )

  const stop = useCallback(() => {
    if (recorder.current?.state === 'recording') {
      recorder.current.stop()
    }
  }, [])

  const level = useCallback(() => {
    if (!meter.current) {
      return 0
    }

    const { analyser, samples } = meter.current

    analyser.getFloatTimeDomainData(samples)

    return voiceLevel(samples)
  }, [])

  const start = async () => {
    const mine = ++latest.current
    const current = () => mine === latest.current

    release()
    setError(null)
    setSeconds(0)
    setPhase('starting')

    try {
      const status = await voiceStatus()

      if (!current()) {
        return
      }

      if (!status.provider) {
        setPhase('idle')
        void navigate({ params: { tab: 'voice' }, to: '/settings/$tab' })

        return
      }

      const blocked = voiceBlocked(status)

      if (blocked) {
        throw new Error(blocked)
      }

      // Browsers hide the microphone from pages on plain HTTP, except on
      // this computer itself.
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        throw new Error(
          "This browser can't use the microphone here. Open Hexbot over HTTPS, such as through Hex Connect, or use the app."
        )
      }

      const stream = await navigator.mediaDevices
        .getUserMedia({ audio: { autoGainControl: true, channelCount: 1, noiseSuppression: true } })
        .catch(cause => {
          throw new Error(micError(cause))
        })

      // Cancelled while the browser was asking.
      if (!current()) {
        stream.getTracks().forEach(track => track.stop())

        return
      }

      const parts: Blob[] = []
      let media: MediaRecorder

      try {
        media = new MediaRecorder(stream)
      } catch (cause) {
        stream.getTracks().forEach(track => track.stop())

        throw cause
      }

      recorder.current = media
      let began = 0

      media.ondataavailable = event => {
        parts.push(event.data)

        // The longest recording is transcribed, not thrown away. The sound
        // itself says when: a page in the background may run timers late.
        if (current() && Date.now() - began >= status.max_seconds * 1000) {
          stop()
        }
      }

      media.onstop = () => {
        stream.getTracks().forEach(track => track.stop())

        if (!current()) {
          return
        }

        release()
        setPhase('transcribing')

        void decode(new Blob(parts, { type: media.mimeType }))
          .then(samples =>
            current()
              ? voiceTranscribe(voiceAudio(samples, VOICE_RATE))
              : null
          )
          .then(result => {
            if (result && current()) {
              // Together, so the field is back on screen as it takes the
              // words: hidden, it would measure itself as 0 tall.
              setPhase('idle')
              insert.current(result.text)
            }
          })
          .catch(cause => {
            if (current()) {
              setPhase('idle')
              setError(cause instanceof Error ? cause.message : String(cause))
            }
          })
      }

      // Only for the bar: without it, recording works the same.
      try {
        const context = new AudioContext()
        const analyser = context.createAnalyser()

        analyser.fftSize = 2048
        context.createMediaStreamSource(stream).connect(analyser)
        meter.current = { analyser, context, samples: new Float32Array(analyser.fftSize) }
        void context.resume().catch(() => {})
      } catch {
        meter.current = null
      }

      began = Date.now()
      // In pieces of a second.
      media.start(1000)

      timer.current = setInterval(() => {
        const passed = Math.floor((Date.now() - began) / 1000)

        setSeconds(passed)

        // Should its sound come late, the timer stops it too.
        if (passed >= status.max_seconds) {
          stop()
        }
      }, 1000)

      setPhase('recording')
    } catch (cause) {
      if (current()) {
        release()
        setPhase('idle')
        setError(
          voiceMissing(cause)
            ? "Voice needs a newer daemon. Update the daemon's computer, then try again."
            : cause instanceof Error
              ? cause.message
              : String(cause)
        )
      }
    }
  }

  return {
    cancel,
    clearError: () => setError(null),
    error,
    level,
    phase,
    seconds,
    start: () => void start(),
    stop
  }
}

/** Focuses the field, unless that would raise a touch screen's keyboard. */
export function focusField(field: HTMLTextAreaElement | null | undefined) {
  if (window.matchMedia?.('(pointer: fine)').matches) {
    field?.focus({ preventScroll: true })
  }
}

/** Puts the cursor after the new words, once the field shows them. */
export function placeCaret(field: HTMLTextAreaElement | null, caret: number) {
  requestAnimationFrame(() => {
    if (field?.isConnected) {
      focusField(field)
      field.setSelectionRange(caret, caret)
    }
  })
}

const round =
  'hex-glass-press hex-focus grid size-[30px] shrink-0 place-items-center rounded-full'

const quiet = 'bg-foreground/[0.06] text-foreground hover:bg-foreground/10'

/** The microphone button, just before Send. */
export function VoiceButton({ voice }: { voice: Voice }) {
  return (
    <button
      aria-label="Speak your message"
      className={cn(round, quiet)}
      onClick={voice.start}
      title="Speak your message"
      type="button"
    >
      <Mic size={16} />
    </button>
  )
}

/** A bar and the space after it, in px. */
const STEP = 5
const BAR = 3

/**
 * The user's voice, newest at the right: a bar for each moment, a dot for
 * silence. It is drawn straight to a canvas, so nothing else renders as it
 * moves, and only while recording. It is the one motion besides bot faces.
 */
function Levels({ level }: { level: () => number }) {
  const canvas = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const node = canvas.current
    const context = node?.getContext('2d')

    if (!node || !context) {
      return
    }

    let heard: number[] = []

    const draw = () => {
      const scale = window.devicePixelRatio || 1
      const { clientHeight: height, clientWidth: width } = node
      const count = Math.floor((width + STEP - BAR) / STEP)

      heard = heard.slice(-count)

      if (
        node.width !== Math.round(width * scale) ||
        node.height !== Math.round(height * scale)
      ) {
        node.width = Math.round(width * scale)
        node.height = Math.round(height * scale)
      }

      context.setTransform(scale, 0, 0, scale, 0, 0)
      context.clearRect(0, 0, width, height)
      // Read each time: the theme can change while recording.
      context.fillStyle = getComputedStyle(node).color

      for (let index = 0; index < count; index++) {
        const value = heard[heard.length - count + index]
        const tall = Math.max(BAR, (value ?? 0) * height)

        // Not reached yet is faint; silence that was heard is not.
        context.globalAlpha = value === undefined ? 0.16 : value > 0 ? 1 : 0.4
        context.beginPath()
        context.roundRect(
          width - (count - index) * STEP + (STEP - BAR),
          (height - tall) / 2,
          BAR,
          tall,
          BAR / 2
        )
        context.fill()
      }
    }

    draw()

    const timer = setInterval(() => {
      heard.push(level())
      draw()
    }, VOICE_LEVEL_MS)

    return () => clearInterval(timer)
  }, [level])

  return <canvas aria-hidden className="block h-[22px] w-full text-foreground" ref={canvas} />
}

/** For reduced motion: whether the microphone hears anything, in words. */
function Hearing({ level }: { level: () => number }) {
  const [heard, setHeard] = useState(false)

  useEffect(() => {
    const timer = setInterval(() => {
      if (level() > 0) {
        setHeard(true)
        clearInterval(timer)
      }
    }, VOICE_LEVEL_MS)

    return () => clearInterval(timer)
  }, [level])

  return <span className="truncate">{heard ? 'Hearing you' : 'Listening'}</span>
}

/**
 * The composer while the user speaks. Cancel takes the attach button's place
 * and Done takes Send's, so nothing is sent by mistake and no edge moves.
 * Escape cancels; Enter, on the focused button, is Done.
 */
export function VoiceBar({ voice }: { voice: Voice }) {
  const { phase } = voice
  const reduced = useReducedMotion()
  const cancel = useRef<HTMLButtonElement>(null)
  const done = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    ;(phase === 'recording' ? done : cancel).current?.focus({ preventScroll: true })
  }, [phase])

  return (
    <div
      aria-label="Voice"
      className="flex min-w-0 flex-1 items-center gap-1.5"
      data-testid="voice-bar"
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          voice.cancel()
        }
      }}
      role="group"
    >
      <button
        aria-label={phase === 'transcribing' ? 'Cancel transcribing' : 'Cancel recording'}
        className={cn(round, quiet)}
        onClick={voice.cancel}
        ref={cancel}
        title="Cancel"
        type="button"
      >
        <X size={16} />
      </button>
      <div className="flex min-w-0 flex-1 items-center gap-2 px-2 text-[length:var(--text-body)] leading-[22px] text-muted">
        <span className="sr-only" role="status">
          {phase === 'recording' ? 'Recording' : ''}
        </span>
        {phase === 'recording' ? (
          reduced ? (
            <Hearing level={voice.level} />
          ) : (
            <Levels level={voice.level} />
          )
        ) : (
          <>
            <Spinner size="sm" />
            <span className="truncate" role="status">
              {phase === 'transcribing' ? 'Turning your words into text' : 'Starting the microphone'}
            </span>
          </>
        )}
      </div>
      {phase === 'recording' ? (
        <>
          <span
            aria-label={`Recording, ${voiceTime(voice.seconds)}`}
            className="min-w-[4ch] pr-1 text-right text-[length:var(--text-secondary)] text-muted tabular-nums"
            role="timer"
          >
            {voiceTime(voice.seconds)}
          </span>
          <button
            aria-label="Done"
            className={cn(round, 'bg-foreground text-background hover:opacity-85')}
            onClick={voice.stop}
            ref={done}
            title="Done"
            type="button"
          >
            <Check size={16} strokeWidth={2.5} />
          </button>
        </>
      ) : null}
    </div>
  )
}

/** What went wrong, above the field, until it is dismissed or tried again. */
export function VoiceError({ voice }: { voice: Voice }) {
  return voice.error ? (
    <div className="mb-2 flex items-start gap-2 px-3 text-[length:var(--text-secondary)] text-danger">
      <p className="min-w-0 flex-1" role="alert">
        {voice.error}
      </p>
      <button
        aria-label="Dismiss"
        className="hex-focus shrink-0 rounded-full p-0.5 text-muted hover:text-foreground"
        onClick={voice.clearError}
        type="button"
      >
        <X size={14} />
      </button>
    </div>
  ) : null
}
