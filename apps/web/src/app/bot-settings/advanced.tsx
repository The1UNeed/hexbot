import { useState } from 'react'

import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Textarea } from '../../components/ui/textarea'
import type { Bot } from '../../lib/types'

import { errorText, Group, Heading, Row } from './shared'

export function AdvancedTab({ bot, onDelete }: { bot: Bot; onDelete: () => Promise<void> }) {
  if (bot.primary) {
    return (
      <div>
        <Heading description="What this bot does in Hexbot.">Advanced</Heading>
        <Group title="Primary bot">
          <Row
            description="It sets up and looks after your other bots, rooms, scheduled jobs and settings. It asks before it deletes anything or changes settings. It can't be deleted."
            title={`${bot.display_name} is your primary bot`}
          />
        </Group>
      </div>
    )
  }

  return (
    <div>
      <Heading description="Actions that cannot be undone.">Advanced</Heading>
      <DeleteBot bot={bot} onDelete={onDelete} />
    </div>
  )
}

export function DeleteBot({ bot, onDelete }: { bot: Bot; onDelete: () => Promise<void> }) {
  const name = (bot.display_name || bot.name).replace(/\r\n?/g, '\n')
  const NameField = name.includes('\n') ? Textarea : Input
  const [confirming, setConfirming] = useState(false)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const remove = async () => {
    setBusy(true)
    setError(null)

    try {
      await onDelete()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Group title="Danger zone">
      <Row
        control={
          confirming ? undefined : (
            <Button onClick={() => setConfirming(true)} size="sm" variant="danger">
              Delete
            </Button>
          )
        }
        description="Removes the bot, its chat, memory, and scheduled jobs."
        title="Delete bot"
      />
      {confirming ? (
        <div className="hex-fade space-y-3 px-4 py-4">
          <p className="text-[length:var(--text-secondary)]">
            Type{' '}
            <strong className="font-semibold whitespace-pre-wrap [overflow-wrap:anywhere]">
              {name}
            </strong>{' '}
            exactly as shown, including capital letters and spaces.
          </p>
          <NameField
            aria-label="Confirm bot name"
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect="off"
            autoFocus
            disabled={busy}
            onChange={event => setTyped(event.target.value)}
            spellCheck={false}
            value={typed}
          />
          <div className="flex gap-2">
            <Button
              busy={busy}
              disabled={typed !== name}
              onClick={() => void remove()}
              variant="danger"
            >
              Delete permanently
            </Button>
            <Button
              disabled={busy}
              onClick={() => {
                setConfirming(false)
                setTyped('')
                setError(null)
              }}
              variant="ghost"
            >
              Cancel
            </Button>
          </div>
          {error ? (
            <p className="text-[length:var(--text-secondary)] text-danger" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </Group>
  )
}
