import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { VaultFetcher, VaultNote } from 'livesync/vault-fetcher'
import { err, ok, okAsync, type Result } from 'neverthrow'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  type BackupDependencies,
  type BackupResult,
  type BackupStateStore,
  runBackup,
} from '#backup'
import {
  BackupDaemon,
  type BackupDaemonDependencies,
  CouchDbChangesMonitor,
  SnapshotQueueFullError,
} from '#backup-daemon'
import {
  type ChangesFeedClient,
  ChangesFeedError,
  type CouchDbSequence,
} from '#changes-feed'
import { GitBackup, GitOperationError, type SnapshotRequest } from '#git-backup'
import { SafeLogger } from '#logger'

type ChangesMonitor = ConstructorParameters<typeof BackupDaemon>[0]['monitor']

const backupResult = {
  fetched: 1,
  excluded: 0,
  masked: 0,
  written: 1,
  committed: true,
}

const logger = new SafeLogger({ write: () => undefined })

const expectOutput = (actual: unknown, expected: unknown): void => {
  expect(actual).toEqual(expected)
}

class StubMonitor implements ChangesMonitor {
  private onChange: (() => void) | undefined

  constructor(private readonly events: string[] = []) {}

  async start(onChange: () => void): Promise<void> {
    this.events.push('monitor-started')
    this.onChange = onChange
  }

  async stop(): Promise<void> {
    this.onChange = undefined
  }

  emit(): void {
    this.onChange?.()
  }
}

const createDaemon = (
  monitor: ChangesMonitor,
  run: BackupDaemonDependencies['runBackup'],
  options: {
    debounceMs?: number
    maxWaitMs?: number
    capture?: (e: unknown) => void
    stateStore?: BackupStateStore
  } = {},
): BackupDaemon =>
  new BackupDaemon({
    monitor,
    runBackup: run,
    captureFailure: options.capture ?? (() => undefined),
    logger,
    debounceMs: options.debounceMs ?? 5_000,
    maxWaitMs: options.maxWaitMs ?? 30_000,
    ...(options.stateStore && { stateStore: options.stateStore }),
  })

const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((complete) => {
    resolve = complete
  })
  return {
    promise,
    resolve: () => {
      resolve()
    },
  }
}

const createGatedDaemon = (
  followUpResult: Result<BackupResult, unknown> = ok(backupResult),
  stateStore?: BackupStateStore,
) => {
  const runCalls: { at: number; requests: readonly SnapshotRequest[] }[] = []
  const initialRun = deferred()
  const followUpRun = deferred()
  const initialStarted = deferred()
  const followUpStarted = deferred()
  const daemon = createDaemon(
    new StubMonitor(),
    async (requests) => {
      runCalls.push({ at: Date.now(), requests })
      if (runCalls.length === 1) {
        initialStarted.resolve()
        await initialRun.promise
      }
      if (runCalls.length === 2) {
        followUpStarted.resolve()
        await followUpRun.promise
      }
      return runCalls.length === 2 ? followUpResult : ok(backupResult)
    },
    { ...(stateStore && { stateStore }) },
  )
  return {
    daemon,
    runCalls,
    initialStarted: initialStarted.promise,
    followUpStarted: followUpStarted.promise,
    releaseInitialRun: initialRun.resolve,
    releaseFollowUpRun: followUpRun.resolve,
  }
}

describe('BackupDaemon', () => {
  beforeEach(() =>
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00.000Z') }),
  )
  afterEach(() => vi.useRealTimers())

  it('runs an initial backup and debounces later changes', async () => {
    const events: string[] = []
    const monitor = new StubMonitor(events)
    const runTimes: number[] = []
    const daemon = createDaemon(monitor, async () => {
      events.push('backup')
      runTimes.push(Date.now())
      return ok(backupResult)
    })

    await daemon.start()
    monitor.emit()
    await vi.advanceTimersByTimeAsync(4_999)
    monitor.emit()
    await vi.advanceTimersByTimeAsync(4_999)
    const beforeDeadline = [...runTimes]
    await vi.advanceTimersByTimeAsync(1)

    const actual = { beforeDeadline, events, runTimes }
    expectOutput(actual, {
      beforeDeadline: [Date.parse('2026-01-01T00:00:00.000Z')],
      events: ['monitor-started', 'backup', 'backup'],
      runTimes: [
        Date.parse('2026-01-01T00:00:00.000Z'),
        Date.parse('2026-01-01T00:00:09.999Z'),
      ],
    })
    await daemon.stop()
  })

  it('runs by the maximum wait while changes continue', async () => {
    const monitor = new StubMonitor()
    const runTimes: number[] = []
    const daemon = createDaemon(
      monitor,
      async () => {
        runTimes.push(Date.now())
        return ok(backupResult)
      },
      { debounceMs: 5_000, maxWaitMs: 10_000 },
    )

    await daemon.start()
    monitor.emit()
    await vi.advanceTimersByTimeAsync(4_000)
    monitor.emit()
    await vi.advanceTimersByTimeAsync(4_000)
    monitor.emit()
    await vi.advanceTimersByTimeAsync(1_999)
    const beforeDeadline = [...runTimes]
    await vi.advanceTimersByTimeAsync(1)

    const actual = { beforeDeadline, runTimes }
    expectOutput(actual, {
      beforeDeadline: [Date.parse('2026-01-01T00:00:00.000Z')],
      runTimes: [
        Date.parse('2026-01-01T00:00:00.000Z'),
        Date.parse('2026-01-01T00:00:10.000Z'),
      ],
    })
    await daemon.stop()
  })

  it('runs once per day without a CouchDB change', async () => {
    const monitor = new StubMonitor()
    const runTimes: number[] = []
    const daemon = createDaemon(monitor, async () => {
      runTimes.push(Date.now())
      return ok(backupResult)
    })

    await daemon.start()
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000)

    expect(runTimes).toEqual([
      Date.parse('2026-01-01T00:00:00.000Z'),
      Date.parse('2026-01-02T00:00:00.000Z'),
    ])
    await daemon.stop()
  })

  it('retries a rejected push three times and reports the final failure', async () => {
    const monitor = new StubMonitor()
    const attempts: number[] = []
    const capturedErrors: string[] = []
    const daemon = createDaemon(
      monitor,
      async () => {
        attempts.push(attempts.length + 1)
        return err(new GitOperationError('push'))
      },
      {
        capture: (error) => {
          capturedErrors.push(
            error instanceof GitOperationError ? error.name : typeof error,
          )
        },
      },
    )

    await daemon.start()

    const actual = { attempts, capturedErrors }
    expectOutput(actual, {
      attempts: [1, 2, 3],
      capturedErrors: ['GitOperationError'],
    })
    await daemon.stop()
  })

  it('never overlaps backups when a change arrives during a backup', async () => {
    const monitor = new StubMonitor()
    let releaseInitial: (() => void) | undefined
    let active = 0
    let maxActive = 0
    const startTimes: number[] = []
    const daemon = createDaemon(monitor, async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      startTimes.push(Date.now())
      if (startTimes.length === 1) {
        await new Promise<void>((resolve) => {
          releaseInitial = resolve
        })
      }
      active -= 1
      return ok(backupResult)
    })

    const startup = daemon.start()
    await Promise.resolve()
    monitor.emit()
    await vi.advanceTimersByTimeAsync(5_000)
    const whileInitialIsRunning = [...startTimes]
    releaseInitial?.()
    await startup
    await Promise.resolve()

    const actual = { whileInitialIsRunning, startTimes, maxActive }
    expectOutput(actual, {
      whileInitialIsRunning: [Date.parse('2026-01-01T00:00:00.000Z')],
      startTimes: [
        Date.parse('2026-01-01T00:00:00.000Z'),
        Date.parse('2026-01-01T00:00:05.000Z'),
      ],
      maxActive: 1,
    })
    await daemon.stop()
  })

  it('waits for a run started after a snapshot request', async () => {
    const gated = createGatedDaemon()
    const startup = gated.daemon.start()
    await gated.initialStarted
    const snapshot = gated.daemon.requestSnapshot({
      stage: 'before',
      path: 'notes/first.md',
    })
    let snapshotResolved = false
    void snapshot.then(() => {
      snapshotResolved = true
    })
    await vi.advanceTimersByTimeAsync(1)
    const duringInitialRun = gated.runCalls.map(({ requests }) => requests)
    gated.releaseInitialRun()
    await startup
    await gated.followUpStarted
    const beforeSnapshotRunFinished = {
      runCalls: gated.runCalls.map(({ requests }) => requests),
      snapshotResolved,
    }
    gated.releaseFollowUpRun()
    const result = await snapshot
    await gated.daemon.stop()

    const actual = {
      duringInitialRun,
      beforeSnapshotRunFinished,
      result,
      runCalls: gated.runCalls,
    }
    const expected = {
      duringInitialRun: [[]],
      beforeSnapshotRunFinished: {
        runCalls: [[], [{ stage: 'before', path: 'notes/first.md' }]],
        snapshotResolved: false,
      },
      result: ok(undefined),
      runCalls: [
        { at: Date.parse('2026-01-01T00:00:00.000Z'), requests: [] },
        {
          at: Date.parse('2026-01-01T00:00:00.001Z'),
          requests: [{ stage: 'before', path: 'notes/first.md' }],
        },
      ],
    }
    expectOutput(actual, expected)
  })

  it('shares one follow-up run among snapshot requests waiting during a backup', async () => {
    const gated = createGatedDaemon()
    const startup = gated.daemon.start()
    await gated.initialStarted
    const first = gated.daemon.requestSnapshot({
      stage: 'before',
      path: 'a.md',
    })
    const second = gated.daemon.requestSnapshot({
      stage: 'after',
      path: 'b.md',
    })
    gated.releaseInitialRun()
    await startup
    await gated.followUpStarted
    gated.releaseFollowUpRun()
    const results = await Promise.all([first, second])
    await gated.daemon.stop()

    const actual = {
      runCalls: gated.runCalls.map(({ requests }) => requests),
      results,
    }
    const expected = {
      runCalls: [
        [],
        [
          { stage: 'before', path: 'a.md' },
          { stage: 'after', path: 'b.md' },
        ],
      ],
      results: [ok(undefined), ok(undefined)],
    }
    expectOutput(actual, expected)
  })

  it('returns a shared follow-up failure to every snapshot waiter', async () => {
    const gated = createGatedDaemon(err(new Error('backup failed')))
    const startup = gated.daemon.start()
    await gated.initialStarted
    const first = gated.daemon.requestSnapshot({
      stage: 'before',
      path: 'a.md',
    })
    const second = gated.daemon.requestSnapshot({
      stage: 'after',
      path: 'b.md',
    })
    gated.releaseInitialRun()
    await startup
    await gated.followUpStarted
    gated.releaseFollowUpRun()
    const results = await Promise.all([first, second])
    await gated.daemon.stop()

    const actual = {
      runRequests: gated.runCalls.map(({ requests }) => requests),
      results,
    }
    const expected = {
      runRequests: [
        [],
        [
          { stage: 'before', path: 'a.md' },
          { stage: 'after', path: 'b.md' },
        ],
      ],
      results: [
        err(new Error('backup failed')),
        err(new Error('backup failed')),
      ],
    }
    expectOutput(actual, expected)
  })

  it('returns the final push failure to the snapshot waiter', async () => {
    const runRequests: SnapshotRequest[][] = []
    const daemon = createDaemon(new StubMonitor(), async (requests) => {
      runRequests.push([...requests])
      return runRequests.length === 1
        ? ok(backupResult)
        : err(new GitOperationError('push'))
    })
    await daemon.start()
    const result = await daemon.requestSnapshot({
      stage: 'before',
      path: 'notes/failed.md',
    })
    await daemon.stop()

    const actual = { runRequests, result }
    const expected = {
      runRequests: [
        [],
        [{ stage: 'before', path: 'notes/failed.md' }],
        [{ stage: 'before', path: 'notes/failed.md' }],
        [{ stage: 'before', path: 'notes/failed.md' }],
      ],
      result: err(new GitOperationError('push')),
    }
    expectOutput(actual, expected)
  })

  it('fails queued snapshot waiters when the daemon stops', async () => {
    const gated = createGatedDaemon()
    const startup = gated.daemon.start()
    await gated.initialStarted
    const snapshot = gated.daemon.requestSnapshot({
      stage: 'after',
      path: 'notes/stopping.md',
    })
    const stopping = gated.daemon.stop()
    const result = await snapshot
    const runRequestsWhileStopping = gated.runCalls.map(
      ({ requests }) => requests,
    )
    gated.releaseInitialRun()
    await startup
    await stopping

    const actual = {
      result,
      runRequestsWhileStopping,
      runRequests: gated.runCalls.map(({ requests }) => requests),
    }
    const expected = {
      result: err(new Error('backup daemon stopped before snapshot')),
      runRequestsWhileStopping: [[]],
      runRequests: [[]],
    }
    expectOutput(actual, expected)
  })

  it('returns the active snapshot run result during shutdown', async () => {
    const gated = createGatedDaemon()
    const startup = gated.daemon.start()
    await gated.initialStarted
    gated.releaseInitialRun()
    await startup
    const snapshot = gated.daemon.requestSnapshot({
      stage: 'after',
      path: 'notes/active.md',
    })
    await gated.followUpStarted
    let snapshotResolved = false
    void snapshot.then(() => {
      snapshotResolved = true
    })
    const stopping = gated.daemon.stop()
    await Promise.resolve()
    const resolvedBeforeRunFinished = snapshotResolved
    gated.releaseFollowUpRun()
    const result = await snapshot
    await stopping

    const actual = {
      resolvedBeforeRunFinished,
      result,
      runRequests: gated.runCalls.map(({ requests }) => requests),
    }
    const expected = {
      resolvedBeforeRunFinished: false,
      result: ok(undefined),
      runRequests: [[], [{ stage: 'after', path: 'notes/active.md' }]],
    }
    expectOutput(actual, expected)
  })

  it('uses the snapshot run to cover a pending debounced change', async () => {
    const monitor = new StubMonitor()
    const runCalls: SnapshotRequest[][] = []
    const daemon = createDaemon(monitor, async (requests) => {
      runCalls.push([...requests])
      return ok(backupResult)
    })

    await daemon.start()
    monitor.emit()
    const result = await daemon.requestSnapshot({
      stage: 'after',
      path: 'notes/example.md',
    })
    await vi.advanceTimersByTimeAsync(5_000)
    await daemon.stop()

    const actual = {
      runCalls,
      result,
    }
    const expected = {
      runCalls: [[], [{ stage: 'after', path: 'notes/example.md' }]],
      result: ok(undefined),
    }
    expectOutput(actual, expected)
  })

  it('rejects snapshot requests beyond the pending queue limit', async () => {
    const gated = createGatedDaemon()
    const startup = gated.daemon.start()
    await gated.initialStarted
    const waiting = Array.from({ length: 100 }, (_, index) =>
      gated.daemon.requestSnapshot({
        stage: 'after',
        path: `notes/${index.toString()}.md`,
      }),
    )
    const overflow = await gated.daemon.requestSnapshot({
      stage: 'before',
      path: 'notes/overflow.md',
    })
    gated.releaseInitialRun()
    await startup
    await gated.followUpStarted
    gated.releaseFollowUpRun()
    const results = await Promise.all(waiting)
    await gated.daemon.stop()

    const actual = {
      runCalls: gated.runCalls,
      overflow,
      results,
    }
    const expected = {
      runCalls: [
        { at: Date.parse('2026-01-01T00:00:00.000Z'), requests: [] },
        {
          at: Date.parse('2026-01-01T00:00:00.000Z'),
          requests: Array.from({ length: 100 }, (_, index) => ({
            stage: 'after' as const,
            path: `notes/${index.toString()}.md`,
          })),
        },
      ],
      overflow: err(new SnapshotQueueFullError()),
      results: Array.from({ length: 100 }, () => ok(undefined)),
    }
    expectOutput(actual, expected)
  })
})

describe('BackupDaemon before-write snapshots', () => {
  const backedUp: BackupStateStore = {
    last: {
      vaultTree: 'tree',
      notes: new Map([['notes/kept.md', { id: 'kept', rev: '1-kept' }]]),
    },
  }
  const request: SnapshotRequest = {
    stage: 'before',
    path: '/notes/kept.md',
    rev: '1-kept',
  }

  it('answers at once for a backed-up revision while a backup runs and the queue is full', async () => {
    const gated = createGatedDaemon(ok(backupResult), backedUp)
    const startup = gated.daemon.start()
    await gated.initialStarted
    const waiting = Array.from({ length: 100 }, () =>
      gated.daemon.requestSnapshot({ stage: 'after', path: 'notes/kept.md' }),
    )
    const result = await gated.daemon.requestSnapshot(request)
    const runsWhenAnswered = gated.runCalls.length
    gated.releaseInitialRun()
    await startup
    gated.releaseFollowUpRun()
    await Promise.all(waiting)
    await gated.daemon.stop()

    expectOutput(
      { result, runsWhenAnswered },
      { result: ok(undefined), runsWhenAnswered: 1 },
    )
  })

  it.each<{
    name: string
    request: SnapshotRequest
    stateStore: BackupStateStore
  }>([
    {
      name: 'another revision',
      request: { ...request, rev: '2-kept' },
      stateStore: backedUp,
    },
    {
      name: 'a path that is not backed up',
      request: { ...request, path: 'notes/new.md' },
      stateStore: backedUp,
    },
    { name: 'no backup yet', request, stateStore: {} },
    {
      name: 'no revision',
      request: { stage: 'before', path: 'notes/kept.md' },
      stateStore: backedUp,
    },
    {
      name: 'an after snapshot',
      request: { ...request, stage: 'after' },
      stateStore: backedUp,
    },
  ])(
    'waits for a backup and reports its failure for $name',
    async ({ request, stateStore }) => {
      const failure = err(new Error('backup failed'))
      const gated = createGatedDaemon(failure, stateStore)
      const startup = gated.daemon.start()
      await gated.initialStarted
      gated.releaseInitialRun()
      await startup
      let settled = false
      const pending = gated.daemon.requestSnapshot(request).then((result) => {
        settled = true
        return result
      })
      await gated.followUpStarted
      const settledWhileRunning = settled
      gated.releaseFollowUpRun()
      const result = await pending
      await gated.daemon.stop()

      expectOutput(
        { settledWhileRunning, result },
        { settledWhileRunning: false, result: failure },
      )
    },
  )
})

describe('CouchDbChangesMonitor', () => {
  beforeEach(() =>
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00.000Z') }),
  )
  afterEach(() => vi.useRealTimers())

  it('retries the initial sequence lookup before running the first backup', async () => {
    let sequenceCalls = 0
    const polledSequences: CouchDbSequence[] = []
    const backupTimes: number[] = []
    const feed: ChangesFeedClient = {
      currentSequence: async () => {
        sequenceCalls += 1
        return sequenceCalls === 1
          ? err(new ChangesFeedError('offline'))
          : ok('available-sequence')
      },
      poll: async (since) => {
        polledSequences.push(since)
        return err(new ChangesFeedError('offline'))
      },
    }
    const monitor = new CouchDbChangesMonitor(feed, logger)
    const daemon = createDaemon(monitor, async () => {
      backupTimes.push(Date.now())
      return ok(backupResult)
    })

    const startup = daemon.start()
    await vi.advanceTimersByTimeAsync(999)
    const beforeRetry = [...backupTimes]
    await vi.advanceTimersByTimeAsync(1)
    await startup
    await daemon.stop()

    const actual = { beforeRetry, sequenceCalls, polledSequences, backupTimes }
    expectOutput(actual, {
      beforeRetry: [],
      sequenceCalls: 2,
      polledSequences: ['available-sequence'],
      backupTimes: [Date.parse('2026-01-01T00:00:01.000Z')],
    })
  })

  it('reconnects with backoff from the last successful sequence', async () => {
    const requests: CouchDbSequence[] = []
    let pollCount = 0
    const feed: ChangesFeedClient = {
      currentSequence: async () => ok('initial-sequence'),
      poll: async (since) => {
        requests.push(since)
        pollCount += 1
        if (pollCount === 1) return err(new ChangesFeedError('offline'))
        if (pollCount === 2) return err(new ChangesFeedError('offline'))
        if (pollCount === 3) {
          return ok({
            last_seq: 'advanced-sequence',
            results: [{ id: 'note' }],
          })
        }
        return err(new ChangesFeedError('offline'))
      },
    }
    const changes: number[] = []
    const monitor = new CouchDbChangesMonitor(feed, logger)
    await monitor.start(() => changes.push(Date.now()))
    await vi.advanceTimersByTimeAsync(2_999)
    const beforeSecondRetry = [...requests]
    await vi.advanceTimersByTimeAsync(1)
    await monitor.stop()

    const actual = { beforeSecondRetry, requests, changes }
    expectOutput(actual, {
      beforeSecondRetry: ['initial-sequence', 'initial-sequence'],
      requests: [
        'initial-sequence',
        'initial-sequence',
        'initial-sequence',
        'advanced-sequence',
      ],
      changes: [Date.parse('2026-01-01T00:00:03.000Z')],
    })
  })
})

const git = (directory: string, ...args: string[]): string =>
  execFileSync('git', ['-C', directory, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()

const createBareRepository = (
  root: string,
): {
  readonly barePath: string
  readonly initialCommit: string
} => {
  const barePath = join(root, 'remote.git')
  const seedPath = join(root, 'seed')
  execFileSync('git', ['init', '--bare', '--initial-branch=main', barePath])
  execFileSync('git', ['init', '--initial-branch=main', seedPath])
  git(seedPath, 'config', 'user.name', 'Fixture Author')
  git(seedPath, 'config', 'user.email', 'author@example.invalid')
  mkdirSync(join(seedPath, 'notes'))
  writeFileSync(join(seedPath, 'notes', 'old.md'), 'old')
  git(seedPath, 'add', 'notes')
  git(seedPath, 'commit', '-m', 'initial snapshot')
  const initialCommit = git(seedPath, 'rev-parse', 'HEAD')
  git(seedPath, 'remote', 'add', 'origin', barePath)
  git(seedPath, 'push', 'origin', 'main')
  return { barePath, initialCommit }
}

const vaultFetcher = (content: string): VaultFetcher => ({
  listNotes: async function* (): AsyncIterable<VaultNote> {
    yield {
      path: 'note.md',
      id: 'note',
      rev: content,
      read: () =>
        okAsync({
          path: 'note.md',
          content: { kind: 'text', text: content },
        }),
    }
  },
  close: async () => undefined,
})

const backupConfig = (repository: string) => ({
  couchdb: {
    url: 'http://couchdb.invalid:5984',
    username: 'backup-user',
    password: 'x',
    database: 'vault',
    passphrase: 'passphrase',
    obfuscatePassphrase: 'passphrase',
    enableChunkSplitterV2: true,
    enableCompression: false,
    handleFilenameCaseSensitive: false,
  },
  schedule: { debounceMs: 5_000, maxWaitMs: 30_000 },
  git: { repository, branch: 'main', vaultSubdir: 'notes' },
  octoSts: {
    url: 'https://sts.example.invalid',
    scope: 'example/vault',
    identity: 'backup-service',
    saTokenPath: '/token',
  },
  exclude: { paths: [], secretPatterns: [] },
})

const makeGitBackupDependencies = (
  fetcher: VaultFetcher,
): BackupDependencies => ({
  fetcherFactory: () => fetcher,
  gitFactory: (config) =>
    new GitBackup({ ...config.git, token: 'fixture-token' }),
  logger,
  now: () => new Date('2026-01-01T00:00:00.000Z'),
})

describe('backup retries with a local bare repository', () => {
  it('re-fetches the vault after a rejected push and skips an unchanged snapshot', async () => {
    const root = mkdtempSync(join(tmpdir(), 'backup-daemon-bare-test-'))
    try {
      const { barePath } = createBareRepository(root)
      const hooksPath = join(barePath, 'hooks')
      mkdirSync(hooksPath, { recursive: true })
      const markerPath = join(hooksPath, 'reject-first-push')
      writeFileSync(markerPath, '')
      const updateHook = join(hooksPath, 'update')
      writeFileSync(
        updateHook,
        '#!/bin/sh\nmarker="$(dirname "$0")/reject-first-push"\nif [ -f "$marker" ]; then /bin/rm "$marker"; exit 1; fi\nexit 0\n',
      )
      chmodSync(updateHook, 0o755)

      const contents = ['first attempt', 'latest vault state']
      const fetchCount: number[] = []
      const monitor = new StubMonitor()
      const daemon = createDaemon(monitor, async () => {
        const content = contents[fetchCount.length] ?? 'latest vault state'
        fetchCount.push(fetchCount.length + 1)
        return runBackup(
          backupConfig(pathToFileURL(barePath).toString()),
          makeGitBackupDependencies(vaultFetcher(content)),
        )
      })

      await daemon.start()
      const repository = pathToFileURL(barePath).toString()
      const repeated = await runBackup(
        backupConfig(repository),
        makeGitBackupDependencies(vaultFetcher('latest vault state')),
      )

      const actual = {
        fetchCount,
        repeatedCommitted: repeated._unsafeUnwrap().committed,
        remoteCommits: git(barePath, 'rev-list', '--count', 'refs/heads/main'),
        note: git(barePath, 'show', 'refs/heads/main:notes/note.md'),
      }
      expectOutput(actual, {
        fetchCount: [1, 2],
        repeatedCommitted: false,
        remoteCommits: '2',
        note: 'latest vault state',
      })
      await daemon.stop()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 15_000)
})
