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
import { RE2 } from 're2-wasm'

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
}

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

const asError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error('note write failed')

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
  if (state.content === undefined) return err(new Error('note does not exist'))
  if (state.content.includes(0)) {
    return err(new Error('note contains a NUL character'))
  }
  if (!isUtf8(state.content)) return err(new Error('note is not UTF-8 text'))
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

const applyEdits = (
  input: string,
  edits: readonly NoteEdit[],
): NeverthrowResult<
  { readonly content: string; readonly replacements: readonly number[] },
  Error
> => {
  let content = input
  const replacements: number[] = []
  for (const edit of edits) {
    if (edit.regex === true) {
      const regexResult = Result.fromThrowable(
        () => new RE2(edit.old_text, 'gu'),
        asError,
      )()
      if (regexResult.isErr())
        return err(new Error('invalid regular expression'))
      const regex = regexResult.value
      regex.lastIndex = 0
      let count = 0
      let match = regex.exec(content)
      while (match !== null) {
        count += 1
        if ((match[0] ?? '').length === 0) regex.lastIndex += 1
        match = regex.exec(content)
      }
      if (count === 0 || (edit.replace_all !== true && count !== 1)) {
        return err(
          new Error(
            edit.replace_all === true
              ? 'edit did not match any text'
              : 'edit must match exactly once',
          ),
        )
      }
      content = regex.replace(content, edit.new_text)
      replacements.push(count)
      continue
    }

    const count = countExactMatches(content, edit.old_text)
    if (count === 0 || (edit.replace_all !== true && count !== 1)) {
      return err(
        new Error(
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
    const result = this.writeQueue.then(() => this.performWrite(request))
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
      return err(new Error('path must be a relative .md path'))
    if (this.filter.isPathExcluded(path))
      return err(new Error('path is excluded'))

    const readResult = await this.options.backend.read(path)
    if (readResult.isErr()) return err(readResult.error)
    const current = readResult.value
    const currentText =
      current.content === undefined ? ok(undefined) : textFromState(current)
    if (currentText.isErr()) return err(currentText.error)

    let nextText: string
    let expectedRevision: string | undefined
    let replacements: readonly number[] = []
    if (request.kind === 'create') {
      if (current.content !== undefined)
        return err(new Error('note already exists'))
      nextText = request.content
      expectedRevision = undefined
    } else {
      if (currentText.value === undefined || current.rev === undefined) {
        return err(new Error('note does not exist'))
      }
      if (current.rev !== request.rev)
        return err(new Error('revision conflict'))
      if (hasSecret(this.filter, currentText.value)) {
        return err(new Error('note matches a secret pattern'))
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
      return err(new Error('note matches a secret pattern'))
    }
    if (nextText.includes('\0')) {
      return err(new Error('note contains a NUL character'))
    }

    const beforeSnapshot = await this.requestSnapshot('before', path)
    if (beforeSnapshot.isErr()) return err(beforeSnapshot.error)

    const writeResult = await this.options.backend.put(
      path,
      Buffer.from(nextText, 'utf8'),
      expectedRevision,
      current.ctime,
    )
    if (writeResult.isErr()) return err(writeResult.error)
    if (!writeResult.value) return err(new Error('LiveSync rejected the write'))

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
    if (afterSnapshot.isErr()) {
      this.options.logger.error('mcp_after_snapshot_failed', {
        kind: 'snapshot',
      })
    }

    return ok({ path, ...(rev === undefined ? {} : { rev }), replacements })
  }

  private requestSnapshot(
    stage: 'before' | 'after',
    path: string,
  ): ResultAsync<void, Error> {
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
      asError,
    ).andThen((response) => {
      if (!response.ok) {
        return err(
          new Error(`snapshot request failed (${response.status.toString()})`),
        )
      }
      return ResultAsync.fromPromise(response.json(), asError).andThen(
        (body: unknown) =>
          typeof body === 'object' &&
          body !== null &&
          'ok' in body &&
          body.ok === true
            ? ok(undefined)
            : err(new Error('snapshot request did not succeed')),
      )
    })
  }
}
