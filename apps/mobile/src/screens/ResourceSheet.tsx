import { Ionicons } from '@expo/vector-icons'
import { useEffect, useState } from 'react'
import { View } from 'react-native'
import {
  accessMode,
  deviceDirectory,
  deviceCaption,
  deviceHint,
  devicePickerNote,
  findDevices,
  findFolders,
  type FolderPage,
  folderGrant,
  folderHint,
  folderNotice,
  folderPath,
  offeredFolders,
  watchDevicePresence
} from '../../../web/src/lib/device-directory'
import type { useMobile } from '../core/useMobile'
import { Banner, Button, Group, ModalSheet, Row, SearchField, Text, useTheme } from '../ui'
type Mobile = ReturnType<typeof useMobile>

export function ResourceSheet({
  kind,
  mobile,
  bot,
  insert,
  close
}: {
  kind: 'device' | 'folder'
  mobile: Mobile
  bot: string
  insert: (hint: string) => void
  close: () => void
}) {
  const theme = useTheme()
  const displayName = mobile.bots.find(b => b.name === bot)?.display_name || bot
  const [host, setPage] = useState<FolderPage>()
  const [remote, setRemote] = useState<FolderPage>()
  const page = remote ?? host
  const roots = offeredFolders(mobile.computers ?? [])
  const [path, setPath] = useState<string>()
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [current] = useState(() => mobile.sameSession())
  const [loaded, setLoaded] = useState(false)
  const folder = kind === 'folder'
  useEffect(() => {
    if (folder || mobile.connection !== 'connected' || !mobile.devices) return
    return watchDevicePresence(mobile.refreshDevicePresence)
  }, [folder, mobile.connection, mobile.connects, mobile.devices])
  useEffect(() => {
    let live = true
    const load = async () => {
      if (!current()) return
      if (folder) {
        void mobile.loadComputers().catch(() => {})
        const next = await mobile.rpc<FolderPage>('hexbot.computers.folder', {
          computer: 'host',
          action: 'browse',
          path
        })
        if (live && current()) setPage(next)
      } else {
        await mobile.loadComputers().catch(() => {})
        if (live && current()) setLoaded(true)
      }
    }
    void load().catch(e => {
      if (live) setError(String(e))
    })
    return () => {
      live = false
    }
  }, [path, folder, current, mobile.connects])
  const open = (next: string) => {
    setPath(next)
    setPage(undefined)
    setQuery('')
    setError('')
  }
  const share = async () => {
    if (busy || !current() || !page?.shareable) return
    setBusy(true)
    try {
      await mobile.computersCall('hexbot.computers.folder', folderGrant(page, bot))
      if (current()) insert(folderHint(page))
    } catch (e) {
      setError(String(e))
      setBusy(false)
    }
  }
  const listed = mobile.computersListed
  const ready = loaded && listed === 'listed'
  const failure = folder
    ? error
    : typeof listed === 'object'
      ? listed.error
      : listed === 'older'
        ? 'Update Hexbot to choose a device.'
        : ''
  const devices = ready
    ? deviceDirectory(mobile.computers ?? [], mobile.devices ?? [], mobile.deviceServices)
    : []
  const found = findDevices(devices, query)
  const folders = page && findFolders(page, query)
  return (
    <ModalSheet
      visible
      title={folder ? 'Share a folder' : 'Choose a device'}
      testID="resource-sheet"
      onClose={close}
    >
      {failure ? <Banner tone="danger" testID="resource-error" message={failure} /> : null}
      {folder && !remote && roots.length ? (
        <Group title="On other computers">
          {roots.map(item => (
            <Row
              key={item.root}
              title={item.path}
              subtitle={item.name}
              leading={<Ionicons name="folder-outline" color={theme.text} size={20} />}
              testID={'offered-' + item.root}
              chevron
              disabled={busy}
              onPress={() => {
                setRemote(item)
                setError('')
              }}
            />
          ))}
        </Group>
      ) : null}
      {folder && page ? (
        <Group title={page.name}>
          <Row
            title={page.path.split('/').pop() || '/'}
            leading={<Ionicons color={theme.text} name="folder-open-outline" size={22} />}
            testID="folder-path"
          />
          {remote || page.parent ? (
            <Row
              title={remote ? 'Other folders' : 'Parent folder'}
              testID="folder-up"
              disabled={busy}
              onPress={() => (remote ? setRemote(undefined) : open(page.parent!))}
            />
          ) : null}
        </Group>
      ) : null}
      {folder && page ? (
        <View style={{ gap: 12, marginVertical: 12 }}>
          <Text variant="footnote" tone="muted">
            {page.shareable
              ? (remote ? '' : page.path + '\n\n') + folderNotice(page, bot, displayName)
              : 'Open a subfolder to share it.'}
          </Text>
          <Button
            label={'Share with ' + displayName}
            disabled={busy || !page.shareable}
            onPress={() => void share()}
            testID="folder-share"
          />
        </View>
      ) : null}
      {!remote && (
        <View style={{ gap: 12 }}>
          <SearchField
            placeholder={folder ? 'Find a folder' : 'Find a device'}
            value={query}
            onChangeText={setQuery}
            testID="resource-search"
          />
          {folder ? (
            <Group>
              {page &&
                folders?.map(n => (
                  <Row
                    key={n}
                    title={n.slice(0, -1)}
                    leading={<Ionicons name="folder-outline" color={theme.text} size={20} />}
                    testID={'folder-' + n}
                    disabled={busy}
                    chevron
                    onPress={() => open(folderPath(page, n))}
                  />
                ))}
              {folders?.length === 0 && (
                <Text style={{ padding: 16 }} tone="muted">
                  {page?.entries.length ? 'No matching folders' : 'No subfolders'}
                </Text>
              )}
            </Group>
          ) : (
            <Group footer={devicePickerNote}>
              {found.map(entry => (
                <Row
                  key={entry.id}
                  title={entry.name}
                  subtitle={deviceCaption(entry, devices)}
                  testID={'choose-' + entry.id}
                  disabled={!entry.online}
                  onPress={() => insert(deviceHint(entry))}
                />
              ))}
              {!failure && !found.length && (
                <Text style={{ padding: 16 }} tone="muted">
                  {ready ? 'No matching devices' : 'Loading devices…'}
                </Text>
              )}
            </Group>
          )}
        </View>
      )}
    </ModalSheet>
  )
}

export function SharedFolders({
  mobile,
  bot,
  computer
}: {
  mobile: Mobile
  bot?: string
  computer?: string
}) {
  const [error, setError] = useState('')
  useEffect(() => {
    if (bot) void mobile.loadComputers().catch(() => {})
  }, [bot, mobile.connects])
  return (
    <>
      {mobile.computers
        ?.filter(host => !computer || host.id === computer)
        .map(host => (
          <ComputerFolders key={host.id} {...{ mobile, host, bot, error, setError }} />
        ))}
    </>
  )
}

function ComputerFolders({
  mobile,
  host,
  bot,
  error,
  setError
}: {
  mobile: Mobile
  host: NonNullable<Mobile['computers']>[number]
  bot?: string
  error: string
  setError: (message: string) => void
}) {
  if (!host?.folders) return null
  const rows = Object.entries(host.folders).flatMap(([id, folder]) => {
    const inherited = bot && accessMode(host.access, bot) === 'full' && !folder.bots.includes(bot)
    const names = bot ? (inherited || folder.bots.includes(bot) ? [bot] : []) : folder.bots
    return names.map(name => (
      <Row
        key={id + name}
        title={folder.path}
        testID={'folder-' + id + name}
        subtitle={inherited ? 'Included in Full Access' : name + ' · Read and write'}
        trailing={
          inherited ? undefined : (
            <Button
              size="small"
              label="Revoke"
              variant="secondary"
              testID={'revoke-' + id + name}
              onPress={() => {
                setError('')
                void mobile
                  .computersCall('hexbot.computers.folder', {
                    computer: host.id,
                    action: 'revoke',
                    folder: id,
                    bot: name
                  })
                  .catch(e => setError(String(e)))
              }}
            />
          )
        }
      />
    ))
  })
  if (!rows.length) return null
  return (
    <Group
      title={'Shared files and folders on ' + host.name}
      footer="Changes affect the originals. Bots with Full Access can use all shared files and folders until you switch them to Custom or No access."
    >
      {rows}
      {error ? <Banner tone="danger" testID="folders-error" message={error} /> : null}
    </Group>
  )
}
