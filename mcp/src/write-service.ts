import { isUtf8 } from 'node:buffer'

import type { ExcludeConfig } from 'livesync/config'
import { ExcludeFilter } from 'livesync/exclude'
import {
  err,
  ok,
  type Result as NeverthrowResult,
  Result,
  ResultAsync,
} from 'neverthrow'
import { RE2, type RE2ExecArray } from 're2-wasm'

import { classifyErrorKind, type SafeLogger } from '#logger'
import type { VaultIndex } from '#vault-index'

const SNAPSHOT_TIMEOUT_MS = 120_000

export interface VaultRead {
  readonly content: Buffer | undefined
  readonly rev: string | undefined
  readonly ctime?: number
}

export interface VaultWriteBackend {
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
  readonly afterSnapshot: 'succeeded' | 'failed'
}

export type NoteWriteErrorCode =
  | 'invalid_path'
  | 'excluded_path'
  | 'note_missing'
  | 'note_exists'
  | 'revision_conflict'
  | 'secret_pattern'
  | 'nul_character'
  | 'invalid_utf8'
  | 'empty_edits'
  | 'empty_search'
  | 'empty_regex_match'
  | 'invalid_regex'
  | 'invalid_replacement'
  | 'no_match'
  | 'match_count'
  | 'before_snapshot_failed'
  | 'after_snapshot_failed'
  | 'write_rejected'
  | 'backend_failed'

export class NoteWriterError extends Error {
  constructor(
    readonly code: NoteWriteErrorCode,
    message: string,
  ) {
    super(message)
  }
}

const noteWriteError = (code: NoteWriteErrorCode, message: string): Error =>
  new NoteWriterError(code, message)

const isLivesyncRevisionConflict = (error: Error): boolean =>
  error.name === 'LivesyncRevisionConflictError' &&
  'operation' in error &&
  error.operation === 'write'

export interface NoteEdit {
  readonly old_text: string
  readonly new_text: string
  readonly regex?: boolean
  readonly replace_all?: boolean
}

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
  readonly snapshotUrl: string
  readonly index: VaultIndex
  readonly logger: Pick<SafeLogger, 'error'>
  readonly fetcher?: typeof fetch
  readonly snapshotTimeoutMs?: number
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

const countExactMatches = (content: string, oldText: string): number => {
  if (oldText.length === 0) return content.length + 1
  let count = 0
  let offset = 0
  while (offset <= content.length - oldText.length) {
    const match = content.indexOf(oldText, offset)
    if (match < 0) break
    count += 1
    offset = match + oldText.length
  }
  return count
}

const expandReplacement = (
  replacement: string,
  match: RE2ExecArray,
): NeverthrowResult<string, Error> => {
  let expanded = ''
  for (let index = 0; index < replacement.length; index += 1) {
    const current = replacement[index] ?? ''
    if (current !== '$') {
      expanded += current
      continue
    }

    const next = replacement[index + 1]
    if (next === '$') {
      expanded += '$'
      index += 1
      continue
    }
    if (next === '<') {
      return err(
        noteWriteError('invalid_replacement', 'invalid replacement string'),
      )
    }
    if (next === undefined || !/[0-9]/u.test(next)) {
      expanded += '$'
      continue
    }

    let end = index + 1
    while (
      end + 1 < replacement.length &&
      /[0-9]/u.test(replacement[end + 1] ?? '')
    ) {
      end += 1
    }
    const group = Number(replacement.slice(index + 1, end + 1))
    if (group === 0 || group >= match.length) {
      return err(
        noteWriteError('invalid_replacement', 'invalid replacement string'),
      )
    }
    expanded += match[group] ?? ''
    index = end
  }
  return ok(expanded)
}

const applyRegexEdit = (
  content: string,
  edit: NoteEdit,
  regex: RE2,
): NeverthrowResult<
  { readonly content: string; readonly count: number },
  Error
> => {
  let count = 0
  let offset = 0
  let result = ''
  let match = regex.exec(content)
  while (match !== null) {
    const matchedText = match[0] ?? ''
    if (matchedText.length === 0) {
      return err(
        noteWriteError(
          'empty_regex_match',
          'regular expression matched empty text',
        ),
      )
    }
    if (edit.replace_all !== true && count > 0) {
      return err(noteWriteError('match_count', 'edit must match exactly once'))
    }
    const start = match.index
    const end = start + matchedText.length
    const expanded = expandReplacement(edit.new_text, match)
    if (expanded.isErr()) return err(expanded.error)
    result += content.slice(offset, start) + expanded.value
    offset = end
    count += 1
    match = regex.exec(content)
  }

  if (count === 0 || (edit.replace_all !== true && count !== 1)) {
    return err(
      noteWriteError(
        edit.replace_all === true ? 'no_match' : 'match_count',
        edit.replace_all === true
          ? 'edit did not match any text'
          : 'edit must match exactly once',
      ),
    )
  }
  return ok({ content: result + content.slice(offset), count })
}

const applyEdits = (
  input: string,
  edits: readonly NoteEdit[],
): NeverthrowResult<
  { readonly content: string; readonly replacements: readonly number[] },
  Error
> => {
  if (edits.length === 0) {
    return err(noteWriteError('empty_edits', 'edits must not be empty'))
  }
  let content = input
  const replacements: number[] = []
  for (const edit of edits) {
    if (edit.old_text.length === 0) {
      return err(noteWriteError('empty_search', 'old_text must not be empty'))
    }
    if (edit.regex === true) {
      const regexResult = Result.fromThrowable(
        () => new RE2(edit.old_text, 'gu'),
        () => noteWriteError('invalid_regex', 'invalid regular expression'),
      )()
      if (regexResult.isErr())
        return err(
          noteWriteError('invalid_regex', 'invalid regular expression'),
        )
      const regex = regexResult.value
      regex.lastIndex = 0
      const edited = applyRegexEdit(content, edit, regex)
      if (edited.isErr()) return err(edited.error)
      content = edited.value.content
      replacements.push(edited.value.count)
      continue
    }

    const count = countExactMatches(content, edit.old_text)
    if (count === 0 || (edit.replace_all !== true && count !== 1)) {
      return err(
        noteWriteError(
          edit.replace_all === true ? 'no_match' : 'match_count',
          edit.replace_all === true
            ? 'edit did not match any text'
            : 'edit must match exactly once',
        ),
      )
    }
    content =
      edit.replace_all === true
        ? content.replaceAll(edit.old_text, () => edit.new_text)
        : content.replace(edit.old_text, () => edit.new_text)
    replacements.push(count)
  }
  return ok({ content, replacements })
}

const hasSecret = (filter: ExcludeFilter, content: string): boolean =>
  filter.scanContent(content).maskedCount > 0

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
    const result = this.writeQueue.then(() =>
      ResultAsync.fromPromise(
        Promise.resolve().then(() => this.performWrite(request)),
        (cause: unknown) => {
          this.options.logger.error('mcp_write_backend_failed', {
            operation: 'write',
            kind: classifyErrorKind(cause),
          })
          return noteWriteError('backend_failed', 'note write failed')
        },
      ).andThen((writeResult) => writeResult),
    )
    this.writeQueue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private async performWrite(
    request: NoteWriteRequest,
  ): Promise<NeverthrowResult<NoteWriteResult, Error>> {
    const { path } = request
    if (!isValidPath(path))
      return err(
        noteWriteError('invalid_path', 'path must be a relative .md path'),
      )
    if (this.filter.isPathExcluded(path))
      return err(noteWriteError('excluded_path', 'path is excluded'))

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

    const beforeSnapshot = await this.requestSnapshot('before', path)
    if (beforeSnapshot.isErr()) {
      this.options.logger.error('mcp_before_snapshot_failed', {
        kind: 'snapshot',
      })
      return err(beforeSnapshot.error)
    }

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

    const afterSnapshot = await this.requestSnapshot('after', path)
    const afterSnapshotStatus = afterSnapshot.isOk() ? 'succeeded' : 'failed'
    if (afterSnapshot.isErr()) {
      this.options.logger.error('mcp_after_snapshot_failed', {
        kind: 'snapshot',
      })
    }

    return ok({
      path,
      ...(rev === undefined ? {} : { rev }),
      replacements,
      afterSnapshot: afterSnapshotStatus,
    })
  }

  private requestSnapshot(
    stage: 'before' | 'after',
    path: string,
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
          body: JSON.stringify({ stage, path }),
          signal: AbortSignal.timeout(
            this.options.snapshotTimeoutMs ?? SNAPSHOT_TIMEOUT_MS,
          ),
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
    this.options.logger.error('mcp_write_backend_failed', {
      operation,
      kind: classifyErrorKind(error),
    })
    return isLivesyncRevisionConflict(error)
      ? new NoteWriterError('revision_conflict', 'revision conflict')
      : new NoteWriterError('backend_failed', 'note write failed')
  }
}
