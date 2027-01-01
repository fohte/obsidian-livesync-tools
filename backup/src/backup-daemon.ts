import { err, ok, Result, ResultAsync } from 'neverthrow'

import type { BackupResult, BackupStateStore } from '#backup'
import type { ChangesFeedClient, CouchDbSequence } from '#changes-feed'
import {
  GitOperationError,
  type SnapshotRequest,
  toRepoPath,
} from '#git-backup'
import type { Logger } from '#logger'

const INITIAL_RECONNECT_DELAY_MS = 1_000
const MAX_RECONNECT_DELAY_MS = 60_000
const DAILY_BACKUP_INTERVAL_MS = 24 * 60 * 60_000
const MAX_PUSH_ATTEMPTS = 3
const MAX_PENDING_SNAPSHOT_REQUESTS = 100

export class SnapshotQueueFullError extends Error {
  override readonly name = 'SnapshotQueueFullError'
  constructor() {
    super('snapshot request queue is full')
  }
}

const classifyError = (error: unknown, missingChunk?: Error): string => {
  if (!(error instanceof Error)) return 'unknown'
  const name = missingChunk?.name ?? error.name
  return /^[a-z][a-z0-9_]*$/i.test(name) && name.length <= 32
    ? name.toLowerCase()
    : 'error'
}

export interface Clock {
  now(): number
  setTimeout(
    callback: () => void,
    delayMs: number,
  ): ReturnType<typeof setTimeout>
  clearTimeout(timer: ReturnType<typeof setTimeout>): void
}

const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (timer) => {
    clearTimeout(timer)
  },
}

interface ChangesMonitor {
  start(onChange: () => void): Promise<void>
  stop(): Promise<void>
}

const waitForRetry = (
  delayMs: number,
  signal: AbortSignal,
  clock: Clock,
): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = clock.setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, delayMs)
    const abort = (): void => {
      clock.clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      resolve()
    }
    signal.addEventListener('abort', abort, { once: true })
  })

export class CouchDbChangesMonitor implements ChangesMonitor {
  private readonly controller = new AbortController()
  private lastSequence: CouchDbSequence | undefined
  private pollTask: Promise<void> | undefined
  private stopped = false

  constructor(
    private readonly feed: ChangesFeedClient,
    private readonly logger: Logger,
    private readonly clock: Clock = systemClock,
  ) {}

  async start(onChange: () => void): Promise<void> {
    let delayMs = INITIAL_RECONNECT_DELAY_MS
    while (!this.stopped) {
      const sequence = await this.feed.currentSequence(this.controller.signal)
      if (sequence.isOk()) {
        this.lastSequence = sequence.value
        this.pollTask = this.poll(onChange)
        return
      }
      this.logger.warn('changes_reconnect', { kind: 'initial' })
      await waitForRetry(delayMs, this.controller.signal, this.clock)
      delayMs = Math.min(delayMs * 2, MAX_RECONNECT_DELAY_MS)
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.controller.abort()
    await this.pollTask
  }

  private isStopped(): boolean {
    return this.stopped
  }

  private async poll(onChange: () => void): Promise<void> {
    let delayMs = INITIAL_RECONNECT_DELAY_MS
    while (!this.stopped) {
      const sequence = this.lastSequence
      if (sequence === undefined) return
      const response = await this.feed.poll(sequence, this.controller.signal)
      if (this.isStopped()) return
      if (response.isErr()) {
        this.logger.warn('changes_reconnect', { kind: 'poll' })
        await waitForRetry(delayMs, this.controller.signal, this.clock)
        delayMs = Math.min(delayMs * 2, MAX_RECONNECT_DELAY_MS)
        continue
      }
      this.lastSequence = response.value.last_seq
      if (response.value.results.length > 0) onChange()
      delayMs = INITIAL_RECONNECT_DELAY_MS
    }
  }
}

export interface BackupDaemonDependencies {
  readonly monitor: ChangesMonitor
  readonly runBackup: (
    snapshotRequests: readonly SnapshotRequest[],
  ) => Promise<Result<BackupResult, unknown>>
  readonly captureFailure: (error: unknown) => void
  readonly logger: Logger
  readonly clock?: Clock
  readonly debounceMs: number
  readonly maxWaitMs: number
  /** Without it, every snapshot request waits for a backup run. */
  readonly stateStore?: BackupStateStore
}

interface SnapshotWaiter {
  readonly request: SnapshotRequest
  readonly resolve: (result: Result<void, unknown>) => void
}

export class BackupDaemon {
  private readonly clock: Clock
  private firstChangeAt: number | undefined
  private debounceTimer: ReturnType<typeof setTimeout> | undefined
  private dailyTimer: ReturnType<typeof setTimeout> | undefined
  private currentRun: Promise<void> | undefined
  private pendingSnapshotRequests: SnapshotWaiter[] = []
  private queuedRun = false
  private stopped = false

  constructor(private readonly dependencies: BackupDaemonDependencies) {
    this.clock = dependencies.clock ?? systemClock
  }

  async start(): Promise<void> {
    await this.dependencies.monitor.start(() => {
      this.onChange()
    })
    if (this.stopped) return
    this.scheduleDailyBackup()
    await this.executeBackup()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.debounceTimer !== undefined) {
      this.clock.clearTimeout(this.debounceTimer)
    }
    if (this.dailyTimer !== undefined) {
      this.clock.clearTimeout(this.dailyTimer)
    }
    for (const pending of this.pendingSnapshotRequests.splice(0)) {
      // eslint-disable-next-line neverthrow/must-use-result -- the waiting endpoint consumes this Result when its Promise resolves
      pending.resolve(err(new Error('backup daemon stopped before snapshot')))
    }
    await this.dependencies.monitor.stop()
    await this.currentRun
  }

  requestSnapshot(request: SnapshotRequest): Promise<Result<void, unknown>> {
    if (this.stopped)
      return Promise.resolve(err(new Error('backup daemon stopped')))
    if (this.isBackedUp(request)) return Promise.resolve(ok(undefined))
    if (this.pendingSnapshotRequests.length >= MAX_PENDING_SNAPSHOT_REQUESTS) {
      return Promise.resolve(err(new SnapshotQueueFullError()))
    }
    const result = new Promise<Result<void, unknown>>((resolve) => {
      this.pendingSnapshotRequests.push({ request, resolve })
    })
    if (this.currentRun) {
      this.queuedRun = true
    } else {
      void this.executeBackup()
    }
    return result
  }

  // The state changes only after a successful push, so a matching revision is
  // already in the repository.
  private isBackedUp({ stage, path, rev }: SnapshotRequest): boolean {
    if (stage !== 'before' || rev === undefined) return false
    const note = this.dependencies.stateStore?.last?.notes.get(toRepoPath(path))
    return note?.rev === rev
  }

  private onChange(): void {
    const now = this.clock.now()
    this.firstChangeAt ??= now
    if (this.debounceTimer !== undefined) {
      this.clock.clearTimeout(this.debounceTimer)
    }
    const dueAt = Math.min(
      now + this.dependencies.debounceMs,
      this.firstChangeAt + this.dependencies.maxWaitMs,
    )
    this.debounceTimer = this.clock.setTimeout(
      () => {
        this.debounceTimer = undefined
        this.firstChangeAt = undefined
        this.requestBackup()
      },
      Math.max(0, dueAt - now),
    )
  }

  private scheduleDailyBackup(): void {
    this.dailyTimer = this.clock.setTimeout(() => {
      this.dailyTimer = undefined
      this.requestBackup()
      if (!this.stopped) this.scheduleDailyBackup()
    }, DAILY_BACKUP_INTERVAL_MS)
  }

  private requestBackup(): void {
    if (this.stopped) return
    void this.executeBackup()
  }

  private executeBackup(): Promise<void> {
    if (this.currentRun) {
      this.queuedRun = true
      return this.currentRun
    }
    if (this.debounceTimer !== undefined) {
      this.clock.clearTimeout(this.debounceTimer)
      this.debounceTimer = undefined
    }
    this.firstChangeAt = undefined
    const snapshotRequests = this.pendingSnapshotRequests.splice(0)
    const execution = this.performBackup(
      snapshotRequests.map(({ request }) => request),
    )
      .then((result) => {
        for (const pending of snapshotRequests) pending.resolve(result)
      })
      .finally(() => {
        this.currentRun = undefined
        if (this.queuedRun && !this.stopped) {
          this.queuedRun = false
          this.requestBackup()
        }
      })
    this.currentRun = execution
    return execution
  }

  private async performBackup(
    snapshotRequests: readonly SnapshotRequest[],
  ): Promise<Result<void, unknown>> {
    for (let attempt = 1; attempt <= MAX_PUSH_ATTEMPTS; attempt += 1) {
      const result = await ResultAsync.fromPromise(
        Promise.resolve().then(() =>
          this.dependencies.runBackup(snapshotRequests),
        ),
        (cause) => cause,
      )
      if (result.isErr()) {
        this.logBackupFailure(result.error)
        return err(result.error)
      }
      const backupResult = result.value
      if (backupResult.isOk()) return ok(undefined)
      const error = backupResult.error
      if (!(error instanceof GitOperationError) || error.operation !== 'push') {
        this.logBackupFailure(error)
        return err(error)
      }
      if (attempt < MAX_PUSH_ATTEMPTS) {
        this.dependencies.logger.warn('backup_push_retry', { count: attempt })
        continue
      }
      this.dependencies.logger.error('backup_push_failed', {
        count: MAX_PUSH_ATTEMPTS,
        kind: 'push',
      })
      const captureResult = Result.fromThrowable(
        () => {
          this.dependencies.captureFailure(error)
        },
        (cause) => cause,
      )()
      if (captureResult.isErr()) {
        this.dependencies.logger.warn('sentry_capture_failed', {
          kind: 'sentry',
        })
      }
      return err(error)
    }
    return err(new Error('backup did not complete'))
  }

  private logBackupFailure(error: unknown): void {
    const missingChunk =
      error instanceof Error &&
      error.cause instanceof Error &&
      error.cause.name === 'MissingChunkError'
        ? error.cause
        : undefined
    const fields: Record<string, number | string> = {
      kind: classifyError(error, missingChunk),
    }
    if (missingChunk && 'path' in missingChunk) {
      const path = missingChunk.path
      if (typeof path === 'string') fields['path'] = path
    }
    this.dependencies.logger.error('backup_failed', fields)
  }
}
