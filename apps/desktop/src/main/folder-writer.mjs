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

process.once('message', ({ root, parent, id, file, content, previous, bypass }) => {
  const current = () => {
    const entry = stat(file)
    return (
      identity(stat('.')) === id &&
      identity(stat(parent)) === id &&
      fs.realpathSync.native(parent) === parent &&
      identity(entry) === previous &&
      (!entry || (entry.isFile() && entry.nlink === 1n))
    )
  }
  const temp = '.hexbot-' + randomUUID()
  let staged
  const cleanup = () => {
    if (staged && identity(stat(temp)) === staged) fs.unlinkSync(temp)
  }
  process.once('disconnect', cleanup)
  try {
    if (
      basename(file) !== file ||
      identity(stat('.')) !== id ||
      (!bypass && !writable(root, parent, file)) ||
      !current()
    ) {
      process.send('protected')
      process.disconnect()
      return
    }
    const fd = fs.openSync(temp, 'wx', 0o600)
    try {
      staged = identity(fs.fstatSync(fd, { bigint: true }))
      fs.writeFileSync(fd, content)
      if (previous && process.platform !== 'win32')
        fs.fchmodSync(fd, Number(stat(file).mode & 0o777n))
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    process.once('message', action => {
      try {
        if (action !== 'commit' || !current() || identity(stat(temp)) !== staged) return
        if (previous) fs.renameSync(temp, file)
        else fs.linkSync(temp, file)
        process.send('done')
      } finally {
        cleanup()
        process.disconnect()
      }
    })
    process.send('ready')
  } catch {
    cleanup()
    process.disconnect()
  }
})
