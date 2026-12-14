import { Ionicons } from '@expo/vector-icons'
import { useEffect, useState } from 'react'
import { View } from 'react-native'
import {
  accessMode,
  deviceDirectory,
  deviceCaption,
  findDevices,
  type FolderPage,
  folderGrant,
  folderHint,
  folderNotice,
  folderPath
} from '../../../web/src/lib/device-directory'
import type { useMobile } from '../core/useMobile'
import { Banner, Button, Field, Group, ModalSheet, Row, Text, useTheme } from '../ui'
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
  const [page, setPage] = useState<FolderPage>()
  const [path, setPath] = useState<string>()
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [current] = useState(() => mobile.sameSession())
  const folder = kind === 'folder'
  useEffect(() => {
    let live = true
    const load = async () => {
      if (!current()) return
      if (folder) {
        const next = await mobile.rpc<FolderPage>('hexbot.computers.folder', {
          computer: 'host',
          action: 'browse',
          path
        })
        if (live && current()) setPage(next)
      } else await mobile.loadComputers()
    }
    void load().catch(e => {
      if (live) setError(String(e))
    })
    return () => {
      live = false
    }
  }, [path, folder, current])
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
  const devices = deviceDirectory(
    mobile.computers ?? [],
    mobile.devices ?? [],
    mobile.deviceServices
  )
  return (
    <ModalSheet
      visible
      title={folder ? 'Share a folder' : 'Choose a device'}
      testID="resource-sheet"
      onClose={close}
    >
      {error ? <Banner tone="danger" testID="resource-error" message={error} /> : null}
      {folder && page ? (
        <Group title={page.name}>
          <Row
            title={page.path.split('/').pop() || '/'}
            leading={<Ionicons color={theme.text} name="folder-open-outline" size={22} />}
            testID="folder-path"
          />
          {page.parent ? (
            <Row
              title="Parent folder"
              testID="folder-up"
              disabled={busy}
              onPress={() => open(page.parent!)}
            />
          ) : null}
        </Group>
      ) : null}
      {folder && page ? (
        <View style={{ gap: 12, marginVertical: 12 }}>
          <Text variant="footnote" tone="muted">
            {page.shareable
              ? page.path + '\n\n' + folderNotice(page, bot, displayName)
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
      <Field
        hideLabel
        label="Search"
        placeholder={folder ? 'Find a folder' : 'Find a device'}
        value={query}
        onChangeText={setQuery}
        testID="resource-search"
      />
      {folder ? (
        <Group>
          {page?.entries
            .filter(n => n.toLowerCase().includes(query.trim().toLowerCase()))
            .map(n => (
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
        </Group>
      ) : (
        <Group footer="The device name goes in this message. Permissions stay the same.">
          {findDevices(devices, query).map(entry => (
            <Row
              key={entry.id}
              title={entry.name}
              subtitle={deviceCaption(entry)}
              testID={'choose-' + entry.id}
              onPress={() => insert('Use ' + JSON.stringify(entry.name) + ' for this message. ')}
            />
          ))}
        </Group>
      )}
    </ModalSheet>
  )
}

export function SharedFolders({ mobile, bot }: { mobile: Mobile; bot?: string }) {
  const [error, setError] = useState('')
  useEffect(() => {
    if (bot) void mobile.loadComputers().catch(() => {})
  }, [bot, mobile.connects])
  const host = mobile.computers?.find(c => c.id === 'host')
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
                    computer: 'host',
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
