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
  it('returns a status for each requested backup result', async () => {
    let runCount = 0
    const daemon = new BackupDaemon({
      monitor: new StubMonitor(),
      runBackup: async () => {
        runCount += 1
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
        started: startResult.isOk(),
        responses: [
          { status: failedResponse.status, body: failedBody },
          { status: successfulResponse.status, body: successfulBody },
          { status: oversizedResponse.status, body: oversizedBody },
        ],
        runCount,
      }
      const expected = {
        started: true,
        responses: [
          { status: 500, body: { error: 'snapshot_failed' } },
          { status: 200, body: { ok: true } },
          { status: 413, body: { error: 'request_too_large' } },
        ],
        runCount: 3,
      }
      expectOutput(actual, expected)
    } finally {
      await server.stop()
      await daemon.stop()
    }
  })
})
