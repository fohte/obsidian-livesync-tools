import type { ExcludeConfig } from 'livesync/config'
import { err, ok, type Result as NeverthrowResult } from 'neverthrow'
import { describe, expect, it, vi } from 'vitest'

import { VaultIndex } from '#vault-index'
import {
  NoteWriter,
  type VaultRead,
  type VaultWriteBackend,
} from '#write-service'

class MemoryBackend implements VaultWriteBackend {
  readonly files = new Map<string, { content: Buffer; rev: string }>()
  writes = 0

  async read(path: string): Promise<NeverthrowResult<VaultRead, Error>> {
    const file = this.files.get(path)
    return ok<VaultRead>({
      content: file?.content,
      rev: file?.rev,
    })
  }

  async put(
    path: string,
    content: Buffer,
    expectedRevision: string | undefined,
  ) {
    const existing = this.files.get(path)
    if (existing?.rev !== expectedRevision) {
      return err(new Error('revision conflict'))
    }
    this.writes += 1
    this.files.set(path, {
      content,
      rev: existing === undefined ? '1-test' : '2-test',
    })
    return ok(true)
  }
}

const defaultExclude: ExcludeConfig = { paths: [], secretPatterns: [] }
const snapshotResponse = (): Response =>
  new Response(JSON.stringify({ ok: true }), { status: 200 })

const createWriter = (
  backend: VaultWriteBackend = new MemoryBackend(),
  exclude = defaultExclude,
  fetcher: typeof fetch = async () => snapshotResponse(),
) => {
  const events: { readonly event: string; readonly fields: unknown }[] = []
  const index = new VaultIndex(exclude)
  const writer = new NoteWriter({
    backend,
    exclude,
    snapshotUrl: 'http://backup.example.invalid/snapshots',
    index,
    logger: {
      error: (event, fields) => events.push({ event, fields }),
    },
    fetcher,
  })
  return { writer, backend, index, events }
}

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
          body: { stage: 'before', path: 'Notes/Entry.md' },
        },
        {
          url: 'http://backup.example.invalid/snapshots',
          method: 'POST',
          body: { stage: 'after', path: 'Notes/Entry.md' },
        },
        {
          url: 'http://backup.example.invalid/snapshots',
          method: 'POST',
          body: { stage: 'before', path: 'Notes/Entry.md' },
        },
        {
          url: 'http://backup.example.invalid/snapshots',
          method: 'POST',
          body: { stage: 'after', path: 'Notes/Entry.md' },
        },
      ],
    })
  })

  it('applies ordered exact and RE2 edits and reports replacement counts', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('red blue blue'),
      rev: '1-test',
    })
    const { writer } = createWriter(backend)
    const result = await writer.write({
      kind: 'update_edits',
      path: 'Notes/Entry.md',
      rev: '1-test',
      edits: [
        { old_text: 'red', new_text: 'green' },
        {
          old_text: '(blue)',
          new_text: '[$1]',
          regex: true,
          replace_all: true,
        },
      ],
    })

    const output = () => ({
      result: result._unsafeUnwrap(),
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
    })

    expect(output()).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [1, 2],
        afterSnapshot: 'succeeded',
      },
      saved: 'green [blue] [blue]',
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

  it('rejects regular expressions that can match empty text', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('blue'),
      rev: '1-test',
    })
    const fetcher = vi.fn<typeof fetch>(async () => snapshotResponse())
    const { writer } = createWriter(backend, defaultExclude, fetcher)
    const patterns = ['$', 'x*', 'a*']
    const results = await Promise.all(
      patterns.map((oldText) =>
        writer.write({
          kind: 'update_edits',
          path: 'Notes/Entry.md',
          rev: '1-test',
          edits: [{ old_text: oldText, new_text: 'inserted', regex: true }],
        }),
      ),
    )

    const output = () => ({
      errors: results.map((result) =>
        result.isErr() ? result.error.message : undefined,
      ),
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
      writes: backend.writes,
      snapshotCalls: fetcher.mock.calls.length,
    })

    expect(output()).toEqual({
      errors: [
        'regular expression matched empty text',
        'regular expression matched empty text',
        'regular expression matched empty text',
      ],
      saved: 'blue',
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

  it('aborts before writing when the before snapshot fails', async () => {
    const backend = new MemoryBackend()
    const { writer } = createWriter(
      backend,
      defaultExclude,
      async () =>
        new Response(JSON.stringify({ error: 'snapshot_failed' }), {
          status: 500,
        }),
    )
    const result = await writer.write({
      kind: 'create',
      path: 'Notes/Entry.md',
      content: 'new note',
    })

    const output = () => ({
      error: result.isErr() ? result.error.message : undefined,
      writes: backend.writes,
      exists: backend.files.has('Notes/Entry.md'),
    })

    expect(output()).toEqual({
      error: 'before snapshot failed',
      writes: 0,
      exists: false,
    })
  })

  it('aborts when the before snapshot request times out', async () => {
    const backend = new MemoryBackend()
    const fetcher: typeof fetch = (_input, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('timed out', 'TimeoutError'))
        })
      })
    const result = await new NoteWriter({
      backend,
      exclude: defaultExclude,
      snapshotUrl: 'http://backup.example.invalid/snapshots',
      index: new VaultIndex(defaultExclude),
      logger: { error: () => undefined },
      fetcher,
      snapshotTimeoutMs: 1,
    }).write({
      kind: 'create',
      path: 'Notes/Entry.md',
      content: 'new note',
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
    let callCount = 0
    const fetcher: typeof fetch = async () => {
      callCount += 1
      return callCount === 1
        ? snapshotResponse()
        : new Response(JSON.stringify({ error: 'snapshot_failed' }), {
            status: 500,
          })
    }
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
