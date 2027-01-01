import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { err, ok } from 'neverthrow'
import { describe, expect, it, vi } from 'vitest'

import { createMcpServer } from '#tools'
import { VaultIndex } from '#vault-index'
import { NoteWriter } from '#write-service'
import {
  createWriter,
  SlowPutBackend,
  type VaultWriteBackend,
} from '#write-service.test-utils'

describe('MCP tools', () => {
  it('exposes the read-only tools and their specified response shapes', async () => {
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    index.upsert('Inbox/Idea.md', 'A note about a small garden.', '1-test')
    index.upsert(
      'Inbox/Unversioned.md',
      'An enumerated note without a revision.',
    )
    const server = createMcpServer(index)
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)

    const tools = await client.listTools()
    const search = await client.callTool({
      name: 'search',
      arguments: { query: 'garden' },
    })
    const fetch = await client.callTool({
      name: 'fetch',
      arguments: { id: 'Inbox/Idea.md' },
    })
    const fallbackFetch = await client.callTool({
      name: 'fetch',
      arguments: { id: 'Inbox/Unversioned.md' },
    })
    const notes = await client.callTool({
      name: 'list_notes',
      arguments: { offset: 0, limit: 100 },
    })
    const tags = await client.callTool({ name: 'list_tags', arguments: {} })

    const output = (): unknown => ({
      tools: tools.tools.map((tool) => ({
        name: tool.name,
        readOnlyHint: tool.annotations?.readOnlyHint,
      })),
      search,
      fetch,
      fallbackFetch,
      notes,
      tags,
    })

    expect(output()).toEqual({
      tools: [
        { name: 'search', readOnlyHint: true },
        { name: 'fetch', readOnlyHint: true },
        { name: 'list_notes', readOnlyHint: true },
        { name: 'list_tags', readOnlyHint: true },
      ],
      search: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              results: [
                {
                  id: 'Inbox/Idea.md',
                  title: 'Idea',
                  url: 'obsidian://open?file=Inbox%2FIdea.md',
                  snippet: 'A note about a small garden.',
                },
              ],
            }),
          },
        ],
        structuredContent: {
          results: [
            {
              id: 'Inbox/Idea.md',
              title: 'Idea',
              url: 'obsidian://open?file=Inbox%2FIdea.md',
              snippet: 'A note about a small garden.',
            },
          ],
        },
      },
      fetch: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              id: 'Inbox/Idea.md',
              title: 'Idea',
              text: 'A note about a small garden.',
              rev: '1-test',
              url: 'obsidian://open?file=Inbox%2FIdea.md',
              metadata: { path: 'Inbox/Idea.md', tags: [] },
            }),
          },
        ],
        structuredContent: {
          id: 'Inbox/Idea.md',
          title: 'Idea',
          text: 'A note about a small garden.',
          rev: '1-test',
          url: 'obsidian://open?file=Inbox%2FIdea.md',
          metadata: { path: 'Inbox/Idea.md', tags: [] },
        },
      },
      fallbackFetch: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              id: 'Inbox/Unversioned.md',
              title: 'Unversioned',
              text: 'An enumerated note without a revision.',
              url: 'obsidian://open?file=Inbox%2FUnversioned.md',
              metadata: { path: 'Inbox/Unversioned.md', tags: [] },
            }),
          },
        ],
        structuredContent: {
          id: 'Inbox/Unversioned.md',
          title: 'Unversioned',
          text: 'An enumerated note without a revision.',
          url: 'obsidian://open?file=Inbox%2FUnversioned.md',
          metadata: { path: 'Inbox/Unversioned.md', tags: [] },
        },
      },
      notes: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              notes: [
                {
                  id: 'Inbox/Idea.md',
                  title: 'Idea',
                  url: 'obsidian://open?file=Inbox%2FIdea.md',
                  tags: [],
                },
                {
                  id: 'Inbox/Unversioned.md',
                  title: 'Unversioned',
                  url: 'obsidian://open?file=Inbox%2FUnversioned.md',
                  tags: [],
                },
              ],
            }),
          },
        ],
        structuredContent: {
          notes: [
            {
              id: 'Inbox/Idea.md',
              title: 'Idea',
              url: 'obsidian://open?file=Inbox%2FIdea.md',
              tags: [],
            },
            {
              id: 'Inbox/Unversioned.md',
              title: 'Unversioned',
              url: 'obsidian://open?file=Inbox%2FUnversioned.md',
              tags: [],
            },
          ],
        },
      },
      tags: {
        content: [{ type: 'text', text: JSON.stringify({ tags: [] }) }],
        structuredContent: { tags: [] },
      },
    })

    await client.close()
    await server.close()
  })

  it('registers write tools without read-only annotations when a writer is configured', async () => {
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const writer = new NoteWriter({
      backend: {
        read: async () => ok({ content: undefined, rev: undefined }),
        put: async () => ok(true),
      },
      exclude: { paths: [], secretPatterns: [] },
      handleFilenameCaseSensitive: false,
      snapshotUrl: 'http://backup.example.invalid/snapshots',
      index,
      logger: { error: () => undefined, info: () => undefined },
    })
    const server = createMcpServer(index, writer)
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const tools = await client.listTools()

    expect(
      tools.tools.map((tool) => ({
        name: tool.name,
        readOnlyHint: tool.annotations?.readOnlyHint,
      })),
    ).toEqual([
      { name: 'search', readOnlyHint: true },
      { name: 'fetch', readOnlyHint: true },
      { name: 'list_notes', readOnlyHint: true },
      { name: 'list_tags', readOnlyHint: true },
      { name: 'create_note', readOnlyHint: undefined },
      { name: 'append_note', readOnlyHint: undefined },
      { name: 'update_note', readOnlyHint: undefined },
    ])

    await client.close()
    await server.close()
  })

  it('declares the fields of write tool output schemas', async () => {
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const writer = new NoteWriter({
      backend: {
        read: async () => ok({ content: undefined, rev: undefined }),
        put: async () => ok(true),
      },
      exclude: { paths: [], secretPatterns: [] },
      handleFilenameCaseSensitive: false,
      snapshotUrl: 'http://backup.example.invalid/snapshots',
      index,
      logger: { error: () => undefined, info: () => undefined },
    })
    const server = createMcpServer(index, writer)
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const tools = await client.listTools()
    const output = () =>
      tools.tools
        .filter((tool) => tool.annotations?.readOnlyHint === undefined)
        .map((tool) => ({
          name: tool.name,
          properties: Object.keys(tool.outputSchema?.properties ?? {}),
          required: tool.outputSchema?.required,
        }))
    const schema = {
      properties: ['path', 'rev', 'replacements'],
      required: ['path', 'replacements'],
    }

    expect(output()).toEqual([
      { name: 'create_note', ...schema },
      { name: 'append_note', ...schema },
      { name: 'update_note', ...schema },
    ])

    await client.close()
    await server.close()
  })

  it('requires exactly one update payload before calling the writer', async () => {
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const writer = new NoteWriter({
      backend: {
        read: async () => ok({ content: undefined, rev: undefined }),
        put: async () => ok(true),
      },
      exclude: { paths: [], secretPatterns: [] },
      handleFilenameCaseSensitive: false,
      snapshotUrl: 'http://backup.example.invalid/snapshots',
      index,
      logger: { error: () => undefined, info: () => undefined },
    })
    const write = vi.spyOn(writer, 'write')
    const server = createMcpServer(index, writer)
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)

    const missing = await client.callTool({
      name: 'update_note',
      arguments: { path: 'Notes/Entry.md', rev: '1-test' },
    })
    const both = await client.callTool({
      name: 'update_note',
      arguments: {
        path: 'Notes/Entry.md',
        rev: '1-test',
        content: 'replacement',
        edits: [{ old_text: 'blue', new_text: 'green' }],
      },
    })
    const output = () => ({
      missing,
      both,
      writerCalls: write.mock.calls.length,
    })

    expect(output()).toEqual({
      missing: {
        content: [
          { type: 'text', text: 'provide exactly one of content or edits' },
        ],
        isError: true,
      },
      both: {
        content: [
          { type: 'text', text: 'provide exactly one of content or edits' },
        ],
        isError: true,
      },
      writerCalls: 0,
    })

    await client.close()
    await server.close()
  })

  it('says whether a timed-out write may have saved the note', async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers()
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const backend = new SlowPutBackend()
    const { writer, index } = createWriter(backend)
    const server = createMcpServer(index, writer)
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)

    // The second note is still queued behind the first one's `put`.
    const calls = ['Notes/Saving.md', 'Notes/Queued.md'].map((path) =>
      client.callTool({
        name: 'create_note',
        arguments: { path, content: 'new note' },
      }),
    )
    await vi.advanceTimersByTimeAsync(50_000)
    const results = await Promise.all(calls)
    backend.release()

    expect(results).toEqual([
      {
        content: [
          {
            type: 'text',
            text: 'Note write timed out and it is unknown whether the note was saved. Fetch the note and check for your change before retrying.',
          },
        ],
        isError: true,
      },
      {
        content: [
          {
            type: 'text',
            text: 'Note write timed out; no changes were made.',
          },
        ],
        isError: true,
      },
    ])

    await client.close()
    await server.close()
  })

  it('returns fixed messages for backend and snapshot errors', async () => {
    let reads = 0
    const put = vi.fn(async () => ok(true))
    const events: { readonly event: string; readonly fields: unknown }[] = []
    const backend: VaultWriteBackend = {
      read: async () => {
        reads += 1
        return reads === 1
          ? err(new Error('connect failed to couchdb.private.example:5984'))
          : ok({ content: Buffer.from('original'), rev: '1-test' })
      },
      put,
    }
    const writer = new NoteWriter({
      backend,
      exclude: { paths: [], secretPatterns: [] },
      handleFilenameCaseSensitive: false,
      snapshotUrl: 'http://backup.example.invalid/snapshots',
      index: new VaultIndex({ paths: [], secretPatterns: [] }),
      logger: {
        error: (event, fields) => events.push({ event, fields }),
        info: () => undefined,
      },
      fetcher: async () =>
        new Response('SyntaxError: private endpoint response', { status: 200 }),
    })
    const server = createMcpServer(
      new VaultIndex({ paths: [], secretPatterns: [] }),
      writer,
    )
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)

    const backendFailure = await client.callTool({
      name: 'create_note',
      arguments: { path: 'Notes/Entry.md', content: 'new note' },
    })
    const snapshotFailure = await client.callTool({
      name: 'update_note',
      arguments: { path: 'Notes/Entry.md', rev: '1-test', content: 'new note' },
    })
    const output = () => ({
      backendFailure,
      snapshotFailure,
      putCalls: put.mock.calls.length,
      events,
    })

    expect(output()).toEqual({
      backendFailure: {
        content: [
          { type: 'text', text: 'Note write failed due to an internal error.' },
        ],
        isError: true,
      },
      snapshotFailure: {
        content: [
          {
            type: 'text',
            text: 'Before-write snapshot failed; no changes were made.',
          },
        ],
        isError: true,
      },
      putCalls: 0,
      events: [
        {
          event: 'mcp_write_backend_failed',
          fields: { operation: 'read', kind: 'error' },
        },
        {
          event: 'mcp_before_snapshot_failed',
          fields: { kind: 'snapshot' },
        },
      ],
    })

    await client.close()
    await server.close()
  })

  it('returns the revision-unavailable message for an unversioned note', async () => {
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const path = 'Notes/Indexed.md'
    index.upsert(path, 'enumerated note content')
    const writer = new NoteWriter({
      backend: {
        read: async () => ok({ content: undefined, rev: undefined }),
        put: async () => ok(true),
      },
      exclude: { paths: [], secretPatterns: [] },
      handleFilenameCaseSensitive: false,
      snapshotUrl: 'http://backup.example.invalid/snapshots',
      index,
      logger: { error: () => undefined, info: () => undefined },
    })
    const server = createMcpServer(index, writer)
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)

    const result = await client.callTool({
      name: 'append_note',
      arguments: { path, rev: '1-test', text: 'append attempt' },
    })
    const output = () => result

    expect(output()).toEqual({
      content: [
        {
          type: 'text',
          text: 'Note revision is unavailable. Retry after LiveSync refreshes the note.',
        },
      ],
      isError: true,
    })

    await client.close()
    await server.close()
  })

  it('returns a revision-conflict message for a LiveSync write race', async () => {
    const path = 'Notes/Entry.md'
    const events: { readonly event: string; readonly level: string }[] = []
    const snapshotBodies: string[] = []
    let noteContent = 'original'
    let noteRevision = '1-test'
    const read = vi.fn(async () =>
      ok({ content: Buffer.from(noteContent), rev: noteRevision }),
    )
    const put = vi.fn(
      async (
        _path: string,
        content: Buffer,
        expectedRevision: string | undefined,
      ) => {
        if (expectedRevision !== noteRevision) {
          return err(
            Object.assign(new Error('private database diagnostic'), {
              name: 'LivesyncRevisionConflictError',
              operation: 'write',
            }),
          )
        }
        noteContent = content.toString('utf8')
        noteRevision = '3-test'
        return ok(true)
      },
    )
    const backend: VaultWriteBackend = {
      read,
      put,
    }
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    index.upsert(path, 'original', '1-test')
    const writer = new NoteWriter({
      backend,
      exclude: { paths: [], secretPatterns: [] },
      handleFilenameCaseSensitive: false,
      snapshotUrl: 'http://backup.example.invalid/snapshots',
      index,
      logger: {
        error: (event) => events.push({ event, level: 'error' }),
        info: (event) => events.push({ event, level: 'info' }),
      },
      fetcher: async (_url, init) => {
        snapshotBodies.push(
          typeof init?.body === 'string' ? init.body : 'invalid body',
        )
        noteContent = 'edited in Obsidian'
        noteRevision = '2-test'
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
    })
    const server = createMcpServer(index, writer)
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)

    const result = await client.callTool({
      name: 'update_note',
      arguments: {
        path,
        rev: '1-test',
        content: 'replacement',
      },
    })
    const indexed = index.fetch(path)
    const output = () => ({
      result,
      events,
      snapshotBodies,
      readCalls: read.mock.calls.length,
      putCalls: put.mock.calls.length,
      note: { content: noteContent, rev: noteRevision },
      index: { text: indexed?.text, rev: indexed?.rev },
    })

    expect(output()).toEqual({
      result: {
        content: [
          {
            type: 'text',
            text: 'Revision conflict. Fetch the latest note revision and retry. If you are retrying a call that timed out, fetch the note and check whether your change is already there; if it is not, retry with the latest revision.',
          },
        ],
        isError: true,
      },
      events: [{ event: 'mcp_write_revision_conflict', level: 'info' }],
      snapshotBodies: [
        '{"stage":"before","path":"Notes/Entry.md","rev":"1-test"}',
      ],
      readCalls: 1,
      putCalls: 1,
      note: { content: 'edited in Obsidian', rev: '2-test' },
      index: { text: 'original', rev: '1-test' },
    })

    await client.close()
    await server.close()
  })

  it('logs a non-conflict LiveSync put failure at error level', async () => {
    const events: {
      readonly event: string
      readonly level: string
      readonly fields?: Readonly<Record<string, number | string>> | undefined
    }[] = []
    const snapshotBodies: string[] = []
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    index.upsert('Notes/Entry.md', 'original', '1-test')
    const writer = new NoteWriter({
      backend: {
        read: async () =>
          ok({ content: Buffer.from('original'), rev: '1-test' }),
        put: async () => err(new Error('private diagnostic')),
      },
      exclude: { paths: [], secretPatterns: [] },
      handleFilenameCaseSensitive: false,
      snapshotUrl: 'http://backup.example.invalid/snapshots',
      index,
      logger: {
        error: (event, fields) =>
          events.push({ event, level: 'error', fields }),
        info: (event) => events.push({ event, level: 'info' }),
      },
      fetcher: async (_url, init) => {
        snapshotBodies.push(
          typeof init?.body === 'string' ? init.body : 'invalid body',
        )
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
    })
    const server = createMcpServer(index, writer)
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)

    const result = await client.callTool({
      name: 'update_note',
      arguments: {
        path: 'Notes/Entry.md',
        rev: '1-test',
        content: 'replacement',
      },
    })
    const output = () => ({ result, events, snapshotBodies })

    expect(output()).toEqual({
      result: {
        content: [
          {
            type: 'text',
            text: 'Note write failed due to an internal error.',
          },
        ],
        isError: true,
      },
      events: [
        {
          event: 'mcp_write_backend_failed',
          level: 'error',
          fields: { operation: 'write', kind: 'error' },
        },
      ],
      snapshotBodies: [
        '{"stage":"before","path":"Notes/Entry.md","rev":"1-test"}',
      ],
    })

    await client.close()
    await server.close()
  })

  it('sanitizes a rejected write promise', async () => {
    const writer = new NoteWriter({
      backend: {
        read: async () => ok({ content: undefined, rev: undefined }),
        put: async () => ok(true),
      },
      exclude: { paths: [], secretPatterns: [] },
      handleFilenameCaseSensitive: false,
      snapshotUrl: 'http://backup.example.invalid/snapshots',
      index: new VaultIndex({ paths: [], secretPatterns: [] }),
      logger: { error: () => undefined, info: () => undefined },
    })
    vi.spyOn(writer, 'write').mockRejectedValue(
      new Error('private couchdb.internal diagnostic'),
    )
    const server = createMcpServer(
      new VaultIndex({ paths: [], secretPatterns: [] }),
      writer,
    )
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)

    const result = await client.callTool({
      name: 'create_note',
      arguments: { path: 'Notes/Entry.md', content: 'new note' },
    })
    const output = () => result

    expect(output()).toEqual({
      content: [
        {
          type: 'text',
          text: 'Note write failed due to an internal error.',
        },
      ],
      isError: true,
    })

    await client.close()
    await server.close()
  })

  it('leaves an after-snapshot failure out of a successful write result', async () => {
    let content: Buffer | undefined
    let revision: string | undefined
    let snapshotCalls = 0
    const backend: VaultWriteBackend = {
      read: async () => ok({ content, rev: revision }),
      put: async (_path, nextContent) => {
        content = nextContent
        revision = '1-test'
        return ok(true)
      },
    }
    const writer = new NoteWriter({
      backend,
      exclude: { paths: [], secretPatterns: [] },
      handleFilenameCaseSensitive: false,
      snapshotUrl: 'http://backup.example.invalid/snapshots',
      index: new VaultIndex({ paths: [], secretPatterns: [] }),
      logger: { error: () => undefined, info: () => undefined },
      fetcher: async () => {
        snapshotCalls += 1
        return new Response(JSON.stringify({ error: 'snapshot_failed' }), {
          status: 500,
        })
      },
    })
    const server = createMcpServer(
      new VaultIndex({ paths: [], secretPatterns: [] }),
      writer,
    )
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)

    const result = await client.callTool({
      name: 'create_note',
      arguments: { path: 'Notes/Entry.md', content: 'new note' },
    })
    const output = () => ({
      result,
      saved: content?.toString('utf8'),
      snapshotCalls,
    })

    expect(output()).toEqual({
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              path: 'Notes/Entry.md',
              rev: '1-test',
              replacements: [],
            }),
          },
        ],
        structuredContent: {
          path: 'Notes/Entry.md',
          rev: '1-test',
          replacements: [],
        },
      },
      saved: 'new note',
      snapshotCalls: 1,
    })

    await client.close()
    await server.close()
  })
})
