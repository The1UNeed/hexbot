import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RunState } from '../lib/update-everything'

import { useUpdateRun } from './update-run'

const run = (result: RunState['result']): RunState => ({
  phase: result ? 'done' : 'committing',
  result,
  rows: [],
  runId: 'r'
})

const finished = () => run({ message: 'Everything is updated', ok: true })

describe('a finished run', () => {
  beforeEach(() => vi.useFakeTimers())

  afterEach(() => {
    useUpdateRun.setState({ run: null })
    vi.useRealTimers()
  })

  it('counts down and dismisses itself', () => {
    useUpdateRun.setState({ run: finished() })
    expect(useUpdateRun.getState().dismissIn).toBe(5)

    vi.advanceTimersByTime(4_000)
    expect(useUpdateRun.getState().dismissIn).toBe(1)
    expect(useUpdateRun.getState().run).not.toBeNull()

    vi.advanceTimersByTime(1_000)
    expect(useUpdateRun.getState()).toMatchObject({ dismissIn: null, run: null })
  })

  it('stays until dismissed when it failed', () => {
    useUpdateRun.setState({ run: run({ message: 'Laptop failed', ok: false }) })
    vi.advanceTimersByTime(60_000)
    expect(useUpdateRun.getState().dismissIn).toBeNull()
    expect(useUpdateRun.getState().run?.result?.message).toBe('Laptop failed')
  })

  it('leaves the next run alone after an early Dismiss', () => {
    useUpdateRun.setState({ run: finished() })
    vi.advanceTimersByTime(3_000)
    useUpdateRun.getState().dismiss()
    expect(useUpdateRun.getState().dismissIn).toBeNull()

    useUpdateRun.setState({ run: run(null) })
    vi.advanceTimersByTime(10_000)
    expect(useUpdateRun.getState().run).not.toBeNull()
  })
})
