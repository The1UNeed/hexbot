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

// Scope the proof key and the candidate set to one paired session. A probe
// carries a challenge and, for a downgrade, the public opt-in handle.
export class DeviceRoutes {
  private hints?: RouteHints
  private rows: Probe[] = []
  private attempted = new Set<string>()

  get hasAlternatives() {
    return !!this.hints
  }

  report(send: (params: { routes: Probe[] }) => Promise<unknown>) {
    // Both clients report once the socket has opened or resumed.
    this.attempted.clear()

    if (this.rows.length > 1) {
      void send({ routes: this.rows }).catch(() => {})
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

      return Promise.all(
        Array.from(origins, async origin => {
          const url = new URL(origin)

          const row: Probe = {
            address: url.host,
            route: routeName(url),
            state: 'unavailable',
            latency_ms: null
          }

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

          return { origin, row }
        })
      )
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
    const verified = eligible()
    const issuers = verified.map(p => p.origin).filter(origin => origin !== original)

    if (verified.some(p => p.origin === original)) {
      issuers.unshift(original)
    } else {
      issuers.push(original)
    }

    let issuer: string
    let result: SocketTicket

    for (;;) {
      issuer = issuers.shift()!

      try {
        result = await mint(issuer)

        if (!result.ticket) {
          throw new Error('The daemon did not return a connection ticket.')
        }

        break
      } catch (error) {
        if (error instanceof DeviceAuthError || !issuers.length) {
          throw error
        }

        const failed = verified.find(p => p.origin === issuer)

        if (failed) {
          failed.row.state = 'unavailable'
        }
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
