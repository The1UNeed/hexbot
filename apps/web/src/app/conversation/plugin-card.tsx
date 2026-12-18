import { Check } from 'lucide-react'
import { type FormEvent, useCallback, useId, useState } from 'react'

import {
  connectorFieldMissing,
  connectorSignInMissing,
  SubscriptionSignIn
} from '../../components/connector-fields'
import { Button } from '../../components/ui/button'
import { ConnectorIcon } from '../../components/ui/connector-icon'
import { approvalRespond } from '../../lib/api'
import { cn } from '../../lib/cn'
import { DONE, pluginSelection, toggleBot, VERBS } from '../../lib/plugin-card'
import { pluginFormIcon } from '../../lib/plugin-icons'
import type { ApprovalRequest, PluginForm } from '../../lib/types'
import { transcriptActions } from '../../stores/transcripts'

import { CardField, CardStatus, ConnectCard } from './connect-card'

/**
 * The card a bot shows with `hexbot_plugins` to install a plugin, turn one
 * on, or set one up. Setup folds behind Connect, like a sign-in; the keys
 * typed go to the daemon with the answer, which saves them as Settings,
 * Plugins does. The bot never sees them, and the transcript keeps none.
 */
export function PluginCard({ approval, form }: { approval: ApprovalRequest; form: PluginForm }) {
  const [open, setOpen] = useState(form.action !== 'setup')
  const [excluded, setExcluded] = useState<string[]>([])
  const selection = pluginSelection(form, excluded)
  const [values, setValues] = useState<Record<string, string>>({})
  const [provider, setProvider] = useState(form.provider ?? form.providers?.[0]?.id ?? null)
  const [busy, setBusy] = useState<'cancel' | 'submit' | null>(null)
  const [error, setError] = useState<null | string>(null)
  const [signedIn, setSignedIn] = useState(false)
  const [renewing, setRenewing] = useState(false)
  const onSignedIn = useCallback(() => setSignedIn(true), [])
  const id = useId()
  const setup = form.action === 'setup'
  const fields = form.fields.filter(field => !field.provider || field.provider === provider)
  const chosen = form.providers?.find(option => option.id === provider)

  // A subscription waits for its sign-in, whatever the card is for.
  const needsSignIn = connectorSignInMissing(chosen, signedIn, renewing)

  const missing =
    selection.empty ||
    (setup && fields.some(field => connectorFieldMissing(field, values))) ||
    needsSignIn

  const about = chosen?.description

  const answer = async (choice: 'deny' | 'once') => {
    setBusy(choice === 'once' ? 'submit' : 'cancel')
    setError(null)

    try {
      const typed = Object.fromEntries(
        fields.flatMap(field => {
          const value = values[field.key]?.trim()

          return value ? [[field.key, value]] : []
        })
      )

      await approvalRespond(
        approval.sessionId,
        approval.requestId,
        choice,
        choice === 'once' ? { ...selection.answer, provider, values: typed } : undefined
      )
      setValues({})
      transcriptActions().resolveApproval(approval.sessionId, approval.requestId, choice)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not send it. Try again.')
    } finally {
      setBusy(null)
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()

    if (!missing && !busy) {
      void answer('once')
    }
  }

  const status = approval.decision ? (
    <CardStatus done={approval.decision !== 'deny' && !approval.failed}>
      {approval.decision === 'deny'
        ? 'Not now'
        : approval.failed
          ? "Didn't work"
          : DONE[form.action]}
    </CardStatus>
  ) : null

  const action = open ? null : (
    <Button className="rounded-full" onClick={() => setOpen(true)} size="sm" variant="primary">
      {VERBS[form.action]}
    </Button>
  )

  // What an install runs stays on the card: the user approves exactly that.
  const run = form.action === 'install' ? (form.run ?? (form.detail ? [form.detail] : [])) : []

  return (
    <ConnectCard
      action={action}
      icon={<ConnectorIcon className="size-9 rounded-[10px]" icon={pluginFormIcon(form)} />}
      label={`${VERBS[form.action]} ${form.name}`}
      status={status}
      subtitle={form.description || null}
      title={form.name}
    >
      {approval.decision || !open ? null : (
        <form className="mt-2.5 grid gap-2" onSubmit={submit}>
          {form.bots ? (
            <div aria-label="Bots" className="flex flex-wrap gap-1.5" role="group">
              {form.bots.map(({ name, label }) => {
                const checked = !excluded.includes(name)

                return (
                  <button
                    aria-checked={checked}
                    className={cn(
                      'hex-focus flex min-h-8 max-w-full items-center gap-1.5 rounded-full border py-1 pr-3 pl-2 text-[length:var(--text-secondary)] hover:bg-foreground/[0.1]',
                      checked ? 'border-transparent bg-foreground/[0.06]' : 'border-border'
                    )}
                    disabled={busy !== null}
                    key={name}
                    onClick={() => setExcluded(current => toggleBot(current, name))}
                    role="checkbox"
                    type="button"
                  >
                    <span
                      aria-hidden
                      className={cn(
                        'grid size-4 shrink-0 place-items-center rounded-full',
                        checked ? 'bg-foreground text-background' : 'border border-muted'
                      )}
                    >
                      {checked ? <Check className="size-3" strokeWidth={3} /> : null}
                    </span>
                    <span className="text-left [overflow-wrap:anywhere]">{label}</span>
                  </button>
                )
              })}
            </div>
          ) : form.other ? (
            <p className="text-[length:var(--text-secondary)] text-muted">For {form.bot}</p>
          ) : null}
          {run.length ? (
            <code className="block rounded-[8px] bg-foreground/[0.05] px-2 py-1 font-mono text-[length:var(--text-meta)] whitespace-pre-wrap [overflow-wrap:anywhere]">
              {run.join('\n')}
            </code>
          ) : null}
          {form.providers && form.providers.length > 1 ? (
            <div aria-label="Provider" className="flex flex-wrap gap-1.5" role="radiogroup">
              {form.providers.map(option => (
                <button
                  aria-checked={option.id === provider}
                  className={cn(
                    'hex-focus h-[28px] rounded-full px-3 text-[length:var(--text-secondary)]',
                    option.id === provider
                      ? 'bg-foreground text-background'
                      : 'bg-foreground/[0.07] text-foreground hover:bg-foreground/[0.11]'
                  )}
                  key={option.id}
                  onClick={() => setProvider(option.id)}
                  role="radio"
                  type="button"
                >
                  {option.label}
                </button>
              ))}
            </div>
          ) : null}
          {about ? <p className="text-[length:var(--text-secondary)] text-muted">{about}</p> : null}
          {chosen?.sign_in ? (
            <SubscriptionSignIn
              configured={Boolean(chosen.configured) || signedIn}
              grant={chosen.sign_in}
              key={chosen.id}
              label={chosen.label}
              onRenewingChange={setRenewing}
              onSignedIn={onSignedIn}
              renewing={renewing}
              size="sm"
            />
          ) : null}
          {fields.map((field, index) => (
            <CardField
              autoFocus={setup && index === 0}
              id={`${id}-${field.key}`}
              key={field.key}
              label={field.label}
              link={field.url}
              onChange={value => setValues(current => ({ ...current, [field.key]: value }))}
              placeholder={field.set ? `Saved${field.hint ? ` ${field.hint}` : ''}` : undefined}
              secret={field.secret !== false}
              value={values[field.key] ?? ''}
            />
          ))}
          {error ? (
            <p className="text-[length:var(--text-secondary)] text-danger" role="alert">
              {error}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {/* One primary button: the sign-in first, then this. */}
            {needsSignIn ? null : (
              <Button
                busy={busy === 'submit'}
                disabled={missing || busy !== null}
                size="sm"
                type="submit"
                variant="primary"
              >
                {selection.submit}
              </Button>
            )}
            <Button
              busy={busy === 'cancel'}
              disabled={busy !== null}
              onClick={() => void answer('deny')}
              size="sm"
              type="button"
            >
              Not now
            </Button>
          </div>
        </form>
      )}
    </ConnectCard>
  )
}
