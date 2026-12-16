import { fork } from 'node:child_process'
import { utilityProcess } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { constants, realpathSync } from 'node:fs'
import { lstat, open, opendir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import {
  credentialPolicy as policy,
  fold,
  policyRoots,
  realRoot
} from '../../../../backend/pi-runtime/isolation'
import writer from './folder-writer.mjs?modulePath'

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

// Missing leaves have no on-disk spelling. On macOS compare decomposed
// names conservatively, including case expansions such as ẞ → ß → SS.
const policyPath = (path: string) =>
  process.platform === 'darwin'
    ? path.normalize('NFD').toLowerCase().toUpperCase().normalize('NFD')
    : fold(path)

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
    (write &&
      (normalized.includes('.git/') ||
        normalized.includes('/node_modules/') ||
        policy.write.fileDeny.some(p => normalized.startsWith(p + '/'))))
  )
    throw privateFile()

  // A home credential store may point to an ordinary-looking directory
  // inside the selected project. Compare its target as well as its name.
  const destination = policyPath(realRoot(path))
  const roots = write ? [...protectedPaths, ...policy.write.fileDeny] : protectedPaths
  for (const root of roots.flatMap(policyRoots)) {
    let target = root
    try {
      target = realRoot(root)
    } catch {
      // Keep the named denial for unreadable or looping links.
    }
    if (inside(policyPath(target), destination)) throw privateFile()
  }
}

// Retain the identity of the exact directory that passed the walk.
async function directory(root: SharedRoot, parts: string[]) {
  let path = root.path
  let stat = await lstat(path, { bigint: true })
  if (!stat.isDirectory() || identity(stat) !== root.identity) throw changed()
  for (const part of parts) {
    path = join(path, part)
    stat = await lstat(path, { bigint: true })
    if (!stat.isDirectory()) throw changed()
  }
  if (realpathSync.native(path) !== path) throw changed()
  return { path, id: identity(stat) }
}

// The operating system pins cwd for the lifetime of this write. Keep the
// Electron process in its own directory. Check consent again before commit.
async function replaceFile(parent: string, request: object, still: () => void) {
  // Packaged Macs disable Electron's RunAsNode fuse. The utility process
  // still pins the directory, and can only run the bundled writer.
  const child = process.platform === 'darwin' && process.type === 'browser'
    ? utilityProcess.fork(writer, [], { cwd: parent, stdio: 'ignore' })
    : fork(writer, [], {
        cwd: parent,
        execArgv: [],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc']
      })
  const send = (value: object | string) =>
    'postMessage' in child ? child.postMessage(value) : child.send(value)
  return new Promise<{ written: true }>((resolve, reject) => {
    const timer = setTimeout(() => child.kill(), 30_000)
    let committed = false
    const finished = () => {
      clearTimeout(timer)
      if (committed) resolve({ written: true })
      else reject(changed())
    }
    if ('postMessage' in child) {
      child.once('error', () => reject(changed()))
      child.once('exit', finished)
    } else {
      child.once('error', reject)
      child.once('close', finished)
    }
    child.on('message', message => {
      if (message === 'done') committed = true
      else if (message === 'ready') {
        try {
          still()
          send('commit')
        } catch (error) {
          send('cancel')
          reject(error)
        }
      } else if (message === 'permission')
        reject(new Error('This computer does not allow writing this file.'))
      else reject(privateFile())
    })
    send(request)
  })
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
  const { path: parent, id } = await directory(root, parts)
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
  still()
  if (write) {
    if (process.platform === 'win32' && args.bypass !== true)
      throw new Error('Shared folders on Windows are read-only in Auto and Manual.')
    return replaceFile(
      parent,
      {
        root: root.path,
        rootId: root.identity,
        parent,
        id,
        file,
        content,
        bypass: args.bypass === true,
        previous: before && identity(before)
      },
      still
    )
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const handle = await open(path, flags)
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
