import {
  File,
  FileAudio,
  FileSpreadsheet,
  FileText,
  FileVideo,
  FolderOpen,
  ImageIcon,
  type LucideIcon
} from 'lucide-react'
import { useMemo } from 'react'

import { baseName, mediaKind } from '../../../lib/media'
import { type ChatFile, type FileSource, recentFiles, toolFiles } from '../../../lib/recent-files'
import { toMillis } from '../../../lib/time'
import type { Message } from '../../../lib/types'
import { useBots } from '../../../stores/bots'
import { useOpenedFiles } from '../../../stores/recent-files'
import { useLiveSessionId } from '../../../stores/sections'
import { useTranscript } from '../../../stores/transcripts'
import { useUi } from '../../../stores/ui'
import { fileTab, useVisuals } from '../../../stores/visuals'
import { openFile } from '../../conversation/file-tab'
import { Empty, headingClass, listClass, rowClass, RowIcon, shortTime } from '../rows'
import { useWholeChat } from '../use-whole-chat'

// Stable empty value: a fresh [] per render would re-run the memo.
const NO_MESSAGES: Message[] = []

/** Every file a chat's messages hold: the ones you attached, and the ones the bot shared or changed. */
export function chatFiles(messages: readonly Message[]): ChatFile[] {
  return messages.flatMap(message => {
    const at = toMillis(message.sentAt || message.createdAt)

    return [
      ...message.attachments.map(item => ({
        at,
        name: item.name,
        path: item.path,
        source: (message.role === 'user' ? 'attached' : 'shared') as FileSource,
        url: item.url
      })),
      ...toolFiles(message.toolCalls).map(({ path, source }) => ({
        at,
        name: baseName(path),
        path,
        source
      }))
    ]
  })
}

function iconOf(name: string, mime: string): LucideIcon {
  if (/\.(csv|tsv|xlsx?)$/i.test(name)) {
    return FileSpreadsheet
  }

  const kind = mediaKind(mime, name)

  return kind === 'image'
    ? ImageIcon
    : kind === 'video'
      ? FileVideo
      : kind === 'audio'
        ? FileAudio
        : kind === 'pdf' || mime.startsWith('text/')
          ? FileText
          : File
}

function sourceLabel(source: FileSource, bot: string): string {
  return {
    attached: 'You attached',
    opened: 'You opened',
    shared: `${bot} shared`,
    written: `${bot} edited`
  }[source]
}

/**
 * The Recent page beside a bot's chat, as a browser's new tab: the files you
 * opened beside it and every file in the chat, newest first. Choosing one
 * opens it in the page's place.
 */
export function RecentPage() {
  // The chat on screen, as the bot's details know it.
  const selected = useUi(state => state.lastSection)
  const section = selected?.section ?? null
  const bot = useBots(state => (selected?.bot ? state.byName[selected.bot] : undefined))
  // A thread between bots is read-only for you: its files open without comments.
  const askable = !useUi(state => state.peerRoute)
  const liveId = useLiveSessionId(section)
  const messages = useTranscript(liveId)?.messages ?? NO_MESSAGES
  useWholeChat(section, true)
  const opened = useOpenedFiles(section)
  const tabs = useVisuals(state => state.tabs)
  const name = bot?.display_name ?? 'The bot'

  const files = useMemo(() => recentFiles(chatFiles(messages), opened), [messages, opened])

  if (!files.length) {
    return (
      <Empty
        icon={FolderOpen}
        text={`Files you and ${name} share in this chat, and the ones you open beside it, show up here.`}
      />
    )
  }

  return (
    <section className="hex-fade" data-testid="recent-page">
      <h3 className={headingClass}>Recent files</h3>
      <ul className={listClass}>
        {files.map(file => {
          const target = { mime: file.mime, name: file.name, path: file.path, url: file.url }

          const open = tabs.some(
            tab =>
              tab.toolId ===
              fileTab(file.name, {
                ...target,
                askable,
                sectionId: section ?? undefined,
                sessionId: liveId ?? ''
              }).toolId
          )

          return (
            <li key={file.path ?? file.url}>
              <button
                className={rowClass}
                disabled={!liveId}
                onClick={() => liveId && openFile(liveId, target, askable, section, true)}
                type="button"
              >
                <RowIcon icon={iconOf(file.name, file.mime)} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{file.name}</span>
                  <span className="block truncate text-[length:var(--text-meta)] text-muted">
                    {sourceLabel(file.source, name)}
                  </span>
                </span>
                <span className="shrink-0 text-[length:var(--text-meta)] text-muted">
                  {open ? 'Open' : shortTime(file.at)}
                </span>
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
