import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)
const release = await readFile(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8')
const job = release.match(/^  android:\n([\s\S]*?)(?=^  \w+:)/m)?.[1]
const step = name => job.split(/^      - /m).find(text => text.startsWith(`name: ${name}\n`))
const script = name => step(name).split('        run: |\n')[1].replace(/^          /gm, '')
const version = '0.1.6-nightly.20270102.150'
const digest = 'ab'.repeat(32)

async function sandbox(t) {
  const root = await mkdtemp(join(tmpdir(), 'hexbot-android-release-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'bin'))
  return root
}

test('only a checked nightly builds the APK, and only once a certificate is pinned', () => {
  assert.match(job, /needs: \[preflight, check\]/)
  const enabled = new Function('needs', 'vars', `return (${job.match(/^    if: (.+)$/m)[1]})`)
  const pinned = { ANDROID_CERT_SHA256: digest }
  for (const [channel, build, vars, expected] of [
    ['nightly', 'true', pinned, true],
    ['nightly', 'true', { ANDROID_CERT_SHA256: '' }, false],
    ['nightly', 'false', pinned, false],
    ['stable', 'true', pinned, false]
  ])
    assert.equal(enabled({ preflight: { outputs: { channel, build } } }, vars), expected, `${channel}, build=${build}`)
})

test('publishing waits for the APK but does not require it', () => {
  const publish = release.match(/^  publish:\n([\s\S]*?)(?=^    steps:)/m)[1]
  assert.match(publish, /needs: \[.*\bandroid\b.*\]/)
  assert.match(publish, /!cancelled\(\)/)
  assert.doesNotMatch(publish, /needs\.android/)
})

test('the APK is built locally with the apk profile, never without its Firebase file', async t => {
  const root = await sandbox(t)
  await writeFile(join(root, 'bin/pnpm'), `#!/bin/sh\necho "$@" >> ${join(root, 'calls')}\n`, { mode: 0o755 })
  const options = { cwd: root, env: { PATH: `${join(root, 'bin')}:/usr/bin:/bin`, RUNNER_TEMP: root, VERSION: version } }
  const build = script('Build the APK on this runner')
  await assert.rejects(run('bash', ['-e', '-c', build], options), error => /google-services\.json is missing/.test(error.stdout))
  await writeFile(join(root, 'google-services.json'), '{}')
  await run('bash', ['-e', '-c', build], options)
  assert.equal(
    (await readFile(join(root, 'calls'), 'utf8')).trim(),
    `exec eas build --platform android --profile apk --local --non-interactive --output ${root}/android/Hexbot-${version}-android.apk`
  )
  const eas = JSON.parse(await readFile(new URL('../../apps/mobile/eas.json', import.meta.url), 'utf8'))
  assert.deepEqual(eas.build.apk, { extends: 'production', android: { buildType: 'apk' } })
})

test('an APK signed with another key, or unsigned, is refused', async t => {
  const root = await sandbox(t)
  const tools = join(root, 'build-tools/37.0.0')
  await mkdir(tools, { recursive: true })
  const check = (expected, output, code = 0) => writeFile(join(tools, 'apksigner'), `#!/bin/sh\necho '${output}'\nexit ${code}\n`, { mode: 0o755 })
    .then(() => run('bash', ['-e', '-c', script('Check the signing certificate')], {
      env: { PATH: process.env.PATH, ANDROID_HOME: root, RUNNER_TEMP: root, VERSION: version, EXPECTED: expected }
    }))
  const signed = `Signer #1 certificate SHA-256 digest: ${digest}`
  await check(digest, signed)
  // keytool and Expo print the fingerprint in this form.
  await check(digest.toUpperCase().match(/../g).join(':'), signed)
  await assert.rejects(check('cd'.repeat(32), signed), error => /not ANDROID_CERT_SHA256/.test(error.stdout))
  await assert.rejects(check(digest, 'no certificates'))
  await assert.rejects(check(digest, 'DOES NOT VERIFY', 1))
})

test('google-services.json, once added, belongs to this app', async () => {
  const { default: config } = await import('../../apps/mobile/app.config.ts')
  const file = await readFile(new URL('../../apps/mobile/google-services.json', import.meta.url), 'utf8').catch(() => null)
  if (file === null) return
  const packages = JSON.parse(file).client.map(client => client.client_info.android_client_info.package_name)
  assert.ok(packages.includes(config.android.package))
})
