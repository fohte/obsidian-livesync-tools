import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ok } from 'neverthrow'
import { describe, expect, it, vi } from 'vitest'

import { createMcpServer } from '#tools'
import { VaultIndex } from '#vault-index'
import { NoteWriter } from '#write-service'

describe('MCP tools', () => {
  it('exposes the read-only tools and their specified response shapes', async () => {
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    index.upsert('Inbox/Idea.md', 'A note about a small garden.', '1-test')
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
      snapshotUrl: 'http://backup.example.invalid/snapshots',
      index,
      logger: { error: () => undefined },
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

  it('requires exactly one update payload before calling the writer', async () => {
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const writer = new NoteWriter({
      backend: {
        read: async () => ok({ content: undefined, rev: undefined }),
        put: async () => ok(true),
      },
      exclude: { paths: [], secretPatterns: [] },
      snapshotUrl: 'http://backup.example.invalid/snapshots',
      index,
      logger: { error: () => undefined },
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
        edits: [],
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
})
