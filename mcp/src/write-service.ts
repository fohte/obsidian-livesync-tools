import { isUtf8 } from 'node:buffer'

import type { ExcludeConfig } from 'livesync/config'
import { ExcludeFilter } from 'livesync/exclude'
import {
  err,
  ok,
  type Result as NeverthrowResult,
  ResultAsync,
} from 'neverthrow'

import { classifyErrorKind, type SafeLogger } from '#logger'
import { applyEdits, type NoteEdit } from '#note-edits'
import type { VaultIndex } from '#vault-index'
import { noteWriteError, NoteWriterError } from '#write-errors'

export type { NoteWriteErrorCode } from '#write-errors'
export { NoteWriterError } from '#write-errors'

const SNAPSHOT_TIMEOUT_MS = 120_000
// The upstream MCP gateway cuts a tool call off at 60 seconds.
const WRITE_DEADLINE_MS = 50_000

interface WriteAttempt {
  // Aborted only if the deadline passes before `put` starts.
  readonly cancel: AbortSignal
  putStarted: boolean
}

interface VaultRead {
  readonly content: Buffer | undefined
  readonly rev: string | undefined
  readonly ctime?: number
}

interface VaultWriteBackend {
  read(path: string): Promise<NeverthrowResult<VaultRead, Error>>
  put(
    path: string,
    content: Buffer,
    expectedRevision: string | undefined,
    ctime?: number,
  ): Promise<NeverthrowResult<boolean, Error>>
}

export interface NoteWriteResult {
  readonly path: string
  readonly rev?: string
  readonly replacements: readonly number[]
}

const isLivesyncRevisionConflict = (error: Error): boolean =>
  error.name === 'LivesyncRevisionConflictError' &&
  'operation' in error &&
  error.operation === 'write'

export type NoteWriteRequest =
  | { readonly kind: 'create'; readonly path: string; readonly content: string }
  | {
      readonly kind: 'append'
      readonly path: string
      readonly rev: string
      readonly text: string
    }
  | {
      readonly kind: 'update_content'
      readonly path: string
      readonly rev: string
      readonly content: string
    }
  | {
      readonly kind: 'update_edits'
      readonly path: string
      readonly rev: string
      readonly edits: readonly NoteEdit[]
    }

export interface NoteWriterOptions {
  readonly backend: VaultWriteBackend
  readonly exclude: ExcludeConfig
  readonly handleFilenameCaseSensitive: boolean
  readonly snapshotUrl: string
  readonly index: VaultIndex
  readonly logger: Pick<SafeLogger, 'error' | 'info'>
  readonly fetcher?: typeof fetch
}

const isValidPath = (path: string): boolean =>
  /\.md$/iu.test(path) &&
  !path.includes('\0') &&
  !path.includes('\\') &&
  !path
    .split('/')
    .some(
      (segment) => segment.length === 0 || segment === '.' || segment === '..',
    )

const textFromState = (state: VaultRead): NeverthrowResult<string, Error> => {
  if (state.content === undefined) {
    return err(noteWriteError('note_missing', 'note does not exist'))
  }
  if (state.content.includes(0)) {
    return err(noteWriteError('nul_character', 'note contains a NUL character'))
  }
  if (!isUtf8(state.content)) {
    return err(noteWriteError('invalid_utf8', 'note is not UTF-8 text'))
  }
  return ok(state.content.toString('utf8'))
}

const hasSecret = (filter: ExcludeFilter, content: string): boolean =>
  filter.scanContent(content).maskedCount > 0

const cancelledError = (): Error =>
  noteWriteError('write_timed_out', 'write timed out before saving')

// A call keeps TypeScript from narrowing \`aborted\` across an \`await\`.
const isCancelled = ({ cancel }: WriteAttempt): boolean => cancel.aborted

export class NoteWriter {
  private readonly filter: ExcludeFilter
  private readonly fetcher: typeof fetch
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(private readonly options: NoteWriterOptions) {
    this.filter = new ExcludeFilter(options.exclude)
    this.fetcher = options.fetcher ?? fetch
  }

  write(
    request: NoteWriteRequest,
  ): Promise<NeverthrowResult<NoteWriteResult, Error>> {
    const deadline = new AbortController()
    const attempt: WriteAttempt = {
      cancel: deadline.signal,
      putStarted: false,
    }
    const cancelled = new Promise<void>((resolve) => {
      deadline.signal.addEventListener('abort', () => {
        resolve()
      })
    })
    const previous = this.writeQueue
    const result = previous.then(() =>
      ResultAsync.fromPromise(
        Promise.resolve().then(() => this.performWrite(request, attempt)),
        (cause: unknown) => {
          this.options.logger.error('mcp_write_backend_failed', {
            operation: 'write',
            kind: classifyErrorKind(cause),
          })
          return noteWriteError('backend_failed', 'note write failed')
        },
      ).andThen((writeResult) => writeResult),
    )
    // A cancelled write gives up its turn, but a started `put` keeps it until done.
    this.writeQueue = previous
      .then(() => Promise.race([result, cancelled]))
      .then(
        () => undefined,
        () => undefined,
      )

    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<Error>((resolve) => {
      timer = setTimeout(() => {
        this.options.logger.error('mcp_write_deadline_exceeded', {
          kind: attempt.putStarted ? 'after_put' : 'before_put',
        })
        if (attempt.putStarted) {
          resolve(
            noteWriteError(
              'write_outcome_unknown',
              'write timed out while saving',
            ),
          )
        } else {
          deadline.abort()
          resolve(cancelledError())
        }
      }, WRITE_DEADLINE_MS)
    })
    return Promise.race([result, expired.then((error) => err(error))]).finally(
      () => {
        clearTimeout(timer)
      },
    )
  }

  private async performWrite(
    request: NoteWriteRequest,
    attempt: WriteAttempt,
  ): Promise<NeverthrowResult<NoteWriteResult, Error>> {
    if (isCancelled(attempt)) return err(cancelledError())
    const { path } = request
    if (!isValidPath(path))
      return err(
        noteWriteError('invalid_path', 'path must be a relative .md path'),
      )
    if (this.filter.isPathExcluded(path))
      return err(noteWriteError('excluded_path', 'path is excluded'))

    const indexedNote = this.options.index.findByPath(
      path,
      this.options.handleFilenameCaseSensitive,
    )
    if (request.kind === 'create' && indexedNote !== undefined) {
      return err(noteWriteError('note_exists', 'note already exists'))
    }
    if (
      request.kind !== 'create' &&
      indexedNote !== undefined &&
      indexedNote.rev === undefined
    ) {
      return err(
        noteWriteError('revision_unavailable', 'note revision is unavailable'),
      )
    }

    const readResult = await this.options.backend.read(path)
    if (readResult.isErr())
      return err(this.backendFailure('read', readResult.error))
    const current = readResult.value
    const currentText =
      current.content === undefined ? ok(undefined) : textFromState(current)
    if (currentText.isErr()) return err(currentText.error)

    let nextText: string
    let expectedRevision: string | undefined
    let replacements: readonly number[] = []
    if (request.kind === 'create') {
      if (current.content !== undefined)
        return err(noteWriteError('note_exists', 'note already exists'))
      nextText = request.content
      expectedRevision = current.rev
    } else {
      if (currentText.value === undefined || current.rev === undefined) {
        return err(noteWriteError('note_missing', 'note does not exist'))
      }
      if (current.rev !== request.rev)
        return err(noteWriteError('revision_conflict', 'revision conflict'))
      if (hasSecret(this.filter, currentText.value)) {
        return err(
          noteWriteError('secret_pattern', 'note matches a secret pattern'),
        )
      }
      expectedRevision = current.rev
      if (request.kind === 'append') {
        const separator = currentText.value.endsWith('\n') ? '' : '\n'
        nextText = `${currentText.value}${separator}${request.text}`
      } else if (request.kind === 'update_content') {
        nextText = request.content
      } else {
        const edited = applyEdits(currentText.value, request.edits)
        if (edited.isErr()) return err(edited.error)
        nextText = edited.value.content
        replacements = edited.value.replacements
      }
    }

    if (hasSecret(this.filter, nextText)) {
      return err(
        noteWriteError('secret_pattern', 'note matches a secret pattern'),
      )
    }
    if (nextText.includes('\0')) {
      return err(
        noteWriteError('nul_character', 'note contains a NUL character'),
      )
    }

    // A create gets here only when there is no content to overwrite. `put` still
    // rejects a note that appears at this path in the meantime.
    if (request.kind !== 'create') {
      const beforeSnapshot = await this.requestSnapshot(
        'before',
        path,
        attempt.cancel,
        expectedRevision,
      )
      if (beforeSnapshot.isErr()) {
        this.options.logger.error('mcp_before_snapshot_failed', {
          kind: 'snapshot',
        })
        return err(beforeSnapshot.error)
      }
    }

    if (isCancelled(attempt)) return err(cancelledError())
    attempt.putStarted = true
    const writeResult = await this.options.backend.put(
      path,
      Buffer.from(nextText, 'utf8'),
      expectedRevision,
      current.ctime,
    )
    if (writeResult.isErr()) {
      return err(this.backendFailure('write', writeResult.error))
    }
    if (!writeResult.value) {
      return err(
        noteWriteError('write_rejected', 'LiveSync rejected the write'),
      )
    }

    const savedState = await this.options.backend.read(path)
    const rev = savedState.isOk() ? savedState.value.rev : undefined
    if (savedState.isOk() && savedState.value.rev !== undefined) {
      this.options.index.upsert(path, nextText, savedState.value.rev)
    } else {
      this.options.logger.error('mcp_write_revision_read_failed', {
        kind: savedState.isErr()
          ? classifyErrorKind(savedState.error)
          : 'revision_missing',
      })
    }

    // Not awaited: a backup run can outlast the write deadline.
    void this.requestSnapshot(
      'after',
      path,
      AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS),
    ).match(
      () => undefined,
      () => {
        this.options.logger.error('mcp_after_snapshot_failed', {
          kind: 'snapshot',
        })
      },
    )

    return ok({
      path,
      ...(rev === undefined ? {} : { rev }),
      replacements,
    })
  }

  private requestSnapshot(
    stage: 'before' | 'after',
    path: string,
    signal: AbortSignal,
    rev?: string,
  ): ResultAsync<void, Error> {
    const snapshotError = noteWriteError(
      stage === 'before' ? 'before_snapshot_failed' : 'after_snapshot_failed',
      `${stage} snapshot failed`,
    )
    return ResultAsync.fromPromise(
      Promise.resolve().then(() =>
        this.fetcher(this.options.snapshotUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ stage, path, rev }),
          signal,
        }),
      ),
      () => snapshotError,
    ).andThen((response) => {
      if (!response.ok) {
        return err(snapshotError)
      }
      return ResultAsync.fromPromise(
        response.json(),
        () => snapshotError,
      ).andThen((body: unknown) =>
        typeof body === 'object' &&
        body !== null &&
        'ok' in body &&
        body.ok === true
          ? ok(undefined)
          : err(snapshotError),
      )
    })
  }

  private backendFailure(
    operation: 'read' | 'write',
    error: Error,
  ): NoteWriterError {
    if (operation === 'write' && isLivesyncRevisionConflict(error)) {
      this.options.logger.info('mcp_write_revision_conflict')
      return new NoteWriterError('revision_conflict', 'revision conflict')
    }

    this.options.logger.error('mcp_write_backend_failed', {
      operation,
      kind: classifyErrorKind(error),
    })
    return new NoteWriterError('backend_failed', 'note write failed')
  }
}
