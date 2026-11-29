import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'

import { VaultIndex } from '#vault-index'

const jsonResult = <T extends object>(value: T) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  structuredContent: value,
})

export const createMcpServer = (index: VaultIndex): McpServer => {
  const server = new McpServer(
    { name: 'obsidian-livesync-mcp', version: '1.0.0' },
    {
      instructions:
        'Search, fetch, and list read-only Markdown notes from the Obsidian vault.',
    },
  )
  const annotations = { readOnlyHint: true }

  server.registerTool(
    'search',
    {
      description: 'Search notes and return excerpts with citation URLs.',
      inputSchema: { query: z.string() },
      outputSchema: {
        results: z.array(
          z.object({
            id: z.string(),
            title: z.string(),
            url: z.string(),
            snippet: z.string(),
          }),
        ),
      },
      annotations,
    },
    ({ query }) => jsonResult({ results: index.search(query) }),
  )

  server.registerTool(
    'fetch',
    {
      description: 'Fetch a complete note by the ID returned from search.',
      inputSchema: { id: z.string().min(1) },
      outputSchema: {
        id: z.string(),
        title: z.string(),
        text: z.string(),
        url: z.string(),
        metadata: z.object({ path: z.string(), tags: z.array(z.string()) }),
      },
      annotations,
    },
    ({ id }) => {
      const note = index.fetch(id)
      if (!note) {
        return {
          content: [{ type: 'text' as const, text: `Note not found: ${id}` }],
          isError: true,
        }
      }
      return jsonResult({
        id: note.id,
        title: note.title,
        text: note.text,
        url: note.url,
        metadata: { path: note.path, tags: note.tags },
      })
    },
  )

  server.registerTool(
    'list_notes',
    {
      description: 'List notes in the vault in path order.',
      inputSchema: {
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(500).default(100),
      },
      outputSchema: {
        notes: z.array(
          z.object({
            id: z.string(),
            title: z.string(),
            url: z.string(),
            tags: z.array(z.string()),
          }),
        ),
      },
      annotations,
    },
    ({ offset, limit }) =>
      jsonResult({ notes: index.listNotes(offset, limit) }),
  )

  server.registerTool(
    'list_tags',
    {
      description: 'List tags and the number of notes using each tag.',
      inputSchema: {},
      outputSchema: {
        tags: z.array(z.object({ tag: z.string(), count: z.number() })),
      },
      annotations,
    },
    () => jsonResult({ tags: index.listTags() }),
  )
  return server
}
