// Decide whether a scheduled nightly has anything new to ship
// (docs/channels.md, "Nightly").
//
// A nightly builds only when main has commits since the last nightly and at
// least one of them changes a file that goes into a package. Docs, the site,
// Connect, dev scripts and the agent guides ship separately or not at all, so
// a day of only those changes publishes nothing. Any path not listed below
// counts as shipping, so a new folder is built until someone says otherwise.
//
// As a CLI it reads GitHub's compare API response
// (repos/{repo}/compare/{last nightly}...{sha}) on stdin and prints a GitHub
// Actions output:
//   gh api repos/OWNER/REPO/compare/v0.1.5-nightly.20261205.116...main |
//     node scripts/desktop/nightly-changes.mjs
import { pathToFileURL } from 'node:url'

// The compare API lists at most 300 changed files. A list that long may be
// cut short, so it always builds.
export const COMPARE_FILE_LIMIT = 300

const NOT_SHIPPED_DIRS = ['docs/', 'apps/site/', 'apps/connect/', 'scripts/dev/', '.devcontainer/']
const NOT_SHIPPED_FILES = new Set([
  'README.md',
  'AGENTS.md',
  'CLAUDE.md',
  'DESIGN.md',
  'SECURITY.md',
  '.github/pull_request_template.md',
  '.github/workflows/windows-security.yml',
])

export function ships(path) {
  return !NOT_SHIPPED_FILES.has(path) && !NOT_SHIPPED_DIRS.some((dir) => path.startsWith(dir))
}

export function nightlyChanges(compare) {
  if (compare?.status !== 'ahead')
    return { build: false, reason: `main is '${compare?.status ?? 'unknown'}' relative to the last nightly` }
  const files = (compare.files ?? []).flatMap((file) =>
    file.previous_filename ? [file.filename, file.previous_filename] : [file.filename])
  if ((compare.files ?? []).length >= COMPARE_FILE_LIMIT)
    return { build: true, reason: `${compare.files.length} files changed, more than the compare API lists` }
  const shipped = files.filter(ships)
  if (shipped.length === 0)
    return { build: false, reason: `${compare.total_commits} new commits, none of them change a package` }
  return { build: true, reason: `${shipped.length} shipped files changed, such as ${shipped[0]}` }
}

async function main() {
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  const { build, reason } = nightlyChanges(JSON.parse(input))
  console.error(reason)
  console.log(`build=${build}`)
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main()
