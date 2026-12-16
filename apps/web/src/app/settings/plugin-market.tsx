import { ChevronRight, ExternalLink } from 'lucide-react'
import { useState } from 'react'

import { Button } from '../../components/ui/button'
import { ConnectorIcon } from '../../components/ui/connector-icon'
import { Dialog } from '../../components/ui/dialog'
import { Input } from '../../components/ui/input'
import { Switch } from '../../components/ui/switch'
import { Textarea } from '../../components/ui/textarea'
import {
  collectionUrl,
  installName,
  type MarketOffer,
  type marketOffers,
  offerAction,
  offerKey,
  serverInstall
} from '../../lib/plugin-market'
import { usePlugins } from '../../stores/plugins'
import { errorText, fieldLabel, Group } from '../bot-settings/shared'

export function PluginMarket({
  market,
  onInstalled
}: {
  market: ReturnType<typeof marketOffers>
  onInstalled: (name: string) => void
}) {
  const [offer, setOffer] = useState<MarketOffer | null>(null)
  const plugins = usePlugins(state => state.plugins)

  const row = (item: MarketOffer) => {
    const pack = item.kind === 'collection'

    return (
      <button
        className="hex-focus flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-foreground/[0.04]"
        data-testid={`market-${offerKey(item)}`}
        key={offerKey(item)}
        onClick={() => setOffer(item)}
        type="button"
      >
        <ConnectorIcon icon={item.icon} />
        <span className="min-w-0 flex-1">
          <span className="block font-medium">{item.title}</span>
          <span className="block text-[length:var(--text-secondary)] text-muted">
            {pack ? item.author : item.description}
          </span>
        </span>
        <span className="text-[length:var(--text-secondary)] text-muted">{offerAction(item)}</span>
        <ChevronRight aria-hidden className="shrink-0 text-muted" size={15} />
      </button>
    )
  }

  return (
    <>
      {market.packs.length ? (
        <Group title="Skill collections">{market.packs.map(row)}</Group>
      ) : null}
      {market.servers.length ? <Group title="MCP servers">{market.servers.map(row)}</Group> : null}
      {offer ? (
        <InstallDialog
          initialName={installName(offer, plugins)}
          offer={offer}
          onClose={() => setOffer(null)}
          onInstalled={onInstalled}
        />
      ) : null}
    </>
  )
}

function InstallDialog({
  initialName,
  offer,
  onClose,
  onInstalled
}: {
  initialName: string
  offer: MarketOffer
  onClose: () => void
  onInstalled: (name: string) => void
}) {
  const install = usePlugins(state => state.install)
  const pack = offer.kind === 'collection'
  const [name, setName] = useState(initialName)
  const [selected, setSelected] = useState(pack ? offer.initial : [])
  const [target, setTarget] = useState(pack ? '' : (offer.url ?? offer.command ?? ''))
  const [args, setArgs] = useState('')

  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(pack ? [] : offer.keys.map(key => [key, '']))
  )

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<null | string>(null)
  const installed = pack && !offer.available.length

  const ready =
    name.trim() &&
    (pack ? selected.length : target.trim() && offer.keys.every(k => values[k]?.trim()))

  const submit = async () => {
    setBusy(true)
    setError(null)

    try {
      await install(
        pack
          ? { bots: [], collection: offer.id, name: name.trim(), selected }
          : serverInstall(offer, name, target, args, values)
      )
      onClose()
      onInstalled(name.trim())
    } catch (cause) {
      setError(errorText(cause))
      setBusy(false)
    }
  }

  return (
    <Dialog
      description={
        pack
          ? offer.description
          : offer.again
            ? 'Use a new name and credentials. The existing account keeps its bots.'
            : offer.description
      }
      onOpenChange={open => !open && !busy && onClose()}
      open
      title={offer.title}
    >
      <form
        className="grid gap-4 px-6 pt-3 pb-5 text-[length:var(--text-secondary)]"
        onSubmit={event => {
          event.preventDefault()

          if (ready && !busy) {
            void submit()
          }
        }}
      >
        {pack ? (
          <>
            <a
              className="hex-focus inline-flex w-fit items-center gap-1.5 hover:underline"
              href={collectionUrl(offer)}
              rel="noreferrer"
              target="_blank"
            >
              {offer.repo} · {offer.revision.slice(0, 7)} <ExternalLink size={13} />
            </a>
            <p className="text-muted">
              Review the instructions and scripts on GitHub before installing. Some skills need
              other tools or accounts.
            </p>
            <Group
              action={
                installed ? null : (
                  <Button
                    onClick={() =>
                      setSelected(selected.length === offer.available.length ? [] : offer.available)
                    }
                    size="sm"
                    variant="ghost"
                  >
                    {selected.length === offer.available.length ? 'Clear selection' : 'Select all'}
                  </Button>
                )
              }
              title={
                installed
                  ? 'No skills left to install'
                  : `${selected.length} of ${offer.skills.length} skills selected`
              }
            >
              <div className="max-h-[29dvh] divide-y divide-foreground/[0.07] overflow-auto">
                {offer.skills.map(skill => (
                  <div className="flex items-center justify-between gap-2 px-3 py-2" key={skill}>
                    <span className="break-all">{skill}</span>
                    {offer.available.includes(skill) ? (
                      <Switch
                        aria-label={skill}
                        checked={selected.includes(skill)}
                        onCheckedChange={on =>
                          setSelected(on ? [...selected, skill] : selected.filter(s => s !== skill))
                        }
                      />
                    ) : (
                      <span className="text-muted">
                        {offer.unavailable?.includes(skill) ? 'Name in use' : 'Installed'}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </Group>
          </>
        ) : null}
        {installed ? null : (
          <label>
            <span className={fieldLabel}>{pack ? 'Package name' : 'Server name'}</span>
            <Input onChange={e => setName(e.target.value.toLowerCase())} value={name} />
          </label>
        )}
        {pack ? null : (
          <>
            {offer.bearer ? (
              <p className="break-all text-muted">{target}</p>
            ) : (
              <label>
                <span className={fieldLabel}>{offer.command ? 'Command' : 'Server URL'}</span>
                <Input onChange={e => setTarget(e.target.value)} value={target} />
              </label>
            )}
            {offer.command ? (
              <label>
                <span className={fieldLabel}>Re-enter arguments, one per line</span>
                <Textarea onChange={e => setArgs(e.target.value)} rows={3} value={args} />
              </label>
            ) : null}
            {offer.keys.map(key => (
              <label key={key}>
                <span className={fieldLabel}>{offer.bearer ? 'Access token or API key' : key}</span>
                <Input
                  autoComplete="off"
                  onChange={e => setValues({ ...values, [key]: e.target.value })}
                  type="password"
                  value={values[key] ?? ''}
                />
              </label>
            ))}
          </>
        )}
        <p className="text-muted">
          {installed
            ? offer.unavailable?.length
              ? 'Skills marked “Name in use” belong to a bot.'
              : 'Manage access in My plugins.'
            : 'Choose which bots get access after installation.'}
        </p>
        {error ? (
          <p className="text-danger" role="alert">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button disabled={busy} onClick={onClose} variant="ghost">
            {installed ? 'Done' : 'Cancel'}
          </Button>
          {installed ? null : (
            <Button busy={busy} disabled={!ready} type="submit" variant="primary">
              {pack
                ? `Install ${selected.length} skill${selected.length === 1 ? '' : 's'}`
                : offer.again
                  ? 'Add account'
                  : 'Install'}
            </Button>
          )}
        </div>
      </form>
    </Dialog>
  )
}
