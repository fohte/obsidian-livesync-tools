import { err, ok } from 'neverthrow'
import { describe, expect, it, vi } from 'vitest'

import type { BackupResult } from '#backup'
import { BackupDaemon, type ChangesMonitor } from '#backup-daemon'
import type { SnapshotRequest } from '#git-backup'
import { SafeLogger } from '#logger'
import { SnapshotHttpServer } from '#snapshot-http-server'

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
      const oversizedResponse = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ stage: 'before', path: 'x'.repeat(8_192) }),
      })
      const oversizedBody = await oversizedResponse.json()

      const actual = {
        started: startResult,
        runRequests,
        responses: [
          { status: failedResponse.status, body: failedBody },
          { status: successfulResponse.status, body: successfulBody },
          { status: oversizedResponse.status, body: oversizedBody },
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
          { status: 413, body: { error: 'request_too_large' } },
        ],
      }
      expectOutput(actual, expected)
    } finally {
      await daemon.stop()
      await server.stop()
    }
  })

  it('returns 503 when the snapshot queue is full', async () => {
    const runRequests: SnapshotRequest[][] = []
    let releaseInitial: (() => void) | undefined
    let initialRunStarted: (() => void) | undefined
    const initialRun = new Promise<void>((resolve) => {
      releaseInitial = resolve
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
    const startup = daemon.start()
    await initialStarted
    const waiting = Array.from({ length: 100 }, (_, index) =>
      daemon.requestSnapshot({
        stage: 'after',
        path: `notes/${index.toString()}.md`,
      }),
    )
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
      const response = await fetch(
        `http://127.0.0.1:${address.port.toString()}/snapshots`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ stage: 'before', path: 'notes/overflow.md' }),
        },
      )
      const body = await response.json()
      releaseInitial?.()
      await startup
      const waitingResults = await Promise.all(waiting)
      const actual = {
        started: startResult,
        runRequests,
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
      releaseInitial?.()
      await startup
      await Promise.all(waiting)
      await server.stop()
      await daemon.stop()
    }
  })

  it('fails waiting HTTP requests before closing during shutdown', async () => {
    const runRequests: SnapshotRequest[][] = []
    let releaseInitial: (() => void) | undefined
    let initialRunStarted: (() => void) | undefined
    let snapshotRequestQueued: (() => void) | undefined
    const initialRun = new Promise<void>((resolve) => {
      releaseInitial = resolve
    })
    const initialStarted = new Promise<void>((resolve) => {
      initialRunStarted = resolve
    })
    const requestQueued = new Promise<void>((resolve) => {
      snapshotRequestQueued = resolve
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
    const originalRequestSnapshot = daemon.requestSnapshot.bind(daemon)
    vi.spyOn(daemon, 'requestSnapshot').mockImplementation((request) => {
      const result = originalRequestSnapshot(request)
      snapshotRequestQueued?.()
      return result
    })
    const startup = daemon.start()
    await initialStarted
    const server = new SnapshotHttpServer(
      daemon,
      { host: '127.0.0.1', port: 0 },
      logger,
    )
    let daemonStopping: Promise<void> | undefined
    try {
      const startResult = await server.start()
      const address = server.address()
      if (address === null || typeof address === 'string') {
        throw new Error('snapshot HTTP server did not bind to a TCP port')
      }
      const responsePromise = fetch(
        `http://127.0.0.1:${address.port.toString()}/snapshots`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ stage: 'after', path: 'notes/stopping.md' }),
        },
      )
      await requestQueued
      daemonStopping = daemon.stop()
      const response = await responsePromise
      const body = await response.json()
      await server.stop()

      const actual = {
        started: startResult,
        runRequests,
        response: { status: response.status, body },
      }
      const expected = {
        started: ok(undefined),
        runRequests: [[]],
        response: { status: 500, body: { error: 'snapshot_failed' } },
      }
      expectOutput(actual, expected)
    } finally {
      releaseInitial?.()
      await startup
      if (daemonStopping) {
        await daemonStopping
      } else {
        await daemon.stop()
      }
      await server.stop()
    }
  })
})
