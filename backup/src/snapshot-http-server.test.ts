import { err, ok } from 'neverthrow'
import { describe, expect, it } from 'vitest'

import type { BackupResult } from '#backup'
import { BackupDaemon, type ChangesMonitor } from '#backup-daemon'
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
  it('returns an error status when the requested backup run fails', async () => {
    let runCount = 0
    const daemon = new BackupDaemon({
      monitor: new StubMonitor(),
      runBackup: async () => {
        runCount += 1
        return runCount === 1
          ? ok(backupResult)
          : err(new Error('backup failed'))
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
        body: JSON.stringify({ stage: 'after', path: 'notes/example.md' }),
      },
    )
    const body = await response.json()
    await server.stop()
    await daemon.stop()

    const actual = {
      started: startResult.isOk(),
      status: response.status,
      body,
    }
    const expected = {
      started: true,
      status: 500,
      body: { error: 'snapshot_failed' },
    }
    expectOutput(actual, expected)
  })
})
