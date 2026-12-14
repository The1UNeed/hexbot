import { mkdtemp, mkdir, symlink, link, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { renameSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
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
  await expect(
    folderAction(
      root,
      { operation: 'write_file', path: 'back/outside', content: 'changed' },
      () => {}
    )
  ).rejects.toThrow()
  expect(await readFile(join(temp, 'outside'), 'utf8')).toBe('private')
  await mkdir(join(path, '.git'))
  await writeFile(join(path, '.git', 'config'), '[core]\n  hooksPath = child\n')
  await expect(
    folderAction(
      root,
      { operation: 'write_file', path: 'child/pre-commit', content: 'new' },
      () => {}
    )
  ).rejects.toThrow(process.platform === 'win32' ? 'read-only' : 'protected')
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
  let checks = 0
  await expect(
    save('note', () => {
      if (++checks === 3) throw new Error('Stopped')
    })
  ).rejects.toThrow('Stopped')
  expect(await readFile(file, 'utf8')).toBe('original')
  await save('note', () => {})
  expect(await readFile(file, 'utf8')).toBe('saved')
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
