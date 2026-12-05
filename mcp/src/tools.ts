import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'

import { VaultIndex } from '#vault-index'
import { NoteWriter, type NoteWriteRequest } from '#write-service'

const jsonResult = <T extends object>(value: T) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  structuredContent: value,
})

export const createMcpServer = (
  index: VaultIndex,
  writer?: NoteWriter,
): McpServer => {
  const server = new McpServer(
    { name: 'obsidian-livesync-mcp', version: '1.0.0' },
    {
      instructions:
        'Search, fetch, and list Markdown notes from the Obsidian vault. Note writing is available only when configured.',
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
        rev: z.string(),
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
        rev: note.rev,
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

  if (writer !== undefined) {
    const writeTool = async (request: NoteWriteRequest) => {
      const result = await writer.write(request)
      return result.match(
        (value) =>
          jsonResult({
            path: value.path,
            ...(value.rev === undefined ? {} : { rev: value.rev }),
            replacements: value.replacements,
          }),
        (error) => ({
          content: [{ type: 'text' as const, text: error.message }],
          isError: true as const,
        }),
      )
    }

    server.registerTool(
      'create_note',
      {
        description: 'Create a new Markdown note.',
        inputSchema: { path: z.string().min(1), content: z.string() },
        outputSchema: {
          path: z.string(),
          rev: z.string().optional(),
          replacements: z.array(z.number().int().nonnegative()),
        },
      },
      ({ path, content }) => writeTool({ kind: 'create', path, content }),
    )

    server.registerTool(
      'append_note',
      {
        description: 'Append text to a Markdown note at the supplied revision.',
        inputSchema: {
          path: z.string().min(1),
          rev: z.string().min(1),
          text: z.string(),
        },
        outputSchema: {
          path: z.string(),
          rev: z.string().optional(),
          replacements: z.array(z.number().int().nonnegative()),
        },
      },
      ({ path, rev, text }) => writeTool({ kind: 'append', path, rev, text }),
    )

    server.registerTool(
      'update_note',
      {
        description:
          'Replace a Markdown note or apply ordered edits at the supplied revision.',
        inputSchema: {
          path: z.string().min(1),
          rev: z.string().min(1),
          content: z.string().optional(),
          edits: z
            .array(
              z.object({
                old_text: z.string(),
                new_text: z.string(),
                regex: z.boolean().optional(),
                replace_all: z.boolean().optional(),
              }),
            )
            .optional(),
        },
        outputSchema: {
          path: z.string(),
          rev: z.string().optional(),
          replacements: z.array(z.number().int().nonnegative()),
        },
      },
      async ({ path, rev, content, edits }) => {
        if ((content === undefined) === (edits === undefined)) {
          return {
            content: [
              {
                type: 'text' as const,
                text: 'provide exactly one of content or edits',
              },
            ],
            isError: true as const,
          }
        }
        return content !== undefined
          ? await writeTool({ kind: 'update_content', path, rev, content })
          : await writeTool({
              kind: 'update_edits',
              path,
              rev,
              edits: (edits ?? []).map((edit) => ({
                old_text: edit.old_text,
                new_text: edit.new_text,
                ...(edit.regex === undefined ? {} : { regex: edit.regex }),
                ...(edit.replace_all === undefined
                  ? {}
                  : { replace_all: edit.replace_all }),
              })),
            })
      },
    )
  }
  return server
}
