import { APPROVAL_HELP } from '@hermes/shared'

import type { ApprovalMode } from './types'

/** The approval modes, strictest first. The daemon calls Auto `smart` and Bypass `off`. */
export const APPROVAL_MODES: { description: string; label: string; value: ApprovalMode }[] = [
  {
    description: APPROVAL_HELP.manual,
    label: 'Manual',
    value: 'manual'
  },
  {
    description: APPROVAL_HELP.smart,
    label: 'Auto',
    value: 'smart'
  },
  {
    description: APPROVAL_HELP.off,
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
