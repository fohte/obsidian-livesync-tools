import { afterEach, describe, expect, it, vi } from 'vitest'

import { SafeLogger } from '#logger'

const { captureWithFingerprint } = vi.hoisted(() => ({
  captureWithFingerprint: vi.fn(),
}))

vi.mock('@fohte/service-kit/observability', () => ({
  captureWithFingerprint,
}))

describe('SafeLogger', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    captureWithFingerprint.mockReset()
  })

  it('sends only the safe event fields to Sentry and preserves the JSON log', () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
    const logger = new SafeLogger()

    logger.error('mcp_write_backend_failed', {
      kind: 'networkerror',
      operation: 'write',
      count: 2,
    })

    const output = (): unknown => ({
      sentry: captureWithFingerprint.mock.calls,
      stderr: stderr.mock.calls,
    })

    expect(output()).toEqual({
      sentry: [
        [
          'mcp_write_backend_failed',
          ['mcp_write_backend_failed', 'networkerror'],
          {
            level: 'error',
            tags: {
              event: 'mcp_write_backend_failed',
              kind: 'networkerror',
            },
            extras: {
              kind: 'networkerror',
              operation: 'write',
              count: 2,
            },
          },
        ],
      ],
      stderr: [
        [
          JSON.stringify({
            event: 'mcp_write_backend_failed',
            level: 'error',
            kind: 'networkerror',
            operation: 'write',
            count: 2,
          }),
        ],
      ],
    })
  })
})
