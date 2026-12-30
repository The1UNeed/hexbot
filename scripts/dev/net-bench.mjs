// How Hexbot behaves on a bad connection: the production web bundle in a real
// browser, a real daemon, pinned Pi and a local model, with a proxy between the
// browser and the daemon that adds delay, a bandwidth cap, stalls and drops.
// No live Hexbot state.
//
// Build the daemon and web bundle, then run: node scripts/dev/net-bench.mjs
//
//   PROFILES=lan,far,poor  networks to measure (see `profiles` below; also `slow`, `bad`)
//   BOTS=6                 bots; every chat but the first is seeded with history
//   TURNS=25  ROW_KB=12    size of each seeded chat (about 1 MB)
//   TOKENS=300 TOKEN_MS=25 the streamed reply: words, and the gap between them
//   TOKEN_MS=0             no pacing, to isolate delivery from model generation
//   SENDS=1                ordinary sends per profile, including the first
//   SCENARIOS=…            a subset of start,send,stall,cut,silent,dead,wake,offline,long
//   HEXBOT_BIN=…           another daemon build
//   WEB_DIST=…             another web build, such as main's
//   BENCH_OUT=file.json    the full report
//   SHOTS=dir              screenshots of the app while the network is gone
//   FRAMES=1  CONNS=1      print the socket's frames, and each connection through the proxy
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(path.join(root, 'apps/desktop/package.json'))
const { chromium } = require('@playwright/test')
const binary = process.env.HEXBOT_BIN ?? path.join(root, 'backend/hexbot-core/target/debug/hexbot')
const pi = path.join(root, 'backend/pi-runtime/node_modules/.bin/pi')
const number = (name, fallback) => Number(process.env[name] ?? fallback)
const BOTS = number('BOTS', 6)
const TURNS = number('TURNS', 25)
const ROW_KB = number('ROW_KB', 12)
const TOKENS = number('TOKENS', 300)
const TOKEN_MS = number('TOKEN_MS', 25)
const SENDS = number('SENDS', 1)
const WEB_DIST = process.env.WEB_DIST ?? path.join(root, 'apps/web/dist')
const SCENARIOS = (process.env.SCENARIOS ?? 'start,send,stall,cut,silent,dead,wake,offline,long').split(',')

// One-way delay and jitter in ms, and bits a second each way. `hiccup` stalls
// the link for `ms` every `every` ms, as a burst of lost packets does.
const profiles = {
  lan: { delay: 1, jitter: 0, down: 0, up: 0 },
  // The same bandwidth as "bad" with a shorter path to the daemon.
  slow: { delay: 60, jitter: 15, down: 200_000, up: 100_000 },
  far: { delay: 150, jitter: 30, down: 8_000_000, up: 2_000_000 },
  poor: { delay: 350, jitter: 120, down: 1_500_000, up: 500_000, hiccup: { every: 9000, ms: 1500 } },
  // A phone on one bar: here a streamed reply's frames, not its text, fill the link.
  bad: { delay: 300, jitter: 30, down: 200_000, up: 100_000 }
}
const PROFILES = (process.env.PROFILES ?? 'lan,far,poor').split(',')

const home = await mkdtemp(path.join(tmpdir(), 'hexbot-net-bench-'))
const workspace = await mkdtemp(path.join(tmpdir(), 'hexbot-net-workspace-'))
let daemon, browser, socket, proxy
let log = ''
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * A TCP proxy that behaves like a slow, lossy path. Every connection gets the
 * profile's delay and bandwidth in both directions, and the source is paused
 * when the link backs up, so the sender feels the slow link as it would a real one.
 */
function impairedProxy(target) {
  const state = { profile: profiles.lan, stallUntil: 0, links: new Set(), down: 0, up: 0, connections: 0, offline: false }
  const lane = (link, from, to, direction) => {
    const queue = []
    let free = 0
    let last = 0
    let queued = 0
    let timer = null
    const pump = () => {
      timer = null
      if (link.dead) return
      const now = performance.now()
      const until = Math.max(state.stallUntil, link.stallUntil)
      if (now < until) {
        timer = setTimeout(pump, until - now)
        return
      }
      while (queue.length && queue[0].at <= now) {
        const { chunk } = queue.shift()
        queued -= chunk.length
        if (!to.destroyed) to.write(chunk)
      }
      if (queued < 64 * 1024 && from.isPaused()) from.resume()
      if (queue.length) timer = setTimeout(pump, Math.max(1, queue[0].at - performance.now()))
      else if (link.ending?.[direction] && !to.destroyed) to.end()
    }
    from.on('data', data => {
      state[direction] += data.length
      if (process.env.CONNS) {
        link[direction] = (link[direction] ?? 0) + data.length
        if (direction === 'up') for (const line of data.toString('latin1').split('\r\n')) if (/^(GET|POST) /.test(line)) console.log(String(Date.now() % 1000000).padStart(6), `conn${link.id}`, line.slice(0, 80))
      }
      const { delay, jitter } = state.profile
      const bps = state.profile[direction]
      // Small pieces, so a capped link delivers a large frame as a trickle.
      for (let offset = 0; offset < data.length; offset += 4096) {
        const chunk = data.subarray(offset, offset + 4096)
        const now = performance.now()
        free = Math.max(now, free) + (bps ? (chunk.length * 8000) / bps : 0)
        last = Math.max(last, free + delay + Math.random() * jitter)
        queue.push({ at: last, chunk })
        queued += chunk.length
      }
      if (queued > 256 * 1024) from.pause()
      if (!timer) timer = setTimeout(pump, Math.max(1, queue[0].at - performance.now()))
    })
    from.on('end', () => {
      link.ending = { ...link.ending, [direction]: true }
      if (!queue.length && !to.destroyed && !link.dead) to.end()
    })
  }
  const server = net.createServer(client => {
    if (state.offline) {
      // No route: a new connection fails at once and nothing answers.
      client.destroy()
      return
    }
    const upstream = net.connect(target, '127.0.0.1')
    // A new connection costs a round trip before its first byte moves, as
    // the handshake of a real one does.
    const link = { client, upstream, dead: false, stallUntil: performance.now() + 3 * state.profile.delay, id: state.connections }
    state.links.add(link)
    state.connections++
    client.setNoDelay(true)
    upstream.setNoDelay(true)
    lane(link, client, upstream, 'up')
    lane(link, upstream, client, 'down')
    const close = () => {
      if (process.env.CONNS && !link.logged) {
        link.logged = true
        console.log(String(Date.now() % 1000000).padStart(6), `conn${link.id} closed, ${link.down ?? 0} bytes down`)
      }
      // A quiet connection stays open on the browser's side until it is reset.
      if (link.dead && !client.destroyed) return
      state.links.delete(link)
      client.destroy()
      upstream.destroy()
    }
    client.on('error', close).on('close', close)
    upstream.on('error', close).on('close', close)
  })
  return {
    server,
    state,
    use: profile => (state.profile = profile),
    /** Nothing moves for `ms`; connections stay open. */
    stall: ms => {
      if (process.env.CONNS) console.log(String(Date.now() % 1000000).padStart(6), `stall ${ms} ms`)
      state.stallUntil = performance.now() + ms
    },
    /** Every open connection is reset, as when the network changes and says so. */
    cut: () => {
      for (const link of state.links) {
        link.client.destroy()
        link.upstream.destroy()
      }
    },
    /**
     * Every open connection goes quiet for good without closing, as when a
     * phone moves from Wi-Fi to mobile data. New connections work.
     */
    silence: () => {
      for (const link of state.links) {
        link.dead = true
        link.upstream.destroy()
      }
    },
    /** No network at all: open connections go quiet and new ones fail, until `online()`. */
    offline: () => {
      state.offline = true
      for (const link of state.links) {
        link.dead = true
        link.upstream.destroy()
      }
    },
    online: () => {
      state.offline = false
      // The quiet connections are gone for good, as a NAT forgets them.
      for (const link of state.links) link.client.destroy()
      state.links.clear()
    },
    counters: () => ({ down: state.down, up: state.up, connections: state.connections })
  }
}

// Deterministic filler, so runs compare.
let seed = 7
const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
// Filler that compresses about as real chat history does (gzip takes it to
// roughly a third): a few thousand made-up words, the common ones often.
const letters = 'etaoinshrdlucmfwypvbgkjqxz'
const words = Array.from({ length: 6000 }, () =>
  Array.from({ length: 2 + Math.floor(random() * 8) }, () => letters[Math.floor(random() ** 1.6 * letters.length)]).join('')
)
const prose = length => {
  let text = ''
  while (text.length < length) text += words[Math.floor(random() ** 2.2 * words.length)] + ' '
  return text.slice(0, length)
}
function seedHistory(database, bot, section) {
  const insert = database.prepare('INSERT INTO native_messages(session_id, seq, message_json) VALUES (?, ?, ?)')
  let seq = Number(database.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM native_messages WHERE session_id = ?').get(section).n)
  let at = Date.now() / 1000 - TURNS * 600
  const row = message => {
    at += 5
    insert.run(section, ++seq, JSON.stringify({ timestamp: at, row_id: `${section}-${seq}`, ...message }))
  }
  for (let turn = 1; turn <= TURNS; turn++) {
    const turnId = `${section}-turn-${turn}`
    const text = prose(300)
    row({ role: 'user', display_kind: 'normal', text, content: [{ type: 'text', text }], turn_id: turnId })
    for (let call = 0; call < 3; call++) {
      const id = `functions.web_search:${turn}-${call}`
      row({
        role: 'assistant',
        turn_id: turnId,
        reasoning: prose(800),
        text: call ? '' : prose(180),
        stop_reason: 'toolUse',
        tool_calls: [{ id, type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: prose(60), limit: 8 }) } }]
      })
      const result = prose(Math.round(ROW_KB * 1024 * (0.3 + random() * 1.4)))
      row({
        role: 'tool',
        turn_id: turnId,
        name: 'web_search',
        tool_name: 'web_search',
        tool_id: id,
        tool_call_id: id,
        context: prose(60),
        is_error: false,
        nested_calls: { calls: null },
        text: result,
        content: [{ type: 'text', text: result }]
      })
    }
    row({ role: 'assistant', turn_id: turnId, reasoning: prose(500), stop_reason: 'stop', text: `${prose(900)}\nHistory marker ${bot}.` })
  }
}

// A reply to "run:<tag>" streams `<tag>1 <tag>2 …`, so the page shows exactly
// which words arrived. Anything else gets one short sentence.
const turn = {}
const model = http.createServer(async (request, response) => {
  if (request.url?.endsWith('/models')) {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'test-model' }] }))
    return
  }
  let body = ''
  for await (const chunk of request) body += chunk
  const frame = (delta, finish_reason = null) =>
    `data: ${JSON.stringify({ id: 'bench', object: 'chat.completion.chunk', model: 'test-model', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  let tag
  try {
    const last = JSON.parse(body).messages.filter(message => message.role === 'user').at(-1)
    const said = typeof last.content === 'string' ? last.content : last.content.map(part => part.text ?? '').join(' ')
    tag = /run:([a-z0-9]+)/.exec(said)?.[1]
  } catch {}
  if (!tag) {
    response.write(frame({ role: 'assistant', content: 'Seed reply.' }))
  } else {
    if (tag === turn.tag) turn.modelAt = Date.now()
    response.write(frame({ role: 'assistant', content: '' }))
    for (let n = 1; n <= TOKENS && !response.destroyed; n++) {
      response.write(frame({ content: `${tag}${n} ` }))
      if (n === TOKENS && tag === turn.tag) turn.lastWordAt = Date.now()
      if (TOKEN_MS) await sleep(TOKEN_MS)
    }
  }
  response.write(frame({}, 'stop'))
  response.end('data: [DONE]\n\n')
})

const round = value => (typeof value === 'number' ? Math.round(value) : value)

try {
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  const modelBase = `http://127.0.0.1:${model.address().port}/v1`
  await mkdir(path.join(home, 'users/local'), { recursive: true })
  await writeFile(path.join(home, 'users/local/user.md'), 'Bench user.')
  await writeFile(
    path.join(home, 'config.yaml'),
    `model:\n  provider: lmstudio\n  default: test-model\n  base_url: ${modelBase}\n  api_key: fixture\n`
  )
  await access(path.join(WEB_DIST, 'index.html'))

  // The browser only ever talks to the proxy, so the daemon must accept its origin.
  const listener = net.createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const proxyPort = listener.address().port
  listener.close()
  await once(listener, 'close')
  // A name that is not this computer's own, as a far daemon's is: the app
  // asks a daemon it reaches by such a name to compress large answers.
  const origin = `http://bench.localhost:${proxyPort}`
  const env = { ...process.env, HEXBOT_HOME: home, HEXBOT_PI_EXECUTABLE: pi, HEXBOT_WEB_DIST: WEB_DIST, HEXBOT_WEB_DEV_URL: origin }
  daemon = spawn(binary, ['serve', '--host', '127.0.0.1', '--port', '0'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  daemon.stderr.on('data', data => (log += data))
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Daemon readiness: ${log}`)), 30_000)
    daemon.on('exit', code => reject(new Error(`Daemon exited ${code}: ${log}`)))
    daemon.stdout.on('data', data => {
      log += data
      const match = /HERMES_BACKEND_READY port=(\d+)/.exec(log)
      if (match) {
        clearTimeout(timer)
        resolve(Number(match[1]))
      }
    })
  })
  proxy = impairedProxy(port)
  proxy.server.listen(proxyPort, '127.0.0.1')
  await once(proxy.server, 'listening')

  // The bench's own connection goes straight to the daemon: it sets things up
  // and sees what the daemon really did, and when.
  const token = (await readFile(path.join(home, 'local-device.token'), 'utf8')).trim()
  socket = new WebSocket(`ws://127.0.0.1:${port}/api/ws?token=${encodeURIComponent(token)}`)
  const pending = new Map()
  let nextId = 0
  socket.addEventListener('message', event => {
    for (const line of String(event.data).split('\n').filter(Boolean)) {
      const reply = JSON.parse(line)
      if (reply.method === 'event' && turn.modelAt) {
        if (reply.params.type === 'message.delta') {
          // One frame may carry several words on a busy link.
          turn.words += reply.params.payload.text.split(turn.tag).length - 1
        }
        if (reply.params.type === 'message.complete') turn.doneAt = Date.now()
      }
      pending.get(reply.id)?.(reply)
      pending.delete(reply.id)
    }
  })
  await once(socket, 'open')
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++nextId
      pending.set(id, reply => (reply.error ? reject(new Error(JSON.stringify(reply.error))) : resolve(reply.result)))
      socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  await rpc('hexbot.settings.set', {
    patch: { workspace_dir: workspace, dream_enabled: false, approval_mode: 'off', default_model: 'lmstudio/test-model', billing_notice_ack: true }
  })
  const bots = []
  for (let i = 0; i < BOTS; i++) {
    const name = `bench${i}`
    const { section } = await rpc('hexbot.bots.create', {
      name,
      display_name: `Bench ${i}`,
      model: 'test-model',
      provider: 'lmstudio',
      persona: `You are Bench ${i}.`,
      tools: []
    })
    await writeFile(
      path.join(home, `profiles/${name}/config.yaml`),
      `model:\n  provider: lmstudio\n  default: test-model\n  api_key: fixture\n  base_url: ${modelBase}\ntools:\n  enabled_toolsets: []\napproval_mode: off\n`
    )
    bots.push({ name, section: section.id })
  }
  const database = new DatabaseSync(path.join(home, 'hexbot-runtime.db'))
  database.exec('PRAGMA busy_timeout = 10000')
  let bytes = 0
  for (const bot of bots.slice(1)) {
    seedHistory(database, bot.name, bot.section)
    bytes += database.prepare('SELECT SUM(LENGTH(message_json)) AS n FROM native_messages WHERE session_id = ?').get(bot.section).n
  }
  database.close()
  const idle = async () => {
    for (let tries = 0; ; tries++) {
      const { bots: listed } = await rpc('hexbot.bots.list')
      if (listed.every(bot => bot.status === 'idle')) return
      assert(tries < 900, 'turns finish')
      await sleep(100)
    }
  }
  console.log(`${BOTS} bots, ${(bytes / Math.max(1, BOTS - 1) / 1024 / 1024).toFixed(1)} MB in each seeded chat, reply of ${TOKENS} words over ${(TOKENS * TOKEN_MS) / 1000}s`)

  const pairingCode = async () => /^Pairing code: (\S+)/m.exec((await promisify(execFile)(binary, ['pair'], { env })).stdout)?.[1]
  browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP bench.localhost 127.0.0.1'] })
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } })
  const errors = []
  const chat = bots[0]
  const other = bots[1]
  const chatUrl = `${origin}/b/${chat.name}/s/${chat.section}`

  // Records, every 25 ms, how many of the reply's words the chat shows and
  // whether the window is locked, from the moment the page loads.
  const recorder = () => {
    const bench = (window.__bench = { samples: [], lockedMs: 0, lockedSpans: 0, noticeMs: 0, tag: null })
    let last = Date.now()
    let wasLocked = false
    setInterval(() => {
      const now = Date.now()
      const locked = Boolean(document.querySelector('[data-testid="connection-lost"]'))
      if (locked) bench.lockedMs += now - last
      if (document.querySelector('[data-testid="connection-notice"]')) bench.noticeMs += now - last
      if (locked && !wasLocked) bench.lockedSpans++
      wasLocked = locked
      last = now
      if (!bench.tag) return
      if (!bench.echoAt) {
        const messages = document.querySelectorAll('[data-testid="user-message"]')
        if ([...messages].some(node => node.textContent === `run:${bench.tag}`)) bench.echoAt = now
      }
      const text = [...document.querySelectorAll('[data-testid="bot-message"] .hex-prose')]
        .filter(node => node.textContent.includes(bench.tag) && node.checkVisibility({ opacityProperty: true }))
        .map(node => node.textContent).join(' ')
      const found = text.match(new RegExp(`\\b${bench.tag}\\d+\\b`, 'g')) ?? []
      const count = new Set(found).size
      const previous = bench.samples.at(-1)
      if (!previous || previous[1] !== count || previous[2] !== found.length) bench.samples.push([now, count, found.length])
    }, 25)
  }
  await context.addInitScript(recorder)
  let page
  let sockets = 0
  // Messages the page's socket received: a reply sent a token at a time is
  // hundreds of them, one merged while the link is slow a few.
  let framesDown = 0
  const openPage = async () => {
    await page?.close()
    page = await context.newPage()
    page.setDefaultTimeout(240_000)
    page.on('pageerror', error => errors.push(error.message))
    page.on('websocket', ws => {
      sockets++
      ws.on('framereceived', () => framesDown++)
      const at = () => String(Date.now() % 1000000).padStart(6)
      ws.on('framesent', frame => {
        try {
          const sent = JSON.parse(frame.payload)
          if (sent.method === 'prompt.submit' && sent.params.text === `run:${turn.tag}`) {
            turn.submittedAt ??= Date.now()
          }
          if (process.env.FRAMES && sent.method !== 'gateway.ping') console.log(at(), '>', sent.method, sent.background ? 'background' : '', JSON.stringify(sent.params).slice(0, 70))
        } catch {}
      })
      if (!process.env.FRAMES) return
      console.log(at(), 'socket', ws.url().replace(/ticket=[^&]+/, 'ticket=…'))
      ws.on('framereceived', frame => {
        const size = frame.payload.length
        if (typeof frame.payload !== 'string') return void (size > 2000 && console.log(at(), '< piece', size))
        try {
          const got = JSON.parse(frame.payload)
          if (got.method === 'event') { if (!/delta|status.update|session\./.test(got.params.type)) console.log(at(), '< event', got.params.type, size) }
          else if (size > 2000) console.log(at(), '< answer', got.id, size)
        } catch {}
      })
      ws.on('close', () => console.log(at(), 'socket closed'))
    })
  }
  const ready = () => page.locator('#conversation-composer:not([disabled])').waitFor()
  const shot = async label => {
    if (!process.env.SHOTS) return
    await mkdir(process.env.SHOTS, { recursive: true })
    await page.screenshot({ path: path.join(process.env.SHOTS, `${label}.png`) }).catch(() => {})
  }
  let sentAt = 0
  let downAtSend = 0
  let framesAtSend = 0
  const watch = tag => {
    Object.assign(turn, { tag, words: 0, submittedAt: null, doneAt: null, modelAt: null, lastWordAt: null })
    return page.evaluate(tag => {
      Object.assign(window.__bench, { tag, samples: [], echoAt: null, lockedMs: 0, lockedSpans: 0, noticeMs: 0 })
    }, tag)
  }
  const ask = async tag => {
    await watch(tag)
    const composer = page.locator('#conversation-composer')
    await composer.fill(`run:${tag}`)
    sentAt = Date.now()
    downAtSend = proxy.counters().down
    framesAtSend = framesDown
    await composer.press('Enter')
  }
  const shown = () => page.evaluate(() => window.__bench.samples.at(-1)?.[1] ?? 0)
  const until = async (check, timeoutMs) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await check()) return true
      await sleep(50)
    }
    return false
  }
  // All the words may be visible before the turn has settled. Check for
  // duplicates after completion, but keep the first and last paint times.
  const replyShown = timeoutMs => until(
    async () => turn.doneAt && (await shown()) >= TOKENS && !(await page.getByTestId('thinking').count()),
    timeoutMs
  )
  const midReply = () => until(() => turn.words >= TOKENS / 3, 240_000)
  // What the person saw: when the whole reply showed, how long after the
  // daemon had finished it, how long the window was locked, and whether any
  // of the reply is missing or shown twice.
  const outcome = async tag => {
    const bench = await page.evaluate(() => window.__bench)
    const first = bench.samples.find(sample => sample[1] > 0)
    const done = bench.samples.find(sample => sample[1] >= TOKENS)
    const text = await page.evaluate(() => [...document.querySelectorAll('[data-testid="bot-message"]')].map(node => node.textContent).join(' '))
    const seen = text.match(new RegExp(`\\b${tag}\\d+\\b`, 'g')) ?? []
    const result = {
      userMessageMs: bench.echoAt ? bench.echoAt - sentAt : null,
      submittedMs: turn.submittedAt ? turn.submittedAt - sentAt : null,
      modelStartedMs: turn.modelAt ? turn.modelAt - sentAt : null,
      modelStreamMs: turn.lastWordAt && turn.modelAt ? turn.lastWordAt - turn.modelAt : null,
      firstWordMs: first ? first[0] - sentAt : null,
      firstWordAfterModelMs: first && turn.modelAt ? first[0] - turn.modelAt : null,
      lastWordAfterModelMs: done && turn.lastWordAt ? done[0] - turn.lastWordAt : null,
      replyShownMs: done ? done[0] - sentAt : null,
      behindDaemonMs: done && turn.doneAt ? done[0] - turn.doneAt : null,
      wordsMissing: TOKENS - new Set(seen).size,
      wordsTwice: seen.length - new Set(seen).size,
      windowLockedMs: bench.lockedMs,
      timesLocked: bench.lockedSpans,
      noticeMs: bench.noticeMs,
      kilobytesDown: (proxy.counters().down - downAtSend) / 1024,
      framesDown: framesDown - framesAtSend
    }
    return Object.fromEntries(Object.entries(result).map(([key, value]) => [key, round(value)]))
  }

  const report = {}
  for (const name of PROFILES) {
    const profile = profiles[name]
    assert(profile, `unknown profile ${name}`)
    const results = (report[name] = {})
    // Each reply's words are its own, so an earlier run's reply never counts.
    const tagOf = scenario => `${scenario}${name}`
    let hiccups = null
    const useProfile = () => {
      proxy.use(profile)
      if (profile.hiccup && !hiccups) hiccups = setInterval(() => proxy.stall(profile.hiccup.ms), profile.hiccup.every)
    }
    const calm = () => {
      clearInterval(hiccups)
      hiccups = null
      proxy.use(profiles.lan)
    }
    console.log(`\n== ${name}: ${profile.delay * 2} ms round trip${profile.down ? `, ${profile.down / 1e6} Mbit/s down` : ''}${profile.hiccup ? `, a ${profile.hiccup.ms} ms stall every ${profile.hiccup.every / 1000}s` : ''}`)
    const say = (scenario, result) => {
      results[scenario] = result
      console.log(scenario.padEnd(8), JSON.stringify(result))
    }
    // Sign in on a clean link; pairing is not what is measured.
    calm()
    await context.clearCookies()
    await openPage()
    await page.goto(`${origin}/login?code=${await pairingCode()}`)
    await page.goto(chatUrl)
    await ready()

    if (SCENARIOS.includes('start')) {
      // Opening the app on a device that holds nothing yet: until the chat
      // takes typing, and until every chat's history has come over.
      await page.goto('about:blank')
      const cdp = await context.newCDPSession(page)
      await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'indexeddb,cache_storage' })
      await cdp.detach()
      useProfile()
      const before = proxy.counters()
      await openPage()
      const started = Date.now()
      await page.goto(chatUrl)
      await ready()
      const typingMs = Date.now() - started
      let quiet = 0
      let lastDown = proxy.counters().down
      while (quiet < 4000 && Date.now() - started < 300_000) {
        await sleep(500)
        const down = proxy.counters().down
        quiet = down - lastDown < 2048 ? quiet + 500 : 0
        lastDown = down
      }
      const after = proxy.counters()
      say('start', {
        typingMs,
        allChatsMs: Date.now() - started - 4000,
        megabytesDown: Math.round(((after.down - before.down) / 1024 / 1024) * 10) / 10,
        connections: after.connections - before.connections
      })
    }

    if (SCENARIOS.includes('send')) {
      useProfile()
      for (let i = 1; i <= SENDS; i++) {
        const scenario = i === 1 ? 'send' : `send${i}`
        await idle()
        await ask(tagOf(scenario))
        if (process.env.SHOTS && i === 1) {
          await until(async () => (await shown()) > 0, 15_000)
          await shot(`${tagOf(scenario)}-first`)
        }
        await replyShown(TOKENS * TOKEN_MS + 120_000)
        say(scenario, await outcome(tagOf(scenario)))
        await shot(tagOf(scenario))
      }
    }

    if (SCENARIOS.includes('stall')) {
      // Eight seconds of nothing in the middle of a reply; no connection closes.
      useProfile()
      await idle()
      await ask(tagOf('stall'))
      await midReply()
      proxy.stall(8000)
      await replyShown(TOKENS * TOKEN_MS + 120_000)
      say('stall', await outcome(tagOf('stall')))
    }

    if (SCENARIOS.includes('cut')) {
      // The connection is reset in the middle of a reply.
      useProfile()
      await idle()
      await ask(tagOf('cut'))
      await midReply()
      proxy.cut()
      await replyShown(TOKENS * TOKEN_MS + 120_000)
      say('cut', await outcome(tagOf('cut')))
    }

    if (SCENARIOS.includes('silent')) {
      // The connection dies without a word in the middle of a reply, as when
      // a laptop changes network. New connections work straight away.
      useProfile()
      await idle()
      await ask(tagOf('silent'))
      await midReply()
      proxy.silence()
      await replyShown(TOKENS * TOKEN_MS + 150_000)
      say('silent', await outcome(tagOf('silent')))
    }

    if (SCENARIOS.includes('dead')) {
      // The connection dies without a word while nothing happens, and then
      // the person sends a message.
      useProfile()
      await idle()
      await sleep(3000)
      const before = sockets
      proxy.silence()
      await sleep(1500)
      await ask(tagOf('dead'))
      await replyShown(TOKENS * TOKEN_MS + 120_000)
      say('dead', { ...(await outcome(tagOf('dead'))), newSockets: sockets - before })
    }

    if (SCENARIOS.includes('wake')) {
      // The same, but the computer says its network came back, as it does
      // on waking: how long until the app has a socket that works.
      useProfile()
      await idle()
      await sleep(3000)
      const before = sockets
      proxy.silence()
      const woke = Date.now()
      const replaced = page.waitForEvent('websocket', { timeout: 30_000 })
      await page.evaluate(() => window.dispatchEvent(new Event('online')))
      const ws = await replaced
      await ws.waitForEvent('framereceived', { timeout: 30_000 })
      say('wake', { workingSocketMs: Date.now() - woke, newSockets: sockets - before })
    }

    if (SCENARIOS.includes('offline')) {
      // Twenty seconds with no network. Meanwhile the person opens another
      // chat, comes back, and sends a message; then the network returns.
      useProfile()
      await idle()
      await sleep(1500)
      await watch(tagOf('offline'))
      proxy.offline()
      const wentOffline = Date.now()
      await sleep(3000)
      const act = async (action, timeout = 4000) => {
        const started = Date.now()
        try {
          await action(timeout)
          return Date.now() - started
        } catch {
          return null
        }
      }
      // Each is null when the window would not take it.
      const openOtherChatMs = await act(async timeout => {
        await page.locator(`[data-roster-id="bot:${other.name}"]`).first().click({ timeout })
        await page.getByTestId('bot-message').filter({ hasText: `History marker ${other.name}.` }).first().waitFor({ timeout })
      })
      const backMs = await act(async timeout => {
        await page.locator(`[data-roster-id="bot:${chat.name}"]`).first().click({ timeout })
        await page.locator('#conversation-composer:not([disabled])').waitFor({ timeout })
      })
      const typeAndSendMs = await act(async timeout => {
        const composer = page.locator('#conversation-composer')
        await composer.fill(`run:${tagOf('offline')}`, { timeout })
        sentAt = Date.now()
        await composer.press('Enter', { timeout })
        await page.getByTestId('user-message').filter({ hasText: `run:${tagOf('offline')}` }).first().waitFor({ timeout })
      })
      await sleep(Math.max(0, 19_000 - (Date.now() - wentOffline)))
      await shot(`${name}-offline-19s`)
      await sleep(Math.max(0, 20_000 - (Date.now() - wentOffline)))
      proxy.online()
      const backOnline = Date.now()
      const arrived = await replyShown(TOKENS * TOKEN_MS + 90_000)
      const result = await outcome(tagOf('offline'))
      say('offline', {
        openOtherChatMs,
        backMs,
        typeAndSendMs,
        replyAfterNetworkBackMs: arrived && typeAndSendMs !== null ? result.replyShownMs - (backOnline - sentAt) : null,
        wordsMissing: typeAndSendMs === null ? null : result.wordsMissing,
        wordsTwice: result.wordsTwice,
        windowLockedMs: result.windowLockedMs,
        noticeMs: result.noticeMs
      })
    }
    if (SCENARIOS.includes('long')) {
      // Forty-five seconds with no network, longer than the app waits for a
      // new socket: it has to connect from scratch. Before the network
      // returns the person reads another chat; after, they send a message.
      useProfile()
      await idle()
      await sleep(1500)
      await watch(tagOf('long'))
      proxy.offline()
      const wentOffline = Date.now()
      await sleep(38_000)
      const act = async (action, timeout) => {
        const started = Date.now()
        try {
          await action(timeout)
          return Date.now() - started
        } catch {
          return null
        }
      }
      const readOtherChatMs = await act(async timeout => {
        await page.locator(`[data-roster-id="bot:${other.name}"]`).first().click({ timeout })
        await page.getByTestId('bot-message').filter({ hasText: `History marker ${other.name}.` }).first().waitFor({ timeout })
      }, 4000)
      await shot(`${name}-offline-40s-other-chat`)
      await act(timeout => page.locator(`[data-roster-id="bot:${chat.name}"]`).first().click({ timeout }), 2000)
      await sleep(Math.max(0, 45_000 - (Date.now() - wentOffline)))
      proxy.online()
      const backOnline = Date.now()
      const typingAfterNetworkBackMs = await act(async timeout => {
        await page.locator(`[data-roster-id="bot:${chat.name}"]`).first().click({ timeout })
        await page.locator('#conversation-composer:not([disabled])').waitFor({ timeout })
        await page.waitForFunction(() => document.querySelector('[data-testid="root-connection-status"]')?.dataset.connectionState === 'connected', null, { timeout })
      }, 120_000)
      let replyAfterNetworkBackMs = null
      if (typingAfterNetworkBackMs !== null) {
        const composer = page.locator('#conversation-composer')
        await composer.fill(`run:${tagOf('long')}`)
        sentAt = Date.now()
        downAtSend = proxy.counters().down
        await composer.press('Enter')
        if (await replyShown(TOKENS * TOKEN_MS + 120_000)) replyAfterNetworkBackMs = Date.now() - backOnline
      }
      const result = await outcome(tagOf('long'))
      say('long', {
        readOtherChatMs,
        typingAfterNetworkBackMs,
        replyAfterNetworkBackMs,
        wordsMissing: result.wordsMissing,
        wordsTwice: result.wordsTwice,
        windowLockedMs: result.windowLockedMs,
        noticeMs: result.noticeMs
      })
    }
    calm()
    await sleep(2000)
    await idle()
  }
  report.errors = errors
  report.socketsOpened = sockets
  console.log(`\nsockets opened: ${sockets}`)
  if (errors.length) console.log('page errors', errors)
  if (process.env.BENCH_OUT) await writeFile(process.env.BENCH_OUT, JSON.stringify({ setup: { BOTS, TURNS, ROW_KB, TOKENS, TOKEN_MS, SENDS, profiles }, report }, null, 2))
} finally {
  await browser?.close()
  socket?.close()
  proxy?.server.close()
  proxy?.cut()
  if (daemon && daemon.exitCode === null) {
    daemon.kill('SIGTERM')
    await once(daemon, 'exit')
  }
  model.close()
  model.closeAllConnections()
  await rm(home, { recursive: true, force: true })
  await rm(workspace, { recursive: true, force: true })
}
