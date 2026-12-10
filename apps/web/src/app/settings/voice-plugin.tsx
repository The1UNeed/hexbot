/**
 * Voice in Settings, Plugins: the one plugin that is the user's and no
 * bot's, so it has no bots to choose. Installing it brings the microphone
 * beside Send and Settings, Voice; nothing downloads until a model or a
 * service is chosen there. Uninstalling removes its keys, choices, runtimes
 * and models.
 */

import { useNavigate } from '@tanstack/react-router'
import { useEffect, useState } from 'react'

import { Button } from '../../components/ui/button'
import { confirm } from '../../components/ui/confirm'
import { ConnectorIcon } from '../../components/ui/connector-icon'
import { voiceAdd, voiceUninstall } from '../../lib/api'
import { cn } from '../../lib/cn'
import { DAEMON_CHANGED, sameConnection } from '../../lib/rpc'
import { voiceInstalled, type VoiceStatus, voiceSummary } from '../../lib/voice'
import { useConnection } from '../../stores/connection'
import { useVoiceSettings } from '../../stores/voice'
import { cardClass, errorText } from '../bot-settings/shared'

/** What Voice is, in the Plugins search and on its card. */
export const VOICE_PLUGIN = {
  description: 'Speak your messages instead of typing them.',
  name: 'Voice'
}

/** A search in Plugins finds Voice by what it does. */
export function voiceMatches(query: string): boolean {
  const needle = query.trim().toLowerCase()

  return (
    !needle ||
    `${VOICE_PLUGIN.name} ${VOICE_PLUGIN.description} speech microphone dictation`
      .toLowerCase()
      .includes(needle)
  )
}

/** The card, at the top of Connectors. */
export function VoicePluginCard({ className, query }: { className?: string; query: string }) {
  const status = useVoiceSettings(state => state.status)
  const open = useVoiceSettings(state => state.open)
  const put = useVoiceSettings(state => state.put)
  const target = useConnection(state => state.target)
  const connects = useConnection(state => state.connects)
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<null | string>(null)

  useEffect(() => open(), [connects, open, target])

  if (!status || !voiceMatches(query)) {
    return null
  }

  const installed = voiceInstalled(status)

  const run = (action: () => Promise<VoiceStatus>) => {
    setBusy(true)
    setError(null)
    void action()
      .then(put)
      .catch(cause => setError(errorText(cause)))
      .finally(() => setBusy(false))
  }

  const uninstall = async () => {
    const here = sameConnection()

    const yes = await confirm({
      detail:
        "The microphone button goes, with Voice's keys, its choices, and every runtime and model it downloaded.",
      title: 'Uninstall Voice?'
    })

    if (!yes) {
      return
    }

    if (!here()) {
      setError(DAEMON_CHANGED)

      return
    }

    run(voiceUninstall)
  }

  return (
    <section aria-label="For you" className={className}>
      <div className="mb-3 px-1">
        <h3 className="text-[length:var(--text-body)] font-semibold">For you</h3>
        <p className="mt-0.5 text-[length:var(--text-secondary)] text-muted">
          Yours alone. No bot uses it.
        </p>
      </div>
      <div className="grid grid-cols-1 gap-3 @min-[640px]:grid-cols-2">
        <div
          className={cn(cardClass, 'relative flex min-h-[112px] flex-col gap-3 p-4')}
          data-testid="plugin-voice"
        >
          <div className="flex items-start gap-3">
            <ConnectorIcon className="size-9" icon="mic" />
            <div className="min-w-0 flex-1">
              <p className="text-[length:var(--text-body)] font-medium">{VOICE_PLUGIN.name}</p>
              <p className="mt-0.5 line-clamp-2 text-[length:var(--text-secondary)] text-muted">
                {installed
                  ? status.provider
                    ? voiceSummary(status).title
                    : 'Installed. Choose where your words become text.'
                  : VOICE_PLUGIN.description}
              </p>
            </div>
          </div>
          <div className="mt-auto flex min-h-[30px] items-center justify-end gap-2">
            {installed ? (
              <>
                <Button disabled={busy} onClick={() => void uninstall()} size="sm" variant="ghost">
                  Uninstall
                </Button>
                <Button
                  onClick={() => void navigate({ params: { tab: 'voice' }, to: '/settings/$tab' })}
                  size="sm"
                >
                  Settings
                </Button>
              </>
            ) : (
              <Button busy={busy} onClick={() => run(voiceAdd)} size="sm" variant="primary">
                Install
              </Button>
            )}
          </div>
          {error ? (
            <p className="text-[length:var(--text-secondary)] text-danger" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </div>
    </section>
  )
}
