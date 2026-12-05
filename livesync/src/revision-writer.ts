import { isUtf8 } from 'node:buffer'

import { createLivesyncClient } from 'livesync/livesync-client'
import { err, ok, type Result, ResultAsync } from 'neverthrow'

import type { CouchDbConfig } from '#config'
import { BoundaryError } from '#errors'
import { waitForLivesyncReady } from '#ready'

const READY_TIMEOUT_MS = 120_000

class LivesyncReadyTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`timed out after ${timeoutMs.toString()}ms waiting for CouchDB`)
  }
}

interface RawEntry {
  readonly ctime?: number
  readonly _rev?: string
}

interface LiveSyncMetadataDocument {
  readonly _id: string
  readonly _rev?: string
}

interface LiveSyncPutOptions {
  readonly force?: boolean
}

interface LiveSyncDatabase {
  put(
    doc: LiveSyncMetadataDocument,
    options?: LiveSyncPutOptions,
  ): Promise<unknown>
}

export interface LivesyncVaultState {
  readonly content: Buffer | undefined
  readonly rev: string | undefined
  readonly ctime?: number
}

export type LivesyncWriterOperation =
  'connect' | 'read' | 'revision_check' | 'write' | 'delete' | 'close'

export class LivesyncRevisionWriterError extends BoundaryError {
  constructor(
    message: string,
    readonly path: string | undefined,
    readonly operation: LivesyncWriterOperation,
    cause: unknown,
  ) {
    super(message, cause)
  }
}

export class LivesyncRevisionConflictError extends LivesyncRevisionWriterError {
  constructor(path: string, operation: 'write' | 'delete', cause: unknown) {
    super('LiveSync file revision changed', path, operation, cause)
  }
}

// The backup reader only scans UTF-8 text entries for configured secrets.
const isPlainTextContent = (content: Buffer): boolean =>
  !content.includes(0) && isUtf8(content)

const hasHttpStatus = (cause: unknown, status: number): boolean =>
  typeof cause === 'object' &&
  cause !== null &&
  'status' in cause &&
  cause.status === status

const isMissingDocumentError = (cause: unknown): boolean =>
  hasHttpStatus(cause, 404)

const createWriterError = (
  cause: unknown,
  path: string | undefined,
  operation: LivesyncWriterOperation,
): LivesyncRevisionWriterError => {
  if (
    path !== undefined &&
    hasHttpStatus(cause, 409) &&
    (operation === 'write' || operation === 'delete')
  ) {
    return new LivesyncRevisionConflictError(path, operation, cause)
  }
  const message =
    operation === 'connect'
      ? cause instanceof Error
        ? cause.message
        : 'failed to connect to CouchDB'
      : operation === 'revision_check'
        ? 'failed to read a LiveSync revision'
        : operation === 'close'
          ? 'failed to close the LiveSync connection'
          : operation === 'read'
            ? 'failed to read a LiveSync file'
            : 'failed to update a LiveSync file'
  return new LivesyncRevisionWriterError(message, path, operation, cause)
}

const withRevisionGuard = <T>(
  database: LiveSyncDatabase,
  id: string,
  expectedRevision: string | undefined,
  write: () => Promise<T>,
): Promise<T> => {
  const originalPut = database.put.bind(database)
  database.put = (doc, options) => {
    if (doc._id !== id) return originalPut(doc, options)
    if (doc._rev !== expectedRevision) {
      return Promise.reject(
        Object.assign(new Error('LiveSync file revision changed'), {
          status: 409,
        }),
      )
    }

    // PouchDB's force option bypasses stale-revision rejection, so use normal MVCC for this write.
    return originalPut(doc, { ...options, force: false })
  }

  return Promise.resolve()
    .then(write)
    .finally(() => {
      database.put = originalPut
    })
}

export class LivesyncRevisionWriter {
  private readonly dfm: ReturnType<typeof createLivesyncClient>
  // The revision guard patches localDatabase.put, so concurrent writes could use the wrong expected revision.
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(config: CouchDbConfig) {
    this.dfm = createLivesyncClient(config, { requireExistingSalt: true })
  }

  private async waitForReady(
    path: string,
    operation: Exclude<LivesyncWriterOperation, 'connect' | 'close'>,
  ): Promise<Result<void, LivesyncRevisionWriterError>> {
    const result = await ResultAsync.fromPromise(
      waitForLivesyncReady(
        this.dfm.ready.promise,
        READY_TIMEOUT_MS,
        (timeoutMs) => new LivesyncReadyTimeoutError(timeoutMs),
      ),
      (cause: unknown) =>
        createWriterError(
          cause,
          path,
          cause instanceof LivesyncReadyTimeoutError ? 'connect' : operation,
        ),
    )
    return result.map(() => undefined)
  }

  async read(
    path: string,
  ): Promise<Result<LivesyncVaultState, LivesyncRevisionWriterError>> {
    const readyResult = await this.waitForReady(path, 'read')
    if (readyResult.isErr()) return err(readyResult.error)

    const idResult = await ResultAsync.fromPromise(
      this.dfm.path2id(path),
      (cause: unknown) => createWriterError(cause, path, 'read'),
    )
    if (idResult.isErr()) return err(idResult.error)

    const entryResult = await ResultAsync.fromPromise(
      this.dfm.getById(idResult.value),
      (cause: unknown) => createWriterError(cause, path, 'read'),
    )
    if (entryResult.isErr()) {
      if (isMissingDocumentError(entryResult.error.cause)) {
        return ok({ content: undefined, rev: undefined })
      }
      return err(entryResult.error)
    }

    const entry = entryResult.value
    const rawEntryResult = await ResultAsync.fromPromise(
      this.dfm.rawGet<RawEntry>(idResult.value),
      (cause: unknown) => createWriterError(cause, path, 'read'),
    )
    if (rawEntryResult.isErr()) return err(rawEntryResult.error)
    const rawEntry = rawEntryResult.value

    return ok({
      content:
        entry === false || entry.deleted === true
          ? undefined
          : Buffer.from(
              entry.data.join(''),
              entry.type === 'newnote' ? 'base64' : 'utf8',
            ),
      rev: entry === false ? undefined : entry._rev,
      ...(entry !== false &&
      entry.deleted !== true &&
      rawEntry !== false &&
      typeof rawEntry.ctime === 'number'
        ? { ctime: rawEntry.ctime }
        : {}),
    })
  }

  async readRevision(
    path: string,
  ): Promise<Result<string | undefined, LivesyncRevisionWriterError>> {
    const readyResult = await this.waitForReady(path, 'revision_check')
    if (readyResult.isErr()) return err(readyResult.error)

    const result = await ResultAsync.fromPromise(
      (async (): Promise<string | undefined> => {
        const id = await this.dfm.path2id(path)
        const raw = await this.dfm.rawGet<RawEntry>(id)
        return raw === false ? undefined : raw._rev
      })(),
      (cause: unknown) => createWriterError(cause, path, 'revision_check'),
    )
    return result
  }

  put(
    path: string,
    content: Buffer,
    expectedRevision: string | undefined,
    ctime?: number,
  ): Promise<Result<boolean, LivesyncRevisionWriterError>> {
    return this.enqueueWrite(async () => {
      const readyResult = await this.waitForReady(path, 'write')
      if (readyResult.isErr()) return err(readyResult.error)

      const result = await ResultAsync.fromPromise(
        (async (): Promise<boolean> => {
          const id = await this.dfm.path2id(path)
          const plainText = isPlainTextContent(content)
          const blob = new Blob([new Uint8Array(content)], {
            type: plainText ? 'text/plain' : 'application/octet-stream',
          })
          const saved = await withRevisionGuard(
            this.dfm.liveSyncLocalDB.localDatabase,
            id,
            expectedRevision,
            () =>
              this.dfm.put(
                path,
                blob,
                {
                  ctime: ctime ?? Date.now(),
                  mtime: Date.now(),
                  size: content.byteLength,
                },
                plainText ? 'plain' : 'newnote',
              ),
          )
          return saved
        })(),
        (cause: unknown) => createWriterError(cause, path, 'write'),
      )
      if (result.isErr()) return err(result.error)
      if (!result.value) {
        return err(
          createWriterError(
            new Error('LiveSync rejected a file write'),
            path,
            'write',
          ),
        )
      }
      return ok(true)
    })
  }

  delete(
    path: string,
    expectedRevision: string | undefined,
  ): Promise<Result<boolean, LivesyncRevisionWriterError>> {
    if (expectedRevision === undefined) return Promise.resolve(ok(false))

    return this.enqueueWrite(async () => {
      const readyResult = await this.waitForReady(path, 'delete')
      if (readyResult.isErr()) return err(readyResult.error)

      const result = await ResultAsync.fromPromise(
        (async (): Promise<boolean> => {
          return this.dfm.liveSyncLocalDB.deleteDBEntry(path, {
            rev: expectedRevision,
          })
        })(),
        (cause: unknown) => createWriterError(cause, path, 'delete'),
      )
      return result
    })
  }

  async close(): Promise<Result<void, LivesyncRevisionWriterError>> {
    await this.writeQueue
    const result = await ResultAsync.fromPromise(
      this.dfm.close(),
      (cause: unknown) => createWriterError(cause, undefined, 'close'),
    )
    return result
  }

  private enqueueWrite<T>(
    operation: () => Promise<Result<T, LivesyncRevisionWriterError>>,
  ): Promise<Result<T, LivesyncRevisionWriterError>> {
    const result = this.writeQueue.then(operation)
    this.writeQueue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}
