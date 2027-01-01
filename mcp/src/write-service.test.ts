import { err, ok } from 'neverthrow'
import { describe, expect, it, vi } from 'vitest'

import { VaultIndex } from '#vault-index'
import { NoteWriter, NoteWriterError } from '#write-service'
import {
  createWriter,
  defaultExclude,
  MemoryBackend,
  snapshotResponse,
  type VaultWriteBackend,
} from '#write-service.test-utils'

describe('NoteWriter', () => {
  it('creates and appends a note with revision checks and snapshots', async () => {
    const backend = new MemoryBackend()
    const fetcher = vi.fn<typeof fetch>(async () => snapshotResponse())
    const { writer } = createWriter(backend, defaultExclude, fetcher)
    const create = await writer.write({
      kind: 'create',
      path: 'Notes/Entry.md',
      content: 'first line',
    })
    const append = await writer.write({
      kind: 'append',
      path: 'Notes/Entry.md',
      rev: '1-test',
      text: 'second line',
    })

    const output = () => ({
      create: create._unsafeUnwrap(),
      append: append._unsafeUnwrap(),
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
      writes: backend.writes,
      snapshots: fetcher.mock.calls.map(([url, init]) => ({
        url:
          typeof url === 'string'
            ? url
            : url instanceof URL
              ? url.href
              : url.url,
        method: init?.method,
        body:
          typeof init?.body === 'string'
            ? (JSON.parse(init.body) as unknown)
            : undefined,
      })),
    })

    expect(output()).toEqual({
      create: {
        path: 'Notes/Entry.md',
        rev: '1-test',
        replacements: [],
        afterSnapshot: 'succeeded',
      },
      append: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [],
        afterSnapshot: 'succeeded',
      },
      saved: 'first line\nsecond line',
      writes: 2,
      snapshots: [
        {
          url: 'http://backup.example.invalid/snapshots',
          method: 'POST',
          body: { stage: 'after', path: 'Notes/Entry.md' },
        },
        {
          url: 'http://backup.example.invalid/snapshots',
          method: 'POST',
          body: { stage: 'before', path: 'Notes/Entry.md', rev: '1-test' },
        },
        {
          url: 'http://backup.example.invalid/snapshots',
          method: 'POST',
          body: { stage: 'after', path: 'Notes/Entry.md' },
        },
      ],
    })
  })

  it('refuses a stale revision and leaves the note unchanged', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('original'),
      rev: '2-test',
    })
    const { writer } = createWriter(backend)
    const result = await writer.write({
      kind: 'update_content',
      path: 'Notes/Entry.md',
      rev: '1-test',
      content: 'replacement',
    })

    const output = () => ({
      error: result.isErr() ? result.error.message : undefined,
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
      writes: backend.writes,
    })

    expect(output()).toEqual({
      error: 'revision conflict',
      saved: 'original',
      writes: 0,
    })
  })

  it('refuses append and update for indexed notes without a revision', async () => {
    const backend = new MemoryBackend()
    const fetcher = vi.fn<typeof fetch>(async () => snapshotResponse())
    const { writer, index } = createWriter(backend, defaultExclude, fetcher)
    const indexedPath = 'Notes/Unversioned.md'
    const requestPath = 'notes/unversioned.md'
    index.upsert(indexedPath, 'enumerated note content')
    const read = vi.spyOn(backend, 'read')

    const append = await writer.write({
      kind: 'append',
      path: requestPath,
      rev: '1-test',
      text: 'append attempt',
    })
    const update = await writer.write({
      kind: 'update_content',
      path: requestPath,
      rev: '1-test',
      content: 'replacement attempt',
    })
    const output = () => ({
      errors: [
        append.isErr() && append.error instanceof NoteWriterError
          ? append.error.code
          : undefined,
        update.isErr() && update.error instanceof NoteWriterError
          ? update.error.code
          : undefined,
      ],
      reads: read.mock.calls.length,
      writes: backend.writes,
      snapshots: fetcher.mock.calls.length,
    })

    expect(output()).toEqual({
      errors: ['revision_unavailable', 'revision_unavailable'],
      reads: 0,
      writes: 0,
      snapshots: 0,
    })
  })

  it('refuses to create an indexed path with a revision', async () => {
    const backend = new MemoryBackend()
    const fetcher = vi.fn<typeof fetch>(async () => snapshotResponse())
    const { writer, index } = createWriter(backend, defaultExclude, fetcher)
    const path = 'Notes/Versioned.md'
    index.upsert(path, 'enumerated note content', '1-test')
    const read = vi.spyOn(backend, 'read')

    const create = await writer.write({
      kind: 'create',
      path,
      content: 'duplicate note content',
    })
    const output = () => ({
      error: create.isErr() ? create.error.message : undefined,
      reads: read.mock.calls.length,
      writes: backend.writes,
      snapshots: fetcher.mock.calls.length,
    })

    expect(output()).toEqual({
      error: 'note already exists',
      reads: 0,
      writes: 0,
      snapshots: 0,
    })
  })

  it('refuses to create a case-insensitive match for an indexed path', async () => {
    const backend = new MemoryBackend()
    const fetcher = vi.fn<typeof fetch>(async () => snapshotResponse())
    const { writer, index } = createWriter(backend, defaultExclude, fetcher)
    index.upsert('Notes/A.md', 'enumerated note content')
    const read = vi.spyOn(backend, 'read')

    const create = await writer.write({
      kind: 'create',
      path: 'notes/a.md',
      content: 'duplicate note content',
    })
    const output = () => ({
      errorCode:
        create.isErr() && create.error instanceof NoteWriterError
          ? create.error.code
          : undefined,
      reads: read.mock.calls.length,
      writes: backend.writes,
      snapshots: fetcher.mock.calls.length,
    })

    expect(output()).toEqual({
      errorCode: 'note_exists',
      reads: 0,
      writes: 0,
      snapshots: 0,
    })
  })

  it('keeps indexed path matching case-sensitive when configured', async () => {
    const backend = new MemoryBackend()
    const { writer, index } = createWriter(
      backend,
      defaultExclude,
      undefined,
      true,
    )
    index.upsert('Notes/A.md', 'enumerated note content')

    const create = await writer.write({
      kind: 'create',
      path: 'notes/a.md',
      content: 'a separate note',
    })

    const output = () => ({
      created: create.isOk(),
      saved: backend.files.get('notes/a.md')?.content.toString('utf8'),
      writes: backend.writes,
    })

    expect(output()).toEqual({
      created: true,
      saved: 'a separate note',
      writes: 1,
    })
  })

  it('serializes simultaneous writes that use the same revision', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('original'),
      rev: '1-test',
    })
    const { writer } = createWriter(backend)
    const results = await Promise.all([
      writer.write({
        kind: 'update_content',
        path: 'Notes/Entry.md',
        rev: '1-test',
        content: 'first update',
      }),
      writer.write({
        kind: 'update_content',
        path: 'Notes/Entry.md',
        rev: '1-test',
        content: 'second update',
      }),
    ])

    const output = () => ({
      results: results.map((result) =>
        result.match(
          (value) => ({ kind: 'ok' as const, value }),
          (error) => ({ kind: 'error' as const, message: error.message }),
        ),
      ),
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
      writes: backend.writes,
    })

    expect(output()).toEqual({
      results: [
        {
          kind: 'ok',
          value: {
            path: 'Notes/Entry.md',
            rev: '2-test',
            replacements: [],
            afterSnapshot: 'succeeded',
          },
        },
        { kind: 'error', message: 'revision conflict' },
      ],
      saved: 'first update',
      writes: 1,
    })
  })

  it('recreates a logically deleted note using its current revision', async () => {
    let content: Buffer | undefined
    let revision: string | undefined = 'deleted-revision'
    let expectedRevision: string | undefined
    let writes = 0
    const backend: VaultWriteBackend = {
      read: async () => ok({ content, rev: revision }),
      put: async (_path, nextContent, expected) => {
        expectedRevision = expected
        if (revision !== expected) return err(new Error('revision conflict'))
        content = nextContent
        revision = 'restored-revision'
        writes += 1
        return ok(true)
      },
    }
    const { writer } = createWriter(backend)
    const result = await writer.write({
      kind: 'create',
      path: 'Notes/Entry.md',
      content: 'restored',
    })

    const output = () => ({
      result: result._unsafeUnwrap(),
      expectedRevision,
      saved: content?.toString('utf8'),
      writes,
    })

    expect(output()).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: 'restored-revision',
        replacements: [],
        afterSnapshot: 'succeeded',
      },
      expectedRevision: 'deleted-revision',
      saved: 'restored',
      writes: 1,
    })
  })

  it('refuses writes to excluded paths before snapshots', async () => {
    const backend = new MemoryBackend()
    const fetcher = vi.fn<typeof fetch>(async () => snapshotResponse())
    const { writer } = createWriter(
      backend,
      {
        paths: ['Private/**'],
        secretPatterns: [],
      },
      fetcher,
    )
    const excluded = await writer.write({
      kind: 'create',
      path: 'Private/New.md',
      content: 'note',
    })
    const output = () => ({
      excluded: excluded.isErr() ? excluded.error.message : undefined,
      writes: backend.writes,
      snapshotCalls: fetcher.mock.calls.length,
    })

    expect(output()).toEqual({
      excluded: 'path is excluded',
      writes: 0,
      snapshotCalls: 0,
    })
  })

  it('refuses to update an existing note that matches a secret pattern', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Public/Entry.md', {
      content: Buffer.from('api-key: hidden'),
      rev: '1-test',
    })
    const fetcher = vi.fn<typeof fetch>(async () => snapshotResponse())
    const { writer } = createWriter(
      backend,
      { paths: [], secretPatterns: ['api-key: [A-Za-z]+'] },
      fetcher,
    )
    const result = await writer.write({
      kind: 'update_content',
      path: 'Public/Entry.md',
      rev: '1-test',
      content: 'replacement',
    })

    const output = () => ({
      error: result.isErr() ? result.error.message : undefined,
      saved: backend.files.get('Public/Entry.md')?.content.toString('utf8'),
      writes: backend.writes,
      snapshotCalls: fetcher.mock.calls.length,
    })

    expect(output()).toEqual({
      error: 'note matches a secret pattern',
      saved: 'api-key: hidden',
      writes: 0,
      snapshotCalls: 0,
    })
  })

  it('refuses a resulting note that matches a secret pattern', async () => {
    const backend = new MemoryBackend()
    const fetcher = vi.fn<typeof fetch>(async () => snapshotResponse())
    const { writer } = createWriter(
      backend,
      { paths: [], secretPatterns: ['api-key: [A-Za-z]+'] },
      fetcher,
    )
    const result = await writer.write({
      kind: 'create',
      path: 'Public/Entry.md',
      content: 'api-key: hidden',
    })

    const output = () => ({
      error: result.isErr() ? result.error.message : undefined,
      exists: backend.files.has('Public/Entry.md'),
      writes: backend.writes,
      snapshotCalls: fetcher.mock.calls.length,
    })

    expect(output()).toEqual({
      error: 'note matches a secret pattern',
      exists: false,
      writes: 0,
      snapshotCalls: 0,
    })
  })

  it('refuses NUL characters before snapshotting or writing', async () => {
    const backend = new MemoryBackend()
    const fetcher = vi.fn<typeof fetch>(async () => snapshotResponse())
    const { writer } = createWriter(backend, defaultExclude, fetcher)
    const result = await writer.write({
      kind: 'create',
      path: 'Notes/Entry.md',
      content: 'before\0after',
    })

    const output = () => ({
      error: result.isErr() ? result.error.message : undefined,
      exists: backend.files.has('Notes/Entry.md'),
      writes: backend.writes,
      snapshotCalls: fetcher.mock.calls.length,
    })

    expect(output()).toEqual({
      error: 'note contains a NUL character',
      exists: false,
      writes: 0,
      snapshotCalls: 0,
    })
  })

  it('aborts before writing when an edit does not match exactly once', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('blue blue'),
      rev: '1-test',
    })
    const fetcher = vi.fn<typeof fetch>(async () => snapshotResponse())
    const { writer } = createWriter(backend, defaultExclude, fetcher)
    const result = await writer.write({
      kind: 'update_edits',
      path: 'Notes/Entry.md',
      rev: '1-test',
      edits: [{ old_text: 'blue', new_text: 'green' }],
    })

    const output = () => ({
      error: result.isErr() ? result.error.message : undefined,
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
      writes: backend.writes,
      snapshotCalls: fetcher.mock.calls.length,
    })

    expect(output()).toEqual({
      error: 'edit must match exactly once',
      saved: 'blue blue',
      writes: 0,
      snapshotCalls: 0,
    })
  })

  it('rejects invalid RE2 patterns without writing', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('blue'),
      rev: '1-test',
    })
    const fetcher = vi.fn<typeof fetch>(async () => snapshotResponse())
    const { writer } = createWriter(backend, defaultExclude, fetcher)
    const invalidRegex = await writer.write({
      kind: 'update_edits',
      path: 'Notes/Entry.md',
      rev: '1-test',
      edits: [{ old_text: '(blue', new_text: 'green', regex: true }],
    })

    const output = () => ({
      invalidRegex: invalidRegex.isErr()
        ? invalidRegex.error.message
        : undefined,
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
      writes: backend.writes,
      snapshotCalls: fetcher.mock.calls.length,
    })

    expect(output()).toEqual({
      invalidRegex: 'invalid regular expression',
      saved: 'blue',
      writes: 0,
      snapshotCalls: 0,
    })
  })

  it('requires replace_all edits to match at least once', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('blue'),
      rev: '1-test',
    })
    const fetcher = vi.fn<typeof fetch>(async () => snapshotResponse())
    const { writer } = createWriter(backend, defaultExclude, fetcher)
    const result = await writer.write({
      kind: 'update_edits',
      path: 'Notes/Entry.md',
      rev: '1-test',
      edits: [{ old_text: 'green', new_text: 'red', replace_all: true }],
    })

    const output = () => ({
      error: result.isErr() ? result.error.message : undefined,
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
      writes: backend.writes,
      snapshotCalls: fetcher.mock.calls.length,
    })

    expect(output()).toEqual({
      error: 'edit did not match any text',
      saved: 'blue',
      writes: 0,
      snapshotCalls: 0,
    })
  })

  it('rejects an empty edit list without writing', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('a b'),
      rev: '1-test',
    })
    const fetcher = vi.fn<typeof fetch>(async () => snapshotResponse())
    const { writer } = createWriter(backend, defaultExclude, fetcher)
    const result = await writer.write({
      kind: 'update_edits',
      path: 'Notes/Entry.md',
      rev: '1-test',
      edits: [],
    })

    const output = () => ({
      error: result.isErr() ? result.error.message : undefined,
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
      writes: backend.writes,
      snapshotCalls: fetcher.mock.calls.length,
    })

    expect(output()).toEqual({
      error: 'edits must not be empty',
      saved: 'a b',
      writes: 0,
      snapshotCalls: 0,
    })
  })

  it('rejects empty search text without writing', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('a b'),
      rev: '1-test',
    })
    const fetcher = vi.fn<typeof fetch>(async () => snapshotResponse())
    const { writer } = createWriter(backend, defaultExclude, fetcher)
    const result = await writer.write({
      kind: 'update_edits',
      path: 'Notes/Entry.md',
      rev: '1-test',
      edits: [{ old_text: '', new_text: 'x', replace_all: true }],
    })

    const output = () => ({
      error: result.isErr() ? result.error.message : undefined,
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
      writes: backend.writes,
      snapshotCalls: fetcher.mock.calls.length,
    })

    expect(output()).toEqual({
      error: 'old_text must not be empty',
      saved: 'a b',
      writes: 0,
      snapshotCalls: 0,
    })
  })

  it('rejects invalid RE2 replacement references without writing', async () => {
    const replacementStrings = ['$0', '$2', '$<n>']
    const outcomes = await Promise.all(
      replacementStrings.map(async (newText) => {
        const backend = new MemoryBackend()
        backend.files.set('Notes/Entry.md', {
          content: Buffer.from('blue'),
          rev: '1-test',
        })
        const fetcher = vi.fn<typeof fetch>(async () => snapshotResponse())
        const { writer } = createWriter(backend, defaultExclude, fetcher)
        const result = await writer.write({
          kind: 'update_edits',
          path: 'Notes/Entry.md',
          rev: '1-test',
          edits: [{ old_text: '(blue)', new_text: newText, regex: true }],
        })
        return {
          replacement: newText,
          error: result.isErr() ? result.error.message : undefined,
          saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
          writes: backend.writes,
          snapshotCalls: fetcher.mock.calls.length,
        }
      }),
    )

    expect(outcomes).toEqual([
      {
        replacement: '$0',
        error: 'invalid replacement string',
        saved: 'blue',
        writes: 0,
        snapshotCalls: 0,
      },
      {
        replacement: '$2',
        error: 'invalid replacement string',
        saved: 'blue',
        writes: 0,
        snapshotCalls: 0,
      },
      {
        replacement: '$<n>',
        error: 'invalid replacement string',
        saved: 'blue',
        writes: 0,
        snapshotCalls: 0,
      },
    ])
  })

  it('refuses to overwrite a note created while a create was in progress', async () => {
    class ConcurrentCreateBackend extends MemoryBackend {
      override async read(path: string) {
        const state = await super.read(path)
        this.files.set(path, {
          content: Buffer.from('created elsewhere'),
          rev: '1-other',
        })
        return state
      }

      // NoteWriter recognizes a conflict by the error name and operation.
      override async put(
        path: string,
        content: Buffer,
        expectedRevision: string | undefined,
      ) {
        const result = await super.put(path, content, expectedRevision)
        return result.mapErr((error) =>
          Object.assign(error, {
            name: 'LivesyncRevisionConflictError',
            operation: 'write',
          }),
        )
      }
    }
    const backend = new ConcurrentCreateBackend()
    const fetcher = vi.fn<typeof fetch>(async () => snapshotResponse())
    const { writer } = createWriter(backend, defaultExclude, fetcher)
    const result = await writer.write({
      kind: 'create',
      path: 'Notes/Entry.md',
      content: 'new note',
    })

    const output = () => ({
      errorCode:
        result.isErr() && result.error instanceof NoteWriterError
          ? result.error.code
          : undefined,
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
      snapshots: fetcher.mock.calls.length,
    })

    expect(output()).toEqual({
      errorCode: 'revision_conflict',
      saved: 'created elsewhere',
      snapshots: 0,
    })
  })

  it('does not write until the before snapshot succeeds', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('original'),
      rev: '1-test',
    })
    let respond: (response: Response) => void = () => undefined
    let requested: () => void = () => undefined
    const beforeRequested = new Promise<void>((resolve) => {
      requested = resolve
    })
    let calls = 0
    const { writer } = createWriter(backend, defaultExclude, () => {
      calls += 1
      if (calls > 1) return Promise.resolve(snapshotResponse())
      requested()
      return new Promise<Response>((resolve) => {
        respond = resolve
      })
    })
    const writing = writer.write({
      kind: 'update_content',
      path: 'Notes/Entry.md',
      rev: '1-test',
      content: 'replacement',
    })
    await beforeRequested
    const writesWhileWaiting = backend.writes
    respond(snapshotResponse())
    await writing

    const output = () => ({ writesWhileWaiting, writes: backend.writes })

    expect(output()).toEqual({ writesWhileWaiting: 0, writes: 1 })
  })

  it('aborts before writing when the before snapshot fails', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('original'),
      rev: '1-test',
    })
    const { writer } = createWriter(
      backend,
      defaultExclude,
      async () =>
        new Response(JSON.stringify({ error: 'snapshot_failed' }), {
          status: 500,
        }),
    )
    const result = await writer.write({
      kind: 'update_content',
      path: 'Notes/Entry.md',
      rev: '1-test',
      content: 'replacement',
    })

    const output = () => ({
      error: result.isErr() ? result.error.message : undefined,
      writes: backend.writes,
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
    })

    expect(output()).toEqual({
      error: 'before snapshot failed',
      writes: 0,
      saved: 'original',
    })
  })

  it('aborts when the before snapshot request times out', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('original'),
      rev: '1-test',
    })
    const fetcher: typeof fetch = (_input, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('timed out', 'TimeoutError'))
        })
      })
    const result = await new NoteWriter({
      backend,
      exclude: defaultExclude,
      handleFilenameCaseSensitive: false,
      snapshotUrl: 'http://backup.example.invalid/snapshots',
      index: new VaultIndex(defaultExclude),
      logger: { error: () => undefined, info: () => undefined },
      fetcher,
      snapshotTimeoutMs: 1,
    }).write({
      kind: 'update_content',
      path: 'Notes/Entry.md',
      rev: '1-test',
      content: 'replacement',
    })

    const output = () => ({
      error: result.isErr() ? result.error.message : undefined,
      writes: backend.writes,
    })

    expect(output()).toEqual({
      error: 'before snapshot failed',
      writes: 0,
    })
  })

  it('reports the write when the after snapshot fails', async () => {
    const backend = new MemoryBackend()
    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'snapshot_failed' }), {
        status: 500,
      })
    const { writer, events } = createWriter(backend, defaultExclude, fetcher)
    const result = await writer.write({
      kind: 'create',
      path: 'Notes/Entry.md',
      content: 'new note',
    })

    const output = () => ({
      result: result._unsafeUnwrap(),
      writes: backend.writes,
      events,
    })

    expect(output()).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '1-test',
        replacements: [],
        afterSnapshot: 'failed',
      },
      writes: 1,
      events: [
        { event: 'mcp_after_snapshot_failed', fields: { kind: 'snapshot' } },
      ],
    })
  })

  it('reports a successful write and logs a failed post-write revision read', async () => {
    let reads = 0
    class FailingPostWriteBackend extends MemoryBackend {
      override async read(path: string) {
        reads += 1
        return reads === 2 ? err(new Error('read failed')) : super.read(path)
      }
    }
    const backend = new FailingPostWriteBackend()
    const { writer, events } = createWriter(backend)
    const result = await writer.write({
      kind: 'create',
      path: 'Notes/Entry.md',
      content: 'new note',
    })

    const output = () => ({
      result: result._unsafeUnwrap(),
      events,
    })

    expect(output()).toEqual({
      result: {
        path: 'Notes/Entry.md',
        replacements: [],
        afterSnapshot: 'succeeded',
      },
      events: [
        { event: 'mcp_write_revision_read_failed', fields: { kind: 'error' } },
      ],
    })
  })
})
