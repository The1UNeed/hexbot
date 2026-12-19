import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const fsHooks = vi.hoisted(() => ({
  writeFile: undefined as
    | ((
        actual: typeof import('node:fs/promises').writeFile,
        ...args: Parameters<typeof import('node:fs/promises').writeFile>
      ) => ReturnType<typeof import('node:fs/promises').writeFile>)
    | undefined
}))
vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  return {
    ...actual,
    writeFile: (...args: Parameters<typeof actual.writeFile>) =>
      fsHooks.writeFile ? fsHooks.writeFile(actual.writeFile, ...args) : actual.writeFile(...args)
  }
})
vi.mock('electron', () => ({ app: {} }))

import {
  changeDesktopState,
  createDebouncedDesktopStateWriter,
  drainDesktopStateWrites,
  hasPendingDesktopStateWrites,
  readDesktopState,
  updateDesktopState
} from './desktop-state'
const directories: string[] = []
async function stateFile(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'hexbot-state-'))
  directories.push(directory)
  return join(directory, 'desktop-state.json')
}
afterEach(() =>
  Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
)

describe('desktop state', () => {
  it('changes a nested map without losing entries written at the same time', async () => {
    const file = await stateFile()
    const pending = (version: string) => ({
      version,
      requestId: 'r',
      daemon: null,
      edition: 'full' as const,
      expiresAt: 1
    })
    await Promise.all(
      ['app.a', 'app.b', 'app.c'].map(id =>
        changeDesktopState(
          state => ({ pendingInstall: { ...state.pendingInstall, [id]: pending(id) } }),
          file
        )
      )
    )
    expect(Object.keys((await readDesktopState(file)).pendingInstall ?? {}).sort()).toEqual([
      'app.a',
      'app.b',
      'app.c'
    ])
  })

  it('keeps every patch when settings, the notice, and bounds overlap', async () => {
    const file = await stateFile()
    await Promise.all([
      updateDesktopState({ height: 600, width: 800 }, file),
      updateDesktopState({ backgroundExplained: true }, file),
      updateDesktopState({ crashReports: false, updateChannel: 'nightly' }, file),
      updateDesktopState({ x: 10, y: 20, width: 1000 }, file)
    ])
    expect(await readDesktopState(file)).toEqual({
      backgroundExplained: true,
      crashReports: false,
      height: 600,
      updateChannel: 'nightly',
      width: 1000,
      x: 10,
      y: 20
    })
  })

  it('recovers after a failed write without blocking another file', async () => {
    const blocked = await stateFile()
    await writeFile(blocked, 'a file cannot be a parent directory')
    const file = join(blocked, 'child.json')
    await expect(updateDesktopState({ width: 800 }, file)).rejects.toThrow()
    const other = await stateFile()
    await updateDesktopState({ height: 600 }, other)
    expect(await readDesktopState(other)).toEqual({ height: 600 })
    await rm(blocked)
    await updateDesktopState({ width: 1000 }, file)
    expect(await readDesktopState(file)).toEqual({ width: 1000 })
  })

  it('coalesces rapid bounds updates and flushes final bounds on close or quit', async () => {
    const file = await stateFile()
    await updateDesktopState({ updateChannel: 'nightly', zoomLevel: 1 }, file)
    let writeCount = 0
    const writer = createDebouncedDesktopStateWriter({
      delayMs: 30,
      file: () => file,
      write: async (patch, target) => {
        writeCount += 1
        await updateDesktopState(patch, target)
      }
    })
    for (let i = 0; i < 20; i += 1) {
      writer.schedule({ x: i, y: i * 2, width: 900 + i, height: 600 + i })
    }
    expect(writeCount).toBe(0)
    await writer.flush()
    expect(writeCount).toBe(1)
    expect(await readDesktopState(file)).toEqual({
      updateChannel: 'nightly',
      zoomLevel: 1,
      x: 19,
      y: 38,
      width: 919,
      height: 619
    })

    // Synchronous flush for before-quit preserves existing keys and writes final bounds immediately.
    const syncWriter = createDebouncedDesktopStateWriter({ delayMs: 60_000, file: () => file })
    syncWriter.schedule({ x: 120, y: 140, width: 1280, height: 800 })
    syncWriter.flushSync()
    expect(await readDesktopState(file)).toEqual({
      updateChannel: 'nightly',
      zoomLevel: 1,
      x: 120,
      y: 140,
      width: 1280,
      height: 800
    })

    // Synchronous flush while another async write is queued folds both immediately
    // on disk and keeps them after the async queue drains.
    const queued = updateDesktopState({ zoomLevel: 2 }, file)
    syncWriter.schedule({ x: 200, y: 220, width: 1400, height: 900 })
    syncWriter.flushSync()
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      updateChannel: 'nightly',
      zoomLevel: 2,
      x: 200,
      y: 220,
      width: 1400,
      height: 900
    })
    await queued
    await drainDesktopStateWrites()
    expect(await readDesktopState(file)).toEqual({
      updateChannel: 'nightly',
      zoomLevel: 2,
      x: 200,
      y: 220,
      width: 1400,
      height: 900
    })

    // When an async writeFile is already mid-flight, flushSync() queues behind it
    // instead of racing on disk, preserving the in-flight write, any queued change,
    // and the flushed bounds once drained.
    let markInFlight!: () => void
    let releaseInFlight!: () => void
    const inFlight = new Promise<void>(resolve => {
      markInFlight = resolve
    })
    const gate = new Promise<void>(resolve => {
      releaseInFlight = resolve
    })
    let intercepted = false
    fsHooks.writeFile = async (actual, ...args) => {
      if (!intercepted && args[0] === file) {
        intercepted = true
        markInFlight()
        await gate
      }
      return actual(...args)
    }
    try {
      const firstWrite = updateDesktopState({ backgroundExplained: true }, file)
      await inFlight
      const secondWrite = updateDesktopState({ updateChannel: 'stable' }, file)
      syncWriter.schedule({ x: 300, y: 320, width: 1500, height: 950 })
      syncWriter.flushSync()
      expect(hasPendingDesktopStateWrites()).toBe(true)
      releaseInFlight()
      await Promise.all([firstWrite, secondWrite, drainDesktopStateWrites()])
      expect(hasPendingDesktopStateWrites()).toBe(false)
      expect(await readDesktopState(file)).toEqual({
        backgroundExplained: true,
        updateChannel: 'stable',
        zoomLevel: 2,
        x: 300,
        y: 320,
        width: 1500,
        height: 950
      })
    } finally {
      fsHooks.writeFile = undefined
    }
  })
})
