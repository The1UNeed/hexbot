import { useState } from 'react'

import { providersServerRemove, providersServerSave, providersServerTest } from '../lib/api'
import {
  certificateApplies,
  FORGET_CERTIFICATE_NOTE,
  modelsSummary,
  refusedCertificate,
  SERVER_ADDRESS_HINT,
  SERVER_ADDRESS_PLACEHOLDER,
  SERVER_WINDOW_HINT,
  serverDraft,
  type ServerDraft,
  serverDraftProblem,
  serverSaveParams,
  serverTestParams,
  TRUST_CERTIFICATE,
  TRUST_CERTIFICATE_HINT,
  type TrustedCertificate
} from '../lib/servers'
import type { Provider } from '../lib/types'

import { Button } from './ui/button'
import { confirm } from './ui/confirm'
import { Input } from './ui/input'

const LABEL = 'mb-1.5 block text-[length:var(--text-secondary)] text-muted'
const HINT = 'mt-1.5 block text-[length:var(--text-meta)] text-muted'

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Add an OpenAI-compatible server, or change or remove a saved one. Saving
 * asks the server for its models first, so a bot never gets an address that
 * cannot answer.
 */
export function ServerForm({
  onRemoved,
  onSaved,
  server
}: {
  onRemoved?: () => Promise<void> | void
  onSaved: () => Promise<void> | void
  /** A saved server to change; none to add one. */
  server?: Provider
}) {
  const [draft, setDraft] = useState<ServerDraft>(() => serverDraft(server))
  const [busy, setBusy] = useState<'remove' | 'save' | 'test' | null>(null)
  const [result, setResult] = useState<{ error: boolean; text: string } | null>(null)

  // The certificate a test or save stopped at, and which of them to run again.
  const [refused, setRefused] = useState<
    null | (TrustedCertificate & { kind: 'save' | 'test' })
  >(null)

  const id = server?.id
  const hasKey = Boolean(server?.server?.has_key) && !draft.forgetKey
  const hasCertificate = Boolean(server?.server?.certificate) && draft.certificate !== null
  const problem = serverDraftProblem(draft)

  const edit = (patch: Partial<ServerDraft>) => {
    setDraft(current => ({ ...current, ...patch }))
    setResult(null)
    setRefused(null)
  }

  const run = async (kind: 'remove' | 'save' | 'test', action: () => Promise<void>) => {
    setBusy(kind)
    setResult(null)
    setRefused(null)

    try {
      await action()
    } catch (error) {
      setResult({ error: true, text: errorText(error) })
    } finally {
      setBusy(null)
    }
  }

  /** Keep the certificate the daemon stopped at, to offer to trust it. */
  const reach = async <T,>(kind: 'save' | 'test', request: Promise<T>) => {
    try {
      return await request
    } catch (error) {
      const certificate = refusedCertificate(error, draft.address)
      setRefused(certificate && { ...certificate, kind })
      throw error
    }
  }

  const test = (form = draft) =>
    run('test', async () => {
      const found = await reach('test', providersServerTest(serverTestParams(form, id)))
      // The daemon may have found the API under /v1.
      setDraft(current => ({ ...current, address: found.base_url }))
      setResult({ error: false, text: `Found ${modelsSummary(found.models)}` })
    })

  const save = (form = draft) =>
    run('save', async () => {
      const saved = await reach('save', providersServerSave(serverSaveParams(form, id)))

      if (server) {
        setDraft(current => ({
          ...current,
          address: saved.base_url,
          certificate: undefined,
          forgetKey: false,
          key: ''
        }))
        setResult({ error: false, text: `Saved. ${modelsSummary(saved.models)}` })
      } else {
        setDraft(serverDraft())
      }

      await onSaved()
    })

  const trust = ({ kind, ...certificate }: NonNullable<typeof refused>) => {
    const trusting = { ...draft, certificate }
    setDraft(trusting)
    void (kind === 'test' ? test(trusting) : save(trusting))
  }

  const remove = async () => {
    if (!server) {
      return
    }

    const yes = await confirm({
      detail: 'Bots on it stop answering until you choose another model for them.',
      title: `Remove ${server.label}?`
    })

    if (yes) {
      await run('remove', async () => {
        await providersServerRemove(server.id)
        await onRemoved?.()
      })
    }
  }

  return (
    <form
      className="space-y-4"
      data-testid={server ? `server-form-${server.id}` : 'server-form'}
      onSubmit={event => {
        event.preventDefault()

        if (!problem) {
          void save()
        }
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block">
          <span className={LABEL}>Name</span>
          <Input
            aria-label="Server name"
            autoFocus={!server}
            maxLength={40}
            onChange={event => edit({ name: event.target.value })}
            placeholder="Ollama"
            value={draft.name}
          />
        </label>
        <label className="block">
          <span className={LABEL}>API key</span>
          <Input
            aria-label="Server API key"
            autoComplete="off"
            className="font-mono text-[length:var(--text-secondary)]"
            onChange={event => edit({ key: event.target.value })}
            placeholder={hasKey ? 'Saved. Type to replace' : 'Optional'}
            type="password"
            value={draft.key}
          />
        </label>
      </div>
      <label className="block">
        <span className={LABEL}>Address</span>
        <Input
          aria-label="Server address"
          autoComplete="off"
          className="font-mono text-[length:var(--text-secondary)]"
          inputMode="url"
          onChange={event => edit({ address: event.target.value })}
          placeholder={SERVER_ADDRESS_PLACEHOLDER}
          spellCheck={false}
          value={draft.address}
        />
        <span className={HINT}>{SERVER_ADDRESS_HINT}</span>
      </label>
      <label className="block sm:max-w-[50%] sm:pr-2">
        <span className={LABEL}>Context window</span>
        <Input
          aria-label="Context window"
          inputMode="numeric"
          onChange={event => edit({ window: event.target.value })}
          placeholder="32768"
          value={draft.window}
        />
        <span className={HINT}>{SERVER_WINDOW_HINT}</span>
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          busy={busy === 'save'}
          disabled={Boolean(problem) || busy !== null}
          type="submit"
          variant="primary"
        >
          {server ? 'Save' : 'Add server'}
        </Button>
        <Button
          busy={busy === 'test'}
          disabled={!draft.address.trim() || busy !== null}
          onClick={() => void test()}
        >
          Test
        </Button>
        {server ? (
          <div className="ml-auto flex gap-1">
            {hasCertificate ? (
              <Button onClick={() => edit({ certificate: null })} size="sm" variant="ghost">
                Forget certificate
              </Button>
            ) : null}
            {hasKey ? (
              <Button onClick={() => edit({ forgetKey: true, key: '' })} size="sm" variant="ghost">
                Forget key
              </Button>
            ) : null}
            <Button
              aria-label={`Remove ${server.label}`}
              busy={busy === 'remove'}
              disabled={busy !== null}
              onClick={() => void remove()}
              size="sm"
              variant="ghost"
            >
              Remove server
            </Button>
          </div>
        ) : null}
      </div>
      {result ? (
        <p
          className={`text-[length:var(--text-secondary)] ${result.error ? 'text-danger' : 'text-muted'}`}
          role={result.error ? 'alert' : 'status'}
        >
          {result.text}
        </p>
      ) : draft.forgetKey || draft.certificate === null ? (
        <p className="text-[length:var(--text-secondary)] text-muted" role="status">
          {[
            draft.forgetKey ? 'The key is removed when you save.' : '',
            draft.certificate === null ? FORGET_CERTIFICATE_NOTE : ''
          ]
            .filter(Boolean)
            .join(' ')}
        </p>
      ) : null}
      {refused && certificateApplies(refused, draft.address) ? (
        <div className="space-y-3" data-testid="server-certificate">
          <div className="text-[length:var(--text-secondary)] text-muted">
            {TRUST_CERTIFICATE_HINT}
            <code className="mt-1.5 block font-mono text-[length:var(--text-meta)] break-all text-foreground select-text">
              {refused.fingerprint}
            </code>
          </div>
          <Button disabled={busy !== null} onClick={() => trust(refused)}>
            {TRUST_CERTIFICATE}
          </Button>
        </div>
      ) : null}
    </form>
  )
}
