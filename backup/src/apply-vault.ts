import {
  LivesyncRevisionConflictError,
  LivesyncRevisionWriter,
} from 'livesync/revision-writer'
import { err, ok, type Result } from 'neverthrow'

import { ApplyError, type ApplyStore, type VaultState } from '#apply'
import type { BackupConfig } from '#config'

class LivesyncReadError extends ApplyError {
  override readonly name = 'LivesyncReadError'

  constructor(
    readonly originalCause: unknown,
    path: string,
  ) {
    super('failed to read a LiveSync file', { path, operation: 'read' })
  }
}

class LivesyncWriteError extends ApplyError {
  override readonly name = 'LivesyncWriteError'

  constructor(
    readonly originalCause: unknown,
    path: string,
    operation: 'write' | 'delete',
  ) {
    super('failed to update a LiveSync file', { path, operation })
  }
}

const asApplyReadError = (
  error: Error & { readonly cause?: unknown },
  path: string,
): ApplyError => {
  if (
    error.cause instanceof Error &&
    error.cause.message.startsWith('timed out after ')
  ) {
    return new ApplyError(error.cause.message, { path, operation: 'connect' })
  }
  return new LivesyncReadError(error.cause, path)
}

const asApplyWriteError = (
  error: Error & { readonly cause?: unknown },
  path: string,
  operation: 'write' | 'delete',
): LivesyncWriteError => new LivesyncWriteError(error.cause, path, operation)

export class LivesyncApplyStore implements ApplyStore {
  private readonly writer: LivesyncRevisionWriter

  constructor(config: BackupConfig['couchdb']) {
    this.writer = new LivesyncRevisionWriter(config, {
      requireExistingSalt: true,
    })
  }

  async read(path: string): Promise<Result<VaultState, ApplyError>> {
    const result = await this.writer.read(path)
    return result.mapErr((error) => asApplyReadError(error, path))
  }

  async readRevision(
    path: string,
  ): Promise<Result<string | undefined, ApplyError>> {
    const result = await this.writer.readRevision(path)
    return result.mapErr(
      () =>
        new ApplyError('failed to read a LiveSync revision', {
          path,
          operation: 'revision_check',
        }),
    )
  }

  async put(
    path: string,
    content: Buffer,
    expectedRevision: string | undefined,
    ctime?: number,
  ): Promise<Result<boolean, ApplyError>> {
    const result = await this.writer.put(path, content, expectedRevision, ctime)
    if (result.isErr()) {
      if (result.error instanceof LivesyncRevisionConflictError)
        return ok(false)
      return err(asApplyWriteError(result.error, path, 'write'))
    }
    return ok(result.value)
  }

  async delete(
    path: string,
    expectedRevision: string | undefined,
  ): Promise<Result<boolean, ApplyError>> {
    const result = await this.writer.delete(path, expectedRevision)
    if (result.isErr()) {
      if (result.error instanceof LivesyncRevisionConflictError)
        return ok(false)
      return err(asApplyWriteError(result.error, path, 'delete'))
    }
    return ok(result.value)
  }

  async close(): Promise<Result<void, ApplyError>> {
    const result = await this.writer.close()
    if (result.isErr()) {
      return err(
        new ApplyError('failed to close the LiveSync connection', {
          operation: 'close',
        }),
      )
    }
    return ok(undefined)
  }
}
