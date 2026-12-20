import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, vi } from 'vitest'

import { approvalRespond } from '../../lib/api'
import type { ApprovalRequest } from '../../lib/types'
import { useTranscripts } from '../../stores/transcripts'

import { ApprovalCard } from './index'

vi.mock('../../lib/api', async importOriginal => ({
  ...(await importOriginal()),
  approvalReceived: vi.fn().mockResolvedValue({}),
  approvalRespond: vi.fn().mockResolvedValue({ resolved: true })
}))

const apiKey: ApprovalRequest = {
  choices: ['once', 'deny'],
  command: 'Add your OpenAI API key',
  form: {
    kind: 'vault_secret',
    site: 'platform.openai.com',
    title: 'OpenAI',
    type: 'api_key',
    variable: 'OPENAI_API_KEY'
  },
  receivedAt: 1,
  requestId: 'ap-1',
  sessionId: 's-1'
}

describe('key card', () => {
  beforeEach(() => {
    vi.mocked(approvalRespond).mockClear()
    useTranscripts.getState().dropAll()
    useTranscripts.getState().approvalRequest('s-1', {
      choices: ['once', 'deny'],
      command: apiKey.command,
      form: apiKey.form,
      request_id: 'ap-1'
    })
  })

  it('takes an API key behind Add key and sends it with the answer only', async () => {
    const { rerender } = render(<ApprovalCard approval={apiKey} />)
    expect(screen.getByRole('group', { name: 'Add your OpenAI API key' })).toBeVisible()
    expect(screen.getByText('API key · $OPENAI_API_KEY')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Add key' }))
    const key = screen.getByLabelText('Key')
    expect(key).toHaveAttribute('type', 'password')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.change(key, { target: { value: 'sk-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(approvalRespond).toHaveBeenCalledWith('s-1', 'ap-1', 'once', {
        passphrase: '',
        secret: 'sk-secret'
      })
    )
    rerender(<ApprovalCard approval={{ ...apiKey, decision: 'once' }} />)
    expect(screen.getByText('Saved')).toBeVisible()
    expect(screen.queryByDisplayValue('sk-secret')).toBeNull()
  })

  it('takes an SSH private key and its passphrase, or Not now', async () => {
    const ssh: ApprovalRequest = {
      ...apiKey,
      command: 'Add your GitHub SSH key',
      form: { host: 'git@github.com', kind: 'vault_secret', title: 'GitHub', type: 'ssh_key' }
    }

    render(<ApprovalCard approval={ssh} />)
    expect(screen.getByText('SSH key · git@github.com')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Add key' }))
    expect(screen.getByLabelText('Private key').tagName).toBe('TEXTAREA')
    expect(screen.getByLabelText('Passphrase (if the key has one)')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    await waitFor(() =>
      expect(approvalRespond).toHaveBeenCalledWith('s-1', 'ap-1', 'deny', undefined)
    )
  })

  it.each([
    ['secure_note', 'Note', 'notes'],
    ['identity', 'Full name', 'name'],
    ['credit_card', 'Security code', 'cvv']
  ] as const)('sends %s fields only with the private answer', async (type, label, key) => {
    const card: ApprovalRequest = {
      ...apiKey,
      form: { kind: 'vault_secret', type, title: 'Travel' }
    }

    const { rerender } = render(<ApprovalCard approval={card} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add details' }))
    fireEvent.change(screen.getByLabelText(label), { target: { value: 'private value' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(approvalRespond).toHaveBeenCalledWith('s-1', 'ap-1', 'once', {
        passphrase: '',
        secret: JSON.stringify({ [key]: 'private value' })
      })
    )
    rerender(<ApprovalCard approval={{ ...card, decision: 'once' }} />)
    expect(screen.getByText('Saved')).toBeVisible()
    expect(screen.queryByDisplayValue('private value')).toBeNull()
    expect(JSON.stringify(useTranscripts.getState())).not.toContain('private value')
  })
})
