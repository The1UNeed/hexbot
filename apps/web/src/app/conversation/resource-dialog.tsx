import { ArrowUp, ChevronRight, Folder, Monitor } from 'lucide-react'
import { useEffect, useState } from 'react'

import { Button } from '../../components/ui/button'
import { Dialog } from '../../components/ui/dialog'
import { Input } from '../../components/ui/input'
import { computersList } from '../../lib/api'
import { getBridge } from '../../lib/bridge'
import { canOfferComputer, offerThisComputer } from '../../lib/computer-endpoint'
import {
  deviceCaption,
  deviceDirectory,
  type DeviceEntry,
  deviceHint,
  findDevices,
  folderGrant,
  folderHint,
  folderNotice,
  type FolderPage,
  folderPath,
  offeredFolders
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
  const [devices, setDevices] = useState<DeviceEntry[]>([])
  const [path, setPath] = useState<string>()
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const current = useConnection(s => s.target)
  const folder = kind === 'folder'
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
        const result = await computersList()

        if (live) {
          setDevices(deviceDirectory(result.computers, result.devices ?? [], result.services ?? []))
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
  }, [current, folder, path, target])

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

  const row =
    'hex-focus flex items-center gap-3 w-full px-3 py-2.5 text-left rounded-lg hover:bg-foreground/[0.06]'

  return (
    <Dialog
      description={
        folder
          ? page?.name
          : 'Give ' + bot.display_name + ' a target for this message. Permissions stay the same.'
      }
      onOpenChange={v => {
        if (!v) {
          close()
        }
      }}
      open
      title={folder ? 'Share a folder' : 'Choose a device'}
    >
      {current !== target ? (
        <p>Connection changed. Reopen this chat.</p>
      ) : (
        <div className="space-y-3">
          {error && (
            <p className="text-danger" role="alert">
              {error}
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
              <Input
                aria-label={folder ? 'Find a folder' : 'Find a device'}
                onChange={e => setQuery(e.target.value)}
                placeholder={folder ? 'Find a folder' : 'Find a device'}
                value={query}
              />
              <div className="max-h-[35vh] overflow-y-auto">
                {folder
                  ? page?.entries
                      .filter(name => name.toLowerCase().includes(query.trim().toLowerCase()))
                      .map(name => (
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
                  : findDevices(devices, query).map(device => (
                      <button
                        className={row}
                        key={device.id}
                        onClick={() => insert(deviceHint(device))}
                        type="button"
                      >
                        <Monitor size={16} />
                        <span className="flex-1 truncate">{device.name}</span>
                        <span className="text-muted">{deviceCaption(device, devices)}</span>
                      </button>
                    ))}
                {folder && page && !page.entries.length && (
                  <p className="px-3 py-4 text-muted">No subfolders</p>
                )}
              </div>
            </>
          )}
          {folder && page && (
            <p className="text-[length:var(--text-secondary)] text-muted">
              {page.shareable
                ? folderNotice(page, bot.name, bot.display_name)
                : 'Open a subfolder to share it.'}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button onClick={close} variant="ghost">
              Cancel
            </Button>
            {folder && (
              <Button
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
