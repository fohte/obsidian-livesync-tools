import { afterEach, describe, expect, it, vi } from 'vitest'

import { getWriteDisabledReason, reportWritesDisabled } from '#write-disabled'

describe('write-disabled reporting', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    {
      name: 'is not reported when writes are not enabled',
      availability: {
        writeEnabled: false,
        snapshotUrl: undefined,
        canWrite: false,
      },
      expected: undefined,
    },
    {
      name: 'prefers settings mismatch when the snapshot URL is missing',
      availability: {
        writeEnabled: true,
        snapshotUrl: undefined,
        canWrite: false,
      },
      expected: 'settings_mismatch',
    },
    {
      name: 'reports a missing snapshot URL',
      availability: {
        writeEnabled: true,
        snapshotUrl: undefined,
        canWrite: true,
      },
      expected: 'snapshot_url_missing',
    },
    {
      name: 'is not reported when writes are available',
      availability: {
        writeEnabled: true,
        snapshotUrl: 'http://backup.example.invalid/snapshots',
        canWrite: true,
      },
      expected: undefined,
    },
  ])('$name', ({ availability, expected }) => {
    const output = (): unknown => getWriteDisabledReason(availability)

    expect(output()).toEqual(expected)
  })

  it('logs immediately and every hour while writes remain disabled', () => {
    vi.useFakeTimers()
    const logger = { error: vi.fn() }
    const timer = reportWritesDisabled(logger, 'snapshot_url_missing')

    vi.advanceTimersByTime(2 * 60 * 60 * 1000)
    clearInterval(timer)

    expect(logger.error.mock.calls).toEqual([
      ['mcp_writes_disabled', { reason: 'snapshot_url_missing' }],
      ['mcp_writes_disabled', { reason: 'snapshot_url_missing' }],
      ['mcp_writes_disabled', { reason: 'snapshot_url_missing' }],
    ])
  })
})
