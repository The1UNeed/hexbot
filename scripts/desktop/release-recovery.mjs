// A small signed archive of the mutable download links, kept per Stable
// version. Restore only the known paths. Never replace a package or user data.
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pointers } from './release-health.mjs'
import { requireNewVersion } from './release-guards.mjs'
import { releaseKeys, signature, signingKeys, verifies } from './update-signing.mjs'

const site = 'apps/site/public/downloads/manifest.json'
const casks = ['packaging/homebrew/hexbot.rb', 'packaging/homebrew/hexbot-client.rb']
const feeds = pointers('stable').map(path => 'dist/updates/' + path)
const paths = [...feeds, site, ...casks]
const load = path => readFile(path, 'utf8')

export async function archive(root, version, keys) {
  requireNewVersion(version)
  const files = {}
  for (const path of paths) files[path] = await load(join(root, path))
  assert.equal(JSON.parse(files[site]).version, version)
  assert.equal(JSON.parse(files['dist/updates/install/stable.json']).version, version)
  const body = JSON.stringify({ version, files })
  return JSON.stringify({ body, signatures: keys.map(key => signature(key, body)).join('\n') })
}

function pausedFeed(channel) {
  // An explicit response keeps even older installers from interpreting a
  // missing feed as permission to switch tracks.
  return Object.fromEntries(pointers(channel).map(path => [
    'dist/updates/' + path,
    path.endsWith('.json') ? '{"paused":true}\n' : '# Downloads paused\n'
  ]))
}

async function writeFiles(root, files) {
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), contents)
  }
}

export async function pauseNightly(root, version, index) {
  assert.match(version, /^\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/)
  assert.equal(index.nightlies[0]?.version, version, 'Select the current Nightly')
  const nightlies = index.nightlies.filter(entry => entry.version !== version)
  await writeFiles(root, { ...pausedFeed('nightly'), 'dist/nightlies.json': JSON.stringify({ nightlies }, null, 2) + '\n' })
}

export async function restore(root, current, previous, record, keys = releaseKeys()) {
  requireNewVersion(current, previous)
  const files = {}
  if (previous) {
    const { body, signatures } = JSON.parse(record)
    assert.ok(verifies(keys, body, signatures), 'Invalid recovery signature')
    const saved = JSON.parse(body)
    assert.equal(saved.version, previous)
    for (const path of paths) {
      assert.ok(saved.files[path], path)
      files[path] = saved.files[path]
    }
  } else {
    Object.assign(files, pausedFeed('stable'))
    const manifest = JSON.parse(await load(join(root, site)))
    files[site] = JSON.stringify({ ...manifest, published: false, paused: true }, null, 2) + '\n'
    for (const path of casks) {
      const text = await load(join(root, path))
      const day = new Date().toISOString().slice(0, 10)
      files[path] = text.includes('disable!') ? text : text.replace('\n', `\n  disable! date: "${day}", because: "Stable downloads are paused"\n`)
    }
  }
  await writeFiles(root, files)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { VERSION: version, RESTORE: previous } = process.env
  if (process.argv[2] === 'save') {
    const snapshot = await archive('.', version, signingKeys())
    await writeFile(`dist/updates/install/${version}/recovery.json`, snapshot)
  } else if (process.argv[2] === 'pause-nightly') {
    await pauseNightly('.', version, JSON.parse(await load('existing-nightlies.json')))
  } else if (process.argv[2] === 'restore') {
    await restore('.', version, previous, previous && await load('recovery.json'))
  } else throw Error('Expected save or restore')
}
