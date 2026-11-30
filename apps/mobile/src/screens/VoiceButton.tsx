import type { Rpc } from '../core/types'

export type VoicePhase = 'idle' | 'recording' | 'starting' | 'transcribing'

export interface VoiceTarget {
  /** Opens Settings, Voice, when nothing is chosen yet. */
  onSetUp: () => void
  rpc: Rpc
  /** The daemon and chat the words are for; another drops the recording. */
  scope: string
}

export interface VoiceHandlers {
  onError: (message: string | null) => void
  onText: (text: string) => void
}

export interface Voice {
  cancel: () => void
  /** How loud it is right now, from 0 to 1. */
  level: () => number
  phase: VoicePhase
  seconds: number
  start: () => void
  stop: () => void
}

/** Expo's web preview has no microphone stream; see VoiceButton.native.tsx. */
export function useVoice(_target: VoiceTarget | undefined, _on: VoiceHandlers): Voice | null {
  return null
}

export function VoiceButton(_: { voice: Voice }) {
  return null
}

export function VoiceBar(_: { voice: Voice }) {
  return null
}
