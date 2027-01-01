import { err, ok } from 'neverthrow'
import { describe, expect, it, vi } from 'vitest'

import type { BackupResult } from '#backup'
import { BackupDaemon } from '#backup-daemon'
import type { SnapshotRequest } from '#git-backup'
import { SafeLogger } from '#logger'
import { SnapshotHttpServer } from '#snapshot-http-server'

type ChangesMonitor = ConstructorParameters<typeof BackupDaemon>[0]['monitor']

const logger = new SafeLogger({ write: () => undefined })

class StubMonitor implements ChangesMonitor {
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
}

const backupResult: BackupResult = {
  fetched: 1,
  excluded: 0,
  masked: 0,
  written: 1,
  committed: true,
}

const expectOutput = (actual: unknown, expected: unknown): void => {
  expect(actual).toEqual(expected)
}

const createBlockedSnapshotServer = () => {
  const runRequests: SnapshotRequest[][] = []
  let releaseInitialRun: (() => void) | undefined
  let initialRunStarted: (() => void) | undefined
  const initialRun = new Promise<void>((resolve) => {
    releaseInitialRun = resolve
  })
  const initialStarted = new Promise<void>((resolve) => {
    initialRunStarted = resolve
  })
  const daemon = new BackupDaemon({
    monitor: new StubMonitor(),
    runBackup: async (requests) => {
      runRequests.push([...requests])
      initialRunStarted?.()
      await initialRun
      return ok(backupResult)
    },
    captureFailure: () => undefined,
    logger,
    debounceMs: 5_000,
    maxWaitMs: 30_000,
  })
  const server = new SnapshotHttpServer(
    daemon,
    { host: '127.0.0.1', port: 0 },
    logger,
  )
  const startup = daemon.start()
  return {
    daemon,
    initialStarted,
    releaseInitialRun: () => releaseInitialRun?.(),
    runRequests,
    server,
    startServer: async () => {
      const started = await server.start()
      const address = server.address()
      if (address === null || typeof address === 'string') {
        throw new Error('snapshot HTTP server did not bind to a TCP port')
      }
      return {
        started,
        url: `http://127.0.0.1:${address.port.toString()}/snapshots`,
      }
    },
    startup,
  }
}

describe('SnapshotHttpServer', () => {
  it('returns a status for each requested backup result', async () => {
    let runCount = 0
    const runRequests: SnapshotRequest[][] = []
    const daemon = new BackupDaemon({
      monitor: new StubMonitor(),
      runBackup: async (requests) => {
        runCount += 1
        runRequests.push([...requests])
        return runCount === 2
          ? err(new Error('backup failed'))
          : ok(backupResult)
      },
      captureFailure: () => undefined,
      logger,
      debounceMs: 5_000,
      maxWaitMs: 30_000,
    })
    await daemon.start()
    const server = new SnapshotHttpServer(
      daemon,
      { host: '127.0.0.1', port: 0 },
      logger,
    )
    try {
      const startResult = await server.start()
      const address = server.address()
      if (address === null || typeof address === 'string') {
        throw new Error('snapshot HTTP server did not bind to a TCP port')
      }
      const url = `http://127.0.0.1:${address.port.toString()}/snapshots`
      const failedResponse = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ stage: 'after', path: 'notes/example.md' }),
      })
      const failedBody = await failedResponse.json()
      const successfulResponse = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ stage: 'before', path: 'notes/example.md' }),
      })
      const successfulBody = await successfulResponse.json()

      const actual = {
        started: startResult,
        runRequests,
        responses: [
          { status: failedResponse.status, body: failedBody },
          { status: successfulResponse.status, body: successfulBody },
        ],
      }
      const expected = {
        started: ok(undefined),
        runRequests: [
          [],
          [{ stage: 'after', path: 'notes/example.md' }],
          [{ stage: 'before', path: 'notes/example.md' }],
        ],
        responses: [
          { status: 500, body: { error: 'snapshot_failed' } },
          { status: 200, body: { ok: true } },
        ],
      }
      expectOutput(actual, expected)
    } finally {
      await daemon.stop()
      await server.stop()
    }
  })

  it('accepts an optional non-empty string rev', async () => {
    const runRequests: SnapshotRequest[][] = []
    const daemon = new BackupDaemon({
      monitor: new StubMonitor(),
      runBackup: async (requests) => {
        runRequests.push([...requests])
        return ok(backupResult)
      },
      captureFailure: () => undefined,
      logger,
      debounceMs: 5_000,
      maxWaitMs: 30_000,
    })
    await daemon.start()
    const server = new SnapshotHttpServer(
      daemon,
      { host: '127.0.0.1', port: 0 },
      logger,
    )
    try {
      await server.start()
      const address = server.address()
      if (address === null || typeof address === 'string') {
        throw new Error('snapshot HTTP server did not bind to a TCP port')
      }
      const responses: unknown[] = []
      for (const rev of ['', 1, null, '1-example']) {
        const response = await fetch(
          `http://127.0.0.1:${address.port.toString()}/snapshots`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              stage: 'before',
              path: 'notes/example.md',
              rev,
            }),
          },
        )
        responses.push([response.status, await response.json()])
      }

      const invalid = [400, { error: 'invalid_snapshot_request' }]
      expectOutput(
        { responses, runRequests },
        {
          responses: [invalid, invalid, invalid, [200, { ok: true }]],
          runRequests: [
            [],
            [{ stage: 'before', path: 'notes/example.md', rev: '1-example' }],
          ],
        },
      )
    } finally {
      await daemon.stop()
      await server.stop()
    }
  })

  it('returns 413 for oversized request bodies', async () => {
    const runRequests: SnapshotRequest[][] = []
    const daemon = new BackupDaemon({
      monitor: new StubMonitor(),
      runBackup: async (requests) => {
        runRequests.push([...requests])
        return ok(backupResult)
      },
      captureFailure: () => undefined,
      logger,
      debounceMs: 5_000,
      maxWaitMs: 30_000,
    })
    await daemon.start()
    const server = new SnapshotHttpServer(
      daemon,
      { host: '127.0.0.1', port: 0 },
      logger,
    )
    try {
      const started = await server.start()
      const address = server.address()
      if (address === null || typeof address === 'string') {
        throw new Error('snapshot HTTP server did not bind to a TCP port')
      }
      const response = await fetch(
        `http://127.0.0.1:${address.port.toString()}/snapshots`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ stage: 'before', path: 'x'.repeat(8_192) }),
        },
      )
      const body = await response.json()

      const actual = {
        started,
        runRequests,
        response: { status: response.status, body },
      }
      const expected = {
        started: ok(undefined),
        runRequests: [[]],
        response: { status: 413, body: { error: 'request_too_large' } },
      }
      expectOutput(actual, expected)
    } finally {
      await daemon.stop()
      await server.stop()
    }
  })

  it('returns 503 when the snapshot queue is full', async () => {
    const blocked = createBlockedSnapshotServer()
    let waiting: Promise<unknown>[] = []
    try {
      await blocked.initialStarted
      waiting = Array.from({ length: 100 }, (_, index) =>
        blocked.daemon.requestSnapshot({
          stage: 'after',
          path: `notes/${index.toString()}.md`,
        }),
      )
      const { started, url } = await blocked.startServer()
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ stage: 'before', path: 'notes/overflow.md' }),
      })
      const body = await response.json()
      blocked.releaseInitialRun()
      await blocked.startup
      const waitingResults = await Promise.all(waiting)
      const actual = {
        started,
        runRequests: blocked.runRequests,
        waitingResults,
        status: response.status,
        body,
      }
      const expected = {
        started: ok(undefined),
        runRequests: [
          [],
          Array.from({ length: 100 }, (_, index) => ({
            stage: 'after' as const,
            path: `notes/${index.toString()}.md`,
          })),
        ],
        waitingResults: Array.from({ length: 100 }, () => ok(undefined)),
        status: 503,
        body: { error: 'snapshot_queue_full' },
      }
      expectOutput(actual, expected)
    } finally {
      blocked.releaseInitialRun()
      await blocked.startup
      await Promise.all(waiting)
      await blocked.daemon.stop()
      await blocked.server.stop()
    }
  })

  it('fails waiting HTTP requests before closing during shutdown', async () => {
    const blocked = createBlockedSnapshotServer()
    let snapshotRequestQueued: (() => void) | undefined
    const requestQueued = new Promise<void>((resolve) => {
      snapshotRequestQueued = resolve
    })
    const originalRequestSnapshot = blocked.daemon.requestSnapshot.bind(
      blocked.daemon,
    )
    vi.spyOn(blocked.daemon, 'requestSnapshot').mockImplementation(
      (request) => {
        const result = originalRequestSnapshot(request)
        snapshotRequestQueued?.()
        return result
      },
    )
    let daemonStopping: Promise<void> | undefined
    try {
      await blocked.initialStarted
      const { started, url } = await blocked.startServer()
      const responsePromise = fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ stage: 'after', path: 'notes/stopping.md' }),
      })
      await requestQueued
      daemonStopping = blocked.daemon.stop()
      const response = await responsePromise
      const body = await response.json()
      await blocked.server.stop()

      const actual = {
        started,
        runRequests: blocked.runRequests,
        response: { status: response.status, body },
      }
      const expected = {
        started: ok(undefined),
        runRequests: [[]],
        response: { status: 500, body: { error: 'snapshot_failed' } },
      }
      expectOutput(actual, expected)
    } finally {
      blocked.releaseInitialRun()
      await blocked.startup
      if (daemonStopping) {
        await daemonStopping
      } else {
        await blocked.daemon.stop()
      }
      await blocked.server.stop()
    }
  })
})
