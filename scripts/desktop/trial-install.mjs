// Run the actual signed installer against a loopback mirror. No launchd or
// systemd changes, no access to the developer's home, no public feed writes.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { previousInstall } from './trial-previous.mjs'
import { releaseKeys, verifies } from './update-signing.mjs'

const run = promisify(execFile)
const root = resolve(process.argv[2] ?? 'dist/updates')
const channel = process.env.CHANNEL ?? 'stable'
const manifestPath = 'install/' + channel + '.json'
const data = await readFile(join(root, manifestPath))
const { version, targets } = JSON.parse(data)
assert.match(version, /^[0-9][a-z0-9.-]*$/)
const signaturePath = `install/${version}/${channel}.json.sig`
assert.ok(verifies(releaseKeys(), data, await readFile(join(root, signaturePath), 'utf8')))
const target = process.platform === 'darwin' ? (process.arch === 'arm64' ? 'macos-aarch64' : 'macos-x86_64') : 'linux-x86_64'
const items = targets[target]
const cli = join(root, items.installer.path)
assert.equal(createHash('sha256').update(await readFile(cli)).digest('hex'), items.installer.sha256)
await chmod(cli, 0o700)
const options = ['client', 'full', 'headless']
const allowed = new Set([manifestPath, signaturePath, ...options.map(option => items[option].path)])
const seen = new Set()
const candidate = { root, allowed }
let source = candidate
let corrupt = false
const server = createServer(async (req, res) => {
  const path = req.url.slice(1)
  if (!source.allowed.has(path)) return res.writeHead(404).end()
  if (source === candidate) seen.add(path)
  if (corrupt && path === signaturePath) return res.end('invalid')
  const file = join(source.root, path)
  res.setHeader('Content-Length', (await stat(file)).size)
  createReadStream(file).pipe(res)
})
const work = await mkdtemp(join(tmpdir(), 'hexbot-trial-'))
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const upgrades = []
  for (const prior of [process.env.PREVIOUS_NIGHTLY, process.env.PREVIOUS_STABLE].filter(Boolean)) {
    upgrades.push(await previousInstall(join(work, 'previous-' + upgrades.length), prior, target))
  }
  for (const option of options) {
    const home = join(work, option)
    const state = join(home, 'state')
    await mkdir(state, { recursive: true })
    const env = {
      PATH: process.env.PATH, HOME: home, HEXBOT_HOME: state, HEXBOT_SERVICE_ROOT: home,
      HEXBOT_SERVICE_NO_LOAD: '1', HEXBOT_INSTALL_APPS_DIR: join(home, 'Applications'),
      HEXBOT_INSTALL_OPT_DIR: join(home, 'opt'), HEXBOT_UPDATE_URL: `http://127.0.0.1:${server.address().port}`
    }
    const install = (...args) => run(cli, [...args, '--yes', '--json'], { env, timeout: 180_000, maxBuffer: 16 * 1024 * 1024 })
      .catch(error => {
        error.stdout = error.stdout?.slice(-1000) ?? ''
        throw error
      })
    await install('--' + channel, '--' + option)
    const receipt = await readFile(join(state, 'install.json'), 'utf8')
    const installed = JSON.parse(receipt)
    assert.equal(installed.version, version)
    assert.equal(installed.option, option)
    assert.equal(installed.channel, channel)
    await writeFile(join(state, 'test-data'), 'keep')
    corrupt = true
    await assert.rejects(install('--repair'), error => error.stdout.includes('not signed'))
    assert.equal(await readFile(join(state, 'install.json'), 'utf8'), receipt)
    corrupt = false
    await install('--repair')
    if (option === 'headless') {
      const result = await run(join(state, 'runtime/native-executable'), ['version'], { env })
      assert.equal(result.stdout.trim(), version)
    }
    await install('--uninstall')
    assert.equal(await readFile(join(state, 'test-data'), 'utf8'), 'keep')
    for (const previous of upgrades) {
      source = previous
      await install('--' + previous.channel, '--' + option)
      assert.equal(JSON.parse(await readFile(join(state, 'install.json'))).version, previous.version)
      source = candidate
      await install('--' + channel, '--' + option)
      const upgraded = JSON.parse(await readFile(join(state, 'install.json')))
      assert.equal(upgraded.version, version)
      assert.equal(upgraded.channel, channel)
      assert.equal(upgraded.option, option)
      assert.equal(await readFile(join(state, 'test-data'), 'utf8'), 'keep')
      await install('--uninstall')
      console.log(`${target} ${option}: upgraded ${previous.version} to ${version}, kept data`)
    }
    console.log(`${target} ${option} ${version}: installed, refused bad signature, repaired, uninstalled, kept data`)
    await rm(home, { recursive: true, force: true })
  }
  assert.deepEqual(seen, allowed)
} finally {
  server.close()
  await rm(work, { recursive: true, force: true })
}
