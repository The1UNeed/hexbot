/**
 * The chats held here, kept on disk for each saved daemon, so a chat opens at
 * once after iOS or Android closed the app, even before the daemon answers,
 * and the first read sends only what is new. Each chat keeps the newest part
 * of its rows that fits chat-cache's budget, in the system's cache folder,
 * which is never backed up and may be cleared; a cleared one reads again.
 * The daemon's install id is kept with them: another daemon at the same
 * address never sees them.
 */
import { Directory, File, Paths } from 'expo-file-system'
import { Platform } from 'react-native'
import { newestPart, trimmed, type HeldRows } from './chat-cache'
import type { Section } from './types'

/** Chats kept on disk per daemon, the most recently opened. */
const KEPT = 30
const VERSION = 1

interface Index {
  version: number
  install: string
  /** Each bot's chat, as the daemon last named it. */
  named: Record<string, Section>
  /** Chat ids by when they were last written, newest first. */
  chats: string[]
}

/** What is kept for one saved daemon: each bot's chat and which chats have rows on disk. */
export interface DiskIndex {
  install: string
  named: Map<string, Section>
  chats: Set<string>
}

const usable = () => Platform.OS === 'ios' || Platform.OS === 'android'
const safe = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, '_')
const folder = (daemon: string) => new Directory(Paths.cache, 'hexbot-chats', safe(daemon))

async function readJson<T>(file: File): Promise<T | null> {
  try {
    return file.exists ? (JSON.parse(await file.text()) as T) : null
  } catch {
    return null
  }
}

/** One write at a time, so the index never loses a chat another write added. */
let writes: Promise<unknown> = Promise.resolve()
const queue = (work: () => Promise<void>) => {
  writes = writes.then(work, work).catch(() => undefined)
  return writes as Promise<void>
}

/** What was kept for the saved daemon `daemon`, or null. Rows load one chat at a time. */
export async function loadIndex(daemon: string): Promise<DiskIndex | null> {
  if (!usable()) return null
  await writes
  const index = await readJson<Index>(new File(folder(daemon), 'index.json'))
  if (!index || index.version !== VERSION || !index.install || !Array.isArray(index.chats))
    return null
  return {
    install: index.install,
    named: new Map(Object.entries(index.named ?? {})),
    chats: new Set(index.chats)
  }
}

/** The rows kept for chat `id`, or null. */
export async function loadChat(daemon: string, id: string): Promise<HeldRows | null> {
  if (!usable()) return null
  await writes
  const rows = await readJson<HeldRows>(new File(folder(daemon), `${safe(id)}.json`))
  return rows && Array.isArray(rows.rows) && typeof rows.complete === 'boolean' ? rows : null
}

/** Keeps `rows` for chat `id` of the daemon whose install id is `install`. */
export function saveChat(
  daemon: string,
  install: string,
  id: string,
  rows: HeldRows,
  named: Map<string, Section>
): Promise<void> {
  if (!usable()) return Promise.resolve()
  const part = newestPart(rows.rows)
  const kept = part.length === rows.rows.length ? rows : trimmed(rows, part)
  return queue(async () => {
    const dir = folder(daemon)
    dir.create({ intermediates: true, idempotent: true })
    const indexFile = new File(dir, 'index.json')
    const before = await readJson<Index>(indexFile)
    const index: Index =
      before && before.version === VERSION && before.install === install
        ? before
        : { version: VERSION, install, named: {}, chats: [] }
    await new File(dir, `${safe(id)}.json`).write(JSON.stringify(kept))
    const chats = [id, ...index.chats.filter(chat => chat !== id)]
    for (const gone of chats.slice(KEPT)) {
      const file = new File(dir, `${safe(gone)}.json`)
      if (file.exists) file.delete()
    }
    await indexFile.write(
      JSON.stringify({ ...index, named: Object.fromEntries(named), chats: chats.slice(0, KEPT) })
    )
  })
}

/** Forgets one chat, such as one the daemon no longer has. */
export function forgetChat(daemon: string, id: string): Promise<void> {
  if (!usable()) return Promise.resolve()
  return queue(async () => {
    const dir = folder(daemon)
    const indexFile = new File(dir, 'index.json')
    const index = await readJson<Index>(indexFile)
    const file = new File(dir, `${safe(id)}.json`)
    if (file.exists) file.delete()
    if (index)
      await indexFile.write(
        JSON.stringify({ ...index, chats: index.chats.filter(chat => chat !== id) })
      )
  })
}

/** Forgets everything kept for a saved daemon: it was removed, or is another daemon now. */
export function forgetChats(daemon: string): Promise<void> {
  if (!usable()) return Promise.resolve()
  return queue(async () => {
    const dir = folder(daemon)
    if (dir.exists) dir.delete()
  })
}
