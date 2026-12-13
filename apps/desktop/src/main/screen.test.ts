import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import * as paths from './backend/paths'
import { hostMessagesReader } from './screen'
import * as service from './service'

vi.mock('electron', () => ({ app: { isPackaged: true } }))

it('offers the running Messages reader across updates and refuses stale or unrelated binaries', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hexbot-reader-'))
  vi.stubEnv('HEXBOT_HOME', home)
  const status = vi.spyOn(service, 'launchAgentStatus')
  // The update selected a new launcher while the old login service is still running.
  const launcher = join(paths.nativeDir('new'), 'hexbot')
  const core = join(paths.nativeDir('old'), 'hexbot-core')
  vi.spyOn(paths, 'hexbotExecutable').mockReturnValue(launcher)
  try {
    const app = '/Applications/Hexbot.app'
    await expect(hostMessagesReader('running', app)).resolves.toBe(app)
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
    await expect(hostMessagesReader('external', app)).resolves.toBe(paths.canonicalRuntimePath(core))
    status.mockResolvedValue({ installed: true, running: true, pid: process.pid + 1 })
    await expect(hostMessagesReader('external', app)).rejects.toThrow('Could not identify')
    const outside = join(home, 'hexbot-core')
    await writeFile(outside, '')
    await record(outside)
    status.mockResolvedValue({ installed: true, running: true, pid: process.pid })
    await expect(hostMessagesReader('external', app)).rejects.toThrow('Could not identify')
    status.mockResolvedValue({ installed: true, running: false })
    await expect(hostMessagesReader('external', app)).rejects.toThrow('Could not identify')
  } finally {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})
