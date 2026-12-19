import { createHash, webcrypto } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { arch, platform } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { spawn } from 'node:child_process'

import { tmpdir } from 'node:os'

import { app } from 'electron'
import semver from 'semver'

import { migrateLegacyService, needsLegacyServiceMigration } from '../service'
import voiceRequirements from '../../../../../backend/hexbot-core/assets/edge-tts.requirements.txt?raw'
import { lockedDaemonPid, type RuntimeActivation } from './manager'
import { downloadTool, installTool } from './tools'
import { nodePath } from './node-path'

import { binDir, canonicalRuntimePath, hexbotHome, nativeDir, nativeServiceExecutable, runtimeDir } from './paths'

export type BootstrapStage = 'uv' | 'python' | 'runtime' | 'dependencies' | 'done'
export interface BootstrapProgress {
  stage: BootstrapStage
  message: string
  percent?: number
}
export type ProgressListener = (progress: BootstrapProgress) => void

export interface BootstrapDeps {
  appIsPackaged: boolean
  appVersion: string
  resourcesPath: string
  emit: ProgressListener
  run: typeof runChild
  download: typeof download
  exists: typeof existsSync
  platform: NodeJS.Platform
  arch: string
}

let activeInstall: Promise<RuntimeActivation | undefined> | undefined
let activeReconcile: Promise<boolean> | undefined

async function appendLog(data: string | Buffer): Promise<void> {
  const { appendFile } = await import('node:fs/promises')
  const logDir = join(hexbotHome(), 'logs')
  await mkdir(logDir, { recursive: true })
  await appendFile(join(logDir, 'bootstrap.log'), data)
}

export async function runChild(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void
): Promise<void> {
  await mkdir(join(hexbotHome(), 'logs'), { recursive: true })
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: process.platform === 'win32', cwd: options.cwd, env: { ...(options.env ?? process.env), HEXBOT_HOME: hexbotHome() } })
    const pending = new Map<NodeJS.ReadableStream, string>()
    let stderr = ''
    let logs = Promise.resolve()
    let logFailure: unknown
    const emitLine = (stream: NodeJS.ReadableStream, line: string): void =>
      onLine?.(line, stream === child.stdout ? 'stdout' : 'stderr')
    const consume = (stream: NodeJS.ReadableStream, chunk: Buffer): void => {
      logs = logs.then(() => appendLog(chunk)).catch(error => { logFailure ??= error })
      if (stream === child.stderr) stderr = `${stderr}${chunk.toString()}`.slice(-4096)
      const parts = `${pending.get(stream) ?? ''}${chunk.toString()}`.split(/\r?\n/)
      pending.set(stream, parts.pop() ?? '')
      for (const line of parts.filter(Boolean)) emitLine(stream, line)
    }
    const flush = (): void => {
      for (const [stream, line] of pending) if (line) emitLine(stream, line)
      pending.clear()
    }
    child.stdout.on('data', chunk => consume(child.stdout, chunk))
    child.stderr.on('data', chunk => consume(child.stderr, chunk))
    child.once('error', reject)
    // close follows stdio draining; exit can precede the last protocol bytes.
    child.once('close', code => {
      flush()
      void logs.then(() => {
        const failure = code === 0 ? undefined : new Error(
          `${command} exited with code ${code ?? 'unknown'}${stderr.trim() ? `: ${stderr.trim()}` : ''}`
        )
        if (logFailure) reject(new AggregateError(
          [...(failure ? [failure] : []), logFailure], 'Runtime command logging failed'
        ))
        else if (failure) reject(failure)
        else resolve()
      })
    })
  })
}

export async function download(
  url: string,
  dest: string,
  onProgress?: (percent: number) => void
): Promise<string> {
  const digest = await downloadTool(url, dest, onProgress)
  await appendLog(`sha256 ${digest}  ${basename(dest)}\n`)
  return digest
}

interface NativeManifest {
  version: string
  target: string
  files: Record<string, string>
  // Commit time of the source in seconds. Bundles built before it was recorded have none.
  builtAt?: number
}

interface FileFingerprint {
  size: string
  mtimeNs: string
  ctimeNs: string
  ino: string
  mode: string
}

interface VerifyStampEntry {
  appVersion: string
  target: string
  builtAt: number | null
  manifestHash: string
  stampedAtNs: string
  files: Record<string, FileFingerprint>
  hashes: Record<string, string>
}

interface VerifyStampStore {
  version: 1
  entries: Record<string, VerifyStampEntry>
}

const MAX_STAMP_ENTRIES = 8
const SIGNED_MACHO_FILES = new Set([
  'node',
  'hexbot-core',
  'bin/rg',
  'bin/fd',
  'Hexbot Computer Use.app/Contents/MacOS/Hexbot Computer Use'
])

const verifyStampPath = (): string => join(hexbotHome(), 'desktop-data', 'runtime-verify-stamp.json')

const readManifest = async (directory: string): Promise<NativeManifest> =>
  JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) as NativeManifest

function expectedDigest(
  file: string,
  digest: string,
  targetPlatform: NodeJS.Platform,
  signedHashes: Record<string, string> | undefined,
  actualHash: string
): string {
  // macOS signs Mach-O files after staging. The signed app's resource is
  // authoritative; installed copies must still match its exact bytes.
  return targetPlatform === 'darwin' && SIGNED_MACHO_FILES.has(file)
    ? (signedHashes?.[file] ?? actualHash)
    : digest
}

async function hashFileSha256(path: string): Promise<string> {
  const data = await readFile(path)
  const digest = await webcrypto.subtle.digest('SHA-256', data)
  return Buffer.from(digest).toString('hex')
}

async function readVerifyStampStore(): Promise<VerifyStampStore> {
  try {
    const parsed = JSON.parse(await readFile(verifyStampPath(), 'utf8')) as Partial<VerifyStampStore>
    if (parsed?.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
      return { version: 1, entries: { ...parsed.entries } }
    }
  } catch {
    /* missing or corrupt stamp falls back to full hashing */
  }
  return { version: 1, entries: {} }
}

async function probeStampClock(): Promise<{ temporary: string; stampedAtNs: string } | undefined> {
  const path = verifyStampPath()
  const directory = dirname(path)
  const temporary = join(
    directory,
    `.runtime-verify-stamp.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`
  )
  try {
    await mkdir(directory, { recursive: true })
    // Probe the filesystem's own timestamp clock before hashing begins so any
    // same-tick modification during verification cannot slip past the guard.
    await writeFile(temporary, '', { mode: 0o600 })
    const stampInfo = await stat(temporary, { bigint: true })
    return { temporary, stampedAtNs: stampInfo.mtimeNs.toString() }
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined)
    return undefined
  }
}

async function writeVerifyStampEntry(
  canonicalDir: string,
  entry: VerifyStampEntry,
  temporary: string
): Promise<void> {
  const path = verifyStampPath()
  try {
    const store = await readVerifyStampStore()
    delete store.entries[canonicalDir]
    store.entries[canonicalDir] = entry
    const keys = Object.keys(store.entries)
    while (keys.length > MAX_STAMP_ENTRIES) {
      const oldest = keys.shift()!
      delete store.entries[oldest]
    }
    await writeFile(temporary, `${JSON.stringify(store)}\n`, { mode: 0o600 })
    await rename(temporary, path)
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

async function verifyNativeRuntime(
  directory: string, deps: BootstrapDeps, signedHashes?: Record<string, string>
): Promise<{ manifest: NativeManifest; hashes: Record<string, string> }> {
  const rawManifest = await readFile(join(directory, 'manifest.json'), 'utf8')
  const manifest = JSON.parse(rawManifest) as NativeManifest
  if (manifest.version !== deps.appVersion || manifest.target !== `${deps.platform}-${deps.arch}`)
    throw new Error('Native runtime version or architecture does not match this app')
  const required = [...(deps.platform === 'win32' ? ['hexbot.exe', 'hexbot-cli.exe', 'node.exe', 'pi/launch.mjs', 'pi/search-tools.mjs', 'bin/rg.exe', 'bin/fd.exe', 'web/index.html'] : ['hexbot', 'hexbot-core', 'node', 'pi/hexbot-pi']), 'pi/package-lock.json',
    'pi/node_modules/@earendil-works/pi-coding-agent/dist/cli.js']
  if (!manifest.files || required.some(file => !manifest.files[file]))
    throw new Error('Native runtime manifest is incomplete')
  const entries = Object.entries(manifest.files)
  for (const [file] of entries) {
    if (file.startsWith('/') || file.includes('\\') || file.split('/').some(part => !part || part === '.' || part === '..'))
      throw new Error('Invalid native runtime manifest path')
  }
  const manifestHash = createHash('sha256').update(rawManifest).digest('hex')
  const canonicalDir = await realpath(directory)
  const fileStats = await Promise.all(
    entries.map(async ([file]) => {
      const info = await stat(join(directory, file), { bigint: true })
      if (!info.isFile()) throw new Error(`Native runtime checksum failed: ${file}`)
      return {
        file,
        mtimeNs: info.mtimeNs,
        ctimeNs: info.ctimeNs,
        fingerprint: {
          size: info.size.toString(),
          mtimeNs: info.mtimeNs.toString(),
          ctimeNs: info.ctimeNs.toString(),
          ino: info.ino.toString(),
          mode: info.mode.toString()
        }
      }
    })
  )
  const store = await readVerifyStampStore()
  const cached = store.entries[canonicalDir]
  if (
    cached &&
    cached.appVersion === deps.appVersion &&
    cached.target === manifest.target &&
    cached.builtAt === (manifest.builtAt ?? null) &&
    cached.manifestHash === manifestHash &&
    cached.files &&
    cached.hashes &&
    Object.keys(cached.files).length === entries.length &&
    Object.keys(cached.hashes).length === entries.length
  ) {
    let stampedAtNs: bigint | undefined
    try {
      stampedAtNs = BigInt(cached.stampedAtNs)
    } catch {
      stampedAtNs = undefined
    }
    if (stampedAtNs !== undefined) {
      let hit = true
      for (let i = 0; i < entries.length; i += 1) {
        const [file, digest] = entries[i]!
        const current = fileStats[i]!
        const previous = cached.files[file]
        const cachedHash = cached.hashes[file]
        if (
          !previous ||
          typeof cachedHash !== 'string' ||
          !/^[a-f0-9]{64}$/.test(cachedHash) ||
          current.mtimeNs >= stampedAtNs ||
          current.ctimeNs >= stampedAtNs ||
          previous.size !== current.fingerprint.size ||
          previous.mtimeNs !== current.fingerprint.mtimeNs ||
          previous.ctimeNs !== current.fingerprint.ctimeNs ||
          previous.ino !== current.fingerprint.ino ||
          previous.mode !== current.fingerprint.mode ||
          cachedHash !== expectedDigest(file, digest, deps.platform, signedHashes, cachedHash)
        ) {
          hit = false
          break
        }
      }
      if (hit) return { manifest, hashes: { ...cached.hashes } }
    }
  }
  const stampClock = await probeStampClock()
  let actualHashes: Record<string, string>
  try {
    const hashed = await Promise.all(
      entries.map(async ([file, digest]) => {
        const hash = await hashFileSha256(join(directory, file))
        const expected = expectedDigest(file, digest, deps.platform, signedHashes, hash)
        if (hash !== expected) throw new Error(`Native runtime checksum failed: ${file}`)
        return [file, hash] as const
      })
    )
    actualHashes = Object.fromEntries(hashed)
  } catch (error) {
    if (stampClock) await rm(stampClock.temporary, { force: true }).catch(() => undefined)
    throw error
  }
  if (stampClock) {
    await writeVerifyStampEntry(
      canonicalDir,
      {
        appVersion: deps.appVersion,
        target: manifest.target,
        builtAt: manifest.builtAt ?? null,
        manifestHash,
        stampedAtNs: stampClock.stampedAtNs,
        files: Object.fromEntries(fileStats.map(item => [item.file, item.fingerprint])),
        hashes: actualHashes
      },
      stampClock.temporary
    )
  }
  return { manifest, hashes: actualHashes }
}

export async function installCodeRuntime(deps: BootstrapDeps): Promise<void> {
  await mkdir(binDir(), { recursive: true })
  await mkdir(runtimeDir(), { recursive: true })
  const toolDeps = { ...deps, binDirectory: binDir(), stagingDirectory: runtimeDir() }
  const python = join(binDir(), 'python3.11')
  const voice = join(binDir(), 'edge-tts')
  const voiceReceipt = join(runtimeDir(), 'tools', 'edge-tts.requirements.txt')
  const voiceCurrent = deps.exists(voice) && await readFile(voiceReceipt, 'utf8').catch(() => '') === voiceRequirements
  if (deps.exists(python) && voiceCurrent) return
  const uv = await installTool('uv', toolDeps,
    () => deps.emit({ stage: 'uv', message: 'Preparing the code runtime installer' }))
  const options = { cwd: runtimeDir(), env: { ...process.env,
    UV_PYTHON_INSTALL_DIR: join(hexbotHome(), 'python'),
    UV_PYTHON_BIN_DIR: binDir(),
    UV_CACHE_DIR: join(hexbotHome(), 'runtime', 'uv-cache'),
    UV_LINK_MODE: 'copy'
  } }
  if (!deps.exists(python)) {
    deps.emit({ stage: 'python', message: 'Installing Python for code tools' })
    await deps.run(uv, ['python', 'install', '--no-bin', '3.11'], options)
    let executable = ''
    await deps.run(uv, ['python', 'find', '--no-project', '--managed-python', '3.11'], options, line => {
      if (line.startsWith('/')) executable = line.trim()
    })
    if (!executable) throw new Error('Managed code interpreter was not found')
    await rm(python, { force: true })
    await symlink(executable, python)
  }
  if (!voiceCurrent) {
    // Every package is pinned with its hash, so a new upstream release never reaches this machine.
    deps.emit({ stage: 'dependencies', message: 'Installing voice tools' })
    const environment = join(runtimeDir(), 'tools', 'edge-tts')
    await rm(voiceReceipt, { force: true })
    await rm(environment, { recursive: true, force: true })
    await deps.run(uv, ['venv', '--no-project', '--python', python, environment], options)
    const requirements = join(environment, 'requirements.txt')
    await writeFile(requirements, voiceRequirements)
    await deps.run(uv, ['pip', 'install', '--python', join(environment, 'bin', 'python'),
      '--require-hashes', '--no-deps', '--no-build', '-r', requirements], options)
    await rm(voice, { force: true })
    await symlink(join(environment, 'bin', 'edge-tts'), voice)
    await writeFile(voiceReceipt, voiceRequirements)
  }
}

// A daemon records the executable it is using, independently of the selected update.
// Treat permission errors as alive; uncertain ownership must never cause deletion.
export async function runningNativeDirectory(): Promise<string | null | undefined> {
  const alive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH'
    }
  }
  try {
    const running = JSON.parse(await readFile(join(runtimeDir(), 'native-running.json'), 'utf8')) as { pid: number; executable: string }
    if (!Number.isSafeInteger(running.pid) || running.pid <= 0) return null
    if (!alive(running.pid)) return await lockedDaemonPid() ? null : undefined
    return await realpath(running.executable).then(dirname).catch(() => null)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
    // Older native versions only recorded a PID. Defer cleanup until restart
    // rather than guess which installed runtime that process has open.
    return await lockedDaemonPid() ? null : undefined
  }
}

export async function pruneNativeRuntimes(active: string, previous?: string): Promise<void> {
  if (!(await lstat(runtimeDir())).isDirectory() || !(await lstat(join(runtimeDir(), 'native'))).isDirectory())
    throw new Error('Runtime directories cannot be symbolic links')
  const root = await realpath(nativeDir(''))
  const running = await runningNativeDirectory()
  if (running === null) return
  const keep = new Set([dirname(active), previous && dirname(previous), running])
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.includes('.staging-') || entry.name.startsWith('.')) continue
    const directory = join(root, entry.name)
    if (!keep.has(directory) && existsSync(join(directory, 'hexbot')))
      await rm(directory, { recursive: true, force: true })
  }
}

interface SelectedRuntime { executable: string; previous?: string; builtAt: number }

// The runtime native-executable points at, if it is intact. The daemon's own
// updater also selects runtimes and records their hashes in native-current.json.
async function selectedRuntime(deps: BootstrapDeps): Promise<SelectedRuntime | undefined> {
  try {
    const selected = JSON.parse(await readFile(join(runtimeDir(), 'native-current.json'), 'utf8')) as {
      version: string; executable: string; previous?: string; files?: Record<string, string>
    }
    const executable = canonicalRuntimePath(nativeServiceExecutable(deps.platform))
    const nativeRoot = canonicalRuntimePath(join(runtimeDir(), 'native'))
    if (executable !== canonicalRuntimePath(selected.executable) || relative(nativeRoot, executable).startsWith('..') || isAbsolute(relative(nativeRoot, executable))) return undefined
    const directory = dirname(executable)
    const manifest = await readManifest(directory)
    await verifyNativeRuntime(directory, { ...deps, appVersion: selected.version }, selected.files ?? manifest.files)
    return { executable, previous: selected.previous, builtAt: manifest.builtAt ?? 0 }
  } catch {
    return undefined
  }
}

// A probe that cannot start usually means this system is older than the runtime supports.
async function probe(deps: BootstrapDeps, command: string, args: string[]): Promise<void> {
  let last = ''
  await deps
    .run(command, args, {}, line => {
      last = line
    })
    .catch((error: Error) => {
      throw new Error(`This system cannot run the Hexbot runtime: ${last || error.message}`, {
        cause: error
      })
    })
}

async function installNativeRuntime(deps: BootstrapDeps): Promise<RuntimeActivation | undefined> {
  const source = join(deps.resourcesPath, 'hexbot-native')
  deps.emit({ stage: 'runtime', message: 'Preparing Hexbot runtime' })
  const { manifest, hashes: signedHashes } = await verifyNativeRuntime(source, deps)
  const builtAt = manifest.builtAt ?? 0
  if (deps.platform === 'win32') {
    const selected = await selectedRuntime(deps)
    // Rust owns Windows setup and atomic selection for both Full and Headless.
    const executable = selected && selected.builtAt >= builtAt ? selected.executable : join(source, 'hexbot.exe')
    const launcher = nodePath(canonicalRuntimePath(join(dirname(executable), 'pi/launch.mjs')))
    await probe(deps, join(dirname(executable), 'node.exe'), [launcher, '--version'])
    await deps.run(executable, ['setup', ...(selected && selected.builtAt >= builtAt ? [] : ['--activate']), '--json'], { env: { ...process.env, HEXBOT_HOME: hexbotHome() } })
    deps.emit({ stage: 'done', message: 'Hexbot runtime is ready', percent: 100 })
    return
  }
  // The newest build wins whichever app or updater installed it, so Stable and
  // Nightly apps sharing this home never go back to an older daemon.
  return selectPosixRuntime(deps, source, manifest, signedHashes)
}

function defaultBootstrapDeps(overrides: Partial<BootstrapDeps> = {}): BootstrapDeps {
  return {
    appIsPackaged: app?.isPackaged ?? false,
    appVersion: app?.getVersion?.() ?? '0.0.0',
    resourcesPath: process.resourcesPath,
    emit: () => undefined,
    run: runChild,
    download,
    exists: existsSync,
    platform: platform(),
    arch: arch(),
    ...overrides
  }
}

function isNewerNightly(candidate: string, selected: string): boolean {
  const parse = (raw: string): semver.SemVer | null => {
    const version = semver.parse(raw)
    if (!version || version.build.length > 0 || version.prerelease.length !== 3) return null
    const [tag, date, run] = version.prerelease
    const dateStr = String(date)
    const runNum = Number(run)
    if (tag !== 'nightly' || !/^\d{8}$/.test(dateStr) || !Number.isSafeInteger(runNum) || runNum <= 0)
      return null
    return version
  }
  const next = parse(candidate)
  const old = parse(selected)
  if (!next || !old) return false
  return next.major === old.major && next.minor === old.minor && next.patch === old.patch && semver.gt(next, old)
}

/**
 * Lightweight check run after attaching to an already-running external daemon:
 * skips full hashing and CLI probes when the selected runtime, code tools, and
 * service definition are already current for this packaged app.
 */
export async function needsRuntimeReconcile(
  overrides: Partial<BootstrapDeps> = {}
): Promise<boolean> {
  const deps = defaultBootstrapDeps(overrides)
  if (!deps.appIsPackaged) return false
  try {
    const source = join(deps.resourcesPath, 'hexbot-native')
    const sourceManifest = await readManifest(source)
    if (
      sourceManifest.version !== deps.appVersion ||
      sourceManifest.target !== `${deps.platform}-${deps.arch}` ||
      !sourceManifest.files
    )
      return true
    const current = JSON.parse(await readFile(join(runtimeDir(), 'native-current.json'), 'utf8')) as {
      version?: string
      executable?: string
    }
    const executable = canonicalRuntimePath(nativeServiceExecutable(deps.platform))
    const nativeRoot = canonicalRuntimePath(join(runtimeDir(), 'native'))
    const rel = relative(nativeRoot, executable)
    const expectedLauncher = deps.platform === 'win32' ? 'hexbot.exe' : 'hexbot'
    if (
      !current.executable ||
      basename(executable) !== expectedLauncher ||
      executable !== canonicalRuntimePath(current.executable) ||
      rel.startsWith('..') ||
      isAbsolute(rel)
    )
      return true
    const selectedManifest = await readManifest(dirname(executable))
    if (
      current.version !== selectedManifest.version ||
      selectedManifest.target !== sourceManifest.target
    )
      return true
    const sourceBuiltAt = sourceManifest.builtAt ?? 0
    const selectedBuiltAt = selectedManifest.builtAt ?? 0
    if (sourceBuiltAt <= 0 || selectedBuiltAt <= 0) return true
    if (sourceBuiltAt > selectedBuiltAt) return true
    if (
      sourceBuiltAt === selectedBuiltAt &&
      isNewerNightly(sourceManifest.version, selectedManifest.version)
    )
      return true
    if (deps.platform !== 'win32') {
      const python = join(binDir(), 'python3.11')
      const voice = join(binDir(), 'edge-tts')
      const voiceReceipt = join(runtimeDir(), 'tools', 'edge-tts.requirements.txt')
      const voiceCurrent =
        deps.exists(voice) && (await readFile(voiceReceipt, 'utf8').catch(() => '')) === voiceRequirements
      if (!deps.exists(python) || !voiceCurrent) return true
      if (await needsLegacyServiceMigration(undefined, deps.platform)) return true
    }
    return false
  } catch {
    return true
  }
}

export function reconcilePackagedRuntime(
  overrides: Partial<BootstrapDeps> = {}
): Promise<boolean> {
  const custom = Object.keys(overrides).length > 0
  if (custom) {
    return (async () => {
      if (!(await needsRuntimeReconcile(overrides))) return false
      await performBootstrap(overrides)
      return true
    })()
  }
  activeReconcile ??= (async () => {
    if (!(await needsRuntimeReconcile())) return false
    await bootstrap(() => undefined)
    return true
  })().finally(() => {
    activeReconcile = undefined
  })
  return activeReconcile
}

export async function performBootstrap(
  overrides: Partial<BootstrapDeps> = {}
): Promise<RuntimeActivation | undefined> {
  const deps = defaultBootstrapDeps(overrides)
  const emit = (stage: BootstrapStage, message: string, percent?: number): void =>
    deps.emit({ stage, message, percent })
  if (!deps.appIsPackaged) {
    emit('done', 'Development runtime is ready', 100)
    return
  }
  if (!deps.exists(join(deps.resourcesPath, 'hexbot-native', 'manifest.json')))
    throw new Error('This app is missing its Hexbot runtime. Reinstall the full package.')
  const activation = await installNativeRuntime(deps)
  if (deps.platform !== 'win32') return activation
  // Windows setup owns selection; authenticate its returned durable selection.
  const selected = await selectedRuntime(deps)
  if (!selected) throw new Error('Runtime preparation returned no verified selection')
  const manifest = await readManifest(dirname(selected.executable))
  return { executable: selected.executable, version: manifest.version }
}

export function bootstrap(emit: ProgressListener): Promise<RuntimeActivation | undefined> {
  activeInstall ??= performBootstrap({ emit }).finally(() => {
    activeInstall = undefined
  })
  return activeInstall
}

async function selectPosixRuntime(
  deps: BootstrapDeps,
  source: string,
  manifest: NativeManifest,
  files: Record<string, string>
): Promise<RuntimeActivation> {
  if (deps.platform !== 'darwin' && deps.platform !== 'linux')
    throw new Error('Runtime-only selection is unavailable on this platform')
  const probes = await Promise.allSettled([
    probe(deps, join(source, 'pi/hexbot-pi'), ['--version']),
    probe(deps, join(source, 'hexbot'), ['version'])
  ])
  for (const result of probes) {
    if (result.status === 'rejected') throw result.reason
  }
  await installCodeRuntime(deps)
  const scratch = await mkdtemp(join(tmpdir(), 'hexbot-runtime-manifest-'))
  let failure: unknown
  try {
    const effective = join(scratch, 'manifest.json')
    await writeFile(effective, JSON.stringify({ ...manifest, files }), { mode: 0o600 })
    let activation: RuntimeActivation | undefined
    let reportedError: string | undefined
    let protocolError: unknown
    await deps
      .run(
        join(source, 'hexbot'),
        ['setup', '--select-runtime', '--manifest', effective, '--json'],
        { env: { ...process.env, HEXBOT_HOME: hexbotHome() } },
        (line, stream) => {
          if (stream !== 'stdout') return
          try {
            const result = JSON.parse(line) as {
              stage?: string
              message?: string
              executable?: string
              version?: string
            }
            if (result.stage === 'error') reportedError = result.message
            if (result.stage === 'done' && result.executable && result.version)
              activation = { executable: result.executable, version: result.version }
          } catch (error) {
            protocolError = error
          }
        }
      )
      .catch(error => {
        throw reportedError ? new Error(reportedError, { cause: error }) : error
      })
    if (protocolError)
      throw new Error('Runtime selection returned an invalid response', { cause: protocolError })
    if (!activation || !semver.valid(activation.version))
      throw new Error('Runtime selection did not return a verified identity')
    const executable = await realpath(activation.executable)
    const root = await realpath(nativeDir(''))
    if (executable !== activation.executable || !executable.startsWith(`${root}/`))
      throw new Error('Runtime selection returned an invalid executable')
    await migrateLegacyService().catch(error => appendLog(`Service migration: ${String(error)}\n`))
    deps.emit({ stage: 'done', message: 'Hexbot runtime is ready', percent: 100 })
    return activation
  } catch (error) {
    failure = error
    throw error
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(error => {
      throw failure
        ? new AggregateError([failure, error], 'Runtime preparation and cleanup failed')
        : error
    })
  }
}
