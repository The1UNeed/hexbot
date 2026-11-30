import { Check } from 'lucide-react'
import { useState } from 'react'

import { Button } from '../../components/ui/button'
import { confirm } from '../../components/ui/confirm'
import { voiceInstall, voiceRemove, voiceSetup } from '../../lib/api'
import { cn } from '../../lib/cn'
import { type VoiceModel, voiceModelText, type VoiceStatus } from '../../lib/voice'
import { useVoiceSettings } from '../../stores/voice'
import { cardClass, dividerClass, errorText } from '../bot-settings/shared'

/**
 * A choice with room for its own control beside it. The browser's own radio
 * sits under the mark, so the keyboard and screen readers work as they do
 * everywhere.
 */
export function VoiceRadio({
  checked,
  description,
  disabled = false,
  mark = true,
  name,
  onSelect,
  title,
  trailing
}: {
  checked: boolean
  description: React.ReactNode
  disabled?: boolean
  /** Leave out the mark, but keep its space, for what can't be picked yet. */
  mark?: boolean
  name: string
  onSelect: () => void
  title: string
  trailing?: React.ReactNode
}) {
  return (
    <div className="flex min-h-[60px] items-center gap-3 pr-4">
      <label
        className={cn(
          'flex min-w-0 flex-1 items-center gap-3 self-stretch py-3 pl-4',
          disabled ? 'cursor-default' : 'cursor-pointer'
        )}
      >
        <input
          aria-label={title}
          checked={checked}
          className="peer sr-only"
          disabled={disabled}
          name={name}
          onChange={onSelect}
          type="radio"
        />
        <span
          aria-hidden
          className={cn(
            'grid size-5 shrink-0 place-items-center rounded-full transition-colors duration-[var(--hex-motion-fast)] peer-focus-visible:ring-2 peer-focus-visible:ring-accent/50',
            checked ? 'bg-foreground text-background' : 'bg-foreground/[0.08]',
            disabled && 'opacity-40',
            !mark && 'invisible'
          )}
        >
          {checked ? <Check size={12} strokeWidth={3} /> : null}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[length:var(--text-body)]">{title}</span>
          <span className="mt-0.5 block text-[length:var(--text-secondary)] text-muted">
            {description}
          </span>
        </span>
      </label>
      {trailing ? <div className="shrink-0">{trailing}</div> : null}
    </div>
  )
}

/**
 * The models for the daemon's computer. A downloaded one is picked like any
 * choice. Downloading one while something else works only downloads it; with
 * nothing that works yet, it is the one Voice uses.
 */
export function VoiceModels({ status }: { status: VoiceStatus }) {
  const put = useVoiceSettings(state => state.put)
  const [busy, setBusy] = useState<null | string>(null)
  const [error, setError] = useState<null | string>(null)

  if (!status.supported) {
    return (
      <p className={cn(cardClass, 'px-4 py-3.5 text-[length:var(--text-secondary)] text-muted')}>
        The daemon's computer can't run these models. They need a Mac or 64-bit Linux on an Intel or
        AMD processor. Choose your own server or a cloud service.
      </p>
    )
  }

  const run = (model: VoiceModel, action: Promise<VoiceStatus>) => {
    setBusy(model.id)
    setError(null)
    void action
      .then(put)
      .catch(cause => setError(errorText(cause)))
      .finally(() => setBusy(null))
  }

  const remove = async (model: VoiceModel) => {
    const yes = await confirm({
      detail:
        model.id === status.provider
          ? 'Voice stops working until you download it again or use something else.'
          : 'You can download it again later.',
      title: `Delete ${model.label}?`
    })

    if (yes) {
      run(model, voiceRemove(model.id))
    }
  }

  return (
    <>
      <div
        aria-label="Model on the daemon's computer"
        className={cn(cardClass, dividerClass)}
        role="radiogroup"
      >
        {status.models.map(model => {
          const download = status.download?.model === model.id ? status.download : null
          const running = Boolean(download && !download.error)

          return (
            <div data-testid={`voice-model-${model.id}`} key={model.id}>
              <VoiceRadio
                checked={model.id === status.provider}
                description={
                  <>
                    <span className="block">{model.description}</span>
                    <span className={cn('block tabular-nums', download?.error && 'text-danger')}>
                      {voiceModelText(model, status)}
                    </span>
                  </>
                }
                disabled={!model.installed || busy !== null}
                mark={model.installed || model.id === status.provider}
                name="voice-model"
                onSelect={() => run(model, voiceSetup(model.id))}
                title={model.label}
                trailing={
                  running ? (
                    <Button
                      busy={busy === model.id}
                      onClick={() => run(model, voiceRemove(model.id))}
                      size="sm"
                      variant="ghost"
                    >
                      Cancel
                    </Button>
                  ) : model.installed ? (
                    <Button
                      busy={busy === model.id}
                      onClick={() => void remove(model)}
                      size="sm"
                      variant="ghost"
                    >
                      Delete
                    </Button>
                  ) : (
                    <Button
                      busy={busy === model.id}
                      onClick={() =>
                        run(model, status.ready ? voiceInstall(model.id) : voiceSetup(model.id))
                      }
                      size="sm"
                    >
                      {download?.error ? 'Try again' : 'Download'}
                    </Button>
                  )
                }
              />
              {running ? (
                <div
                  aria-label={`Downloading ${model.label}`}
                  aria-valuemax={100}
                  aria-valuemin={0}
                  aria-valuenow={download!.percent}
                  className="mr-4 mb-3.5 ml-12 h-[3px] overflow-hidden rounded-full bg-foreground/[0.08]"
                  role="progressbar"
                >
                  <div
                    className="h-full rounded-full bg-foreground"
                    style={{ width: `${download!.percent}%` }}
                  />
                </div>
              ) : null}
            </div>
          )
        })}
      </div>
      {error ? (
        <p className="text-[length:var(--text-secondary)] text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </>
  )
}
