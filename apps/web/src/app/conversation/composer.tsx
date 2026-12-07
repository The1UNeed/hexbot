import { ArrowUp, Plus, Square } from 'lucide-react'
import { type ReactNode, useEffect, useRef } from 'react'

import { Spinner } from '../../components/ui/spinner'
import { cn } from '../../lib/cn'
import type { BotStatus } from '../../lib/types'
import { useVoiceInstalled } from '../../stores/voice'

import { focusField, type Voice, VoiceBar, VoiceButton, VoiceError } from './voice'

/** Border colour per bot state; idle and working draw the plain pill. */
const TONES: Record<BotStatus, { border: string }> = {
  idle: { border: '' },
  needs_you: { border: 'border-accent/70 focus-within:border-accent' },
  stopped: { border: 'border-danger/70 focus-within:border-danger' },
  working: { border: '' }
}

export interface ComposerShellProps {
  /** Attachment chips or popovers rendered above the field. */
  above?: ReactNode
  /** A quiet control just before send, such as the model picker. */
  accessory?: ReactNode
  canSend: boolean
  children: ReactNode
  className?: string
  /** The chat's notices (`NoticeDock`), floating just above the field. */
  dock?: ReactNode
  onAttach?: () => void
  /** Without it the pill has no Send, as in a room that is a Discord channel. */
  onSend?: () => void
  /** A room's Stop. A bot's chat has none: Recall takes a message back. */
  onStop?: () => void
  sending?: boolean
  /** Colours the pill so the bottom of the chat matches the bot's dot. */
  status?: BotStatus
  streaming: boolean
  /** The microphone button beside Send. Without it there is none. */
  voice?: Voice
}

/**
 * The floating glass pill that wraps a message field: attach on the left,
 * an optional accessory, the microphone and send on the right. While you
 * speak, the recording bar takes the whole pill and the field keeps its
 * draft out of sight. In a room, while bots work,
 * the button is Stop until you type: then it is Send. The 30px buttons sit
 * 8px from the pill's outer edge on every side, so they stay concentric with
 * its 23px corners as the field grows (46px tall for one line). They are
 * sized in px because the root font is 14px, which makes `size-8` 28px. The
 * field itself is passed as children so the bot and room composers share one
 * look.
 */
export function ComposerShell({
  above,
  accessory,
  canSend,
  children,
  className,
  dock,
  onAttach,
  onSend,
  onStop,
  sending = false,
  status = 'idle',
  streaming,
  voice
}: ComposerShellProps) {
  const tone = TONES[status]
  const speaking = Boolean(voice && voice.phase !== 'idle')
  // The microphone shows once Voice is installed from Plugins.
  const voiceInstalled = useVoiceInstalled()
  const spoke = useRef(false)
  const field = useRef<HTMLDivElement>(null)

  // Back from the bar, typing goes on where it was.
  useEffect(() => {
    if (spoke.current && !speaking) {
      focusField(field.current?.querySelector('textarea'))
    }

    spoke.current = speaking
  }, [speaking])

  return (
    <div className={cn('hex-composer-dock relative shrink-0 px-4 pt-2 pb-4', className)}>
      {above}
      {dock}
      {voice ? <VoiceError voice={voice} /> : null}
      <div
        className={cn(
          'hex-glass hex-glass-field z-[1] flex items-end gap-1.5 rounded-[23px] border border-transparent p-[7px] transition-[border-color,box-shadow] duration-[var(--hex-motion-fast)]',
          tone.border
        )}
        data-status={status}
      >
        {speaking ? (
          <VoiceBar voice={voice!} />
        ) : onAttach ? (
          <button
            aria-label="Attach files"
            className="hex-glass-press hex-focus grid size-[30px] shrink-0 place-items-center rounded-full bg-foreground/[0.06] text-foreground hover:bg-foreground/10"
            onClick={onAttach}
            type="button"
          >
            <Plus size={16} />
          </button>
        ) : (
          <span className="w-2" />
        )}
        {/* Always here, so the draft, its cursor and the file picker stay. */}
        <div className={cn('min-w-0 flex-1 px-1', speaking && 'hidden')} ref={field}>
          {children}
        </div>
        {speaking ? null : accessory}
        {voice && voiceInstalled && !speaking ? <VoiceButton voice={voice} /> : null}
        {speaking ? null : streaming && onStop && !canSend ? (
          <button
            aria-label="Stop"
            className="hex-glass-press hex-focus hex-fade grid size-[30px] shrink-0 place-items-center rounded-full bg-foreground text-background hover:opacity-85"
            onClick={onStop}
            type="button"
          >
            <Square className="fill-current" size={12} />
          </button>
        ) : onSend ? (
          <button
            aria-label="Send"
            className={cn(
              'hex-glass-press hex-focus grid size-[30px] shrink-0 place-items-center rounded-full',
              canSend
                ? 'bg-foreground text-background hover:opacity-85'
                : 'bg-foreground/[0.06] text-muted'
            )}
            disabled={!canSend || sending}
            onClick={onSend}
            type="button"
          >
            {sending ? <Spinner size="sm" /> : <ArrowUp size={16} strokeWidth={2.5} />}
          </button>
        ) : null}
      </div>
    </div>
  )
}

/** Fits the field to its words: up to 8 lines, then it scrolls. */
export function fitField(node: HTMLTextAreaElement | null) {
  if (node) {
    node.style.height = 'auto'
    node.style.height = `${Math.min(node.scrollHeight, 8 * 22)}px`
  }
}

export const composerFieldClass =
  'block max-h-[min(--spacing(44),30dvh)] w-full resize-none border-0 bg-transparent px-1 py-1 text-[length:var(--text-body)] leading-[22px] text-foreground outline-none placeholder:text-muted disabled:opacity-50'
