import { DeviceAuthError } from './device-proof-error'

export interface RouteHints {
  id: string
  identity_key: string
  origins: string[]
  direct_lan: boolean
  lan_check?: string | null
}
export interface SocketTicket {
  ticket: string
  routes?: RouteHints
}

/** As many connections as a browser or phone keeps open to one server. */
const FRESH_AT_ONCE = 6
const FRESH_TRIES = FRESH_AT_ONCE + 3
const FRESH_EVERY_MS = 300

/**
 * The first answer to a request made again every so often until one comes.
 * What kills a socket kills the idle connections beside it, and a request
 * given one of those hangs until its timeout. Each try takes one of them out
 * of the way, so the answer comes over a new connection. When every
 * connection is dead, the first tries must end to make room for a new one:
 * `limitMs` ends each as the try that needs its place starts, and no sooner,
 * since a slow link may be about to answer it.
 * `make` must build each request anew: a device proof works once.
 */
export function firstAnswer<T>(make: (limitMs?: number) => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    let tries = 0
    let waiting = 0
    let timer: ReturnType<typeof setTimeout> | undefined

    const attempt = () => {
      tries += 1
      waiting += 1
      timer = tries < FRESH_TRIES ? setTimeout(attempt, FRESH_EVERY_MS) : undefined

      make(tries <= FRESH_TRIES - FRESH_AT_ONCE ? FRESH_AT_ONCE * FRESH_EVERY_MS : undefined).then(
        value => {
          clearTimeout(timer)
          resolve(value)
        },
        error => {
          waiting -= 1

          // A refusal is an answer. A failure with nothing else on its way
          // means there is no network to wait for.
          if (error instanceof DeviceAuthError || !waiting) {
            clearTimeout(timer)
            tries = FRESH_TRIES
            reject(error)
          }
        }
      )
    }

    attempt()
  })
}

interface Probe {
  address: string
  route: string
  state: 'active' | 'standby' | 'disabled' | 'unavailable'
  latency_ms: number | null
}

function routeName(url: URL) {
  if (url.protocol === 'https:') {
    return 'Hex Connect'
  }

  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(url.hostname)) {
    return 'Tailscale'
  }

  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url.hostname)) {
    return 'LAN'
  }

  return 'Direct'
}

/** Once another route answered, how much longer the paired address is waited for. */
const PAIRED_GRACE_MS = 200

// Scope the proof key and the candidate set to one paired session. A probe
// carries a challenge and, for a downgrade, the public opt-in handle.
export class DeviceRoutes {
  private hints?: RouteHints
  private rows: Probe[] = []
  private attempted = new Set<string>()
  /** Set while slower routes are still being checked for the report. */
  private checking?: Promise<unknown>

  report(send: (params: { routes: Probe[] }) => Promise<unknown>) {
    // Both clients report once the socket has opened or resumed.
    this.attempted.clear()

    const rows = this.rows

    const now = () => {
      if (rows.length > 1 && this.rows === rows) {
        void send({ routes: rows }).catch(() => {})
      }
    }

    // The connection never waits for a slow or dead route; the report does.
    if (this.checking) {
      void this.checking.then(now)
    } else {
      now()
    }
  }

  async dial(
    saved: string,
    mint: (origin: string) => Promise<SocketTicket>,
    verify: (origin: string, hints: RouteHints) => Promise<void>,
    retry = false
  ) {
    if (!retry) {
      this.attempted.clear()
    }

    const original = new URL(saved).origin
    const known = this.hints

    const candidates = async (hints: RouteHints) => {
      const origins = new Set([original])

      for (const candidate of hints.origins.slice(0, 9)) {
        try {
          const url = new URL(candidate)

          if (
            candidate === url.origin &&
            (url.protocol === 'https:' || (url.protocol === 'http:' && routeName(url) !== 'Direct'))
          ) {
            origins.add(candidate)
          }
        } catch {
          // Ignore invalid advertisements.
        }
      }

      if (origins.size < 2) {
        return []
      }

      const found = Array.from(origins, origin => {
        const url = new URL(origin)

        const row: Probe = {
          address: url.host,
          route: routeName(url),
          state: 'unavailable',
          latency_ms: null
        }

        return { origin, row, settled: false }
      })

      // All are asked at once, so the first to answer is the fastest and
      // the rest need no waiting for: one dead address, such as the home
      // LAN's while out, would hold up every connection until it timed out.
      // The paired address gets a moment more, since only it renews hints.
      await new Promise<void>(resolve => {
        const enough = () => {
          if (!found.some(p => p.row.state === 'standby' && !this.attempted.has(p.origin))) {
            return
          }

          if (found.some(p => p.origin === original && p.settled)) {
            resolve()
          } else {
            setTimeout(resolve, PAIRED_GRACE_MS)
          }
        }

        const checks = found.map(async candidate => {
          const { origin, row } = candidate
          const url = new URL(origin)
          const start = Date.now()

          try {
            const downgrade = original.startsWith('https:') && url.protocol === 'http:'
            const check = downgrade && hints.direct_lan ? hints.lan_check : null
            // Require a fresh pairing-specific signature before a plaintext
            // ticket request, even when the saved HTTPS route is offline.
            await verify(origin, {
              ...hints,
              id: check ? hints.id + '.' + check : hints.id,
              lan_check: check
            })
            row.latency_ms = Math.max(1, Date.now() - start)
            row.state = downgrade && !check ? 'disabled' : 'standby'
          } catch {
            // An unsigned, stale or unreachable address can never take a ticket.
          }

          candidate.settled = true
          enough()
        })

        const checking = Promise.all(checks).then(() => {
          if (this.checking === checking) {
            this.checking = undefined
          }

          resolve()
        })

        this.checking = checking
      })

      return found
    }

    // On reconnect the paired address may be down. Only a fresh proof from
    // an eligible route lets it serve the next proof-bound ticket request.
    let probes = known ? await candidates(known) : []

    const eligible = () =>
      probes
        .filter(p => p.row.state === 'standby')
        .sort((a, b) => a.row.latency_ms! - b.row.latency_ms!)

    // Prefer the paired address for refreshing hints. If its probe failed,
    // leave it last so a new key can still be learned after a daemon restart.
    const tried = new Set<string>()

    const verified = () => {
      const left = eligible().map(p => p.origin).filter(origin => !tried.has(origin))

      return left.includes(original) ? original : left[0]
    }

    const nextIssuer = async () => {
      let next = verified()

      if (!next) {
        // A slower address may still turn out to work.
        await this.checking
        next = verified()
      }

      return next ?? (tried.has(original) ? undefined : original)
    }

    let issuer = (await nextIssuer())!
    let result: SocketTicket

    for (;;) {
      tried.add(issuer)

      try {
        result = await mint(issuer)

        if (!result.ticket) {
          throw new Error('The daemon did not return a connection ticket.')
        }

        break
      } catch (error) {
        const failed = probes.find(p => p.origin === issuer)

        if (failed) {
          failed.row.state = 'unavailable'
        }

        const next = error instanceof DeviceAuthError ? undefined : await nextIssuer()

        if (!next) {
          throw error
        }

        issuer = next
      }
    }

    // Only the paired origin may rotate the verification key, opt-in or
    // address list. A verified alternate supplies just the single-use ticket.
    const hints = issuer === original ? result.routes : known

    if (!hints || !Array.isArray(hints.origins) || !hints.identity_key || !hints.id) {
      this.rows = []
      this.hints = undefined

      return { origin: original, ticket: result.ticket }
    }

    this.hints = hints

    if (
      !known ||
      known.identity_key !== hints.identity_key ||
      known.id !== hints.id ||
      known.direct_lan !== hints.direct_lan ||
      known.lan_check !== hints.lan_check ||
      known.origins.join() !== hints.origins.join()
    ) {
      probes = await candidates(hints)
    }

    // Try every verified route before repeating a failed socket upgrade.
    const ranked = eligible()

    if (ranked.every(p => this.attempted.has(p.origin))) {
      this.attempted.clear()
    }

    const selected = ranked.find(p => !this.attempted.has(p.origin))?.origin ?? original
    this.attempted.add(selected)
    const active = probes.find(p => p.origin === selected)
    this.rows = active
      ? [{ ...active.row, state: 'active' }, ...probes.filter(p => p !== active).map(p => p.row)]
      : []

    return { origin: selected, ticket: result.ticket }
  }
}
