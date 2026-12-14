import {
  chmod,
  mkdtemp,
  mkdir,
  symlink,
  link,
  readFile,
  rename,
  rm,
  writeFile
} from 'node:fs/promises'
import { mkdirSync, renameSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { selectedRoot, folderAction } from './shared-folders'
import { ThisComputer, type ComputerHost } from './computer'

let temp: string
let path: string
beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), 'hexbot-share-'))
  path = join(temp, 'Notes')
  await mkdir(join(path, 'child'), { recursive: true })
})
afterEach(async () => {
  await rm(temp, { recursive: true, force: true })
})

it('keeps a folder with its pairing across restarts and stops it with the tray', async () => {
  const load = () => {
    const app = new ThisComputer(join(temp, 'share.json'), {
      confirm: async () => false,
      changed() {},
      acting() {}
    } as ComputerHost)
    Object.assign(app, { desktopTarget: async () => ({ target: null, note: null }) })
    return app
  }
  const first = load()
  const root = await first.pickFolder('one', async () => path, [])
  const app = load()
  expect(app.folders('one')).toEqual([{ id: root, name: 'Notes' }])
  expect(app.folders('two')).toEqual([])
  const args = {
    root,
    path: 'child/new.txt',
    operation: 'write_file',
    content: 'hello',
    bypass: process.platform === 'win32'
  }
  await expect(app.run({ kind: 'folder', token: 'two', args })).rejects.toThrow()
  await app.run({ kind: 'folder', token: 'one', args })
  expect(await readFile(join(path, args.path), 'utf8')).toBe('hello')
  await app.stop()
  expect(load().folders('one')).toEqual([])
  await expect(app.run({ kind: 'folder', token: 'one', args })).rejects.toThrow()
})

it('rejects links, protected files, escapes and a replacement root', async () => {
  const root = await selectedRoot(path, 'one', [])
  const read = (path: string) => folderAction(root, { operation: 'read_file', path }, () => {})
  const write = (path: string) =>
    folderAction(root, { operation: 'write_file', path, content: 'changed' }, () => {})
  await writeFile(join(temp, 'outside'), 'private')
  await writeFile(join(path, '.env'), 'secret')
  await link(join(temp, 'outside'), join(path, 'hard'))
  await symlink(temp, join(path, 'back'), 'junction')
  for (const name of [
    '../outside',
    'back/outside',
    'hard',
    '.env',
    '/outside',
    'C:/outside',
    'child\\..\\outside'
  ]) {
    await expect(read(name)).rejects.toThrow()
  }
  await expect(write('back/outside')).rejects.toThrow()
  expect(await readFile(join(temp, 'outside'), 'utf8')).toBe('private')
  if (process.platform !== 'win32') {
    await symlink(join(path, 'child'), join(temp, '.aws'))
    vi.stubEnv('HOME', temp)
    try {
      await expect(write('child/credentials')).rejects.toThrow('protected')
      const target = join(path, 'Caféstraße')
      await symlink(target, join(temp, '.netrc'))
      await expect(write('Caféstraße')).rejects.toThrow('protected')
      if (process.platform === 'darwin') {
        const alias = 'CAFÉSTRASSE'.normalize('NFD')
        await expect(write(alias)).rejects.toThrow('protected')
        await writeFile(target, 'secret')
        await expect(read(alias)).rejects.toThrow('protected')
        await expect(write(alias)).rejects.toThrow('protected')
      }
    } finally {
      vi.unstubAllEnvs()
    }
  }
  await mkdir(join(path, '.git'))
  await writeFile(join(path, '.git', 'config'), '[core]\n  hooksPath = child\n')
  await expect(write('child/pre-commit')).rejects.toThrow(
    process.platform === 'win32' ? 'read-only' : 'protected'
  )
  await rename(path, path + '-old')
  await mkdir(path)
  await writeFile(join(path, 'file'), 'private')
  await expect(read('file')).rejects.toThrow()
})

it('publishes only complete saves inside the directory that was checked', async () => {
  const root = await selectedRoot(path, 'one', [])
  const file = join(path, 'child', 'note')
  await writeFile(file, 'original')
  const save = (name: string, still: () => void) =>
    folderAction(
      root,
      {
        operation: 'write_file',
        path: 'child/' + name,
        content: 'saved',
        bypass: process.platform === 'win32'
      },
      still
    )
  if (process.platform !== 'win32') {
    await chmod(file, 0o444)
    await expect(save('note', () => {})).rejects.toThrow(/does not allow|protected/)
    expect(await readFile(file, 'utf8')).toBe('original')
    await chmod(file, 0o600)
  }
  let checks = 0
  await expect(
    save('note', () => {
      if (++checks === 3) throw new Error('Stopped')
    })
  ).rejects.toThrow('Stopped')
  expect(await readFile(file, 'utf8')).toBe('original')
  await save('note', () => {})
  expect(await readFile(file, 'utf8')).toBe('saved')
  if (process.platform !== 'win32') {
    checks = 0
    await expect(
      save('note', () => {
        // Keep the verified parent inode, replace only the selected root.
        if (++checks === 3) {
          renameSync(path, path + '-original')
          mkdirSync(path)
          renameSync(join(path + '-original', 'child'), join(path, 'child'))
        }
      })
    ).rejects.toThrow()
    renameSync(join(path, 'child'), join(path + '-original', 'child'))
    await rm(path, { recursive: true })
    await rename(path + '-original', path)
  }
  checks = 0
  await expect(
    save('new', () => {
      if (++checks === 2) {
        renameSync(join(path, 'child'), join(path, 'old'))
        symlinkSync(temp, join(path, 'child'), 'junction')
      }
    })
  ).rejects.toThrow()
  await expect(readFile(join(temp, 'new'))).rejects.toMatchObject({ code: 'ENOENT' })
})
