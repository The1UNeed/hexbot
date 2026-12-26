import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { checkCut, requireNewVersion, requireTrial, trialSeconds } from './release-guards.mjs'
import { archive, pauseNightly, restore } from './release-recovery.mjs'
import { pointers } from './release-health.mjs'
import { testKey, testPublicKey } from './update-signing.mjs'

test('a candidate is only the tested Nightly plus the version and finished notes', () => {
  const cut = {
    version: '0.1.5', nightly: 'v0.1.5-nightly.20261223.136', sourceTime: 1, cutTime: 2,
    before: { version: '0.1.5-alpha.1', name: 'app' }, after: { version: '0.1.5', name: 'app' },
    files: ['apps/desktop/package.json', 'docs/releases/0.1.5.md'], notes: 'First Stable'
  }
  checkCut(cut)
  checkCut({ ...cut, before: cut.after, files: ['docs/releases/0.1.5.md'] })
  for (const change of [
    { files: [] }, { nightly: 'v0.1.4-nightly.20261123.108' },
    { cutTime: 1 }, { cutTime: 0 }, { notes: 'Not published' }, { notes: ' ' },
    { files: [...cut.files, 'apps/desktop/src/main/index.ts'] },
    { after: { ...cut.after, scripts: { build: 'other' } } },
    { version: '0.1.5-beta.1' }, { nightly: 'v0.1.4' }
  ]) assert.throws(() => checkCut({ ...cut, ...change }))
})

test('Stable requires the full trial and a strictly higher version even on a rerun', () => {
  for (const ready of [0, -1, undefined, NaN, 2]) assert.throws(() => requireTrial(ready, trialSeconds + 1))
  requireTrial(1, 1 + 72 * 3600)
  assert.throws(() => requireTrial(1, 72 * 3600))
  requireNewVersion('0.1.10', '0.1.9')
  requireNewVersion('0.2.0', '0.1.10')
  for (const previous of ['0.1.5', '0.1.10', '0.2.0', 'bad']) assert.throws(() => requireNewVersion('0.1.5', previous))
})

test('withdrawal keeps a non-404 stop on the first release and restores only authentic earlier offers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hexbot-withdraw-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const site = 'apps/site/public/downloads/manifest.json'
  const feeds = pointers('stable').map(p => 'dist/updates/' + p)
  assert.equal(new Set(feeds).size, 8)
  const files = [site, ...feeds, 'packaging/homebrew/hexbot.rb', 'packaging/homebrew/hexbot-client.rb']
  for (const path of files) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), path.endsWith('.rb') ? 'cask "test" do\nend\n' : '{"version":"0.1.5","published":true}')
  }
  const saved = await archive(root, '0.1.5', [testKey()])
  await restore(root, '0.1.5')
  const load = path => readFile(join(root, path), 'utf8')
  assert.equal(JSON.parse(await load(site)).paused, true)
  for (const path of feeds) assert.match(await load(path), /paused/)
  assert.match(await load(files.at(-1)), /disable!/)
  for (const [version, record] of [['0.1.5', saved], ['0.1.4', saved], ['0.1.5', saved.replace('published', 'modified')]]) {
    await assert.rejects(restore(root, version === '0.1.5' && record === saved ? '0.1.5' : '0.1.6', version, record, [testPublicKey()]))
  }
  await restore(root, '0.1.6', '0.1.5', saved, [testPublicKey()])
  assert.equal(JSON.parse(await load(site)).published, true)
  assert.doesNotMatch(await load(files.at(-1)), /disable!/)
  for (const path of feeds) assert.equal(JSON.parse(await load(path)).version, '0.1.5')
})

test('a pause removes only the selected Nightly and leaves Stable alone', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hexbot-hold-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const version = '0.1.6-nightly.20261231.144'
  const previous = { version: '0.1.6-nightly.20261230.143' }
  const index = { nightlies: [{ version }, previous] }
  await assert.rejects(pauseNightly(root, previous.version, index))
  await pauseNightly(root, version, index)
  const load = path => readFile(join(root, 'dist', path), 'utf8')
  assert.deepEqual(JSON.parse(await load('nightlies.json')).nightlies, [previous])
  for (const path of pointers('nightly')) assert.match(await load('updates/' + path), /paused/)
  await assert.rejects(load('updates/install/stable.json'), { code: 'ENOENT' })
})

test('only a reviewed candidate can promote Stable, Nightly still ships independently', async () => {
  const source = await readFile(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /^  push:/m)
  assert.match(source, /environment: stable/)
  assert.match(source, /release-guards.mjs promote/)
  assert.match(source, /candidate-files.sh verify/)
  const publish = source.split('\n  publish:\n')[1].split('\n  withdraw:\n')[0]
  const condition = publish.split('if: >-')[1].split('concurrency:')[0].trim()
  const allowed = new Function('needs', 'cancelled', 'return ' + condition)
  for (const channel of ['stable', 'nightly']) {
    for (const state of ['success', 'skipped', 'failure', 'cancelled']) {
      const ok = { result: 'success' }
      const needs = { preflight: { ...ok, outputs: { channel } }, build: ok, installer: ok, trial: { result: state }, 'mac-trial': { result: state }, approval: { result: state } }
      assert.equal(allowed(needs, () => false), channel === 'nightly' || state === 'success')
      assert.equal(allowed(needs, () => true), false)
      assert.equal(allowed({ ...needs, build: { result: 'failure' } }, () => false), false)
    }
  }
})
