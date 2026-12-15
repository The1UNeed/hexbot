import { Keyboard, X } from 'lucide-react'
import { type KeyboardEvent, useEffect, useState } from 'react'

import { Button } from '../../components/ui/button'
import { getBridge, type ScreenSettings } from '../../lib/bridge'
import { useConnection } from '../../stores/connection'
import { Group, Row } from '../bot-settings/shared'

const symbols: Record<string, string> = { Command: '⌘', Control: '⌃', Alt: '⌥', Shift: '⇧' }

export function accelerator(event: KeyboardEvent) {
  const key = event.code.replace(/^(Key|Digit)/, '')

  if (!/^(?:[A-Z0-9]|Space)$/.test(key) || !(event.metaKey || event.ctrlKey || event.altKey)) {
    return ''
  }

  return [
    event.ctrlKey && 'Control',
    event.altKey && 'Alt',
    event.shiftKey && 'Shift',
    event.metaKey && 'Command',
    key
  ]
    .filter(Boolean)
    .join('+')
}

export async function guideComputerUse(host = false) {
  await getBridge()?.screen?.permissions(host ? 'host-computer' : 'computer')
}

export function ScreenShortcut() {
  const screen = getBridge()?.screen
  const local = useConnection(s => s.target?.kind === 'local')
  const [state, setState] = useState<ScreenSettings>()
  const [record, setRecord] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!screen) {
      return
    }

    const read = () =>
      void screen
        .state()
        .then(setState)
        .catch(() => setError('Could not check screen access.'))

    read()
    window.addEventListener('focus', read)

    return () => window.removeEventListener('focus', read)
  }, [screen])

  if (!screen) {
    return null
  }

  const save = async (value: string) => {
    setRecord(false)
    setError('')

    try {
      setState(await screen.register(value))
    } catch {
      setError('That shortcut is unavailable. Try a different combination.')
    }
  }

  const settings = (target: 'computer' | 'host-computer' | 'screen') => (
    <Button
      onClick={() =>
        void screen.permissions(target).catch(() => setError('Could not open System Settings.'))
      }
      size="sm"
      variant="secondary"
    >
      Open settings
    </Button>
  )

  return (
    <Group
      description="Capture the active window and return to your chat. The screenshot stays on this Mac until you send it."
      footer={
        error || state?.failure ? (
          <span className="text-danger" role="alert">
            {error || state?.failure}
          </span>
        ) : undefined
      }
      title="Window screenshots on this Mac"
    >
      <Row
        control={
          <div className="flex items-center gap-2">
            <button
              aria-label="Record keyboard shortcut"
              aria-pressed={record}
              className="hex-focus flex h-8 items-center gap-2 rounded-full bg-foreground/[0.06] px-3 text-[length:var(--text-secondary)] font-medium hover:bg-foreground/10"
              onBlur={() => setRecord(false)}
              onClick={() => setRecord(true)}
              onKeyDown={event => {
                if (!record || event.key === 'Tab') {
                  return
                }

                event.preventDefault()
                event.stopPropagation()

                if (event.key === 'Escape') {
                  setRecord(false)

                  return
                }

                const next = accelerator(event)

                if (next) {
                  void save(next)
                }
              }}
              type="button"
            >
              <Keyboard size={15} />
              {record
                ? 'Press keys…'
                : state?.shortcut
                  ? state.shortcut
                      .split('+')
                      .map(key => symbols[key] ?? key)
                      .join(' ')
                  : 'Record shortcut'}
            </button>
            {state?.shortcut || state?.failure ? (
              <button
                aria-label="Remove keyboard shortcut"
                className="hex-focus rounded-full p-1 text-muted hover:text-foreground"
                onClick={() => void save('')}
                type="button"
              >
                <X size={15} />
              </button>
            ) : null}
          </div>
        }
        description={
          record
            ? 'Press a letter, number or Space with ⌘, ⌥ or ⌃. Esc cancels.'
            : 'Attach the active window to your draft from any app.'
        }
        title="Keyboard shortcut"
      />
      <Row
        control={state?.granted ? 'Allowed' : settings('screen')}
        description={
          state?.granted
            ? 'Hexbot can capture a window or an area you choose.'
            : 'Allow Hexbot to take screenshots. You may need to reopen the app.'
        }
        title="Screen Recording"
      />
      <Row
        control={settings(local ? 'host-computer' : 'computer')}
        description="Allow Hexbot to see and control this Mac in Accessibility and Screen Recording."
        title="Computer Use permissions"
      />
    </Group>
  )
}
