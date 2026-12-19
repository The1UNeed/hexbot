import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  changeDesktopState,
  createDebouncedDesktopStateWriter,
  readDesktopState,
  updateDesktopState
} from './desktop-state'

vi.mock('electron', () => ({ app: {} }))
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
  })
})
