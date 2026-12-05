import type { ExcludeConfig } from 'livesync/config'
import { err, ok } from 'neverthrow'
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

  async read(path: string) {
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
  backend = new MemoryBackend(),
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
    const { writer, backend } = createWriter()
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
    })

    expect(output()).toEqual({
      create: { path: 'Notes/Entry.md', rev: '1-test', replacements: [] },
      append: { path: 'Notes/Entry.md', rev: '2-test', replacements: [] },
      saved: 'first line\nsecond line',
      writes: 2,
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

  it('refuses excluded paths and secret-bearing notes before snapshots', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Private/Entry.md', {
      content: Buffer.from('private note'),
      rev: '1-test',
    })
    backend.files.set('Public/Entry.md', {
      content: Buffer.from('api-key: hidden'),
      rev: '1-test',
    })
    const fetcher = vi.fn<typeof fetch>(async () => snapshotResponse())
    const { writer } = createWriter(
      backend,
      {
        paths: ['Private/**'],
        secretPatterns: ['api-key: [A-Za-z]+'],
      },
      fetcher,
    )
    const excluded = await writer.write({
      kind: 'create',
      path: 'Private/New.md',
      content: 'note',
    })
    const secret = await writer.write({
      kind: 'update_content',
      path: 'Public/Entry.md',
      rev: '1-test',
      content: 'replacement',
    })

    const output = () => ({
      excluded: excluded.isErr() ? excluded.error.message : undefined,
      secret: secret.isErr() ? secret.error.message : undefined,
      saved: backend.files.get('Public/Entry.md')?.content.toString('utf8'),
      writes: backend.writes,
      snapshotCalls: fetcher.mock.calls.length,
    })

    expect(output()).toEqual({
      excluded: 'path is excluded',
      secret: 'note matches a secret pattern',
      saved: 'api-key: hidden',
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

  it('rejects invalid RE2 patterns and replace_all edits with no matches', async () => {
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
    const noMatches = await writer.write({
      kind: 'update_edits',
      path: 'Notes/Entry.md',
      rev: '1-test',
      edits: [{ old_text: 'green', new_text: 'red', replace_all: true }],
    })

    const output = () => ({
      invalidRegex: invalidRegex.isErr()
        ? invalidRegex.error.message
        : undefined,
      noMatches: noMatches.isErr() ? noMatches.error.message : undefined,
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
      writes: backend.writes,
      snapshotCalls: fetcher.mock.calls.length,
    })

    expect(output()).toEqual({
      invalidRegex: 'invalid regular expression',
      noMatches: 'edit did not match any text',
      saved: 'blue',
      writes: 0,
      snapshotCalls: 0,
    })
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
      error: 'snapshot request failed (500)',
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
      error: result.isErr() ? result.error.name : undefined,
      writes: backend.writes,
    })

    expect(output()).toEqual({ error: 'TimeoutError', writes: 0 })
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
      result: { path: 'Notes/Entry.md', rev: '1-test', replacements: [] },
      writes: 1,
      events: [
        { event: 'mcp_after_snapshot_failed', fields: { kind: 'snapshot' } },
      ],
    })
  })
})
