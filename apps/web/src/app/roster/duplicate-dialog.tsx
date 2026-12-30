import { useEffect, useState } from 'react'

import { Button } from '../../components/ui/button'
import { Dialog } from '../../components/ui/dialog'
import { Input } from '../../components/ui/input'
import { Switch } from '../../components/ui/switch'
import type { Bot, Section } from '../../lib/types'
import { useBots } from '../../stores/bots'
import { useConnection } from '../../stores/connection'

/** A bot the daemon can copy: not the primary bot, there is only one. */
export const useCanDuplicate = (bot: Bot | undefined) =>
  useConnection(state => state.daemon?.duplicate_bots === true) && Boolean(bot && !bot.primary)

/**
 * Copies a bot: its soul, face, model, skills and tools, never its life. Its
 * accounts only come along when you say so.
 */
export function DuplicateDialog({
  bot,
  onClose,
  onCreated
}: {
  /** The bot to copy; the dialog is closed without one. */
  bot: Bot | null
  onClose: () => void
  onCreated: (bot: Bot, section: Section) => void
}) {
  const [name, setName] = useState('')
  const [plugins, setPlugins] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<null | string>(null)
  // Typing must not start over when the bot's row changes under the dialog.
  const source = bot?.name
  useEffect(() => {
    if (source) {
      setName(`${useBots.getState().byName[source]?.display_name || source} copy`)
      setPlugins(false)
      setError(null)
    }
  }, [source])

  return (
    <Dialog
      description="Copies its soul, face, model, skills and tools. Its chat, memory, notes and scheduled jobs stay with the original, and so do Vault items shared only with it."
      onOpenChange={value => !value && !busy && onClose()}
      open={Boolean(bot)}
      title={bot ? `Duplicate ${bot.display_name}` : 'Duplicate bot'}
    >
      <form
        className="grid gap-4 p-5"
        onSubmit={event => {
          event.preventDefault()

          if (!bot || busy || !name.trim()) {
            return
          }

          setBusy(true)
          setError(null)
          void useBots
            .getState()
            .duplicate(bot.name, name.trim(), plugins)
            .then(({ bot, section }) => {
              onClose()
              onCreated(bot, section)
            })
            .catch(cause => setError(cause instanceof Error ? cause.message : String(cause)))
            .finally(() => setBusy(false))
        }}
      >
        <label className="grid gap-1.5">
          <span className="text-[length:var(--text-secondary)] text-muted">Name</span>
          <Input
            aria-label="Name"
            autoFocus
            disabled={busy}
            onChange={event => setName(event.target.value)}
            onFocus={event => event.target.select()}
            required
            value={name}
          />
        </label>
        <div className="flex items-center gap-4">
          <span className="min-w-0 flex-1">
            <span className="block">Copy plugin access</span>
            <span className="block text-[length:var(--text-secondary)] text-muted">
              Off, the copy can’t use your mail, calendar or other accounts until you give it access.
            </span>
          </span>
          <Switch
            aria-label="Copy plugin access"
            checked={plugins}
            disabled={busy}
            onCheckedChange={setPlugins}
          />
        </div>
        {error ? (
          <p className="text-[length:var(--text-secondary)] text-danger" role="alert">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2 pt-1">
          <Button disabled={busy} onClick={onClose} variant="ghost">
            Cancel
          </Button>
          <Button busy={busy} disabled={!name.trim()} type="submit" variant="primary">
            Duplicate
          </Button>
        </div>
      </form>
    </Dialog>
  )
}
