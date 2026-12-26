// Only the reviewed candidate publishes Stable. Nightly follows the latest
// published Stable, even while the checkout holds a pending release.
import { requireNewVersion } from './release-guards.mjs'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/

export function nightlyBase(packageVersion) {
  const match = SEMVER.exec(packageVersion)
  if (!match) throw new Error(`apps/desktop/package.json version "${packageVersion}" is not SemVer`)
  const [, major, minor, patch, suffix] = match
  return suffix ? `${major}.${minor}.${patch}` : `${major}.${minor}.${Number(patch) + 1}`
}

export function resolveRelease({ channel, packageVersion, ref, date = new Date(), runNumber, publishedVersion }) {
  if (channel === 'nightly') {
    const day = date.toISOString().slice(0, 10).replaceAll('-', '')
    if (!Number.isInteger(runNumber) || runNumber < 1)
      throw new Error('A nightly needs the workflow run number')
    // An empty release list means the first Stable is still in testing.
    const base = publishedVersion === '' ? packageVersion.split('-')[0] : nightlyBase(publishedVersion ?? packageVersion)
    const version = `${base}-nightly.${day}.${runNumber}`
    return { channel, version, tag: `v${version}`, prerelease: true, latest: false }
  }
  if (channel !== 'stable') throw new Error(`Unknown channel "${channel}". Use stable or nightly.`)
  if (ref !== 'refs/heads/main') throw Error('Stable candidates must run on main')
  requireNewVersion(packageVersion, publishedVersion)
  return { channel, version: packageVersion, tag: `v${packageVersion}`, prerelease: false, latest: true }
}

// Product names carry the channel so builds can be told apart and installed
// side by side. The [alpha] suffix stays until the first 1.0 release.
export function productName(channel, version, client = false) {
  const base = client ? 'Hexbot Client' : 'Hexbot'
  if (channel === 'nightly') return `${base} Nightly`
  if (channel === 'dev') return `${base} (dev)`
  return version.startsWith('0.') ? `${base} [alpha]` : base
}

export function appId(channel, client = false) {
  if (!['stable', 'nightly', 'dev'].includes(channel)) throw new Error(`Unknown channel "${channel}"`)
  const base = client ? 'app.hexbot.client' : 'app.hexbot.desktop'
  return channel === 'stable' ? base : `${base}.${channel}`
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const option = name => {
    const index = args.indexOf(name)
    return index === -1 ? undefined : args[index + 1]
  }
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  const packageVersion = JSON.parse(
    await readFile(resolve(repositoryRoot, 'apps/desktop/package.json'), 'utf8')
  ).version
  const release = resolveRelease({
    channel: option('--channel'),
    publishedVersion: option('--published'),
    packageVersion,
    ref: option('--ref') ?? process.env.GITHUB_REF,
    runNumber: Number(option('--run-number') ?? process.env.GITHUB_RUN_NUMBER)
  })
  for (const [key, value] of Object.entries(release)) console.log(`${key}=${value}`)
}
