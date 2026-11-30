import { KeySquare, SquareTerminal } from 'lucide-react'
import { type FormEvent, useId, useState } from 'react'

import { Button } from '../../components/ui/button'
import { Textarea } from '../../components/ui/textarea'
import { approvalRespond } from '../../lib/api'
import type { ApprovalRequest, VaultSecretForm } from '../../lib/types'
import { transcriptActions } from '../../stores/transcripts'

import { CardField, CardStatus, ConnectCard } from './connect-card'

/**
 * The key card a bot shows with `hexbot_vault` when a command needs an API
 * key or an SSH key. The form folds behind Add key; what the user pastes
 * goes to the daemon with the answer, which saves it in the vault for every
 * bot. The bot never sees it, and nothing pasted is kept in the transcript.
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
  const noun = ssh ? 'SSH key' : 'API key'

  const answer = async (choice: 'deny' | 'once') => {
    setBusy(choice === 'once' ? 'submit' : 'cancel')
    setError(null)

    try {
      await approvalRespond(
        approval.sessionId,
        approval.requestId,
        choice,
        choice === 'once' ? { passphrase, secret } : undefined
      )
      setSecret('')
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

    if (secret.trim() && !busy) {
      void answer('once')
    }
  }

  const where = ssh ? form.host : form.variable ? `$${form.variable}` : form.site
  const Icon = ssh ? SquareTerminal : KeySquare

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
            Add key
          </Button>
        )
      }
      icon={
        <span className="grid size-9 shrink-0 place-items-center rounded-[10px] border border-border text-muted">
          <Icon aria-hidden className="size-4" />
        </span>
      }
      label={`Add your ${form.title} ${noun}`}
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
          {ssh ? (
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
            {form.update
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
              disabled={!secret.trim() || busy !== null}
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
