import { ArrowUp, ChevronRight, Folder, Monitor, Search } from 'lucide-react'
import { useEffect, useState } from 'react'

import { Button } from '../../components/ui/button'
import { Dialog } from '../../components/ui/dialog'
import { Input } from '../../components/ui/input'
import { ScrollArea } from '../../components/ui/scroll-area'
import { computersList } from '../../lib/api'
import { getBridge } from '../../lib/bridge'
import { canOfferComputer, offerThisComputer } from '../../lib/computer-endpoint'
import {
  deviceCaption,
  deviceDirectory,
  deviceHint,
  devicePickerNote,
  findDevices,
  findFolders,
  folderGrant,
  folderHint,
  folderNotice,
  type FolderPage,
  folderPath,
  offeredFolders,
  watchDevicePresence
} from '../../lib/device-directory'
import { rpcCall } from '../../lib/rpc'
import type { Bot } from '../../lib/types'
import { useComputers } from '../../stores/computers'
import { useConnection } from '../../stores/connection'

export function ResourceDialog({
  bot,
  kind,
  close,
  insert
}: {
  bot: Bot
  kind: 'device' | 'folder'
  close: () => void
  insert: (hint: string) => void
}) {
  const [target] = useState(() => useConnection.getState().target)
  const [host, setPage] = useState<FolderPage>()
  const [roots, setRoots] = useState<FolderPage[]>([])
  const [remote, setRemote] = useState<FolderPage>()
  const page = remote ?? host
  const picker = getBridge()?.computer?.pickFolder
  const directory = useComputers()
  const { refresh, refreshPresence } = directory
  const connects = useConnection(s => s.connects)
  const [loaded, setLoaded] = useState(false)
  const [path, setPath] = useState<string>()
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const current = useConnection(s => s.target)
  const folder = kind === 'folder'
  useEffect(() => {
    if (!folder && current === target) {
      return watchDevicePresence(refreshPresence)
    }
  }, [current, folder, refreshPresence, target])

  useEffect(() => {
    let live = true

    if (current !== target) {
      return
    }

    const load = async () => {
      if (folder) {
        void computersList()
          .then(r => {
            if (live) {
              setRoots(offeredFolders(r.computers))
            }
          })
          .catch(() => {})

        const result = await rpcCall<FolderPage>('hexbot.computers.folder', {
          computer: 'host',
          action: 'browse',
          path
        })

        if (live) {
          setPage(result)
        }
      } else {
        await refresh()

        if (live) {
          setLoaded(true)
        }
      }
    }

    void load().catch(e => {
      if (live) {
        setError(e instanceof Error ? e.message : String(e))
      }
    })

    return () => {
      live = false
    }
  }, [connects, current, folder, path, refresh, target])

  const open = (next: string) => {
    if (next === page?.path) {
      return
    }

    setError('')
    setPage(undefined)
    setQuery('')
    setPath(next)
  }

  const pick = async () => {
    if (!picker || target?.kind !== 'remote' || current !== target) {
      return
    }

    setSaving(true)
    setError('')

    try {
      const id = await picker(target.deviceToken)

      if (!id || useConnection.getState().target !== target) {
        return
      }

      await offerThisComputer()

      if (useConnection.getState().target !== target) {
        return
      }

      const choices = offeredFolders((await computersList()).computers)
      setRoots(choices)
      const choice = choices.find(item => item.root === id)

      if (!choice) {
        throw new Error('Could not share this folder. Check the connection and try again.')
      }

      setRemote(choice)
    } catch (cause) {
      setError(String(cause))
    } finally {
      setSaving(false)
    }
  }

  const share = async () => {
    if (!page || saving || useConnection.getState().target !== target) {
      return
    }

    setSaving(true)

    try {
      await rpcCall('hexbot.computers.folder', folderGrant(page, bot.name), 0)

      if (useConnection.getState().target === target) {
        void useComputers.getState().refresh()
        insert(folderHint(page))
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setSaving(false)
    }
  }

  const searchLabel = folder ? 'Find a folder' : 'Find a device'
  const ready = loaded && directory.answered === connects && !directory.older

  const devices = ready
    ? deviceDirectory(directory.computers ?? [], directory.devices ?? [], directory.services)
    : []

  const found = findDevices(devices, query)
  const folders = page && findFolders(page, query)
  const failure = folder ? error : directory.older ? directory.error : directory.listFailed?.message

  const row =
    'hex-focus flex items-center gap-3 w-full px-3 py-2.5 text-left rounded-lg enabled:hover:bg-foreground/[0.06] disabled:text-muted'

  return (
    <Dialog
      description={folder ? page?.name : devicePickerNote}
      onOpenChange={v => {
        if (!v) {
          close()
        }
      }}
      open
      title={folder ? 'Share a folder' : 'Choose a device'}
    >
      {current !== target ? (
        <p className="px-6 pb-5">Connection changed. Reopen this chat.</p>
      ) : (
        <div className="space-y-3 px-6 pt-1 pb-5">
          {failure && (
            <p className="text-danger" role="alert">
              {failure}
            </p>
          )}
          {folder && !remote && (roots.length > 0 || (picker && canOfferComputer())) && (
            <div className="max-h-[22vh] overflow-y-auto border-b border-border pb-2">
              {picker && canOfferComputer() && (
                <button className={row} disabled={saving} onClick={() => void pick()} type="button">
                  <Folder size={17} />
                  Choose a folder on this computer…
                </button>
              )}
              {roots.map(item => (
                <button
                  className={row}
                  disabled={saving}
                  key={item.root}
                  onClick={() => {
                    setRemote(item)
                    setError('')
                  }}
                  type="button"
                >
                  <Folder size={17} />
                  <span className="flex-1 truncate">{item.path}</span>
                  <span className="text-muted">{item.name}</span>
                  <ChevronRight size={14} />
                </button>
              ))}
            </div>
          )}
          {folder && page && (
            <div className="flex items-center gap-2">
              <Button
                aria-label="Parent folder"
                disabled={(!remote && !page.parent) || saving}
                onClick={() => (remote ? setRemote(undefined) : page.parent && open(page.parent))}
                size="icon"
                variant="secondary"
              >
                <ArrowUp size={16} />
              </Button>
              <p className="break-all font-medium">{page.path}</p>
            </div>
          )}
          {!remote && (
            <>
              <label className="relative block">
                <Search
                  className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-muted"
                  size={15}
                />
                <Input
                  aria-label={searchLabel}
                  className="rounded-full pl-9"
                  onChange={e => setQuery(e.target.value)}
                  placeholder={searchLabel}
                  value={query}
                />
              </label>
              <ScrollArea className="-mx-1 max-h-[45dvh]" viewportClassName="p-1">
                {folder
                  ? page &&
                    folders?.map(name => (
                      <button
                        className={row}
                        disabled={saving}
                        key={name}
                        onClick={() => open(folderPath(page, name))}
                        type="button"
                      >
                        <Folder className="shrink-0 text-muted" size={17} />
                        <span className="flex-1 truncate">{name.slice(0, -1)}</span>
                        <ChevronRight size={14} />
                      </button>
                    ))
                  : found.map(device => (
                      <button
                        className={row}
                        disabled={!device.online}
                        key={device.id}
                        onClick={() => insert(deviceHint(device))}
                        type="button"
                      >
                        <Monitor className="shrink-0" size={16} />
                        <span className="flex min-w-0 flex-1 flex-col @min-[420px]:flex-row @min-[420px]:items-center @min-[420px]:gap-2">
                          <span className="flex-1 truncate">{device.name}</span>
                          <span className="text-[length:var(--text-secondary)] text-muted">
                            {deviceCaption(device, devices)}
                          </span>
                        </span>
                      </button>
                    ))}
                {folders?.length === 0 && (
                  <p className="px-3 py-4 text-muted" role="status">
                    {page?.entries.length ? 'No matching folders' : 'No subfolders'}
                  </p>
                )}
                {!folder && !failure && !found.length && (
                  <p className="px-3 py-4 text-muted" role="status">
                    {ready ? 'No matching devices' : 'Loading devices…'}
                  </p>
                )}
              </ScrollArea>
            </>
          )}
          {folder && page && (
            <p className="text-[length:var(--text-secondary)] wrap-anywhere text-muted">
              {page.shareable
                ? folderNotice(page, bot.name, bot.display_name)
                : 'Open a subfolder to share it.'}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button onClick={close} variant="ghost">
              Cancel
            </Button>
            {folder && (
              <Button
                className="h-auto max-w-full min-h-[36px] py-1.5 wrap-anywhere whitespace-normal"
                disabled={!page?.shareable || saving}
                onClick={() => void share()}
                variant="primary"
              >
                Share with {bot.display_name}
              </Button>
            )}
          </div>
        </div>
      )}
    </Dialog>
  )
}
