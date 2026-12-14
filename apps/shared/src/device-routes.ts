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
  private preferred?: string

  get hasAlternatives() {
    return !!this.hints
  }

  report(send: (params: { routes: Probe[] }) => Promise<unknown>) {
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
    const original = new URL(saved).origin
    const known = this.hints
    const prior = this.preferred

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

    const fastest = (skip?: string) =>
      probes
        .filter(p => p.row.state === 'standby' && p.origin !== skip)
        .sort((a, b) => a.row.latency_ms! - b.row.latency_ms!)[0]?.origin

    const issuer =
      probes.find(p => p.origin === original && p.row.state === 'standby')?.origin ??
      fastest() ??
      original

    let result: SocketTicket

    try {
      result = await mint(issuer)
    } catch (error) {
      if (issuer === original) {
        throw error
      }

      result = await mint(original)
    }

    this.hints = result.routes
    const hints = result.routes

    if (!hints || !Array.isArray(hints.origins) || !hints.identity_key || !hints.id) {
      this.rows = []
      this.hints = undefined

      return { origin: original, ticket: result.ticket }
    }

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

    // A reachable HTTP service may still refuse the socket upgrade.
    const selected = (retry && fastest(prior)) || fastest() || original
    this.preferred = selected
    const active = probes.find(p => p.origin === selected)
    this.rows = active
      ? [{ ...active.row, state: 'active' }, ...probes.filter(p => p !== active).map(p => p.row)]
      : []

    return { origin: selected, ticket: result.ticket }
  }
}
