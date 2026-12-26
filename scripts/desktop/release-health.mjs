// Check the signed install and daemon manifests plus every public download.
// Use a local file tree for the private rehearsal, then the public host.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { releaseKeys, verifies } from './update-signing.mjs'
import { feedMetadataName } from './update-feed-utils.mjs'
import { fileURLToPath } from 'node:url'

export const targets = ['macos-aarch64', 'macos-x86_64', 'linux-x86_64']
export function pointers(channel) {
  return ['full', 'client'].flatMap(edition =>
    ['mac/arm64', 'mac/x64', 'linux/x64'].map(platform =>
      `${edition}/${platform}/${feedMetadataName(channel, platform.split('/')[0])}`
    )).concat(`install/${channel}.txt`, `install/${channel}.json`)
}

export async function checkRelease({ root, version, channel, publicFiles = false, keys = releaseKeys() }) {
  async function remote(path, method) {
    const res = await fetch(`https://updates.hexbot.app/${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(30_000) })
    assert.equal(res.status, 200, path)
    return res
  }
  async function bytes(path) {
    const local = await readFile(join(root, path))
    if (publicFiles) assert.ok(local.equals(Buffer.from(await (await remote(path, 'GET')).arrayBuffer())), path)
    return local
  }
  async function signed(path, signature) {
    const body = await bytes(path)
    assert.ok(verifies(keys, body, (await bytes(signature)).toString()), path)
    const manifest = JSON.parse(body)
    assert.equal(manifest.version, version)
    return manifest
  }
  const manifest = await signed(`install/${channel}.json`, `install/${version}/${channel}.json.sig`)
  assert.equal(manifest.channel, channel)
  assert.equal(manifest.schema, 1)
  for (const target of targets) {
    const items = manifest.targets[target]
    for (const name of ['full', 'client', 'headless', 'installer', 'installerApp']) assert.ok(items[name]?.path, `${target}/${name}`)
    const path = `daemon/native/${version}/${target}/manifest.json`
    const daemon = await signed(path, path + '.sig')
    assert.equal(daemon.target, target)
    assert.equal(daemon.format, 'tar.gz')
    assert.equal(daemon.sha256, items.headless.sha256)
    assert.ok(daemon.builtAt > 0)
    if (process.env.SOURCE_TIME) assert.equal(daemon.builtAt, Number(process.env.SOURCE_TIME))
  }
  for (const path of pointers(channel).slice(0, -1)) {
    const text = (await bytes(path)).toString()
    if (path.endsWith('.yml')) assert.ok(text.split('\n').includes('version: ' + version), path)
    else for (const target of targets) {
      const cli = manifest.targets[target].installer
      assert.ok(text.split('\n').includes(`${target} ${cli.sha256} ${cli.url}`), target)
    }
  }
  console.log(`Verified ${channel} ${version} on all three targets`)
}

export async function verifyUploads(root) {
  async function digest(stream) {
    const hash = createHash('sha256')
    for await (const chunk of stream) hash.update(chunk)
    return hash.digest('hex')
  }
  for (const path of await readdir(root, { recursive: true })) {
    if (pointers('stable').includes(path) || pointers('nightly').includes(path)) continue
    const local = await stat(join(root, path))
    if (!local.isFile()) continue
    const res = await fetch(`https://updates.hexbot.app/${path}`, {
      redirect: 'error', signal: AbortSignal.timeout(300_000)
    })
    assert.equal(res.status, 200, path)
    const [remoteHash, localHash] = await Promise.all([digest(res.body), digest(createReadStream(join(root, path)))])
    assert.equal(remoteHash, localHash, path)
    console.log('Verified upload', path)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = 'dist/updates'
  if (process.argv[2] === 'uploads') await verifyUploads(root)
  else await checkRelease({ root, channel: process.env.CHANNEL, version: process.env.VERSION, publicFiles: process.argv[2] === 'live' })
}
