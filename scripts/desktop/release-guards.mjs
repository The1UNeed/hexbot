// A Stable cut may change only the version and its release notes after Nightly.
import { execFileSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
export const trialSeconds = 72 * 60 * 60

export function requireNewVersion(version, previous) {
  if (!stableVersion.test(version)) throw Error('Stable requires a plain X.Y.Z version')
  if (!previous) return
  if (!stableVersion.test(previous)) throw Error('Invalid previous Stable version')
  const parts = previous.split('.')
  for (const [i, part] of version.split('.').entries()) {
    if (BigInt(part) > BigInt(parts[i])) return
    if (part !== parts[i]) break
  }
  throw Error('Use a version above the last published Stable')
}

export function checkCut({ version, nightly, files, before, after, sourceTime, cutTime, notes }) {
  requireNewVersion(version)
  if (!/^v\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/.test(nightly)) throw Error('Select a published Nightly')
  if (!nightly.startsWith('v' + version + '-nightly.')) throw Error('Pick a Nightly from this release series')
  if (!(cutTime > sourceTime)) throw Error('The daemon needs a newer commit than the tested Nightly')
  if (!notes.trim() || /not published|planned next/i.test(notes)) throw Error('Finish the release notes first')
  if (after.version !== version || !isDeepStrictEqual({ ...before, version }, after) ||
      !files.length ||
      files.some(f => !['apps/desktop/package.json', `docs/releases/${version}.md`].includes(f))) {
    throw Error('Code changed after Nightly. Test it in a new Nightly before making the version and notes commit.')
  }
}

export function requireTrial(ready, now) {
  if (!Number.isSafeInteger(ready) || ready <= 0 || !Number.isSafeInteger(now) || now - ready < trialSeconds)
    throw Error('Stable needs 72 full hours after the signed packages passed their checks')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { VERSION: version, NIGHTLY_TAG: nightly, PREVIOUS: previous, READY: ready } = process.env
  if (process.argv[2] === 'promote') {
    requireTrial(Number(ready), Math.floor(Date.now() / 1000))
    requireNewVersion(version, previous)
  } else if (process.argv[2] === 'cut') {
    requireNewVersion(version, previous)
    if (!/^v\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/.test(nightly)) throw Error('Missing Nightly tag')
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
    const ref = `refs/tags/${nightly}`
    git('merge-base', '--is-ancestor', ref, 'HEAD')
    checkCut({
      version, nightly,
      files: git('diff', '--name-only', ref, 'HEAD').split('\n'),
      before: JSON.parse(git('show', ref + ':apps/desktop/package.json')),
      after: JSON.parse(readFileSync('apps/desktop/package.json', 'utf8')),
      sourceTime: Number(git('log', '-1', '--format=%ct', ref)),
      cutTime: Number(git('log', '-1', '--format=%ct')),
      notes: readFileSync(`docs/releases/${version}.md`, 'utf8')
    })
  } else throw Error('Expected cut or promote')
}
