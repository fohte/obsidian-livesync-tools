import { afterEach, describe, expect, it, vi } from 'vitest'

import { getWriteDisabledReason, reportWritesDisabled } from '#write-disabled'

describe('write-disabled reporting', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('reports the settings mismatch before a missing snapshot URL', () => {
    const output = (): unknown => [
      getWriteDisabledReason({
        writeEnabled: false,
        snapshotUrl: undefined,
        canWrite: false,
      }),
      getWriteDisabledReason({
        writeEnabled: true,
        snapshotUrl: undefined,
        canWrite: false,
      }),
      getWriteDisabledReason({
        writeEnabled: true,
        snapshotUrl: undefined,
        canWrite: true,
      }),
      getWriteDisabledReason({
        writeEnabled: true,
        snapshotUrl: 'http://backup.example.invalid/snapshots',
        canWrite: true,
      }),
    ]

    expect(output()).toEqual([
      undefined,
      'settings_mismatch',
      'snapshot_url_missing',
      undefined,
    ])
  })

  it('logs immediately and every hour while writes remain disabled', () => {
    vi.useFakeTimers()
    const logger = { error: vi.fn() }
    const timer = reportWritesDisabled(logger, 'snapshot_url_missing')

    vi.advanceTimersByTime(60 * 60 * 1000)
    clearInterval(timer)

    expect(logger.error.mock.calls).toEqual([
      ['mcp_writes_disabled', { reason: 'snapshot_url_missing' }],
      ['mcp_writes_disabled', { reason: 'snapshot_url_missing' }],
    ])
  })
})
