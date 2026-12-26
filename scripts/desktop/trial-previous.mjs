// Mirror a specific published version for an upgrade test, even after newer
// builds have moved the public track. Trust only the signed package list.
import assert from 'node:assert/strict'
import { createWriteStream } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { releaseKeys, verifies } from './update-signing.mjs'

export async function previousInstall(root, version, target) {
  assert.match(version, /^\d+\.\d+\.\d+(?:-nightly\.\d{8}\.\d+)?$/)
  const channel = version.includes('-nightly.') ? 'nightly' : 'stable'
  async function download(path, local = path) {
    assert.ok(path.includes(version) && /^[a-z0-9_/.-]+$/i.test(path) && !path.includes('..'))
    let response = await fetch('https://updates.hexbot.app/' + path, {
      redirect: 'error', signal: AbortSignal.timeout(300_000)
    })
    // Nightlies from before versioned manifests can be used only while
    // the current signed manifest still identifies the selected build.
    if (response.status === 404 && local !== path) {
      response = await fetch('https://updates.hexbot.app/' + local, {
        redirect: 'error', signal: AbortSignal.timeout(30_000)
      })
    }
    assert.equal(response.status, 200, path)
    const file = join(root, local)
    await mkdir(dirname(file), { recursive: true })
    await pipeline(response.body, createWriteStream(file))
    return file
  }
  const path = `install/${version}/${channel}.json`
  const list = `install/${channel}.json`
  const body = await readFile(await download(path, list))
  const sig = await readFile(await download(path + '.sig'), 'utf8')
  assert.ok(verifies(releaseKeys(), body, sig))
  const manifest = JSON.parse(body)
  assert.equal(manifest.version, version)
  assert.equal(manifest.channel, channel)
  const items = manifest.targets[target]
  const files = ['full', 'client', 'headless'].map(option => items[option].path)
  for (const file of files) await download(file)
  return { root, channel, version, allowed: new Set([list, path + '.sig', ...files]) }
}
