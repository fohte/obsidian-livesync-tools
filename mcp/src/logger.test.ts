import type { CouchDbConfig } from 'livesync/config'
import { LivesyncRevisionWriter } from 'livesync/revision-writer'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { classifyErrorKind, SafeLogger } from '#logger'

const { captureWithFingerprint } = vi.hoisted(() => ({
  captureWithFingerprint: vi.fn(),
}))

vi.mock('@fohte/service-kit/observability', () => ({
  captureWithFingerprint,
}))

const writerState = vi.hoisted(() => ({
  ready: Promise.resolve(),
  putResult: false,
}))

vi.mock('livesync/livesync-client', () => ({
  createLivesyncClient: () => ({
    ready: { promise: writerState.ready },
    path2id: async () => 'f%3Asynthetic-note',
    put: async () => writerState.putResult,
    liveSyncLocalDB: { localDatabase: { put: async () => undefined } },
  }),
}))

const couchdbConfig = (): CouchDbConfig => ({
  url: 'http://couchdb.example.invalid',
  username: '',
  password: '',
  database: 'synthetic-vault',
  passphrase: 'synthetic-passphrase',
  obfuscatePassphrase: undefined,
  enableChunkSplitterV2: false,
  enableCompression: false,
  handleFilenameCaseSensitive: false,
})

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

describe('classifyErrorKind', () => {
  afterEach(() => {
    vi.useRealTimers()
    writerState.ready = Promise.resolve()
    writerState.putResult = false
  })

  it.each([
    { name: 'aborterror', expected: 'aborterror' },
    { name: 'configerror', expected: 'configerror' },
    { name: 'networkerror', expected: 'networkerror' },
    { name: 'not_found', expected: 'not_found' },
    { name: 'rangeerror', expected: 'rangeerror' },
    { name: 'timeout', expected: 'timeout' },
    { name: 'timeouterror', expected: 'timeouterror' },
    { name: 'typeerror', expected: 'typeerror' },
    { name: 'unauthorized', expected: 'unauthorized' },
  ])('keeps the recognized name $name', ({ name, expected }) => {
    const cause = Object.assign(new Error('synthetic cause'), { name })

    expect(classifyErrorKind(cause)).toEqual(expected)
  })

  it.each([
    {
      name: 'LivesyncReadyTimeoutError',
      cause: Object.assign(new Error('synthetic cause'), {
        name: 'LivesyncReadyTimeoutError',
      }),
      expected: 'timeouterror',
    },
    {
      name: 'LivesyncWriteRejectedError',
      cause: Object.assign(new Error('synthetic cause'), {
        name: 'LivesyncWriteRejectedError',
      }),
      expected: 'write_rejected',
    },
    {
      name: 'FetchError with system type',
      cause: Object.assign(new Error('synthetic cause'), {
        name: 'FetchError',
        type: 'system',
      }),
      expected: 'networkerror',
    },
    {
      name: 'FetchError with another type and HTTP status',
      cause: Object.assign(new Error('synthetic cause'), {
        name: 'FetchError',
        type: 'invalid-json',
        status: 503,
      }),
      expected: 'http_503',
    },
    {
      name: 'unknown name with HTTP status',
      cause: { name: 'unknown-name', status: 503 },
      expected: 'http_503',
    },
    {
      name: 'HTTP status on a plain object',
      cause: { status: 503 },
      expected: 'http_503',
    },
    {
      name: 'minimum HTTP status',
      cause: Object.assign(new Error('synthetic cause'), { status: 400 }),
      expected: 'http_400',
    },
    {
      name: 'maximum HTTP status',
      cause: { status: 599 },
      expected: 'http_599',
    },
    {
      name: 'status below HTTP errors',
      cause: { status: 399 },
      expected: 'unknown',
    },
    {
      name: 'status above HTTP errors',
      cause: { status: 600 },
      expected: 'unknown',
    },
    {
      name: 'fractional status',
      cause: { status: 503.5 },
      expected: 'unknown',
    },
    { name: 'string status', cause: { status: '503' }, expected: 'unknown' },
    {
      name: 'unknown Error name',
      cause: Object.assign(new Error('synthetic cause'), {
        name: 'unknown-name',
      }),
      expected: 'error',
    },
    {
      name: 'unknown plain object name',
      cause: { name: 'unknown-name' },
      expected: 'unknown',
    },
    {
      name: 'Error fallback',
      cause: new Error('synthetic cause'),
      expected: 'error',
    },
    {
      name: 'non-Error fallback',
      cause: 'synthetic failure',
      expected: 'unknown',
    },
  ])('classifies $name', ({ cause, expected }) => {
    expect(classifyErrorKind(cause)).toEqual(expected)
  })

  it('prefers a recognized cause kind over an outer HTTP status', () => {
    const cause = Object.assign(
      new Error('synthetic wrapper', {
        cause: Object.assign(new Error('synthetic cause'), {
          name: 'typeerror',
        }),
      }),
      { status: 503 },
    )

    expect(classifyErrorKind(cause)).toEqual('typeerror')
  })

  it('uses the first valid HTTP status in a cause chain', () => {
    const cause = Object.assign(
      new Error('synthetic wrapper', {
        cause: Object.assign(new Error('synthetic cause'), { status: 404 }),
      }),
      { status: 503 },
    )

    expect(classifyErrorKind(cause)).toEqual('http_503')
  })

  it('stops when causes form a cycle', () => {
    const outer = new Error('synthetic outer failure')
    const inner = { name: 'unknown-name', cause: outer }
    Object.defineProperty(outer, 'cause', { value: inner })

    expect(classifyErrorKind(outer)).toBe('error')
  })

  it('classifies actual LivesyncRevisionWriter errors', async () => {
    writerState.putResult = false
    const writer = new LivesyncRevisionWriter(couchdbConfig())
    const writeResult = await writer.put(
      'synthetic/note.md',
      Buffer.from('text'),
      undefined,
    )
    const writeKind = writeResult.match(
      () => 'ok',
      (error) => classifyErrorKind(error),
    )

    vi.useFakeTimers()
    writerState.ready = new Promise<void>(() => undefined)
    const timeoutWriter = new LivesyncRevisionWriter(couchdbConfig())
    const timeoutResult = timeoutWriter.read('synthetic/note.md')
    await vi.advanceTimersByTimeAsync(120_000)
    const timeout = await timeoutResult
    const timeoutKind = timeout.match(
      () => 'ok',
      (error) => classifyErrorKind(error),
    )
    const output = () => [writeKind, timeoutKind]
    expect(output()).toEqual(['write_rejected', 'timeouterror'])
  })
})
