import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import * as paths from './backend/paths'
import { computerUseApp, computerUseBinary } from './mac-computer-use'
import { hostPermissionTarget, prepareWindows } from './screen'
import * as service from './service'

vi.mock('electron', () => ({ app: { isPackaged: true } }))

it('offers the running Hexbot permission target across updates and refuses stale or unrelated binaries', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hexbot-reader-'))
  vi.stubEnv('HEXBOT_HOME', home)
  const status = vi.spyOn(service, 'launchAgentStatus')
  // The update selected a new launcher while the old login service is still running.
  const launcher = join(paths.nativeDir('new'), 'hexbot')
  const core = join(paths.nativeDir('old'), 'hexbot-core')
  vi.spyOn(paths, 'hexbotExecutable').mockReturnValue(launcher)
  try {
    const app = '/Applications/Hexbot.app'
    await expect(hostPermissionTarget('running', app)).resolves.toBe(app)
    expect(status).not.toHaveBeenCalled()
    await mkdir(paths.nativeDir('new'), { recursive: true })
    await mkdir(paths.nativeDir('old'))
    await writeFile(launcher, '#!/bin/sh\nexec ./hexbot-core')
    await writeFile(core, '')
    await writeFile(join(home, 'native-daemon.lock'), String(process.pid))
    const record = (executable: string) =>
      writeFile(join(paths.runtimeDir(), 'native-running.json'), JSON.stringify({ executable, pid: process.pid }))
    await record(core)
    status.mockResolvedValue({ installed: true, running: true, pid: process.pid })
    await expect(hostPermissionTarget('external', app)).resolves.toBe(paths.canonicalRuntimePath(core))
    const helper = join(dirname(core), computerUseApp)
    await mkdir(dirname(join(helper, computerUseBinary)), { recursive: true })
    await writeFile(join(helper, computerUseBinary), '')
    for (const state of ['running', 'external'])
      await expect(hostPermissionTarget(state, app, true)).resolves.toBe(paths.canonicalRuntimePath(helper))
    // Full Disk Access still belongs to the app or the service.
    await expect(hostPermissionTarget('external', app)).resolves.toBe(paths.canonicalRuntimePath(core))
    status.mockResolvedValue({ installed: true, running: true, pid: process.pid + 1 })
    await expect(hostPermissionTarget('external', app, true)).rejects.toThrow('Could not identify')
    await expect(hostPermissionTarget('external', app)).rejects.toThrow('Could not identify')
    const outside = join(home, 'hexbot-core')
    await writeFile(outside, '')
    await record(outside)
    status.mockResolvedValue({ installed: true, running: true, pid: process.pid })
    await expect(hostPermissionTarget('external', app)).rejects.toThrow('Could not identify')
    status.mockResolvedValue({ installed: true, running: false })
    await expect(hostPermissionTarget('external', app)).rejects.toThrow('Could not identify')
  } finally {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

it('matches window IDs exactly and encodes only selected original images on Send', () => {
  const rect = { x: 0, y: 0, width: 500, height: 400, name: 'Notes' }
  const source = (id: number) => ({
    id: `window:${id}:0`,
    name: 'Meeting',
    thumbnail: {
      getSize: () => ({ width: 1000, height: 800 }),
      isEmpty: () => false,
      resize: vi.fn(() => ({ toDataURL: () => 'preview' })),
      toDataURL: vi.fn(() => 'original-' + id)
    }
  })
  const sources = [source(120), source(12)]
  const capture = prepareWindows(
    [1, 12, 120].map(id => ({ id, ...rect })),
    sources as unknown as Electron.DesktopCapturerSource[]
  )
  expect(capture.previews[0]).toEqual(rect)
  expect(capture.previews[1]).toMatchObject({ id: 12, image: 'preview', title: 'Meeting' })
  expect(sources[1]!.thumbnail.resize).toHaveBeenCalledWith({ width: 360 })
  expect(sources[1]!.thumbnail.toDataURL).not.toHaveBeenCalled()
  expect(capture.resolve(['crop', 12])).toEqual(['crop', 'original-12'])
  expect(() => capture.resolve([1])).toThrow('Could not capture')
  capture.retain(12)
  expect(() => capture.resolve([120])).toThrow('Could not capture')
  expect(capture.resolve([12])).toEqual(['original-12'])
  capture.retain()
  expect(() => capture.resolve([12])).toThrow('Could not capture')
  expect(capture.resolve(['crop'])).toEqual(['crop'])
  expect(sources[0]!.thumbnail.toDataURL).not.toHaveBeenCalled()
})
