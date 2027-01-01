// Both Settings clients read the PC's cached daily check. Only a press installs
// the exact package displayed, independently of the Hexbot app update track.
interface Status {
  current: string
  message: string
  version?: string
  digest?: string
}

export interface HexbotOSRow {
  title: string
  message: string
  busy?: boolean
  install?: () => void
}

type Rpc = <T>(method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<T>

export function watchHexbotOS(rpc: Rpc, show: (row: HexbotOSRow) => void) {
  let closed = false
  let busy = false
  let timer: ReturnType<typeof setTimeout> | undefined

  async function refresh(failure?: string) {
    try {
      const { current, message, version, digest } = await rpc<Status>('hexbot.hexbotos.status')

      if (closed || busy) {
        return
      }

      const row: HexbotOSRow = {
        title: 'HexbotOS ' + current,
        message: failure ? failure + ' ' + message : message
      }

      if (version && digest) {
        row.install = async () => {
          if (closed || busy) {
            return
          }

          busy = true
          clearTimeout(timer)
          show({ ...row, busy: true, message: 'Installing HexbotOS ' + version + '…' })

          try {
            await rpc('hexbot.hexbotos.install', { version, digest }, 180_000)

            if (!closed) {
              show({
                title: 'HexbotOS ' + version,
                message: 'Installed. Restart the PC when ready.'
              })
            }
          } catch {
            busy = false

            if (!closed) {
              await refresh('Update failed. Check the PC before retrying.')
            }
          }
        }
      }

      show(row)
    } catch {
      if (!closed && !busy) {
        show({ title: 'HexbotOS', message: 'Could not read the update status.' })
      }
    }

    if (!closed && !busy) {
      timer = setTimeout(() => void refresh(), 60_000)
    }
  }

  void refresh()

  return () => {
    closed = true
    clearTimeout(timer)
  }
}
