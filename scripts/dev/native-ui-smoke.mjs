// Run the unchanged browser bundle against Rust + pinned Pi + a local streaming model.
// Build first: cargo build --manifest-path backend/hexbot-core/Cargo.toml --bin hexbot
//              pnpm --filter ./apps/web run build
// Usage: node scripts/dev/native-ui-smoke.mjs [--desktop] [--edition=full|client]
// Desktop mode builds an isolated edition and connects it to the same test daemon.
import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { once } from 'node:events'
import { readFile, writeFile, mkdir, mkdtemp, rm, access, cp, copyFile, readdir, symlink } from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { prepareDevElectron } from './electron-launcher.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(path.join(root, 'apps/desktop/package.json'))
const { chromium, _electron: electron, expect } = require('@playwright/test')
const flags = process.argv.slice(2)
const desktop = flags.includes('--desktop')
const edition = flags.find(flag => flag.startsWith('--edition='))?.split('=')[1] || 'full'
assert(['full', 'client'].includes(edition), 'Edition must be full or client')
assert(flags.every(flag => flag === '--desktop' || flag.startsWith('--edition=')), 'Unknown smoke option')
const daemonPath = process.env.HEXBOT_SMOKE_DAEMON || path.join(root, 'backend/hexbot-core/target/debug/hexbot')
const piPath = process.env.HEXBOT_TEST_PI || path.join(root, 'backend/pi-runtime/node_modules/.bin/pi')
const webDist = path.join(root, 'apps/web/dist')
await Promise.all([access(daemonPath), access(piPath), access(path.join(webDist, 'index.html'))])
const piVersion = require('../../backend/pi-runtime/package.json').dependencies['@earendil-works/pi-coding-agent']
assert.equal((await promisify(execFile)(piPath, ['--version'])).stdout.trim(), piVersion)
const home = await mkdtemp(path.join(tmpdir(), 'hexbot-native-ui-'))
// The daemon refuses a workspace inside its home.
const workspace = await mkdtemp(path.join(tmpdir(), 'hexbot-native-ui-workspace-'))
const artifacts = process.env.HEXBOT_SMOKE_ARTIFACTS || await mkdtemp(path.join(tmpdir(), 'hexbot-native-ui-artifacts-'))
await mkdir(artifacts, { recursive: true })
const requests = []
const errors = []
let daemon, browser, page, socket, electronApp, desktopHome, desktopBuild
let daemonLog = ''
const heldReplies = new Map()

function textOf(value) {
  return typeof value === 'string' ? value : Array.isArray(value) ? value.map(block => block.text || '').join('\n') : ''
}
const model = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url?.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'test-model', object: 'model', owned_by: 'local' }] }))
    return
  }
  if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
    res.writeHead(404).end()
    return
  }
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    requests.push(body)
    const prompt = textOf(body.messages?.findLast(message => message.role === 'user')?.content)
    if (heldReplies.has(prompt)) await heldReplies.get(prompt).ready
    const isRoom = prompt.startsWith('Room: ')
    const answer = isRoom
      ? prompt.includes('You are @fox.') ? 'Fox checked the details.'
        : prompt.includes('Replies to collect:') ? 'Room complete. @user the result is ready.'
          : '@fox Please check the details.'
      : 'Native browser reply.'
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const frame = (delta, finish_reason = null) => JSON.stringify({ id: `smoke-${requests.length}`, object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta, finish_reason }] })
    res.write(`data: ${frame({ role: 'assistant', content: answer })}\n\n`)
    res.write(`data: ${frame({}, 'stop')}\n\n`)
    res.end('data: [DONE]\n\n')
  } catch (error) {
    errors.push(`Local model: ${error.message}`)
    res.writeHead(500).end()
  }
})

try {
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  const modelBase = `http://127.0.0.1:${model.address().port}/v1`
  await writeFile(path.join(home, 'config.yaml'), `model:\n  provider: lmstudio\n  default: test-model\n  base_url: ${modelBase}\n  api_key: smoke-key\n`)
  // An existing About you (even empty, as Skip leaves it) keeps the first-run page out of the chat flow.
  await mkdir(path.join(home, 'users', 'local'), { recursive: true })
  await writeFile(path.join(home, 'users', 'local', 'user.md'), '')
  const daemonEnv = { ...process.env, HEXBOT_HOME: home, HEXBOT_PI_EXECUTABLE: piPath, HEXBOT_WEB_DIST: webDist }
  daemon = spawn(daemonPath, ['serve', '--host', '127.0.0.1', '--port', '0'], { cwd: root, env: daemonEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  daemon.stderr.on('data', data => { daemonLog += data })
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Daemon readiness timed out: ${daemonLog}`)), 30_000)
    daemon.once('error', reject)
    daemon.once('exit', code => { clearTimeout(timer); reject(new Error(`Daemon exited ${code}: ${daemonLog}`)) })
    daemon.stdout.on('data', data => {
      daemonLog += data
      const match = /HERMES_BACKEND_READY port=(\d+)/.exec(daemonLog)
      if (match) { clearTimeout(timer); resolve(Number(match[1])) }
    })
  })
  const base = `http://127.0.0.1:${port}`
  // A piped daemon prints no startup sign-in code; the
  // link is minted the way pnpm dev does it, with `hexbot pair`.
  assert(!daemonLog.includes('Sign in:'), 'A daemon writing to a pipe must not print a sign-in link')
  const code = /^Pairing code: (\S+)/m.exec((await promisify(execFile)(daemonPath, ['pair'], { env: daemonEnv })).stdout)?.[1]
  assert(code, 'hexbot pair must print a code')
  const signIn = `${base}/login?code=${code}`
  // Any local process can fetch the page, so it must not carry a credential.
  assert(!(await (await fetch(base)).text()).includes('__HERMES_SESSION_TOKEN__'), 'The loopback page must not embed a token')
  const token = (await readFile(path.join(home, 'local-device.token'), 'utf8')).trim()
  socket = new WebSocket(`${base.replace('http:', 'ws:')}/api/ws?token=${encodeURIComponent(token)}`)
  const pending = new Map()
  let nextId = 0
  socket.addEventListener('message', event => {
    for (const line of String(event.data).split('\n').filter(Boolean)) {
      const response = JSON.parse(line)
      const resolve = pending.get(response.id)
      if (resolve) { pending.delete(response.id); resolve(response) }
    }
  })
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }) })
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)) }, 30_000)
    pending.set(id, response => { clearTimeout(timer); response.error ? reject(new Error(`${method}: ${JSON.stringify(response.error)}`)) : resolve(response.result) })
    socket.send(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  await rpc('hexbot.settings.set', { patch: { workspace_dir: workspace, dream_enabled: false, approval_mode: 'off', default_model: 'lmstudio/test-model', billing_notice_ack: true } })
  const bots = {}
  for (const name of ['owl', 'fox']) {
    bots[name] = await rpc('hexbot.bots.create', { name, display_name: name === 'owl' ? 'Owl' : 'Fox', model: 'test-model', provider: 'lmstudio', persona: `You are ${name}.`, tools: [] })
    await writeFile(path.join(home, `profiles/${name}/config.yaml`), `model:\n  provider: lmstudio\n  default: test-model\n  api_key: smoke-key\n  base_url: ${modelBase}\ntools:\n  enabled_toolsets: []\napproval_mode: off\n`)
  }
  const section = bots.owl.section.id
  const room = (await rpc('hexbot.rooms.create', { name: 'Browser smoke room', members: ['owl', 'fox'], main_bot: 'owl' })).room.id
  if (desktop) {
    desktopHome = await mkdtemp(path.join(tmpdir(), `hexbot-smoke-${edition}-home-`))
    desktopBuild = await mkdtemp(path.join(tmpdir(), `hexbot-smoke-${edition}-build-`))
    // The app signs in with its daemon's private token file, never from the page.
    await copyFile(path.join(home, 'local-device.token'), path.join(desktopHome, 'local-device.token'))
    const desktopRoot = path.join(root, 'apps/desktop')
    // Build into a private directory so testing one edition cannot overwrite another.
    await promisify(execFile)(path.join(desktopRoot, 'node_modules/.bin/electron-vite'), ['build', '--outDir', path.join(desktopBuild, 'out')], {
      cwd: desktopRoot, env: { ...process.env, HEXBOT_EDITION: edition }, timeout: 120_000
    })
    const manifest = JSON.parse(await readFile(path.join(desktopRoot, 'package.json'), 'utf8'))
    await writeFile(path.join(desktopBuild, 'package.json'), JSON.stringify(manifest))
    await symlink(path.join(desktopRoot, 'node_modules'), path.join(desktopBuild, 'node_modules'), 'dir')
    await cp(webDist, path.join(desktopBuild, 'out/renderer'), { recursive: true })
    await mkdir(path.join(desktopBuild, 'resources'))
    for (const name of await readdir(path.join(desktopRoot, 'resources'))) {
      if (name.endsWith('.png')) await copyFile(path.join(desktopRoot, 'resources', name), path.join(desktopBuild, 'resources', name))
    }
    const electronEnv = { ...process.env, HEXBOT_HOME: desktopHome, HEXBOT_PI_EXECUTABLE: piPath, HEXBOT_E2E_TARGET: base, HEXBOT_WEB_DEV_URL: 'http://127.0.0.1:1' }
    // Agent hosts may themselves run in Electron's Node mode; the app must not inherit it.
    delete electronEnv.ELECTRON_RUN_AS_NODE
    electronApp = await electron.launch({
      // On macOS, the signed dev copy, so the OS accepts its notifications.
      executablePath: await prepareDevElectron(root, edition), args: [...(process.env.CI && process.platform === 'linux' ? ['--no-sandbox'] : []), desktopBuild], timeout: 30_000, env: electronEnv
    })
    page = await electronApp.firstWindow()
    // Let main finish its initial load and register reopen/tray handlers before
    // navigating the test page or closing it.
    await expect.poll(() => electronApp.evaluate(({ app }) => app.listenerCount('activate')),
      { timeout: 30_000 }).toBeGreaterThan(0)
    // Observe, but still call, the real native API. IPC alone cannot prove the
    // production notification boundary was reached or the OS accepted it.
    await electronApp.evaluate(({ Notification }) => {
      globalThis.smokeNotifications = []
      const show = Notification.prototype.show
      Notification.prototype.show = function () {
        const record = { title: this.title, body: this.body, shown: false }
        globalThis.smokeNotifications.push(record)
        this.once('show', () => { record.shown = true })
        this.once('failed', (_event, error) => { record.error = error })
        return show.call(this)
      }
    })
    await page.setViewportSize({ width: 1360, height: 900 })
    assert.equal(await page.evaluate(() => window.hexbot.edition), edition, 'Edition must be baked into Electron main')
    assert.equal(await page.evaluate(() => window.hexbot.e2eTarget), base)
    assert.equal((await page.evaluate(() => window.hexbot.daemon.status())).state, 'stopped', 'External target must not start a second daemon')
    if (edition === 'client') {
      const rejected = await page.evaluate(async () => {
        try { await window.hexbot.daemon.start(); return '' } catch (error) { return error.message }
      })
      assert.match(rejected, /client-only/, 'Client-only runtime operations must be rejected')
    }
  } else {
    browser = await chromium.launch({ headless: true })
    page = await browser.newPage({ viewport: { width: 1360, height: 900 } })
  }
  page.setDefaultTimeout(20_000)
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(origin => localStorage.setItem('hexbot.target', JSON.stringify({ kind: 'local', origin })), base)
  if (!desktop) {
    // The browser signs in through the one-time link, which then stops working.
    const signedIn = await page.goto(signIn, { waitUntil: 'domcontentloaded' })
    assert.equal(signedIn.status(), 200)
    assert.equal(new URL(page.url()).pathname, '/', 'The sign-in link must land on the app')
    const cookies = await page.context().cookies(base)
    assert(cookies.some(cookie => cookie.name === `hermes_session_at_${port}` && cookie.sameSite === 'Strict' && cookie.httpOnly), 'The browser must keep its Strict, port-scoped session after the 303')
    assert.equal((await page.request.post(`${base}/api/auth/ws-ticket`)).status(), 200, 'The redirect must leave the browser signed in')
    // A signed-in browser is sent on without a new cookie; the spent code shows a
    // notice to a browser without a session, and a cross-site navigation never redeems.
    const reused = await page.request.get(signIn, { maxRedirects: 0 })
    assert.equal(reused.status(), 303)
    assert.equal(reused.headers()['location'], '/')
    assert(!reused.headers()['set-cookie'], 'A signed-in browser keeps its session')
    const spent = await fetch(signIn, { redirect: 'manual' })
    assert.equal(spent.status, 200)
    assert.match(await spent.text(), /used or has expired/)
    const foreign = await fetch(signIn, { redirect: 'manual', headers: { 'sec-fetch-site': 'cross-site' } })
    assert.equal(foreign.status, 200)
    assert.match(await foreign.text(), /work only when opened directly/)
  }
  const visit = async route => {
    const response = await page.goto((desktop ? 'hexbot-app://app' : base) + route, { waitUntil: 'domcontentloaded' })
    assert.equal(response.status(), 200, `SPA route ${route}`)
    await expect(page.getByTestId('root-connection-status')).toHaveAttribute('data-connection-state', 'connected', { timeout: 30_000 })
  }
  const roomComposer = page.getByTestId('room-composer').locator('textarea').first()
  const expectRoom = async () => {
    await expect(roomComposer).toBeVisible({ timeout: 20_000 })
    assert.equal(new URL(page.url()).pathname, `/r/${room}`, 'A discarded startup read must not redirect away from the room')
  }
  // A room deep link must survive startup before any chat or cached roster.
  await visit(`/r/${room}`)
  await expectRoom()
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expectRoom()
  await visit(`/b/owl/s/${section}`)
  const composer = page.locator('#conversation-composer')
  const replies = page.getByTestId('bot-message').filter({ hasText: 'Native browser reply.' })
  const notifications = desktop
    ? () => electronApp.evaluate(() =>
        globalThis.smokeNotifications.filter(item => item.title === 'Owl' && item.body === 'Native browser reply.')
      )
    : () => page.evaluate(() => window.smokeNotifications)
  if (desktop) {
    let completed = 0
    for (const state of ['closed', 'minimized', 'foreground']) {
      if (state === 'foreground') {
        await page.bringToFront()
        await expect.poll(() => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFocused())).toBe(true)
      }
      const prompt = `Desktop ${state} chat`
      let release
      heldReplies.set(prompt, { ready: new Promise(resolve => { release = resolve }), release: () => release() })
      await composer.fill(prompt)
      await composer.press('Enter')
      await expect.poll(() => requests.some(request => textOf(request.messages?.findLast(message => message.role === 'user')?.content) === prompt), { timeout: 30_000 }).toBe(true)
      // The bot works; its chat offers Recall, never Stop.
      await expect(page.getByTestId('thinking')).toBeVisible()
      await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0)
      if (state !== 'foreground') {
        await electronApp.evaluate(({ BrowserWindow }, state) => {
          const win = BrowserWindow.getAllWindows()[0]
          if (state === 'closed') win.close()
          else win.minimize()
        }, state)
        await expect.poll(() => electronApp.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0]
          return !win.isVisible() || win.isMinimized()
        })).toBe(true)
      }
      assert.equal(await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1)
      heldReplies.get(prompt).release()
      await expect(replies).toHaveCount(++completed)
      await expect(page.getByTestId('thinking')).toHaveCount(0)
      if (state !== 'foreground') {
        await expect.poll(async () => (await notifications()).length).toBe(completed)
        if (process.env.HEXBOT_SMOKE_NATIVE_NOTIFICATIONS === '1')
          await expect.poll(async () => (await notifications()).filter(item => item.shown).length).toBe(completed)
        await electronApp.evaluate(({ app }) => app.emit('activate'))
        await expect.poll(() => electronApp.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0]
          return win.isVisible() && !win.isMinimized()
        })).toBe(true)
      }
      // Flush foreground effects, then check reopening and a foreground reply
      // have not repeated either of the two background notifications.
      await page.waitForFunction(() => new Promise(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))
      }))
      assert.equal((await notifications()).length, Math.min(completed, 2))
    }
  } else {
    // Headless Chromium refuses system notifications. Observe the constructor
    // and let the real tab focus, live events and Web Audio run as usual.
    await page.evaluate(() => {
      window.smokeNotifications = []
      window.Notification = class {
        static permission = 'granted'
        constructor(title, options) {
          window.smokeNotifications.push({ title, ...options })
        }
      }
      window.soundsPlayed = 0
      const start = AudioBufferSourceNode.prototype.start
      AudioBufferSourceNode.prototype.start = function (...args) {
        window.soundsPlayed++
        return start.apply(this, args)
      }
    })
    await composer.fill('Native browser chat')
    await composer.press('Enter')
    await expect(replies).toHaveCount(1, { timeout: 30_000 })
    await expect(page.getByTestId('thinking')).toHaveCount(0)
    assert.equal(await page.evaluate(() => document.hasFocus()), true)
    assert.deepEqual(await notifications(), [])
    assert.equal(await page.evaluate(() => window.soundsPlayed), 0)
  }
  // A focused window only silences its open conversation. Hold Owl’s
  // answer until Fox is on screen, then check the notification.
  const prompt = 'Reply while I chat with Fox'
  let resume
  heldReplies.set(prompt, { ready: new Promise(resolve => { resume = resolve }), release: () => resume() })
  await composer.fill(prompt)
  await composer.press('Enter')
  await expect.poll(() => requests.some(request => textOf(request.messages?.findLast(message => message.role === 'user')?.content) === prompt)).toBe(true)
  await page.locator('[data-roster-id="bot:fox"]').click()
  await expect(page).toHaveURL(/\/b\/fox\/s\//)
  resume()
  await expect.poll(async () => (await notifications()).length).toBe(desktop ? 3 : 1)
  const alerts = await notifications()
  assert.equal(alerts.at(-1).title, 'Owl')
  if (!desktop) assert.equal(await page.evaluate(() => window.soundsPlayed), 1)
  await writeFile(path.join(artifacts, 'notifications.json'), JSON.stringify(alerts, null, 2))
  await page.locator('[data-roster-id="bot:owl"]').click()
  await expect(page.getByTestId('bot-message').filter({ hasText: 'Native browser reply.' }).last()).toBeVisible({ timeout: 30_000 })
  await page.screenshot({ path: path.join(artifacts, 'chat.png') })
  // In-app navigation reuses the connection; direct navigation starts it again.
  await page.locator(`[data-roster-id="room:${room}"]`).click()
  await expectRoom()
  await visit(`/r/${room}`)
  await expectRoom()
  await roomComposer.fill('Room browser task')
  await roomComposer.press('Enter')
  await expect(page.getByTestId('room-event').filter({ hasText: 'Fox checked the details.' })).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('room-event').filter({ hasText: 'Room complete.' })).toBeVisible({ timeout: 30_000 })
  await page.screenshot({ path: path.join(artifacts, 'room.png') })
  await expect.poll(async () => (await rpc('hexbot.rooms.log', { id: room })).events.some(event => event.kind === 'waiting.human')).toBe(true)
  const log = (await rpc('hexbot.rooms.log', { id: room })).events
  assert.deepEqual(log.filter(event => event.kind === 'message.bot').map(event => event.actor_id), ['owl', 'fox', 'owl'])

  // The Memory tab holds the bot's own limit; memory itself is edited from the Fingerprint tab.
  await visit('/b/owl/settings/memory')
  const memoryLimit = page.getByRole('textbox', { name: 'Memory limit', exact: true })
  await memoryLimit.fill('3000')
  await memoryLimit.blur()
  await expect.poll(async () => (await rpc('hexbot.bots.get', { name: 'owl' })).bot.memory_cap).toBe(3000)
  assert.equal((await rpc('hexbot.bots.get', { name: 'fox' })).bot.memory_cap, 2200, 'Bot memory limits must be isolated')
  await rpc('hexbot.memory.bot.set', { bot: 'owl', memory_md: 'The user likes jasmine tea.' })
  assert.equal((await rpc('hexbot.memory.bot.get', { bot: 'fox' })).memory_md, '', 'Bot memories must be isolated')
  await visit('/b/owl/settings/persona')
  await page.getByRole('textbox', { name: 'Soul', exact: true }).fill('You are Owl. Give clear, short answers.')
  await page.getByRole('textbox', { name: 'Soul', exact: true }).blur()
  await expect.poll(async () => (await rpc('hexbot.bots.get', { name: 'owl' })).bot.persona).toBe('You are Owl. Give clear, short answers.')
  // The face is picked on its own page, which the button on Profile opens.
  // Each pick is saved at once, with its picture.
  await visit('/b/owl/settings/profile')
  await page.getByRole('button', { name: 'Change face', exact: true }).click()
  await expect(page).toHaveURL(/\/b\/owl\/settings\/face$/)
  await expect(page.getByRole('heading', { name: 'Face', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Star', exact: true }).click()
  await page.getByRole('button', { name: 'Lemon', exact: true }).click()
  await expect.poll(async () => (await rpc('hexbot.bots.get', { name: 'owl' })).bot.face).toEqual({ color: 'yellow', shape: 'star' })
  assert.equal((await rpc('hexbot.bots.get', { name: 'owl' })).bot.avatar?.mime, 'image/png', 'A picked face is saved with its picture')
  await expect(page.getByRole('button', { name: 'Star', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.screenshot({ path: path.join(artifacts, 'face.png') })
  // Shuffle gives a face no bot has.
  await page.getByRole('button', { name: 'Shuffle', exact: true }).click()
  await expect.poll(async () => JSON.stringify((await rpc('hexbot.bots.get', { name: 'owl' })).bot.face)).not.toBe(JSON.stringify({ color: 'yellow', shape: 'star' }))
  assert.notDeepEqual((await rpc('hexbot.bots.get', { name: 'owl' })).bot.face, (await rpc('hexbot.bots.get', { name: 'fox' })).bot.face)
  await visit('/settings/approvals')
  const modes = page.getByRole('radiogroup', { name: 'Approval mode' })
  await expect(modes).toContainText('outside the workspace')
  for (const [label, value] of [['Manual', 'manual'], ['Auto', 'smart'], ['Bypass', 'off']]) {
    await modes.getByRole('radio').filter({ hasText: label }).click()
    await expect.poll(async () => (await rpc('hexbot.settings.get')).approval_mode).toBe(value)
    if (value === 'smart') {
      await visit('/settings/approvals')
      await expect(modes.getByRole('radio').filter({ hasText: label })).toHaveAttribute('aria-checked', 'true')
      await page.screenshot({ animations: 'disabled', path: path.join(artifacts, 'approvals.png') })
    }
  }
  await visit('/settings/notifications')
  const soundPicker = page.getByRole('button', { name: 'New message sound, Velvet' })
  await expect(soundPicker).toBeVisible()
  await expect(page.getByRole('button', { name: 'Task complete sound, Daybreak' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Waiting for you sound, Look up' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Bot stopped sound, Dusk' })).toBeVisible()
  await page.screenshot({ animations: 'disabled', path: path.join(artifacts, 'notification-sounds.png') })
  await soundPicker.click()
  await expect(page.getByRole('radio')).toHaveCount(21)
  await page.getByRole('radio', { name: 'Ripple' }).click()
  await expect(page.getByRole('radio', { name: 'Ripple' })).toHaveAttribute('aria-checked', 'true')
  await page.screenshot({ animations: 'disabled', path: path.join(artifacts, 'notification-choices.png') })
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await visit('/settings/notifications')
  await expect(page.getByRole('button', { name: 'New message sound, Ripple' })).toBeVisible()
  await visit('/settings/memory')
  await page.getByRole('textbox', { name: 'About you', exact: true }).fill('I prefer jasmine tea.')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(async () => (await rpc('hexbot.memory.user.get')).text).toBe('I prefer jasmine tea.')

  // A bot has one chat: asking for another returns it, and the roster row opens it with its history.
  assert.equal((await rpc('hexbot.sections.create', { bot: 'owl' })).section.id, section)
  await visit(`/r/${room}`)
  await expectRoom()
  await page.locator('[data-roster-id="bot:owl"]').click()
  await expect(page).toHaveURL(new RegExp(`/b/owl/s/${section}$`))
  await expect(page.getByTestId('bot-message').filter({ hasText: 'Native browser reply.' }).last()).toBeVisible()
  await page.screenshot({ path: path.join(artifacts, 'reopened.png') })
  if (!desktop) {
    // Invalid codes eventually show the distinct rate-limit notice on the real page.
    // A signed-in browser never redeems, so this runs in a context without a session.
    const anonymous = await (await browser.newContext()).newPage()
    for (let attempt = 0; attempt < 11; attempt++) await anonymous.request.get(`${base}/login?code=invalid`)
    await anonymous.goto(`${base}/login?code=invalid`, {waitUntil:'domcontentloaded'})
    await expect(anonymous.getByRole('alert')).toHaveText('Too many attempts. Wait a minute and try again.')
    await anonymous.screenshot({path: path.join(artifacts, 'sign-in-rate-limit.png')})
    await anonymous.context().close()
  }
  assert.deepEqual(errors, [], 'No uncaught browser or local model errors')
  assert(requests.length >= 4, 'The real Pi process must call the local streaming model')
  console.log(JSON.stringify({ passed: true, client: desktop ? 'electron' : 'browser', edition: desktop ? edition : undefined, scenarios: ['cold room deep link and reload', 'warm room navigation', 'chat', ...(desktop ? ['native alerts when closed and minimized'] : []), 'quiet in the current chat and alerts from another bot', 'approval modes', 'sound preview and saved preference', 'multi-agent room and @user', 'per-bot memory', 'soul editing', 'face page', 'About you', 'one chat per bot and history'], modelRequests: requests.length, artifacts }, null, 2))
} catch (error) {
  await writeFile(path.join(artifacts, 'model-requests.json'), JSON.stringify(requests, null, 2))
  if (electronApp)
    await writeFile(path.join(artifacts, 'notifications.json'), JSON.stringify(await electronApp.evaluate(() => globalThis.smokeNotifications), null, 2))
  if (page) {
    await page.screenshot({ path: path.join(artifacts, 'failure.png') }).catch(() => {})
    console.error(`Failure route: ${new URL(page.url()).pathname}`)
    console.error((await page.locator('body').innerText().catch(() => '')).slice(0, 2500))
  }
  console.error(`Artifacts: ${artifacts}\nDaemon: ${daemonLog.slice(-3000)}`)
  throw error
} finally {
  for (const reply of heldReplies.values()) reply.release()
  socket?.close()
  await electronApp?.close()
  await browser?.close()
  if (daemon && daemon.exitCode === null) {
    daemon.kill('SIGTERM')
    await Promise.race([once(daemon, 'exit'), new Promise(resolve => setTimeout(resolve, 10_000).unref())])
    if (daemon.exitCode === null) daemon.kill('SIGKILL')
  }
  model.closeAllConnections()
  await new Promise(resolve => model.close(resolve))
  await rm(home, { recursive: true, force: true })
  await rm(workspace, { recursive: true, force: true })
  if (desktopHome) await rm(desktopHome, { recursive: true, force: true })
  if (desktopBuild) await rm(desktopBuild, { recursive: true, force: true })
}
