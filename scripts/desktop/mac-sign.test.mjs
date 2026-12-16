import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import macSign from '../../apps/desktop/scripts/mac-sign.cjs'
import afterPack from '../../apps/desktop/scripts/after-pack.cjs'

const run = promisify(execFile)

test('custom signing scopes its exceptions to bundled Node and the daemon', async () => {
  const app = '/build/Hexbot.app'
  let calls = 0
  await macSign.default({
    app, identity: 'certificate hash',
    optionsForFile: () => ({ hardenedRuntime: true, entitlements: 'app.plist', timestamp: true })
  }, {
    platformSpecificBuildOptions: { sign: 'custom-sign.cjs' },
    doSign: async (options, config, identity) => {
      calls++
      assert.equal(config.sign, null)
      assert.equal(identity.name, 'certificate hash')
      for (const file of [app, join(app, 'Contents/Frameworks/Helper.app')]) {
        assert.equal(options.optionsForFile(file).entitlements, 'app.plist')
      }
      // Only the daemon loads Voice's engines, which another team signed.
      const core = options.optionsForFile(join(app, 'Contents/Resources/hexbot-native/hexbot-core'))
      assert.equal(core.hardenedRuntime, true)
      assert.match(await readFile(core.entitlements, 'utf8'), /disable-library-validation/)
      assert.doesNotMatch(await readFile(resolve('apps/desktop/entitlements.mac.plist'), 'utf8'), /disable-library-validation/)
      const node = options.optionsForFile(join(app, 'Contents/Resources/hexbot-native/node'))
      assert.equal(node.hardenedRuntime, true)
      assert.equal(node.timestamp, true)
      assert.match(await readFile(node.entitlements, 'utf8'), /allow-unsigned-executable-memory/)
      assert.doesNotMatch(await readFile(resolve('apps/desktop/entitlements.mac.plist'), 'utf8'), /allow-unsigned-executable-memory/)
    }
  })
  assert.equal(calls, 1)
})

test('ad-hoc Electron bundles are signed after disabling Node entry points', { skip: process.platform !== 'darwin' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'hexbot-adhoc-app-'))
  const certificate = process.env.CSC_LINK
  const identity = process.env.CSC_NAME
  delete process.env.CSC_LINK
  delete process.env.CSC_NAME
  t.after(async () => {
    if (certificate !== undefined) process.env.CSC_LINK = certificate
    if (identity !== undefined) process.env.CSC_NAME = identity
    await rm(root, { recursive: true, force: true })
  })
  const require = createRequire(new URL('../../apps/desktop/package.json', import.meta.url))
  const electron = require('electron')
  const app = join(root, 'Hexbot.app')
  await cp(resolve(dirname(electron), '../..'), app, { recursive: true, verbatimSymlinks: true })
  await afterPack.default({ electronPlatformName: 'darwin', appOutDir: root, packager: { appInfo: { productFilename: 'Hexbot' } } })
  const details = await run('codesign', ['-dv', app])
  assert.doesNotMatch(details.stderr, /flags=.*\bruntime\b/)
  await run('codesign', ['--verify', '--deep', '--strict', app])
})

test('a branch with a pull request runs CI once, not once per event', async () => {
  for (const workflow of ['ci.yml', 'windows-security.yml']) {
    const source = await readFile(new URL(`../../.github/workflows/${workflow}`, import.meta.url), 'utf8')
    assert.match(source, /^  push:\n    branches: \[main\]\n/m, workflow)
    assert.match(source, /^  pull_request:/m, workflow)
  }
})

test('release actions cannot use mutable third-party refs', async () => {
  for (const workflow of ['ci.yml', 'release.yml']) {
    const source = await readFile(new URL(`../../.github/workflows/${workflow}`, import.meta.url), 'utf8')
    for (const [, owner, ref] of source.matchAll(/uses:\s+([^\s/]+)\/[^\s@]+@([^\s]+)/g)) {
      if (owner !== 'actions') assert.match(ref, /^[a-f0-9]{40}$/)
    }
  }
})

test('electron-builder applies the custom entitlements to signed app contents', { skip: process.platform !== 'darwin' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'hexbot-custom-sign-'))
  try {
    const require = createRequire(new URL('../../apps/desktop/package.json', import.meta.url))
    const builderRequire = createRequire(require.resolve('electron-builder'))
    const { MacPackager } = builderRequire('app-builder-lib')
    const app = join(root, 'Hexbot.app')
    await cp(resolve(dirname(require('electron')), '../..'), app, { recursive: true, verbatimSymlinks: true })
    const native = join(app, 'Contents/Resources/hexbot-native')
    await mkdir(native)
    await cp(process.execPath, join(native, 'node'))
    await cp(process.execPath, join(native, 'hexbot-core'))
    await run('sh', ['backend/hexbot-core/assets/build-computer-use.sh', native, process.arch])
    await macSign.default({
      app, platform: 'darwin', identity: '-', identityValidation: false,
      version: require('electron/package.json').version, preAutoEntitlements: false,
      optionsForFile: () => ({ hardenedRuntime: true, entitlements: resolve('apps/desktop/entitlements.mac.plist') })
    }, {
      doSign: MacPackager.prototype.doSign,
      appInfo: { type: 'module' },
      info: { getWorkspaceRoot: async () => root },
      platformSpecificBuildOptions: {}
    })
    const helper = join(native, 'Hexbot Computer Use.app')
    const program = join(helper, 'Contents/MacOS/Hexbot Computer Use')
    await assert.rejects(run(program, ['--stdio'], { timeout: 5000 }), { code: 1 })
    const permissions = await run(program, ['--permissions'])
    assert.match(permissions.stdout, /^(ready|Allow Hexbot Computer Use in )/)
    // The fixture's adjacent daemon is a copy of Node. Verify the signed
    // helper can run its embedded script without any screen or input access.
    const { stdout } = await run(join(native, 'hexbot-core'), ['-e', `
      const input = JSON.stringify({ id: 1, method: 'initialize', params: {} }) + '\\n'
      process.stdout.write(require('node:child_process').execFileSync(process.argv[1], ['--stdio'], { input }))
    `, program], { timeout: 10000 })
    assert.equal(JSON.parse(stdout).result.serverInfo.name, 'Hexbot Computer Use')
    for (const [file, unsignedMemory, anyLibrary] of [[app, false, false], [helper, false, false], [join(native, 'node'), true, false],
      [join(native, 'hexbot-core'), false, true], [join(app, 'Contents/Frameworks/Electron Helper.app'), false, false]]) {
      const details = await run('codesign', ['-dv', file])
      assert.match(details.stderr, /flags=.*\bruntime\b/)
      const entitlements = await run('codesign', ['-d', '--entitlements', ':-', file])
      if (file === helper) assert.doesNotMatch(entitlements.stdout, /com\.apple\.security/)
      assert.equal(/<key>com\.apple\.security\.cs\.allow-unsigned-executable-memory<\/key>\s*<true\s*\/>/.test(entitlements.stdout), unsignedMemory)
      assert.equal(/<key>com\.apple\.security\.cs\.disable-library-validation<\/key>\s*<true\s*\/>/.test(entitlements.stdout), anyLibrary)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('CI gates releases on all Pi tests, macOS Rust tests and staged runtime sessions', async () => {
  const ci = await readFile(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const release = await readFile(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8')
  assert.match(ci, /name: Rust daemon and Pi integration \(ubuntu-24\.04\)/)
  const macos = ci.match(/^  macos:\n([\s\S]*?)(?=^  [a-z-]+:$)/m)?.[1]
  assert(macos, 'Missing the macOS job')
  assert.match(macos, /runs-on: macos-latest/)
  assert.match(macos, /working-directory: backend\/hexbot-core\n\s+run: cargo test --locked --no-fail-fast/)
  assert.match(macos, /node --test \.\.\/pi-runtime\/\*\.test\.mjs/)
  assert.match(macos, /cargo test --locked --manifest-path backend\/hexbot-installer\/Cargo\.toml/)
  assert.match(macos, /run e2e:lifecycle/)
  assert.match(ci, /node --test \.\.\/pi-runtime\/\*\.test\.mjs/)
  assert.match(ci, /HEXBOT_TEST_PI="\$GITHUB_WORKSPACE\/apps\/desktop\/resources\/hexbot-native\/pi\/hexbot-pi" cargo test .*--test runtime -- --ignored/)
  assert.match(release, /uses: \.\/\.github\/workflows\/ci\.yml/)
  assert.match(release, /HEXBOT_PACKAGED_TEST_DIR=.*node --test scripts\/desktop\/runtime-signing\.test\.mjs/)
})
