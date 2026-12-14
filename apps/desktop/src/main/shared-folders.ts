import { createHash, randomUUID } from 'node:crypto'
import { constants, realpathSync } from 'node:fs'
import { lstat, open, opendir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import policy from '../../../../backend/pi-runtime/credential-policy.json'

export interface SharedRoot {
  id: string
  path: string
  identity: string
  scope: string
}

export function scopeOf(token: string) {
  if (!token || typeof token !== 'string') throw new Error('Connect to a paired computer first.')
  return createHash('sha256').update(token).digest('hex')
}

function identity(stat: { dev: bigint; ino: bigint }) {
  if (!stat.ino) throw new Error('This file system cannot identify files.')
  return String(stat.dev) + ':' + String(stat.ino)
}

const changed = () => new Error('This folder changed. Choose it again on the computer sharing it.')
const privateFile = () => new Error('This file is private or protected.')
const inside = (parent: string, path: string) => {
  const part = relative(parent, path)
  return !part || (!part.startsWith('..' + sep) && part !== '..' && join(parent, part) === path)
}

export async function selectedRoot(path: string, token: string, privatePaths: string[]) {
  path = realpathSync.native(path)
  if (
    dirname(path) === path ||
    inside(path, homedir()) ||
    privatePaths.some(p => inside(path, p) || inside(p, path))
  )
    throw privateFile()
  const stat = await lstat(path, { bigint: true })
  if (!stat.isDirectory()) throw changed()
  return { id: randomUUID(), path, identity: identity(stat), scope: scopeOf(token) }
}

function protect(path: string, write: boolean) {
  const name = basename(path)
  const normalized = path.split(sep).join('/').toLowerCase() + '/'
  const protectedPaths = [
    ...policy.readDeny,
    ...policy.user,
    ...policy.write.deny,
    '.ssh',
    '.hexbot',
    '.hermes'
  ]
  if (
    new RegExp(policy.basename, 'i').test(name) ||
    (new RegExp(policy.secretFile, 'i').test(name) &&
      !new RegExp(policy.secretFileExample, 'i').test(name)) ||
    protectedPaths.some(p => normalized.includes('/' + p.toLowerCase() + '/')) ||
    (write && normalized.includes('.git/'))
  )
    throw privateFile()
}

// Check each directory separately. Verify the open handle before reading or
// truncating, including on Windows where O_NOFOLLOW isn't available.
async function directory(root: SharedRoot, parts: string[]) {
  let path = root.path
  const stat = await lstat(path, { bigint: true })
  if (!stat.isDirectory() || identity(stat) !== root.identity) throw changed()
  for (const part of parts) {
    path = join(path, part)
    if (!(await lstat(path)).isDirectory()) throw changed()
  }
  if (realpathSync.native(path) !== path) throw changed()
  return path
}

const limit = 256 * 1024
export async function folderAction(
  root: SharedRoot,
  args: Record<string, unknown>,
  still: () => void
) {
  const { operation, content } = args
  const listing = operation === 'list_folder'
  const write = operation === 'write_file'
  if (!listing && !write && operation !== 'read_file') throw privateFile()
  if (write && (typeof content !== 'string' || Buffer.byteLength(content) > limit))
    throw privateFile()
  if (typeof args.path !== 'string') throw privateFile()
  const parts = args.path ? args.path.split('/') : []
  if (
    parts.some(
      part =>
        !part ||
        /[\\:\x00-\x1f\u202a-\u202e\u2066-\u2069]|[. ]$/.test(part) ||
        /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)
    )
  )
    throw privateFile()
  const file = listing ? '' : parts.pop()
  if (!listing && !file) throw privateFile()
  const parent = await directory(root, parts)
  const path = file ? join(parent, file) : parent
  if (!inside(root.path, path)) throw changed()
  if (args.bypass !== true) protect(path, write)
  still()
  if (listing) {
    const entries = []
    for await (const entry of await opendir(path)) {
      if (entry.isDirectory()) entries.push(entry.name + '/')
      if (entry.isFile()) entries.push(entry.name)
      if (entries.length >= 1000) break
    }
    await directory(root, parts)
    still()
    return { entries: entries.sort() }
  }
  const before = await lstat(path, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
    if (write && e.code === 'ENOENT') return null
    throw e
  })
  if (before && (!before.isFile() || before.nlink !== 1n)) throw privateFile()
  const flags =
    (write ? constants.O_WRONLY : constants.O_RDONLY) |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0) |
    (before ? 0 : constants.O_CREAT | constants.O_EXCL)
  still()
  const handle = await open(path, flags, 0o600)
  try {
    const stat = await handle.stat({ bigint: true })
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      (before && identity(before) !== identity(stat)) ||
      identity(await lstat(path, { bigint: true })) !== identity(stat) ||
      realpathSync.native(path) !== path
    )
      throw changed()
    await directory(root, parts)
    still()
    if (write) {
      await handle.truncate(0)
      await handle.writeFile(content as string)
      return { written: true }
    }
    const data = Buffer.alloc(limit + 1)
    const { bytesRead } = await handle.read(data, 0, data.length, 0)
    if (bytesRead > limit || data.subarray(0, bytesRead).includes(0))
      throw new Error('Choose a text file up to 256 KiB.')
    still()
    return {
      content: new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, bytesRead))
    }
  } finally {
    await handle.close()
  }
}
