import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { COMPARE_FILE_LIMIT, nightlyChanges, ships } from './nightly-changes.mjs'

const script = join(dirname(fileURLToPath(import.meta.url)), 'nightly-changes.mjs')
const compare = (...filenames) => ({
  status: 'ahead',
  total_commits: filenames.length,
  files: filenames.map((filename) => (typeof filename === 'string' ? { filename } : filename)),
})

test('packages, the bundled skills and the release graph ship', () => {
  for (const path of [
    'backend/hexbot-core/src/runtime.rs',
    'backend/pi-runtime/extension.ts',
    'apps/web/src/app/App.tsx',
    'apps/mobile/src/core/useMobile.ts',
    'apps/desktop/package.json',
    'apps/shared/src/index.ts',
    'skills/hexbot/SKILL.md',
    'scripts/desktop/dist.mjs',
    '.github/workflows/release.yml',
    '.github/workflows/ci.yml',
    'pnpm-lock.yaml',
    'LICENSE',
    'NOTICE',
    'SOUL.md',
    'docsearch/index.ts',
    'a-new-folder/file.ts',
  ])
    assert.equal(ships(path), true, path)
})

test('docs, the site, Connect, dev scripts and the agent guides do not ship', () => {
  for (const path of [
    'docs/channels.md',
    'docs/releases/0.1.5.md',
    'apps/site/public/install.sh',
    'apps/connect/src/app/page.tsx',
    'scripts/dev/run.mjs',
    '.devcontainer/devcontainer.json',
    'README.md',
    'AGENTS.md',
    'CLAUDE.md',
    'DESIGN.md',
    'SECURITY.md',
    '.github/pull_request_template.md',
    '.github/workflows/windows-security.yml',
  ])
    assert.equal(ships(path), false, path)
})

test('a nightly builds only when main is ahead with a shipped change', () => {
  assert.equal(nightlyChanges(compare('docs/api.md', 'apps/web/src/main.tsx')).build, true)
  assert.equal(nightlyChanges(compare('docs/api.md', 'apps/site/src/pages/index.astro')).build, false)
  assert.equal(nightlyChanges({ status: 'identical', total_commits: 0, files: [] }).build, false)
  assert.equal(nightlyChanges({ status: 'behind', total_commits: 0, files: [] }).build, false)
  assert.equal(nightlyChanges({}).build, false)
})

test('a file moved out of a package counts as a shipped change', () => {
  const moved = compare({ filename: 'docs/old-notes.md', previous_filename: 'skills/hexbot/notes.md' })
  assert.equal(nightlyChanges(moved).build, true)
})

test('a file list the compare API may have cut short always builds', () => {
  const many = Array.from({ length: COMPARE_FILE_LIMIT }, (_, i) => `docs/page-${i}.md`)
  assert.equal(nightlyChanges(compare(...many)).build, true)
})

test('the CLI prints the GitHub Actions output', async () => {
  const run = (input) =>
    new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [script], (error, stdout) => (error ? reject(error) : resolve(stdout)))
      child.stdin.end(JSON.stringify(input))
    })
  assert.equal(await run(compare('backend/hexbot-core/src/rooms.rs')), 'build=true\n')
  assert.equal(await run(compare('docs/rooms.md')), 'build=false\n')
})
