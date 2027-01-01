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
    logger.error('mcp_document_id_mismatch', { count: 3 })
    logger.error('mcp_writes_disabled', { reason: 'settings_mismatch' })
    logger.error('mcp_writes_disabled', { reason: 'snapshot_url_missing' })

    const calls = captureWithFingerprint.mock.calls.map(
      ([error, fingerprint, context]): readonly [unknown, unknown, unknown] => {
        const safeError: unknown =
          error instanceof Error
            ? { name: error.name, message: error.message }
            : error
        const safeFingerprint: unknown = fingerprint
        const safeContext: unknown = context
        return [safeError, safeFingerprint, safeContext]
      },
    )
    const output = (): unknown => ({
      sentry: calls,
      stderr: stderr.mock.calls,
    })

    expect(output()).toStrictEqual({
      sentry: [
        [
          {
            name: 'Error',
            message: 'mcp_write_backend_failed: networkerror',
          },
          ['mcp_write_backend_failed', 'networkerror'],
          {
            level: 'error',
            tags: {
              event: 'mcp_write_backend_failed',
              safe_logger: 'true',
              kind: 'networkerror',
            },
            extras: {
              kind: 'networkerror',
              operation: 'write',
              count: 2,
            },
          },
        ],
        [
          {
            name: 'Error',
            message: 'mcp_document_id_mismatch',
          },
          ['mcp_document_id_mismatch', 'unknown'],
          {
            level: 'error',
            tags: {
              event: 'mcp_document_id_mismatch',
              safe_logger: 'true',
            },
            extras: {
              count: 3,
            },
          },
        ],
        [
          {
            name: 'Error',
            message: 'mcp_writes_disabled: settings_mismatch',
          },
          ['mcp_writes_disabled', 'settings_mismatch'],
          {
            level: 'error',
            tags: {
              event: 'mcp_writes_disabled',
              safe_logger: 'true',
              kind: 'settings_mismatch',
            },
            extras: {
              reason: 'settings_mismatch',
            },
          },
        ],
        [
          {
            name: 'Error',
            message: 'mcp_writes_disabled: snapshot_url_missing',
          },
          ['mcp_writes_disabled', 'snapshot_url_missing'],
          {
            level: 'error',
            tags: {
              event: 'mcp_writes_disabled',
              safe_logger: 'true',
              kind: 'snapshot_url_missing',
            },
            extras: {
              reason: 'snapshot_url_missing',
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
        [
          JSON.stringify({
            event: 'mcp_document_id_mismatch',
            level: 'error',
            count: 3,
          }),
        ],
        [
          JSON.stringify({
            event: 'mcp_writes_disabled',
            level: 'error',
            reason: 'settings_mismatch',
          }),
        ],
        [
          JSON.stringify({
            event: 'mcp_writes_disabled',
            level: 'error',
            reason: 'snapshot_url_missing',
          }),
        ],
      ],
    })
  })

  it('writes info events without sending them to Sentry', () => {
    const stdout = vi.spyOn(console, 'info').mockImplementation(() => {})
    const logger = new SafeLogger()

    logger.info('mcp_write_revision_conflict')

    const output = () => ({
      stdout: stdout.mock.calls,
      sentryCalls: captureWithFingerprint.mock.calls.length,
    })

    expect(output()).toEqual({
      stdout: [
        [
          JSON.stringify({
            event: 'mcp_write_revision_conflict',
            level: 'info',
          }),
        ],
      ],
      sentryCalls: 0,
    })
  })
})
