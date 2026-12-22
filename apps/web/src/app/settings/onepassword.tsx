import { useState } from 'react'

import { Button } from '../../components/ui/button'
import { confirm } from '../../components/ui/confirm'
import { ConnectorIcon } from '../../components/ui/connector-icon'
import { Input } from '../../components/ui/input'
import { connectOnePassword } from '../../lib/api'
import { ONEPASSWORD_ACCESS, ONEPASSWORD_DISCONNECT, ONEPASSWORD_SETUP } from '../../lib/vault'
import { usePlugins } from '../../stores/plugins'
import { errorText, fieldLabel, Group } from '../bot-settings/shared'

/** The provider applies to Vault as a whole. Grants stay on individual items. */
export function OnePassword({ onChanged }: { onChanged?: (connected: boolean) => void }) {
  const provider = usePlugins(s => s.vaultProvider)
  const refresh = usePlugins(s => s.refresh)
  const [open, setOpen] = useState(false)
  const [token, setToken] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  if (!provider) {
    return null
  }

  const connected = provider !== 'local'

  const change = async () => {
    if (
      connected &&
      !(await confirm({ title: 'Disconnect 1Password?', detail: ONEPASSWORD_DISCONNECT }))
    ) {
      return
    }

    setBusy(true)
    setError('')

    try {
      await connectOnePassword(provider, connected ? undefined : token.trim())
      onChanged?.(!connected)
      setToken('')
      setOpen(false)
      await refresh()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Group className="mb-6">
      <div className="flex items-center gap-3 px-4 py-3">
        <ConnectorIcon icon="onepassword" />
        <div className="min-w-0 flex-1">
          <div className="font-medium">1Password</div>
          <p className="text-[length:var(--text-secondary)] text-muted">
            {connected
              ? 'Default vault · Hexbot. Manage bot access in Vault.'
              : 'Use a dedicated vault for your bots.'}
          </p>
        </div>
        <Button
          disabled={busy}
          onClick={() => {
            if (connected) {
              void change()

              return
            }

            setOpen(!open)
            setToken('')
            setError('')
          }}
          size="sm"
        >
          {connected ? 'Disconnect' : open ? 'Cancel' : 'Connect'}
        </Button>
      </div>
      {open && !connected ? (
        <form
          className="grid gap-3 px-4 py-4 text-[length:var(--text-secondary)]"
          onSubmit={event => {
            event.preventDefault()
            void change()
          }}
        >
          <p>
            {ONEPASSWORD_SETUP}{' '}
            <a
              className="underline"
              href="https://www.1password.dev/service-accounts/get-started"
              rel="noreferrer"
              target="_blank"
            >
              Setup instructions
            </a>
          </p>
          <label className="grid gap-1.5">
            <span className={fieldLabel}>Service account token</span>
            <Input
              autoComplete="off"
              autoFocus
              disabled={busy}
              onChange={e => {
                setToken(e.target.value)
                setError('')
              }}
              placeholder="ops_…"
              type="password"
              value={token}
            />
          </label>
          <p className="text-muted">{ONEPASSWORD_ACCESS}</p>
          <Button
            busy={busy}
            className="justify-self-start"
            disabled={busy || !token.trim()}
            size="sm"
            type="submit"
            variant="primary"
          >
            Connect and use as default
          </Button>
        </form>
      ) : null}
      {error ? (
        <p className="px-4 py-3 text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </Group>
  )
}
