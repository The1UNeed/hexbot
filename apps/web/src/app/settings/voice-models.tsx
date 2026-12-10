import { Check } from 'lucide-react'
import { useState } from 'react'

import { Button } from '../../components/ui/button'
import { confirm } from '../../components/ui/confirm'
import { voiceConfigure, voiceInstall, voiceRemove, voiceSetup } from '../../lib/api'
import { cn } from '../../lib/cn'
import { DAEMON_CHANGED, sameConnection } from '../../lib/rpc'
import {
  voiceBuild,
  type VoiceModel,
  voiceModelText,
  voiceRuntimes,
  type VoiceStatus,
  type VoiceUnload
} from '../../lib/voice'
import { useVoiceSettings } from '../../stores/voice'
import { cardClass, dividerClass, errorText } from '../bot-settings/shared'

const note = 'text-[length:var(--text-secondary)] text-muted'

/**
 * A choice with room for its own control beside it. The browser's own radio
 * sits in its row, under the mark, so the keyboard and screen readers work as
 * they do everywhere.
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
          // Relative, so the hidden radio scrolls with its row.
          'relative flex min-w-0 flex-1 items-center gap-3 self-stretch py-3 pl-4',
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
 * Where local models run. Only the runtimes the daemon's computer can use
 * are offered; the others say in one line what they need.
 */
export function VoiceRuntimes({
  onPick,
  runtime,
  status
}: {
  onPick: (runtime: string) => void
  runtime: string
  status: VoiceStatus
}) {
  const offered = voiceRuntimes(status)
  const missing = (status.runtimes ?? []).filter(item => !item.available)
  const current = offered.find(item => item.id === runtime)

  if (offered.length < 2 && !missing.length) {
    return null
  }

  return (
    <div className="grid gap-2">
      <div
        aria-label="Runtime"
        className="flex w-fit max-w-full flex-wrap gap-0.5 rounded-[18px] bg-foreground/[0.05] p-[3px]"
        role="tablist"
      >
        {offered.map(item => (
          <button
            aria-selected={item.id === runtime}
            className={cn(
              'hex-focus h-8 rounded-full px-3.5 text-[length:var(--text-secondary)] font-medium whitespace-nowrap transition-colors duration-[var(--hex-motion-fast)]',
              item.id === runtime
                ? 'bg-background text-foreground shadow-card'
                : 'text-muted hover:text-foreground'
            )}
            key={item.id}
            onClick={() => onPick(item.id)}
            role="tab"
            type="button"
          >
            {item.label}
            {item.id === status.recommended ? (
              <span className="ml-1.5 font-normal text-muted">Suggested</span>
            ) : null}
          </button>
        ))}
      </div>
      {current ? <p className={cn(note, 'text-pretty')}>{current.description}</p> : null}
      {missing.length ? (
        <p className={cn(note, 'text-pretty')}>
          {missing
            .map(item => `${item.label}: ${item.reason ?? 'not on this computer.'}`)
            .join(' ')}
        </p>
      ) : null}
    </div>
  )
}

/**
 * The models for the daemon's computer in one runtime. A downloaded one is
 * picked like any choice. Downloading one while something else works only
 * downloads it; with nothing that works yet, it is the one Voice uses.
 */
export function VoiceModels({ runtime, status }: { runtime: string; status: VoiceStatus }) {
  const put = useVoiceSettings(state => state.put)
  const [busy, setBusy] = useState<null | string>(null)
  const [error, setError] = useState<null | string>(null)

  if (!status.supported) {
    return (
      <p className={cn(cardClass, 'px-4 py-3.5 text-[length:var(--text-secondary)] text-muted')}>
        The daemon's computer can't run these models. They need a Mac or 64-bit Linux. Choose your
        own server or a cloud service.
      </p>
    )
  }

  // Apps before runtimes sent no runtime; a daemon before them ignores it.
  const sent = status.runtimes ? runtime : undefined

  const inUse = (model: VoiceModel) =>
    model.id === status.provider && (status.runtime ?? 'onnx') === runtime

  const models = status.models.filter(model => voiceBuild(model, runtime))

  const run = (model: VoiceModel, action: Promise<VoiceStatus>) => {
    setBusy(model.id)
    setError(null)
    void action
      .then(put)
      .catch(cause => setError(errorText(cause)))
      .finally(() => setBusy(null))
  }

  const remove = async (model: VoiceModel) => {
    const here = sameConnection()

    const yes = await confirm({
      detail: inUse(model)
        ? 'Voice stops working until you download it again or use something else.'
        : 'You can download it again later.',
      title: `Delete ${model.label}?`
    })

    if (!yes) {
      return
    }

    if (!here()) {
      setError(DAEMON_CHANGED)

      return
    }

    run(model, voiceRemove(model.id, sent))
  }

  return (
    <>
      <div
        aria-label="Model on the daemon's computer"
        className={cn(cardClass, dividerClass)}
        role="radiogroup"
      >
        {models.map(model => {
          const build = voiceBuild(model, runtime)!

          const download =
            status.download?.model === model.id && (status.download.runtime ?? 'onnx') === runtime
              ? status.download
              : null

          const running = Boolean(download && !download.error)
          const measured = running && (download!.stage ?? 'download') === 'download'

          return (
            <div data-testid={`voice-model-${model.id}`} key={model.id}>
              <VoiceRadio
                checked={inUse(model)}
                description={
                  <>
                    <span className="block">{model.description}</span>
                    <span
                      className={cn(
                        'block tabular-nums',
                        (download?.error || build.reason) && 'text-danger'
                      )}
                    >
                      {voiceModelText(model, status, runtime)}
                    </span>
                  </>
                }
                disabled={!build.installed || Boolean(build.reason) || busy !== null}
                mark={build.installed || inUse(model)}
                name="voice-model"
                onSelect={() => run(model, voiceSetup(model.id, {}, sent))}
                title={model.label}
                trailing={
                  running ? (
                    <Button
                      busy={busy === model.id}
                      onClick={() => run(model, voiceRemove(model.id, sent))}
                      size="sm"
                      variant="ghost"
                    >
                      Cancel
                    </Button>
                  ) : build.installed ? (
                    <Button
                      busy={busy === model.id}
                      onClick={() => void remove(model)}
                      size="sm"
                      variant="ghost"
                    >
                      Delete
                    </Button>
                  ) : build.reason ? null : (
                    <Button
                      busy={busy === model.id}
                      onClick={() =>
                        run(
                          model,
                          status.ready
                            ? voiceInstall(model.id, sent)
                            : voiceSetup(model.id, {}, sent)
                        )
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
                  aria-valuemax={measured ? 100 : undefined}
                  aria-valuemin={measured ? 0 : undefined}
                  aria-valuenow={measured ? download!.percent : undefined}
                  className="mr-4 mb-3.5 ml-12 h-[3px] overflow-hidden rounded-full bg-foreground/[0.08]"
                  role="progressbar"
                >
                  <div
                    className={cn('h-full rounded-full bg-foreground', !measured && 'opacity-40')}
                    style={{ width: measured ? `${download!.percent}%` : '100%' }}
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

/** How long a local model stays in memory after a recording. */
export function VoiceMemory({ status }: { status: VoiceStatus }) {
  const put = useVoiceSettings(state => state.put)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<null | string>(null)

  if (!status.unload) {
    return null
  }

  const minutes = status.idle_minutes ?? 30
  const choices = status.idle_choices ?? [5, 15, 30, 60]

  const pick = (unload: VoiceUnload, idleMinutes?: number) => {
    setBusy(true)
    setError(null)
    void voiceConfigure(unload, idleMinutes)
      .then(put)
      .catch(cause => setError(errorText(cause)))
      .finally(() => setBusy(false))
  }

  return (
    <section aria-label="Keep the model in memory" className="grid gap-3">
      <div>
        <h3 className="text-[length:var(--text-body)] font-semibold">Keep the model in memory</h3>
        <p className={cn(note, 'mt-0.5 text-pretty')}>
          A model in memory answers at once. One that is not frees its memory, and loads again for
          the next recording.
        </p>
      </div>
      <div
        aria-label="Keep the model in memory"
        className={cn(cardClass, dividerClass)}
        role="radiogroup"
      >
        <VoiceRadio
          checked={status.unload === 'after_use'}
          description="Uses no memory between recordings. Each one waits a moment for the model."
          disabled={busy}
          name="voice-unload"
          onSelect={() => pick('after_use')}
          title="Until each recording is done"
        />
        <VoiceRadio
          checked={status.unload === 'idle'}
          description="Quick while you talk, then frees the memory."
          disabled={busy}
          name="voice-unload"
          onSelect={() => pick('idle', minutes)}
          title={`Until it is unused for ${minutes} minutes`}
          trailing={
            <select
              aria-label="Minutes unused"
              className="hex-focus h-8 rounded-full bg-foreground/[0.06] px-3 text-[length:var(--text-secondary)]"
              disabled={busy}
              onChange={event => pick('idle', Number(event.target.value))}
              value={minutes}
            >
              {choices.map(choice => (
                <option key={choice} value={choice}>
                  {choice} min
                </option>
              ))}
            </select>
          }
        />
        <VoiceRadio
          checked={status.unload === 'never'}
          description="The quickest. The model keeps its memory while the daemon runs."
          disabled={busy}
          name="voice-unload"
          onSelect={() => pick('never')}
          title="Always"
        />
      </div>
      {error ? (
        <p className="text-[length:var(--text-secondary)] text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  )
}
