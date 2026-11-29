import { Ionicons } from '@expo/vector-icons'
import { useRef } from 'react'
import { Platform } from 'react-native'

import { mediaKind } from '../../../web/src/lib/media'
import type { FileSource, RecentFile } from '../../../web/src/lib/recent-files'
import { EmptyState, formatListTime, Group, ModalSheet, Row, useTheme } from '../ui'

export interface RecentFilesSheetProps {
  visible: boolean
  onClose: () => void
  /** The bot's name, for where each file came from. */
  botName: string
  files: RecentFile[]
  /** Opens a file on its card; the sheet closes first. */
  onOpen: (file: RecentFile) => void
}

function iconOf(file: RecentFile): keyof typeof Ionicons.glyphMap {
  if (/\.(csv|tsv|xlsx?)$/i.test(file.name)) return 'grid-outline'
  const kind = mediaKind(file.mime, file.name)
  return kind === 'image'
    ? 'image-outline'
    : kind === 'video'
      ? 'videocam-outline'
      : kind === 'audio'
        ? 'musical-notes-outline'
        : 'document-text-outline'
}

const sourceLabel = (source: FileSource, bot: string) =>
  ({
    attached: 'You attached',
    opened: 'You opened',
    shared: `${bot} shared`,
    written: `${bot} edited`
  })[source]

/**
 * A bot's chat's Recent files, as the app's Files page beside the chat lists
 * them: the files you opened from it on this phone and every file in the
 * chat, newest first. A file opens on its card, to read and edit.
 */
export function RecentFilesSheet({
  botName,
  files,
  onClose,
  onOpen,
  visible
}: RecentFilesSheetProps) {
  const theme = useTheme()
  // iOS presents the file's card only once this page sheet has slid away:
  // two native sheets moving at once can leave the second one unshown.
  const pending = useRef<RecentFile | null>(null)
  const open = (file: RecentFile) => {
    onClose()
    if (Platform.OS === 'ios') pending.current = file
    else onOpen(file)
  }

  return (
    <ModalSheet
      onClose={onClose}
      onDismiss={() => {
        const file = pending.current
        pending.current = null
        if (file) onOpen(file)
      }}
      testID="recent-files-sheet"
      title="Files"
      visible={visible}
    >
      {files.length ? (
        <Group separatorInset={52} title="Recent files">
          {files.map(file => (
            <Row
              key={file.path ?? file.name}
              leading={<Ionicons color={theme.muted} name={iconOf(file)} size={20} />}
              meta={formatListTime(file.at)}
              onPress={() => open(file)}
              subtitle={sourceLabel(file.source, botName)}
              testID={`recent-file-${file.name}`}
              title={file.name}
            />
          ))}
        </Group>
      ) : (
        <EmptyState
          message={`Files you and ${botName} share in this chat, and the ones you open from it, show up here.`}
          testID="recent-files-empty"
          title="No files yet"
        />
      )}
    </ModalSheet>
  )
}
