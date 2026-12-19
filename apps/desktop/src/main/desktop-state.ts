import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { hexbotHome } from './backend/paths'

// The update track the app follows (DESIGN.md, "Channels"). Stable installs default
// to stable, nightly installs to nightly; the user can switch in Settings.
export type UpdateChannel = 'stable' | 'nightly'
/** An update this app was about to install for Update everything (updater.ts). */
export interface PendingInstall {
  version: string
  requestId: string
  /** The daemon whose run asked for it, by install id. */
  daemon: string | null
  edition: 'full' | 'client'
  expiresAt: number
}
export interface DesktopState {
  screenShortcuts?: Record<string, string>
  crashReports?: boolean
  height?: number
  backgroundExplained?: boolean
  updateChannel?: UpdateChannel
  /** By app id: Stable and Nightly apps share this file. */
  pendingInstall?: Record<string, PendingInstall>
  /** Anonymous usage data (usage-data.ts): the user's choice, the install id, the last day counted. */
  usageData?: boolean
  usageDay?: string
  usageId?: string
  width?: number
  x?: number
  y?: number
  /** Chromium zoom level of the page, 0 is actual size (application-menu.ts). */
  zoomLevel?: number
}

export const desktopStateFile = (): string => join(hexbotHome(), 'desktop-state.json')

export const isNightlyVersion = (version: string): boolean => /-nightly\.\d{8}\.\d+$/.test(version)
export const defaultUpdateChannel = (version: string): UpdateChannel =>
  isNightlyVersion(version) ? 'nightly' : 'stable'

export async function readDesktopState(file = desktopStateFile()): Promise<DesktopState> {
  try {
    const value: unknown = JSON.parse(await readFile(file, 'utf8'))
    return value && typeof value === 'object' ? (value as DesktopState) : {}
  } catch {
    return {}
  }
}

interface QueuedChange {
  change: (state: DesktopState) => Partial<DesktopState>
  applied: boolean
}

// Bounds, update track, and the background notice can change together.
const writes = new Map<string, Promise<void>>()
const queuedChanges = new Map<string, QueuedChange[]>()
const diskWriting = new Set<string>()

export function hasPendingDesktopStateWrites(): boolean {
  return writes.size > 0
}

export async function drainDesktopStateWrites(): Promise<void> {
  while (writes.size > 0) {
    await Promise.allSettled([...writes.values()])
  }
}

export function updateDesktopState(
  patch: Partial<DesktopState>,
  file = desktopStateFile()
): Promise<void> {
  return changeDesktopState(() => patch, file)
}

/** Read, change and write in the same queue, so nested maps aren't lost to a shallow merge. */
export function changeDesktopState(
  change: (state: DesktopState) => Partial<DesktopState>,
  file = desktopStateFile()
): Promise<void> {
  const entry: QueuedChange = { change, applied: false }
  let list = queuedChanges.get(file)
  if (!list) {
    list = []
    queuedChanges.set(file, list)
  }
  list.push(entry)
  const next = (writes.get(file) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      try {
        if (entry.applied) return
        await mkdir(dirname(file), { recursive: true })
        if (entry.applied) return
        const state = await readDesktopState(file)
        if (entry.applied) return
        const merged = `${JSON.stringify({ ...state, ...change(state) })}\n`
        entry.applied = true
        diskWriting.add(file)
        try {
          await writeFile(file, merged)
        } finally {
          diskWriting.delete(file)
        }
      } finally {
        const current = queuedChanges.get(file)
        if (current) {
          const index = current.indexOf(entry)
          if (index >= 0) current.splice(index, 1)
          if (!current.length) queuedChanges.delete(file)
        }
      }
    })
  writes.set(file, next)
  return next.finally(() => {
    if (writes.get(file) === next) writes.delete(file)
  })
}

export async function readUpdateChannel(
  fallback: UpdateChannel = 'stable',
  file = desktopStateFile()
): Promise<UpdateChannel> {
  const channel = (await readDesktopState(file)).updateChannel
  return channel === 'stable' || channel === 'nightly' ? channel : fallback
}

export interface DebouncedDesktopStateWriterOptions {
  delayMs?: number
  file?: () => string
  onError?: (error: unknown) => void
  write?: (patch: Partial<DesktopState>, file: string) => Promise<void>
}

export interface DebouncedDesktopStateWriter {
  schedule(patch: Partial<DesktopState>): void
  flush(): Promise<void>
  flushSync(): void
}

/**
 * Coalesces high-frequency desktop-state patches (such as window resize/move
 * bounds) into a single serialized write after `delayMs` of quiet, with
 * explicit flush methods for window close and app quit so final bounds are
 * never lost.
 */
export function createDebouncedDesktopStateWriter(
  options: DebouncedDesktopStateWriterOptions = {}
): DebouncedDesktopStateWriter {
  const delayMs = options.delayMs ?? 250
  const resolveFile = options.file ?? desktopStateFile
  const onError = options.onError
  const write = options.write ?? updateDesktopState
  let timer: NodeJS.Timeout | undefined
  let pending: Partial<DesktopState> | undefined
  let pendingFile: string | undefined
  let lastWrite: Promise<void> = Promise.resolve()

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const flush = (): Promise<void> => {
    clearTimer()
    if (!pending) return lastWrite
    const patch = pending
    const file = pendingFile ?? resolveFile()
    pending = undefined
    pendingFile = undefined
    const next = write(patch, file)
    lastWrite = next.catch(() => undefined)
    return next
  }

  const flushSync = (): void => {
    clearTimer()
    if (!pending) return
    const file = pendingFile ?? resolveFile()
    if (options.write || diskWriting.has(file)) {
      void flush().catch(error => onError?.(error))
      return
    }
    const patch = pending
    pending = undefined
    pendingFile = undefined
    const queued = [...(queuedChanges.get(file) ?? [])]
    try {
      mkdirSync(dirname(file), { recursive: true })
      let state: DesktopState = {}
      try {
        const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
        if (parsed && typeof parsed === 'object') state = parsed as DesktopState
      } catch {
        state = {}
      }
      const applied: QueuedChange[] = []
      for (const item of queued) {
        if (item.applied) continue
        state = { ...state, ...item.change(state) }
        applied.push(item)
      }
      state = { ...state, ...patch }
      writeFileSync(file, `${JSON.stringify(state)}\n`)
      for (const item of applied) item.applied = true
    } catch (error) {
      onError?.(error)
    }
  }

  return {
    schedule(patch: Partial<DesktopState>): void {
      const file = resolveFile()
      if (pending && pendingFile && pendingFile !== file) {
        void flush().catch(error => onError?.(error))
      }
      pending = { ...pending, ...patch }
      pendingFile = file
      clearTimer()
      timer = setTimeout(() => {
        timer = undefined
        void flush().catch(error => onError?.(error))
      }, delayMs)
      timer.unref()
    },
    flush,
    flushSync
  }
}
