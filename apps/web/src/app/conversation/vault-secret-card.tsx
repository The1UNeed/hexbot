import { IdCard, KeySquare, Notebook, SquareTerminal } from 'lucide-react'
import { type FormEvent, useId, useState } from 'react'

import { Button } from '../../components/ui/button'
import { Textarea } from '../../components/ui/textarea'
import { approvalRespond } from '../../lib/api'
import type { ApprovalRequest, VaultSecretForm } from '../../lib/types'
import { cardFields, typeLabel } from '../../lib/vault'
import { transcriptActions } from '../../stores/transcripts'

import { CardField, CardStatus, ConnectCard } from './connect-card'

/**
 * A bot asks for a key or a 1Password item. Only the daemon gets the
 * entered values. The transcript keeps the card title and decision.
 */
export function VaultSecretCard({
  approval,
  form
}: {
  approval: ApprovalRequest
  form: VaultSecretForm
}) {
  const ssh = form.type === 'ssh_key'
  const [open, setOpen] = useState(false)
  const [secret, setSecret] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [busy, setBusy] = useState<'cancel' | 'submit' | null>(null)
  const [error, setError] = useState<null | string>(null)
  const id = useId()
  const noun = typeLabel(form.type)
  const record = !ssh && form.type !== 'api_key'
  const [values, setValues] = useState<Record<string, string>>({})

  const ready = record
    ? form.type === 'password'
      ? values.password?.trim()
      : Object.values(values).some(v => v.trim())
    : secret.trim()

  const answer = async (choice: 'deny' | 'once') => {
    setBusy(choice === 'once' ? 'submit' : 'cancel')
    setError(null)

    try {
      await approvalRespond(
        approval.sessionId,
        approval.requestId,
        choice,
        choice === 'once'
          ? { passphrase, secret: record ? JSON.stringify(values) : secret }
          : undefined
      )
      setSecret('')
      setValues({})
      setPassphrase('')
      transcriptActions().resolveApproval(approval.sessionId, approval.requestId, choice)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not send it. Try again.')
    } finally {
      setBusy(null)
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()

    if (ready && !busy) {
      void answer('once')
    }
  }

  const where = ssh ? form.host : form.variable ? `$${form.variable}` : form.site

  const Icon = ssh
    ? SquareTerminal
    : form.type === 'secure_note'
      ? Notebook
      : form.type === 'identity'
        ? IdCard
        : KeySquare

  return (
    <ConnectCard
      action={
        open ? null : (
          <Button
            className="rounded-full"
            onClick={() => setOpen(true)}
            size="sm"
            variant="primary"
          >
            {record ? 'Add details' : 'Add key'}
          </Button>
        )
      }
      icon={
        <span className="grid size-9 shrink-0 place-items-center rounded-[10px] border border-border text-muted">
          <Icon aria-hidden className="size-4" />
        </span>
      }
      label={`Add your ${form.title} ${noun}`}
      motion="vault"
      status={
        approval.decision ? (
          <CardStatus done={approval.decision !== 'deny' && !approval.failed}>
            {approval.decision === 'deny' ? 'Not now' : approval.failed ? "Didn't work" : 'Saved'}
          </CardStatus>
        ) : null
      }
      subtitle={
        form.update ? `The saved ${noun} didn't work` : [noun, where].filter(Boolean).join(' · ')
      }
      title={form.title}
    >
      {approval.decision || !open ? null : (
        <form className="mt-2.5 grid gap-2" onSubmit={submit}>
          {record ? (
            cardFields(form.type).map(({ key, label }) => {
              const onChange = (value: string) =>
                setValues(current => ({ ...current, [key]: value }))

              return key === 'notes' ? (
                <label className="grid gap-1" key={key}>
                  <span className="text-[length:var(--text-meta)] text-muted">{label}</span>
                  <Textarea
                    autoComplete="off"
                    onChange={e => onChange(e.target.value)}
                    rows={4}
                    spellCheck={false}
                    value={values[key] ?? ''}
                  />
                </label>
              ) : (
                <CardField
                  id={id + '-' + key}
                  key={key}
                  label={label}
                  onChange={onChange}
                  secret
                  value={values[key] ?? ''}
                />
              )
            })
          ) : ssh ? (
            <label className="grid gap-1" htmlFor={`${id}-key`}>
              <span className="text-[length:var(--text-meta)] text-muted">Private key</span>
              <Textarea
                autoCapitalize="none"
                autoFocus
                className="font-mono text-[length:var(--text-meta)]"
                id={`${id}-key`}
                onChange={event => setSecret(event.target.value)}
                placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                rows={4}
                spellCheck={false}
                value={secret}
              />
            </label>
          ) : (
            <CardField
              autoFocus
              id={`${id}-key`}
              label="Key"
              onChange={setSecret}
              secret
              value={secret}
            />
          )}
          {ssh ? (
            <CardField
              id={`${id}-passphrase`}
              label="Passphrase (if the key has one)"
              onChange={setPassphrase}
              secret
              value={passphrase}
            />
          ) : null}
          <p className="text-[length:var(--text-meta)] text-muted">
            {record
              ? 'Saved for every bot. What you enter here stays out of chat.'
              : form.update
                ? 'Saved in your vault; the bots that had it keep it. The bot never sees it.'
                : 'Saved in your vault for all your bots. The bot never sees it.'}
          </p>
          {error ? (
            <p className="text-[length:var(--text-secondary)] text-danger" role="alert">
              {error}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              busy={busy === 'submit'}
              disabled={!ready || busy !== null}
              size="sm"
              type="submit"
              variant="primary"
            >
              Save
            </Button>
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
