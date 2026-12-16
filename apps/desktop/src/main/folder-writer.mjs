// Only use single names relative to the pinned working directory for mutation.
// A rename or a substituted symlink in the absolute path cannot redirect a save.
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  gitDirectory,
  within,
  workspaceProtected
} from '../../../../backend/pi-runtime/isolation.ts'

const port = process.parentPort
const receive = fn => port ? port.once('message', event => fn(event.data)) : process.once('message', fn)
const send = value => port ? port.postMessage(value) : process.send(value)
const finish = () => port ? process.exit() : process.disconnect()

const stat = name => fs.lstatSync(name, { bigint: true, throwIfNoEntry: false })
const identity = entry => (entry ? entry.dev + ':' + entry.ino : null)

function writable(root, parent, file) {
  const path = join(parent, file)
  for (let dir = parent; dirname(dir) !== dir; dir = dirname(dir)) {
    if (gitDirectory(dir)) return false
  }
  const scan = workspaceProtected(root === parent ? [root] : [root, parent])
  return (
    !scan.failure &&
    !scan.exhausted &&
    !scan.git.some(target => within(path, [target]) || within(target, [path]))
  )
}

receive(({ root, rootId, parent, id, file, content, previous, bypass }) => {
  const pinned = () =>
    identity(stat(root)) === rootId &&
    identity(stat('.')) === id &&
    identity(stat(parent)) === id &&
    fs.realpathSync.native(parent) === parent

  // A writable directory permits renaming over a read-only file. Require
  // permission on the original, too, without truncating or following a link.
  let mode
  const current = () => {
    if (!pinned()) return false
    const entry = stat(file)
    if (!previous) return !entry
    if (!entry?.isFile() || entry.nlink !== 1n || identity(entry) !== previous) return false
    const { O_WRONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants
    const fd = fs.openSync(file, O_WRONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0))
    try {
      const opened = fs.fstatSync(fd, { bigint: true })
      mode = Number(opened.mode & 0o777n)
      return identity(opened) === previous && opened.nlink === 1n && (mode & 0o222) !== 0
    } finally {
      fs.closeSync(fd)
    }
  }
  const temp = '.hexbot-' + randomUUID()
  let staged
  const cleanup = () => {
    if (staged && identity(stat(temp)) === staged) fs.unlinkSync(temp)
  }
  const failed = error => {
    if (error.code === 'EACCES' || error.code === 'EPERM') send('permission')
  }
  process.once(port ? 'exit' : 'disconnect', cleanup)
  try {
    if (
      basename(file) !== file ||
      !pinned() ||
      (!bypass && !writable(root, parent, file)) ||
      !current()
    ) {
      send('protected')
      finish()
      return
    }
    const fd = fs.openSync(temp, 'wx', 0o600)
    try {
      staged = identity(fs.fstatSync(fd, { bigint: true }))
      fs.writeFileSync(fd, content)
      if (previous && process.platform !== 'win32') fs.fchmodSync(fd, mode)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    receive(action => {
      try {
        if (action !== 'commit' || !current() || identity(stat(temp)) !== staged) return
        if (previous) fs.renameSync(temp, file)
        else fs.linkSync(temp, file)
        send('done')
      } catch (error) {
        failed(error)
      } finally {
        cleanup()
        finish()
      }
    })
    send('ready')
  } catch (error) {
    failed(error)
    cleanup()
    finish()
  }
})
