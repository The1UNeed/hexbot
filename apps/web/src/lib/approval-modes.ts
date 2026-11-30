import type { ApprovalMode } from './types'

/** The approval modes, strictest first. The daemon calls Auto `smart` and Bypass `off`. */
export const APPROVAL_MODES: { description: string; label: string; value: ApprovalMode }[] = [
  {
    description:
      'Ask before every file change and code run. On this computer, commands run read-only, without internet access.',
    label: 'Manual',
    value: 'manual'
  },
  {
    description:
      'Work freely in this computer’s workspace and on the bots’ computer. On this computer, steps outside the workspace sandbox are checked by a model, and only risky ones ask first.',
    label: 'Auto',
    value: 'smart'
  },
  {
    description:
      'Never ask and use no sandbox. Bots can read and change anything on this computer.',
    label: 'Bypass',
    value: 'off'
  }
]

/** Older daemons reject Bypass for members; keep a stored selection visible. */
export function approvalModes(role: 'admin' | 'member' | undefined, current: string | undefined) {
  return APPROVAL_MODES.filter(
    mode => role !== 'member' || mode.value !== 'off' || current === 'off'
  )
}
