import { ChevronDown, Copy, Eye, EyeOff, Plus, Search } from 'lucide-react'
import { type FormEvent, type ReactNode, useEffect, useMemo, useState } from 'react'

import { Button } from '../../components/ui/button'
import { confirm } from '../../components/ui/confirm'
import { Input } from '../../components/ui/input'
import { Menu } from '../../components/ui/menu'
import { SkeletonLines } from '../../components/ui/skeleton'
import { Textarea } from '../../components/ui/textarea'
import { VaultIcon } from '../../components/vault-icon'
import { vaultFile, type VaultInput, vaultReveal, type VaultRevealed } from '../../lib/api'
import { cn } from '../../lib/cn'
import type { IdentityField, VaultItem, VaultItemType, VaultKeyStore } from '../../lib/types'
import {
  detailFields,
  extendedType,
  IDENTITY_FIELDS,
  itemSubtitle,
  ONEPASSWORD_FILL,
  typeLabel,
  variableFor,
  vaultTypes
} from '../../lib/vault'
import { useBots } from '../../stores/bots'
import { useConnection } from '../../stores/connection'
import { useVault } from '../../stores/vault'
import { errorText, fieldLabel, Group, Heading } from '../bot-settings/shared'

/** A bot as the page names it. */
interface VaultBot {
  display_name: string
  name: string
}

const STORE_TEXT: Record<Exclude<VaultKeyStore, null>, string> = {
  onepassword: 'Stored in the Hexbot vault in 1Password. Manage the connection in Plugins.',
  file: "The vault's key is in a file on the daemon's computer that only you can read.",
  keychain: "The vault's key is in the keychain of the daemon's computer.",
  locked:
    "Hexbot can't read the vault's key. Unlock the keychain on the daemon's computer, then open this page again.",
  secret_service: "The vault's key is in the keyring of the daemon's computer."
}

/** What a bot does with each type, under its form. */
const USE_TEXT: Partial<Record<VaultItemType, string>> = {
  api_key:
    'A bot runs a command with it as an environment variable on this computer. The key never shows in the bot’s chat or the command’s output.',
  identity:
    'A bot sees its name and which fields are filled. Hexbot types fields where the bot points on the bots’ computer without asking in Auto and Bypass (Manual asks first); it can’t check which site is showing, and typed text stays visible on that shared desktop.',
  login:
    'Hexbot types it where the bot points on the bots’ computer without showing it directly to the bot. Shared logins fill without asking in Auto and Bypass (Manual asks first); Hexbot can’t check which site or field is showing, and a signed-in session stays on the bots’ computer for any bot that works there.',
  ssh_key:
    'A bot runs a command with it in an SSH agent on this computer. The agent signs for the command and never hands out the key.'
}

/** Who may use an item, in a few words. */
export function itemBotsText(item: Pick<VaultItem, 'bots'>, bots: VaultBot[]): string {
  if (item.bots === null) {
    return 'Every bot'
  }

  const on = bots.filter(bot => item.bots?.includes(bot.name))

  if (!on.length) {
    return 'No bots'
  }

  if (on.length <= 2) {
    return on.map(bot => bot.display_name).join(' and ')
  }

  return `${on.length} bots`
}

type Filter = 'all' | VaultItemType

/** A type as "New …" names it: "New login", "New API key". */
const newName = (type: VaultItemType) =>
  type !== 'api_key' && type !== 'ssh_key' ? typeLabel(type).toLowerCase() : typeLabel(type)

export function VaultSettings(): React.JSX.Element {
  const byName = useBots(state => state.byName)
  const order = useBots(state => state.order)

  // The primary bot first, then the others as the chat list orders them.
  const bots = useMemo(
    () =>
      order
        .map(name => byName[name])
        .filter(bot => bot !== undefined)
        .sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)))
        .map(bot => ({ display_name: bot.display_name || bot.name, name: bot.name })),
    [byName, order]
  )

  const items = useVault(state => state.items)
  const icons = useVault(state => state.icons)
  const loading = useVault(state => state.loading)
  const loadError = useVault(state => state.error)
  const store = useVault(state => state.store)
  const provider = useVault(state => state.provider)
  const types = vaultTypes(store === 'onepassword')
  const refresh = useVault(state => state.refresh)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [expanded, setExpanded] = useState<null | string>(null)
  const [adding, setAdding] = useState<null | VaultItemType>(null)
  useEffect(() => {
    setAdding(null)
    setExpanded(null)
  }, [provider])
  // Load again after any reconnect or a switch to another daemon.
  const target = useConnection(state => state.target)
  const epoch = useConnection(state => state.epoch)
  const connects = useConnection(state => state.connects)
  useEffect(() => {
    void refresh()

    // Events refresh the list only while this page is open.
    return () => useVault.setState({ loaded: false })
  }, [refresh, target, epoch, connects])

  const counts = useMemo(() => {
    const out: Partial<Record<VaultItemType, number>> = {}

    for (const item of items) {
      out[item.type] = (out[item.type] ?? 0) + 1
    }

    return out
  }, [items])

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase()

    return items.filter(
      item =>
        (filter === 'all' || item.type === filter) &&
        (!needle ||
          `${item.title} ${item.site ?? ''} ${item.username} ${item.variable ?? ''} ${item.host ?? ''} ${item.name ?? ''}`
            .toLowerCase()
            .includes(needle))
    )
  }, [items, query, filter])

  // Only the types there are, once there is more than one.
  const filters = types.filter(type => counts[type.type])

  // A type whose last item went shows everything again, All included.
  useEffect(() => {
    if (filter !== 'all' && !counts[filter]) {
      setFilter('all')
    }
  }, [counts, filter])

  return (
    <>
      <Heading
        description={
          store === 'onepassword'
            ? '1Password · Hexbot. New items are available to every bot. Open an item to change access.'
            : 'Logins, keys and details your bots use for you. Hexbot types fields into a page or hands keys to a command. Fields on the shared desktop can appear in screenshots.'
        }
      >
        Vault
      </Heading>
      <div className="mb-4 flex gap-2">
        <label className="relative block flex-1">
          <Search
            className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-muted"
            size={15}
          />
          <Input
            aria-label="Search the vault"
            className="rounded-full pl-9"
            onChange={event => setQuery(event.target.value)}
            placeholder="Search the vault"
            value={query}
          />
        </label>
        <Menu
          items={types.map(type => ({
            'data-testid': `vault-add-${type.type}`,
            label: type.label,
            onSelect: () => {
              setAdding(type.type)
              setExpanded(null)
            }
          }))}
          trigger={
            <Button
              disabled={Boolean(loadError || (loading && !items.length))}
              icon={<Plus size={16} />}
              variant="primary"
            >
              Add
            </Button>
          }
        />
      </div>
      {filters.length > 1 ? (
        <div aria-label="Show" className="mb-5 flex flex-wrap gap-1.5" role="group">
          {[
            { label: 'All', type: 'all' as const },
            ...filters.map(f => ({ label: f.plural, type: f.type }))
          ].map(option => (
            <button
              aria-pressed={filter === option.type}
              className={cn(
                'h-[30px] rounded-full px-3 text-[length:var(--text-secondary)] whitespace-nowrap transition-colors',
                filter === option.type
                  ? 'bg-foreground text-background'
                  : 'bg-foreground/[0.07] text-foreground hover:bg-foreground/[0.11]'
              )}
              key={option.type}
              onClick={() => setFilter(option.type)}
              type="button"
            >
              {option.label}
            </button>
          ))}
        </div>
      ) : (
        <div className="mb-2" />
      )}
      {loadError && !items.length ? (
        <p className="mb-4 text-danger" role="alert">
          {loadError}
        </p>
      ) : null}
      {adding ? (
        <Group className="mb-6" title={`New ${newName(adding)}`}>
          <ItemForm key={adding} onDone={() => setAdding(null)} type={adding} />
        </Group>
      ) : null}
      {loading && !items.length && !loadError ? <SkeletonLines label="Loading the vault" /> : null}
      {items.length ? (
        <Group footer={store ? STORE_TEXT[store] : undefined}>
          {visible.map(item => (
            <ItemRow
              bots={bots}
              expanded={expanded === item.id}
              icons={icons}
              item={item}
              key={item.id}
              onExpand={() => setExpanded(expanded === item.id ? null : item.id)}
            />
          ))}
          {!visible.length ? (
            <p className="px-4 py-3 text-[length:var(--text-secondary)] text-muted">
              Nothing matches that.
            </p>
          ) : null}
        </Group>
      ) : !loading && !loadError && !adding ? (
        <p className="rounded-[14px] bg-foreground/[0.04] px-4 py-6 text-center text-[length:var(--text-secondary)] text-muted">
          Your vault is empty. When a bot needs to sign in somewhere or use a key, it asks you in
          its chat. You can also add one here.
        </p>
      ) : null}
    </>
  )
}

function ItemRow({
  bots,
  expanded,
  icons,
  item,
  onExpand
}: {
  bots: VaultBot[]
  expanded: boolean
  icons: Record<string, string>
  item: VaultItem
  onExpand: () => void
}) {
  const [editing, setEditing] = useState<null | VaultRevealed>(null)
  const subtitle = itemSubtitle(item)

  useEffect(() => {
    if (!expanded) {
      setEditing(null)
    }
  }, [expanded])

  return (
    <div data-testid={`vault-${item.id}`}>
      <button
        aria-expanded={expanded}
        className="flex min-h-[56px] w-full items-center gap-3 px-4 py-2.5 text-left outline-none"
        onClick={onExpand}
        type="button"
      >
        <VaultIcon icons={icons} item={item} />
        <span className="min-w-0 flex-1">
          <span className="block truncate">{item.title}</span>
          <span className="mt-0.5 block truncate text-[length:var(--text-secondary)] text-muted">
            {subtitle || typeLabel(item.type)}
          </span>
        </span>
        <span className="shrink-0 text-[length:var(--text-secondary)] text-muted">
          {itemBotsText(item, bots)}
        </span>
        <ChevronDown
          aria-hidden
          className={cn(
            'shrink-0 text-muted transition-transform duration-[var(--hex-motion-fast)]',
            expanded && 'rotate-180'
          )}
          size={15}
        />
      </button>
      {expanded ? (
        <div className="hex-fade grid gap-4 px-4 pt-1 pb-4 pl-[60px] text-[length:var(--text-secondary)]">
          {editing ? (
            <ItemForm
              item={editing.item}
              onDone={() => setEditing(null)}
              revealed={editing}
              type={editing.item.type}
            />
          ) : (
            <ItemDetails bots={bots} item={item} onEdit={setEditing} />
          )}
        </div>
      ) : null}
    </div>
  )
}

/** A row of the details list: its name, and what it holds. */
function Detail({ children, label }: { children: ReactNode; label: string }) {
  return (
    <>
      <dt className="text-muted">{label}</dt>
      <dd className="flex min-w-0 items-center gap-2">{children}</dd>
    </>
  )
}

function ItemDetails({
  bots,
  item: listed,
  onEdit
}: {
  bots: VaultBot[]
  item: VaultItem
  onEdit: (revealed: VaultRevealed) => void
}) {
  const setBots = useVault(state => state.setBots)
  const remove = useVault(state => state.remove)
  const [secret, setSecret] = useState<null | VaultRevealed>(null)
  // Custom field keys refer to positions within a single item version.
  const item = secret?.item ?? listed
  const [codeFor, setCodeFor] = useState(0)
  const [error, setError] = useState<null | string>(null)
  const [copied, setCopied] = useState<null | string>(null)
  // One change at a time: each sends the whole list, read from the last answer.
  const [sharing, setSharing] = useState(false)

  // A shown one-time code goes when it expires; Show reads a fresh one.
  useEffect(() => {
    if (!codeFor) {
      return
    }

    const timer = window.setTimeout(() => setSecret(null), codeFor * 1000)

    return () => window.clearTimeout(timer)
  }, [codeFor, secret])

  const choose = (next: null | string[]) => {
    setError(null)
    setSharing(true)
    void setBots(listed.id, next, listed.bots)
      .catch(cause => setError(errorText(cause)))
      .finally(() => setSharing(false))
  }

  const reveal = async () => {
    setError(null)

    try {
      const shown = await vaultReveal(item.id)
      setSecret(shown)
      // At least a second, so a code read on its last moment still goes.
      setCodeFor(shown.code ? Math.max(1, shown.code.valid_for) : 0)

      return shown
    } catch (cause) {
      setError(errorText(cause))

      return null
    }
  }

  const edit = async () => {
    // An identity's form starts from what it holds; the others never show a secret there.
    if (item.type === 'identity' || item.details) {
      const shown = secret ?? (await reveal())

      if (shown) {
        onEdit(shown)
      }

      return
    }

    onEdit({ item })
  }

  const copy = async (what: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(what)
      window.setTimeout(() => setCopied(current => (current === what ? null : current)), 1500)
    } catch {
      setError("Couldn't copy. Select it and copy it yourself.")
    }
  }

  const deleteItem = async () => {
    if (
      !(await confirm({
        detail: 'Your bots can no longer use it. This cannot be undone.',
        title: `Delete ${item.title} from your vault?`
      }))
    ) {
      return
    }

    setError(null)
    void remove(item.id).catch(cause => setError(errorText(cause)))
  }

  const copyButton = (what: string, value: string, label: string) => (
    <CopyButton copied={copied === what} label={label} onCopy={() => void copy(what, value)} />
  )

  /** A secret shown as dots until Show, then with Copy. */
  const hidden = (what: string, label: string, value: string | undefined, mono = true) => (
    <Detail label={label}>
      <span className={cn('truncate', mono && 'font-mono')}>
        {secret ? value || 'None' : '••••••••'}
      </span>
      <ShowButton
        label={label.toLowerCase()}
        onToggle={() => (secret ? setSecret(null) : void reveal())}
        shown={Boolean(secret)}
      />
      {secret && value ? copyButton(what, value, `Copy ${label.toLowerCase()}`) : null}
    </Detail>
  )

  return (
    <>
      <dl className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-3 gap-y-2">
        {item.type === 'login' ? (
          <>
            {item.url ? (
              <Detail label="Site">
                <span className="truncate">{item.url}</span>
              </Detail>
            ) : null}
            <Detail label="Username">
              <span className="truncate">{item.username || 'None'}</span>
              {item.username ? copyButton('username', item.username, 'Copy username') : null}
            </Detail>
            {hidden('password', 'Password', secret?.password)}
            {item.has_code ? (
              <Detail label="One-time code">
                <span className="font-mono">{secret?.code?.code ?? '••• •••'}</span>
              </Detail>
            ) : null}
          </>
        ) : null}
        {item.type === 'password' && item.url ? (
          <Detail label="Site">
            <span className="truncate">{item.url}</span>
          </Detail>
        ) : null}
        {item.type === 'api_key' ? (
          <>
            {item.url ? (
              <Detail label="Service">
                <span className="truncate">{item.url}</span>
              </Detail>
            ) : null}
            <Detail label="Variable">
              <span className="truncate font-mono">${item.variable}</span>
              {item.variable ? copyButton('variable', item.variable, 'Copy variable') : null}
            </Detail>
            {hidden('key', 'Key', secret?.key)}
          </>
        ) : null}
        {item.type === 'ssh_key' ? (
          <>
            {item.host ? (
              <Detail label="Host">
                <span className="truncate">{item.host}</span>
              </Detail>
            ) : null}
            <Detail label="Public key">
              <span className="truncate font-mono">{item.public_key || 'None'}</span>
              {item.public_key ? copyButton('public', item.public_key, 'Copy public key') : null}
            </Detail>
            {item.fingerprint ? (
              <Detail label="Fingerprint">
                <span className="truncate font-mono">{item.fingerprint}</span>
              </Detail>
            ) : null}
            <Detail label="Private key">
              {secret ? (
                <span className="text-muted">{secret.private_key ? 'Shown below' : 'None'}</span>
              ) : (
                <span className="font-mono">••••••••</span>
              )}
              <ShowButton
                label="private key"
                onToggle={() => (secret ? setSecret(null) : void reveal())}
                shown={Boolean(secret)}
              />
              {secret?.private_key
                ? copyButton('private', secret.private_key, 'Copy private key')
                : null}
            </Detail>
            {item.has_passphrase ? hidden('passphrase', 'Passphrase', secret?.passphrase) : null}
          </>
        ) : null}
        {item.type === 'identity' ? (
          (item.fields ?? []).length ? (
            IDENTITY_FIELDS.filter(field => item.fields?.includes(field.key)).map(
              (field, index) => (
                <Detail key={field.key} label={field.label}>
                  <span className="truncate">
                    {secret ? (secret.fields?.[field.key] ?? '') : '••••••••'}
                  </span>
                  {index === 0 ? (
                    <ShowButton
                      label="details"
                      onToggle={() => (secret ? setSecret(null) : void reveal())}
                      shown={Boolean(secret)}
                    />
                  ) : null}
                  {secret?.fields?.[field.key]
                    ? copyButton(
                        field.key,
                        secret.fields[field.key] ?? '',
                        `Copy ${field.label.toLowerCase()}`
                      )
                    : null}
                </Detail>
              )
            )
          ) : (
            <Detail label="Details">
              <span className="text-muted">None yet</span>
            </Detail>
          )
        ) : null}
        {item.details?.map(detail => (
          <div className="contents" key={detail.key}>
            {hidden(detail.key, detail.label, secret?.values?.[detail.key], false)}
          </div>
        ))}
        {item.has_notes ? (
          <Detail label={item.type === 'secure_note' ? 'Note' : 'Notes'}>
            <span className="min-w-0 whitespace-pre-wrap wrap-anywhere">
              {secret ? secret.notes : '••••••••'}
            </span>
            <ShowButton
              label="notes"
              onToggle={() => (secret ? setSecret(null) : void reveal())}
              shown={Boolean(secret)}
            />
            {secret?.notes ? copyButton('notes', secret.notes, 'Copy notes') : null}
          </Detail>
        ) : null}
        {listed.files?.map(file => (
          <Detail key={file.id} label="File">
            <Button
              onClick={() =>
                void vaultFile(listed.id, file.id)
                  .then(result => {
                    const link = document.createElement('a')
                    link.href = 'data:application/octet-stream;base64,' + result.base64
                    link.download = result.name
                    link.click()
                  })
                  .catch(cause => setError(errorText(cause)))
              }
              size="sm"
            >
              {file.name}
            </Button>
          </Detail>
        ))}
        {item.notes ? (
          <Detail label="Notes">
            <span className="whitespace-pre-wrap">{item.notes}</span>
          </Detail>
        ) : null}
      </dl>
      {item.type === 'ssh_key' && secret?.private_key ? (
        <pre className="max-h-48 overflow-auto rounded-[10px] bg-foreground/[0.05] p-3 font-mono text-[length:var(--text-meta)] whitespace-pre">
          {secret.private_key}
        </pre>
      ) : null}
      {bots.length ? (
        <BotPicker
          bots={bots}
          chosen={listed.bots}
          disabled={sharing}
          name={item.title}
          onChange={choose}
        />
      ) : null}
      <p className="text-[length:var(--text-meta)] text-muted">
        {USE_TEXT[item.type] ?? ONEPASSWORD_FILL}
      </p>
      {error ? (
        <p className="text-danger" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button disabled={item.type === 'unsupported'} onClick={() => void edit()} size="sm">
          Edit
        </Button>
        <Button onClick={() => void deleteItem()} size="sm" variant="ghost">
          Delete
        </Button>
      </div>
    </>
  )
}

function ShowButton({
  label,
  onToggle,
  shown
}: {
  label: string
  onToggle: () => void
  shown: boolean
}) {
  return (
    <button
      aria-label={`${shown ? 'Hide' : 'Show'} ${label}`}
      className="hex-focus grid size-6 shrink-0 place-items-center rounded-[6px] text-muted hover:text-foreground"
      onClick={onToggle}
      type="button"
    >
      {shown ? <EyeOff aria-hidden size={14} /> : <Eye aria-hidden size={14} />}
    </button>
  )
}

function CopyButton({
  copied,
  label,
  onCopy
}: {
  copied: boolean
  label: string
  onCopy: () => void
}) {
  return (
    <button
      aria-label={label}
      className="hex-focus inline-flex h-6 shrink-0 items-center gap-1 rounded-[6px] px-1 text-muted hover:text-foreground"
      onClick={onCopy}
      type="button"
    >
      <Copy aria-hidden size={13} />
      {copied ? <span className="text-[length:var(--text-meta)]">Copied</span> : null}
    </button>
  )
}

/**
 * One pill per bot; a filled pill may use the item. `null` is every bot,
 * including ones added later; taking one away from it names the rest.
 */
function BotPicker({
  bots,
  chosen,
  disabled,
  name,
  onChange
}: {
  bots: VaultBot[]
  chosen: null | string[]
  disabled: boolean
  name: string
  onChange: (bots: null | string[]) => void
}) {
  const every = chosen === null
  const on = (bot: string) => every || Boolean(chosen?.includes(bot))

  return (
    <div>
      <div className="mb-1.5 flex items-center gap-3">
        <span className="text-muted">Bots</span>
        <button
          className="text-[length:var(--text-meta)] text-muted underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50"
          disabled={disabled}
          onClick={() => onChange(every ? [] : null)}
          type="button"
        >
          {every ? 'Take from every bot' : 'Give to every bot'}
        </button>
      </div>
      <div aria-label={`Bots that use ${name}`} className="flex flex-wrap gap-1.5" role="group">
        {bots.map(bot => (
          <button
            aria-pressed={on(bot.name)}
            className={cn(
              'h-[30px] rounded-full px-3 whitespace-nowrap transition-colors disabled:opacity-50',
              on(bot.name)
                ? 'bg-accent text-accent-fg'
                : 'bg-foreground/[0.07] text-foreground hover:bg-foreground/[0.11]'
            )}
            disabled={disabled}
            key={bot.name}
            onClick={() =>
              onChange(
                on(bot.name)
                  ? bots.map(b => b.name).filter(b => b !== bot.name && on(b))
                  : [...(chosen ?? []), bot.name]
              )
            }
            type="button"
          >
            {bot.display_name}
          </button>
        ))}
      </div>
      {every ? (
        <p className="mt-1.5 text-[length:var(--text-meta)] text-muted">
          Every bot, and bots you add later.
        </p>
      ) : null}
    </div>
  )
}

/** A labelled text field. */
function Field({
  children,
  hint,
  label
}: {
  children: ReactNode
  hint?: ReactNode
  label: string
}) {
  return (
    <div>
      <label>
        <span className={fieldLabel}>{label}</span>
        {children}
      </label>
      {hint ? <div className="mt-1.5 text-[length:var(--text-meta)] text-muted">{hint}</div> : null}
    </div>
  )
}

/**
 * Adds an item of a type, or changes one; a secret left empty stays as it
 * was. An identity's form starts from the fields `revealed` holds.
 */
function ItemForm({
  item,
  onDone,
  revealed,
  type
}: {
  item?: VaultItem
  onDone: () => void
  revealed?: VaultRevealed
  type: VaultItemType
}) {
  const save = useVault(state => state.save)
  const generate = useVault(state => state.generate)
  // The item as the form opened: a refresh while it is open changes `item`,
  // and an edit sends only what changed from this.
  const [opened] = useState(item)
  const active = useVault(state => state.provider)
  const [provider] = useState(active)
  const [values, setValues] = useState<Record<string, string>>(revealed?.values ?? {})
  const [file, setFile] = useState<File>()
  const details = detailFields(type, item)
  const [title, setTitle] = useState(item?.title ?? '')
  const [url, setUrl] = useState(item?.url ?? '')
  const [username, setUsername] = useState(item?.username ?? '')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [dropCode, setDropCode] = useState(false)
  const [variable, setVariable] = useState(item?.variable ?? '')
  const [key, setKey] = useState('')
  const [host, setHost] = useState(item?.host ?? '')
  const [privateKey, setPrivateKey] = useState('')
  const [passphrase, setPassphrase] = useState('')
  // A new SSH key is made here unless the user pastes their own.
  const [paste, setPaste] = useState(false)

  const [fields, setFields] = useState<Partial<Record<IdentityField, string>>>(
    revealed?.fields ?? {}
  )

  const [notes, setNotes] = useState(revealed?.notes ?? item?.notes ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<null | string>(null)

  const ready = item
    ? true
    : type === 'login'
      ? Boolean(password && (url.trim() || title.trim()))
      : type === 'api_key'
        ? Boolean(key.trim() && (title.trim() || url.trim()))
        : type === 'ssh_key'
          ? paste
            ? Boolean(privateKey.trim())
            : Boolean(title.trim())
          : Boolean(title.trim())

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)

    try {
      if (type === 'ssh_key' && !item && !paste) {
        await generate({ provider, host: host.trim(), notes, title: title.trim() })
        onDone()

        return
      }

      const input: VaultInput = item
        ? { id: item.id, version: revealed?.item.version }
        : { type, provider }

      if (file) {
        if (!file.size || file.size > 10 * 1024 * 1024) {
          throw new Error('Choose a nonempty file up to 10 MB.')
        }

        const reader = new FileReader()

        const base64 = await new Promise<string>((resolve, reject) => {
          reader.onload = () => resolve(String(reader.result).split(',')[1]!)
          reader.onerror = () => reject(new Error('Could not read the file.'))
          reader.readAsDataURL(file)
        })

        input.document = { name: file.name, base64 }
      }

      if (details.length) {
        input.values = Object.fromEntries(
          details
            .filter(
              d =>
                d.editable &&
                values[d.key] !== undefined &&
                values[d.key] !== revealed?.values?.[d.key]
            )
            .map(d => [d.key, values[d.key]!])
        )
      }

      // An edit sends only what changed here, so a change made elsewhere
      // since this opened stays; a new item sends everything.
      const put = (
        key: 'host' | 'notes' | 'title' | 'url' | 'username' | 'variable',
        value: string,
        was: string | undefined
      ) => {
        if (!item || value !== (was ?? '')) {
          input[key] = value
        }
      }

      put('title', title, opened?.title)
      put('notes', notes, revealed?.notes ?? opened?.notes)

      if (type === 'login') {
        put('url', url.trim(), opened?.url?.trim())
        put('username', username, opened?.username)

        if (password) {
          input.password = password
        }

        if (code.trim()) {
          input.code = code
        } else if (dropCode) {
          input.code = ''
        }
      } else if (type === 'password') {
        put('url', url.trim(), opened?.url?.trim())
      } else if (type === 'api_key') {
        put('url', url.trim(), opened?.url?.trim())

        // Left empty, the daemon names it from the title, as the placeholder shows.
        if (variable.trim()) {
          put('variable', variable.trim(), opened?.variable?.trim())
        }

        if (key.trim()) {
          input.key = key.trim()
        }
      } else if (type === 'ssh_key') {
        put('host', host.trim(), opened?.host?.trim())

        if (privateKey.trim()) {
          input.private_key = privateKey
        }

        if (passphrase) {
          input.passphrase = passphrase
        }
      } else if (type === 'identity') {
        // Only what changed here, so an edit made elsewhere since stays;
        // an emptied field is sent empty, which clears it.
        input.fields = Object.fromEntries(
          IDENTITY_FIELDS.map(field => [field.key, (fields[field.key] ?? '').trim()]).filter(
            ([key, value]) => value !== (revealed?.fields?.[key as IdentityField] ?? '').trim()
          )
        )
      }

      await save(input)
      onDone()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  const keep = item ? 'Leave empty to keep it' : undefined

  return (
    <form className="grid gap-3 p-4" onSubmit={event => void submit(event)}>
      {type === 'login' ? (
        <>
          <Field label="Site">
            <Input
              autoCapitalize="none"
              inputMode="url"
              onChange={event => setUrl(event.target.value)}
              placeholder="https://app.schoology.com"
              spellCheck={false}
              value={url}
            />
          </Field>
          <Field label="Name">
            <Input
              onChange={event => setTitle(event.target.value)}
              placeholder="Schoology"
              value={title}
            />
          </Field>
          <Field label="Username or email">
            <Input
              autoCapitalize="none"
              autoComplete="off"
              onChange={event => setUsername(event.target.value)}
              spellCheck={false}
              value={username}
            />
          </Field>
          <Field label="Password">
            <Input
              autoComplete="new-password"
              onChange={event => setPassword(event.target.value)}
              placeholder={keep}
              type="password"
              value={password}
            />
          </Field>
          <Field
            hint={
              item?.has_code ? (
                <button
                  className="text-muted underline-offset-2 hover:text-foreground hover:underline"
                  onClick={() => {
                    setDropCode(value => !value)
                    setCode('')
                  }}
                  type="button"
                >
                  {dropCode ? 'Keep the one-time code' : 'Remove the one-time code'}
                </button>
              ) : undefined
            }
            label="One-time code key (optional)"
          >
            <Input
              autoCapitalize="none"
              autoComplete="off"
              disabled={dropCode}
              onChange={event => setCode(event.target.value)}
              placeholder={item?.has_code ? keep : 'The setup key or otpauth:// link'}
              spellCheck={false}
              value={code}
            />
          </Field>
        </>
      ) : null}
      {type === 'api_key' ? (
        <>
          <Field label="Name">
            <Input
              onChange={event => setTitle(event.target.value)}
              placeholder="OpenAI"
              value={title}
            />
          </Field>
          <Field label="Service (optional)">
            <Input
              autoCapitalize="none"
              inputMode="url"
              onChange={event => setUrl(event.target.value)}
              placeholder="https://platform.openai.com"
              spellCheck={false}
              value={url}
            />
          </Field>
          <Field hint="A command reads the key from this environment variable." label="Variable">
            <Input
              autoCapitalize="characters"
              autoComplete="off"
              className="font-mono"
              onChange={event => setVariable(event.target.value)}
              // Left empty, a saved key keeps its variable; a new one gets this.
              placeholder={item?.variable || variableFor(title, url)}
              spellCheck={false}
              value={variable}
            />
          </Field>
          <Field label="Key">
            <Input
              autoComplete="off"
              className="font-mono"
              onChange={event => setKey(event.target.value)}
              placeholder={keep}
              spellCheck={false}
              type="password"
              value={key}
            />
          </Field>
        </>
      ) : null}
      {type === 'ssh_key' ? (
        <>
          <Field label="Name">
            <Input
              onChange={event => setTitle(event.target.value)}
              placeholder="GitHub deploy key"
              value={title}
            />
          </Field>
          <Field
            hint="Where it signs in. Bots see this to choose the right key."
            label="Host (optional)"
          >
            <Input
              autoCapitalize="none"
              autoComplete="off"
              onChange={event => setHost(event.target.value)}
              placeholder="git@github.com"
              spellCheck={false}
              value={host}
            />
          </Field>
          {item || paste ? (
            <>
              <Field label="Private key">
                <Textarea
                  autoCapitalize="none"
                  className="font-mono text-[length:var(--text-meta)]"
                  onChange={event => setPrivateKey(event.target.value)}
                  placeholder={item ? keep : '-----BEGIN OPENSSH PRIVATE KEY-----'}
                  rows={4}
                  spellCheck={false}
                  value={privateKey}
                />
              </Field>
              <Field label="Passphrase (if the key has one)">
                <Input
                  autoComplete="off"
                  onChange={event => setPassphrase(event.target.value)}
                  placeholder={item?.has_passphrase ? keep : undefined}
                  type="password"
                  value={passphrase}
                />
              </Field>
            </>
          ) : (
            <p className="text-[length:var(--text-secondary)] text-muted">
              Hexbot makes a new Ed25519 key. Add its public key where it signs in.{' '}
              <button
                className="text-foreground underline-offset-2 hover:underline"
                onClick={() => setPaste(true)}
                type="button"
              >
                Paste a key you have instead
              </button>
            </p>
          )}
        </>
      ) : null}
      {type === 'identity' ? (
        <>
          <Field
            hint="Bots see this name and which fields are filled, never what they hold."
            label="Name"
          >
            <Input
              onChange={event => setTitle(event.target.value)}
              placeholder="Personal"
              value={title}
            />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            {IDENTITY_FIELDS.map(field => (
              <Field key={field.key} label={field.label}>
                <Input
                  autoComplete={field.autoComplete}
                  onChange={event =>
                    setFields(current => ({ ...current, [field.key]: event.target.value }))
                  }
                  value={fields[field.key] ?? ''}
                />
              </Field>
            ))}
          </div>
        </>
      ) : null}
      {extendedType(type) ? (
        <Field label="Name">
          <Input
            autoComplete="off"
            onChange={event => setTitle(event.target.value)}
            value={title}
          />
        </Field>
      ) : null}
      {type === 'password' ? (
        <Field label="Site (optional)">
          <Input autoComplete="off" onChange={event => setUrl(event.target.value)} value={url} />
        </Field>
      ) : null}
      {type === 'document' && !item ? (
        <Field hint="Up to 10 MB" label="Document">
          <input onChange={event => setFile(event.target.files?.[0])} type="file" />
        </Field>
      ) : null}
      {details
        .filter(d => d.editable)
        .map(d => (
          <Field key={d.key} label={d.label}>
            <Input
              autoComplete="off"
              onChange={event => setValues({ ...values, [d.key]: event.target.value })}
              spellCheck={false}
              type={['Concealed', 'CreditCardNumber'].includes(d.kind) ? 'password' : 'text'}
              value={values[d.key] ?? ''}
            />
          </Field>
        ))}
      {provider?.startsWith('op:') && type === 'ssh_key' && (paste || item) ? (
        <p className="text-muted">
          Hexbot uses the passphrase to unlock an imported key. 1Password stores the unlocked key in
          its encrypted vault.
        </p>
      ) : null}
      <Field label={type === 'secure_note' ? 'Note' : 'Notes'}>
        <Textarea
          onChange={event => setNotes(event.target.value)}
          rows={type === 'secure_note' ? 6 : 2}
          spellCheck={false}
          value={notes}
        />
      </Field>
      {error ? (
        <p className="text-[length:var(--text-secondary)] text-danger" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button busy={busy} disabled={!ready || busy} size="sm" type="submit" variant="primary">
          {type === 'ssh_key' && !item && !paste ? 'Make key' : 'Save'}
        </Button>
        <Button disabled={busy} onClick={onDone} size="sm" type="button">
          Cancel
        </Button>
      </div>
    </form>
  )
}
