import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { app } from 'electron'
import { hasRuntime } from './edition'

const computerUseName = 'Hexbot Computer Use'
export const computerUseApp = computerUseName + '.app'
export const computerUseBinary = 'Contents/MacOS/' + computerUseName

export function computerUseBundle() {
  return join(
    process.resourcesPath,
    app.isPackaged && hasRuntime ? 'hexbot-native' : '',
    computerUseApp
  )
}

// Only the helper can check its own permissions. This never requests access.
export async function macPermissionNote(program?: string): Promise<null | string> {
  if (!program) return 'Could not find Hexbot Computer Use.'
  const result = await promisify(execFile)(program, ['--permissions'], { timeout: 5000 }).catch(
    () => null
  )
  const status = result?.stdout.trim()
  if (status === 'ready') return null
  return status || 'Could not check Hexbot Computer Use permissions on this Mac.'
}
