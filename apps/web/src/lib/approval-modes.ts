import { approvalHelp } from '@hermes/shared'

import type { ApprovalMode } from './types'

/** The approval modes, strictest first. Older daemons reject Bypass for members. */
export function approvalModes(
  role: 'admin' | 'member' | undefined,
  current: string | undefined,
  interactive?: boolean
) {
  const help = approvalHelp(interactive)
  const modes: { description: string; label: string; value: ApprovalMode }[] = [
    { description: help.manual, label: 'Manual', value: 'manual' },
    { description: help.smart, label: 'Auto', value: 'smart' },
    { description: help.off, label: 'Bypass', value: 'off' }
  ]

  return modes.filter(mode => role !== 'member' || mode.value !== 'off' || current === 'off')
}
