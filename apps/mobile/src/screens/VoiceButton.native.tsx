import { requestRecordingPermissionsAsync, setAudioModeAsync, useAudioStream } from 'expo-audio'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AccessibilityInfo,
  ActivityIndicator,
  AppState,
  Keyboard,
  StyleSheet,
  View
} from 'react-native'

import {
  VOICE_LEVEL_MS,
  VOICE_RATE,
  VOICE_TIMEOUT_MS,
  voiceBlocked,
  voiceLevel,
  voiceMissing,
  type VoiceStatus,
  voiceTime
} from '../../../web/src/lib/voice'
import { voiceRecording, type VoiceChunk } from '../core/voice'
import { IconButton, Text, useTheme } from '../ui'
import type { Voice, VoiceHandlers, VoicePhase, VoiceTarget } from './VoiceButton'

/** Playback keeps working with the silent switch on, as MediaAttachment sets it. */
const audioMode = (allowsRecording: boolean) =>
  setAudioModeAsync({ allowsRecording, playsInSilentMode: true })

/** Resolves once the app is in front: at once, or after the system's question. */
function inFront(): Promise<void> {
  if (AppState.currentState === 'active') return Promise.resolve()
  return new Promise(resolve => {
    const listener = AppState.addEventListener('change', state => {
      if (state !== 'active') return
      listener.remove()
      resolve()
    })
  })
}

/** Records for the composer; null where there is no chat to speak to. */
export function useVoice(target: VoiceTarget | undefined, on: VoiceHandlers): Voice | null {
  const [phase, setPhase] = useState<VoicePhase>('idle')
  const [seconds, setSeconds] = useState(0)
  // Each recording's number. One that is no longer the latest does nothing.
  const latest = useRef(0)
  const recording = useRef(false)
  /** The system is asking whether Hexbot may use the microphone. */
  const asking = useRef(false)
  const chunks = useRef<VoiceChunk[]>([])
  const loud = useRef(0)
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)
  const limit = useRef(300)
  /** Seconds of sound so far. */
  const length = useRef(0)
  const finish = useRef(() => {})
  // The newest of each: a recording outlives the render that started it.
  const now = useRef({ on, target })
  useEffect(() => {
    now.current = { on, target }
  })
  const { stream } = useAudioStream({
    channels: 1,
    encoding: 'float32',
    onBuffer: buffer => {
      if (!recording.current) return
      // A copy: the native side may use its buffer again.
      const data = new Float32Array(buffer.data.slice(0))
      chunks.current.push({ channels: buffer.channels, data, rate: buffer.sampleRate })
      loud.current = voiceLevel(data)
      // The longest recording is transcribed, not thrown away. The sound
      // itself says when, however late timers run.
      length.current += data.length / buffer.channels / buffer.sampleRate
      if (length.current >= limit.current) finish.current()
    },
    sampleRate: VOICE_RATE
  })
  const level = useCallback(() => loud.current, [])

  /** Turns the microphone off and gives back what it heard. */
  const release = useCallback(() => {
    if (timer.current) clearInterval(timer.current)
    timer.current = null
    loud.current = 0
    const heard = chunks.current
    chunks.current = []
    if (recording.current) {
      recording.current = false
      try {
        stream.stop()
      } catch {
        // Leaving the chat may have released the stream, which stops it.
      }
      void audioMode(false).catch(() => {})
    }
    return heard
  }, [stream])

  const cancel = useCallback(() => {
    latest.current++
    release()
    setPhase('idle')
  }, [release])

  const scope = target?.scope
  useEffect(() => cancel, [cancel, scope])

  // The microphone never stays on behind another app. Android shows its
  // permission question as one, before the microphone is on.
  useEffect(() => {
    const listener = AppState.addEventListener('change', state => {
      if (state === 'background' && !asking.current) cancel()
    })
    return () => listener.remove()
  }, [cancel])

  const stop = async () => {
    const rpc = now.current.target?.rpc
    if (!recording.current || !rpc) return
    const mine = latest.current
    const current = () => mine === latest.current
    const heard = release()
    setPhase('transcribing')
    try {
      const { text } = await rpc<{ text: string }>(
        'hexbot.voice.transcribe',
        { audio: voiceRecording(heard) },
        VOICE_TIMEOUT_MS
      )
      if (current()) {
        setPhase('idle')
        now.current.on.onText(text)
      }
    } catch (error) {
      if (current()) {
        setPhase('idle')
        now.current.on.onError(error instanceof Error ? error.message : String(error))
      }
    }
  }

  useEffect(() => {
    finish.current = () => void stop()
  })

  const start = async () => {
    const to = now.current.target
    if (!to) return
    const mine = ++latest.current
    const current = () => mine === latest.current
    now.current.on.onError(null)
    setSeconds(0)
    setPhase('starting')
    Keyboard.dismiss()
    try {
      const status = await to.rpc<VoiceStatus>('hexbot.voice.status')
      if (!current()) return
      if (!status.provider) {
        setPhase('idle')
        to.onSetUp()
        return
      }
      const blocked = voiceBlocked(status)
      if (blocked) throw new Error(blocked)
      asking.current = true
      const permission = await requestRecordingPermissionsAsync().finally(() => {
        asking.current = false
      })
      await inFront()
      if (!current()) return
      if (!permission.granted)
        throw new Error(
          "Hexbot may not use the microphone. Allow it in this phone's settings, then try again."
        )
      await audioMode(true)
      if (!current()) {
        void audioMode(false).catch(() => {})
        return
      }
      limit.current = status.max_seconds
      chunks.current = []
      length.current = 0
      // Before it starts, so cancelling while it does turns it off.
      recording.current = true
      await stream.start()
      if (!current()) {
        // Cancelled while it started, when there was nothing to stop yet.
        if (!recording.current) {
          try {
            stream.stop()
          } catch {
            // Already released.
          }
          void audioMode(false).catch(() => {})
        }
        return
      }
      const began = Date.now()
      timer.current = setInterval(() => setSeconds(Math.floor((Date.now() - began) / 1000)), 1000)
      setPhase('recording')
    } catch (error) {
      if (!current()) return
      release()
      setPhase('idle')
      now.current.on.onError(
        voiceMissing(error)
          ? 'This daemon is older than this app. Update it on that computer.'
          : error instanceof Error
            ? error.message
            : String(error)
      )
    }
  }

  return target
    ? { cancel, level, phase, seconds, start: () => void start(), stop: () => void stop() }
    : null
}

/** The microphone button, just before Send. */
export function VoiceButton({ voice }: { voice: Voice }) {
  return (
    <IconButton
      accessibilityLabel="Speak your message"
      icon="mic-outline"
      iconSize={22}
      onPress={voice.start}
      size={36}
      style={styles.mic}
      testID="chat-voice"
    />
  )
}

function useReduceMotion() {
  const [reduce, setReduce] = useState(false)
  useEffect(() => {
    let alive = true
    void AccessibilityInfo.isReduceMotionEnabled()
      .then(on => alive && setReduce(on))
      .catch(() => {})
    const listener = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduce)
    return () => {
      alive = false
      listener.remove()
    }
  }, [])
  return reduce
}

/** A bar and the space after it, in points. */
const STEP = 6
const BAR = 3
const TALL = 26

/**
 * The user's voice, newest at the right: a bar for each moment, a dot for
 * silence, as on the web. It keeps its own state, so only it renders as it
 * moves, and only while recording. It is the one motion besides bot faces.
 */
function Levels({ level }: { level: () => number }) {
  const theme = useTheme()
  const [count, setCount] = useState(0)
  const [heard, setHeard] = useState<number[]>([])

  useEffect(() => {
    if (!count) return
    const timer = setInterval(
      () => setHeard(list => [...list, level()].slice(-count)),
      VOICE_LEVEL_MS
    )
    return () => clearInterval(timer)
  }, [count, level])

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      onLayout={event => setCount(Math.floor(event.nativeEvent.layout.width / STEP))}
      style={styles.levels}
    >
      {Array.from({ length: count }, (_, at) => {
        const value = heard[heard.length - count + at]
        return (
          <View
            key={at}
            style={{
              backgroundColor: theme.text,
              borderRadius: BAR / 2,
              height: Math.max(BAR, (value ?? 0) * TALL),
              // Not reached yet is faint; silence that was heard is not.
              opacity: value === undefined ? 0.16 : value > 0 ? 1 : 0.4,
              width: BAR
            }}
          />
        )
      })}
    </View>
  )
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
  return (
    <Text numberOfLines={1} style={styles.words} tone="muted" variant="body">
      {heard ? 'Hearing you' : 'Listening'}
    </Text>
  )
}

/**
 * The composer while the user speaks: Cancel at its start, and Done where
 * Send was, so nothing is sent by mistake.
 */
export function VoiceBar({ voice }: { voice: Voice }) {
  const theme = useTheme()
  const reduce = useReduceMotion()
  const { level, phase } = voice

  return (
    <View style={styles.bar} testID="chat-voice-bar">
      <IconButton
        accessibilityLabel={phase === 'transcribing' ? 'Cancel transcribing' : 'Cancel recording'}
        icon="close"
        iconSize={20}
        onPress={voice.cancel}
        size={36}
        testID="chat-voice-cancel"
        variant="tinted"
      />
      {phase === 'recording' ? (
        <>
          {reduce ? <Hearing level={level} /> : <Levels level={level} />}
          <Text
            accessibilityLabel={`Recording, ${voiceTime(voice.seconds)}`}
            maxFontSizeMultiplier={1.3}
            style={styles.time}
            tone="muted"
            variant="footnote"
          >
            {voiceTime(voice.seconds)}
          </Text>
          <IconButton
            accessibilityLabel="Done"
            icon="checkmark"
            iconSize={20}
            onPress={voice.stop}
            size={36}
            testID="chat-voice-done"
            variant="filled"
          />
        </>
      ) : (
        <>
          <ActivityIndicator color={theme.muted} size="small" />
          <Text
            accessibilityLiveRegion="polite"
            numberOfLines={1}
            style={styles.words}
            tone="muted"
            variant="body"
          >
            {phase === 'transcribing' ? 'Turning your words into text' : 'Starting the microphone'}
          </Text>
        </>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  bar: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: 10,
    minHeight: 48,
    paddingHorizontal: 6
  },
  levels: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: STEP - BAR,
    height: TALL,
    justifyContent: 'flex-end',
    overflow: 'hidden'
  },
  // As Send beside it (`wellButton` in ChatScreen).
  mic: { marginBottom: 6 },
  time: { fontVariant: ['tabular-nums'], minWidth: 34, textAlign: 'right' },
  words: { flex: 1 }
})
