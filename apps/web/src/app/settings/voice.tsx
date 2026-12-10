/**
 * Settings, Voice: where what the user says becomes text. The first card
 * says what is in use and where recordings go. The tabs below only show what
 * else there is: nothing changes until a model is picked or a Use button is
 * pressed, and a server or service takes over only once its test works.
 */

import { ChevronDown, ExternalLink } from 'lucide-react'
import { useEffect, useState } from 'react'

import { Button } from '../../components/ui/button'
import { confirm } from '../../components/ui/confirm'
import { Input } from '../../components/ui/input'
import { SkeletonLines } from '../../components/ui/skeleton'
import { voiceAdd, voiceClear, voiceSetup, voiceTest, voiceUnload } from '../../lib/api'
import { cn } from '../../lib/cn'
import { sameConnection } from '../../lib/rpc'
import {
  DAEMON_CHANGED,
  VOICE_KINDS,
  voiceAddressNote,
  type VoiceField,
  voiceInstalled,
  type VoiceKind,
  voiceKind,
  voiceMissing,
  type VoiceProvider,
  voiceRuntimeShown,
  voiceServiceNote,
  type VoiceStatus,
  voiceSummary,
  voiceUnloadText
} from '../../lib/voice'
import { useConnection } from '../../stores/connection'
import { useVoiceSettings } from '../../stores/voice'
import { cardClass, dividerClass, errorText, fieldLabel, Heading } from '../bot-settings/shared'

import { VoiceMemory, VoiceModels, VoiceRuntimes } from './voice-models'

const note = 'text-[length:var(--text-secondary)] text-muted'

function ErrorText({ children }: { children: null | string }) {
  return children ? (
    <p className="text-[length:var(--text-secondary)] text-danger" role="alert">
      {children}
    </p>
  ) : null
}

/** What is in use and where recordings go. */
function InUse({ status }: { status: VoiceStatus }) {
  const put = useVoiceSettings(state => state.put)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<null | { ok: boolean; text: string }>(null)
  const { detail, title } = voiceSummary(status)
  const loaded = Boolean(status.loaded) && status.loaded === `${status.runtime}/${status.provider}`

  // A result is about the provider it tested.
  useEffect(() => setResult(null), [status.provider, status.ready, status.runtime])

  const test = async () => {
    setBusy(true)
    setResult(null)

    try {
      await voiceTest()
      setResult({ ok: true, text: `${title} works.` })
    } catch (cause) {
      setResult({ ok: false, text: errorText(cause) })
    } finally {
      setBusy(false)
    }
  }

  const turnOff = async () => {
    const here = sameConnection()

    const yes = await confirm({
      detail: 'This removes its keys and server. Downloaded models stay.',
      title: 'Turn off Voice?'
    })

    if (!yes) {
      return
    }

    if (!here()) {
      setResult({ ok: false, text: DAEMON_CHANGED })

      return
    }

    await voiceClear().then(put, cause => setResult({ ok: false, text: errorText(cause) }))
  }

  return (
    <div
      aria-label="In use"
      className={cn(cardClass, 'flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3.5')}
      role="group"
    >
      {/* As wide as it wants to be: the buttons go under it when there is no room. */}
      <div className="min-w-0 flex-[1_1_260px]">
        <p className="text-[length:var(--text-body)] font-medium">{title}</p>
        <p aria-live="polite" className={cn(note, 'mt-0.5 text-pretty')}>
          {detail}
        </p>
        {status.local && status.ready && status.unload ? (
          <p className={cn(note, 'mt-0.5')}>
            {loaded ? 'In memory now. ' : ''}
            {voiceUnloadText(status)}.
          </p>
        ) : null}
        {result ? (
          <p
            className={cn(
              'mt-1 text-[length:var(--text-secondary)]',
              result.ok ? 'text-success' : 'text-danger'
            )}
            role={result.ok ? 'status' : 'alert'}
          >
            {result.text}
          </p>
        ) : null}
      </div>
      {status.provider ? (
        <div className="flex shrink-0 items-center gap-2">
          {status.ready ? (
            <Button busy={busy} onClick={() => void test()} size="sm">
              Test
            </Button>
          ) : null}
          {loaded ? (
            <Button
              onClick={() =>
                void voiceUnload().then(put, cause =>
                  setResult({ ok: false, text: errorText(cause) })
                )
              }
              size="sm"
              variant="ghost"
            >
              Free memory
            </Button>
          ) : null}
          <Button onClick={() => void turnOff()} size="sm" variant="ghost">
            Turn off
          </Button>
        </div>
      ) : null}
    </div>
  )
}

function FieldInput({
  field,
  help,
  onChange,
  placeholder,
  value
}: {
  field: VoiceField
  help?: React.ReactNode
  onChange: (value: string) => void
  placeholder?: string
  value: string
}) {
  return (
    <label className="block">
      <span className={fieldLabel}>
        {field.label}
        {field.optional ? ' (optional)' : ''}
      </span>
      <Input
        autoComplete="off"
        onChange={event => onChange(event.target.value)}
        placeholder={field.set && field.secret ? `Saved ${field.hint ?? ''}`.trim() : placeholder}
        spellCheck={false}
        type={field.secret ? 'password' : 'text'}
        value={value}
      />
      {help ? <span className={cn(note, 'mt-1.5 block')}>{help}</span> : null}
    </label>
  )
}

/** Tries a server or service with what is typed, and puts it in use if it works. */
function useProvider(provider: VoiceProvider, onDone: () => void) {
  const put = useVoiceSettings(state => state.put)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<null | string>(null)

  const submit = (values: Record<string, string>) => {
    setBusy(true)
    setError(null)
    void voiceSetup(provider.id, values)
      .then(next => {
        put(next)
        onDone()
      })
      .catch(cause => setError(errorText(cause)))
      .finally(() => setBusy(false))
  }

  return { busy, error, submit }
}

function ServerForm({ status }: { status: VoiceStatus }) {
  const { server } = status

  const saved = Object.fromEntries(server.fields.map(field => [field.key, field.value ?? '']))

  const [typed, setTyped] = useState<Record<string, string>>({})
  const { busy, error, submit } = useProvider(server, () => setTyped({}))
  const [address, model, key] = server.fields
  const value = (field: VoiceField) => typed[field.key] ?? saved[field.key] ?? ''
  const inUse = status.provider === server.id

  if (!address || !model || !key) {
    return null
  }

  const set = (field: VoiceField) => (next: string) =>
    setTyped(current => ({ ...current, [field.key]: next }))

  const warning = voiceAddressNote(value(address), address.value ?? '', key.set && !value(key))

  return (
    <form
      className={cn(cardClass, 'grid gap-4 p-4')}
      onSubmit={event => {
        event.preventDefault()
        submit(Object.fromEntries(server.fields.map(field => [field.key, value(field)])))
      }}
    >
      <FieldInput
        field={address}
        help={warning ?? "As the daemon's computer reaches it, up to /v1."}
        onChange={set(address)}
        placeholder="http://127.0.0.1:11434/v1"
        value={value(address)}
      />
      <FieldInput
        field={model}
        help="The speech model's name on that server."
        onChange={set(model)}
        value={value(model)}
      />
      <FieldInput field={key} onChange={set(key)} value={value(key)} />
      <ErrorText>{error}</ErrorText>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className={note}>Hexbot sends it one second of sound first.</span>
        <Button
          busy={busy}
          disabled={
            !value(address).trim() ||
            !value(model).trim() ||
            (inUse && !Object.values(typed).some(text => text.trim()))
          }
          type="submit"
          variant="primary"
        >
          {inUse ? 'Save changes' : 'Use this server'}
        </Button>
      </div>
    </form>
  )
}

/** The chosen service's key, under its name. */
function ServiceKey({ inUse, service }: { inUse: boolean; service: VoiceProvider }) {
  const [text, setText] = useState('')
  const { busy, error, submit } = useProvider(service, () => setText(''))
  const key = service.fields[0]

  if (!key) {
    return null
  }

  return (
    <form
      className="grid gap-3 px-4 pt-1 pb-4"
      id={`voice-key-${service.id}`}
      onSubmit={event => {
        event.preventDefault()
        submit({ [key.key]: text })
      }}
    >
      <FieldInput
        field={key}
        help={
          <>
            {voiceServiceNote(service.id)}{' '}
            {service.keys_url ? (
              <a
                className="inline-flex items-center gap-1 text-foreground underline-offset-2 hover:underline"
                href={service.keys_url}
                rel="noreferrer"
                target="_blank"
              >
                Get a key from {service.label}
                <ExternalLink aria-hidden size={12} />
              </a>
            ) : null}
          </>
        }
        onChange={setText}
        value={text}
      />
      <ErrorText>{error}</ErrorText>
      <Button
        busy={busy}
        className="justify-self-end"
        disabled={!text.trim() && (inUse || !key.set)}
        type="submit"
        variant="primary"
      >
        {inUse ? 'Save new key' : `Use ${service.label}`}
      </Button>
    </form>
  )
}

/**
 * Each service opens to its key. Opening one chooses nothing, so it has no
 * check, which on this page means in use; that one says so in words.
 */
function Services({ status }: { status: VoiceStatus }) {
  const [picked, setPicked] = useState<null | string>(null)
  const open = picked ?? status.provider

  return (
    <div className={cn(cardClass, dividerClass)}>
      {status.services.map(service => {
        const inUse = service.id === status.provider
        const expanded = service.id === open

        return (
          <div data-testid={`voice-service-${service.id}`} key={service.id}>
            <button
              aria-controls={expanded ? `voice-key-${service.id}` : undefined}
              aria-expanded={expanded}
              className="hex-focus flex min-h-[60px] w-full items-center gap-3 rounded-2xl px-4 py-3 text-left"
              // None open is '', which no service is called.
              onClick={() => setPicked(expanded ? '' : service.id)}
              type="button"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-[length:var(--text-body)]">{service.label}</span>
                <span className={cn(note, 'mt-0.5 block')}>{service.model}</span>
              </span>
              {inUse || service.configured ? (
                <span className={cn(note, inUse && 'font-medium text-foreground')}>
                  {inUse ? 'In use' : 'Key saved'}
                </span>
              ) : null}
              <ChevronDown
                aria-hidden
                className={cn(
                  'shrink-0 text-muted transition-transform duration-[var(--hex-motion-fast)] motion-reduce:transition-none',
                  expanded && 'rotate-180'
                )}
                size={16}
              />
            </button>
            {expanded ? <ServiceKey inUse={inUse} service={service} /> : null}
          </div>
        )
      })}
    </div>
  )
}

/** Before Voice is installed: what it is, and Install. */
function NotInstalled() {
  const put = useVoiceSettings(state => state.put)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<null | string>(null)

  return (
    <div className={cn(cardClass, 'grid gap-3 px-4 py-3.5')}>
      <div>
        <p className="text-[length:var(--text-body)] font-medium">Voice isn't installed</p>
        <p className={cn(note, 'mt-0.5 text-pretty')}>
          Install it to get the microphone beside Send. Nothing downloads until you choose a model
          or a service.
        </p>
      </div>
      <ErrorText>{error}</ErrorText>
      <Button
        busy={busy}
        className="justify-self-start"
        onClick={() => {
          setBusy(true)
          setError(null)
          void voiceAdd()
            .then(put)
            .catch(cause => setError(errorText(cause)))
            .finally(() => setBusy(false))
        }}
        variant="primary"
      >
        Install Voice
      </Button>
    </div>
  )
}

export function VoiceSettings(): React.JSX.Element {
  const status = useVoiceSettings(state => state.status)
  const error = useVoiceSettings(state => state.error)
  const open = useVoiceSettings(state => state.open)
  const target = useConnection(state => state.target)
  const connects = useConnection(state => state.connects)
  const [picked, setPicked] = useState<null | VoiceKind>(null)
  const [runtime, setRuntime] = useState<null | string>(null)

  // Another daemon has its own Voice: forget this one's at once.
  useEffect(() => {
    setPicked(null)
    setRuntime(null)

    return open()
  }, [connects, open, target])

  const kind = picked ?? (status ? voiceKind(status) : 'local')
  const shown = status ? voiceRuntimeShown(status, runtime) : (runtime ?? 'onnx')

  return (
    <>
      <Heading description="Speak your messages instead of typing them. Press the microphone beside Send, then edit the words before you send them.">
        Voice
      </Heading>
      {!status ? (
        error ? (
          <ErrorText>
            {voiceMissing(new Error(error))
              ? "Voice needs a newer daemon. Update the daemon's computer, then open this page again."
              : error}
          </ErrorText>
        ) : (
          <SkeletonLines label="Loading Voice" />
        )
      ) : !voiceInstalled(status) ? (
        <NotInstalled />
      ) : (
        <div className="grid gap-8">
          <InUse status={status} />
          <section aria-label="Where your words become text" className="grid gap-3">
            <h3 className="text-[length:var(--text-body)] font-semibold">
              Where your words become text
            </h3>
            <div
              aria-label="Kind of provider"
              className="flex w-fit max-w-full gap-0.5 rounded-full bg-foreground/[0.05] p-[3px]"
              role="tablist"
            >
              {VOICE_KINDS.map(item => (
                <button
                  aria-controls="voice-panel"
                  aria-selected={kind === item.id}
                  className={cn(
                    'hex-focus h-8 rounded-full px-3.5 text-[length:var(--text-secondary)] font-medium whitespace-nowrap transition-colors duration-[var(--hex-motion-fast)]',
                    kind === item.id
                      ? 'bg-background text-foreground shadow-card'
                      : 'text-muted hover:text-foreground'
                  )}
                  key={item.id}
                  onClick={() => setPicked(item.id)}
                  role="tab"
                  type="button"
                >
                  {item.label}
                </button>
              ))}
            </div>
            <div className="grid gap-3" id="voice-panel" role="tabpanel">
              <p className={cn(note, 'text-pretty')}>
                {VOICE_KINDS.find(item => item.id === kind)?.about}
              </p>
              {kind === 'local' ? (
                <>
                  {status.supported ? (
                    <VoiceRuntimes onPick={setRuntime} runtime={shown} status={status} />
                  ) : null}
                  <VoiceModels runtime={shown} status={status} />
                </>
              ) : null}
              {kind === 'server' ? <ServerForm status={status} /> : null}
              {kind === 'cloud' ? <Services status={status} /> : null}
            </div>
          </section>
          {kind === 'local' && status.supported ? <VoiceMemory status={status} /> : null}
          <ErrorText>{error}</ErrorText>
        </div>
      )}
    </>
  )
}
