import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ResultAsync } from 'neverthrow'
import { z } from 'zod'

import { VaultIndex } from '#vault-index'
import {
  type NoteWriteErrorCode,
  NoteWriter,
  type NoteWriteRequest,
  NoteWriterError,
} from '#write-service'

const jsonResult = <T extends object>(value: T) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  structuredContent: value,
})

const writeOutputSchema = {
  path: z.string(),
  rev: z.string().optional(),
  replacements: z.array(z.number().int().nonnegative()),
}

const retryAfterTimeoutGuidance =
  'If you are retrying a call that timed out, fetch the note and check whether your change is already there; if it is not, retry with the latest revision.'

const publicWriteErrors = new Map<NoteWriteErrorCode, string>([
  ['invalid_path', 'Invalid note path.'],
  ['excluded_path', 'Note path is excluded.'],
  ['note_missing', 'Note does not exist.'],
  ['note_exists', `Note already exists. ${retryAfterTimeoutGuidance}`],
  [
    'revision_conflict',
    `Revision conflict. Fetch the latest note revision and retry. ${retryAfterTimeoutGuidance}`,
  ],
  [
    'revision_unavailable',
    'Note revision is unavailable. Retry after LiveSync refreshes the note.',
  ],
  ['secret_pattern', 'The note matches a configured secret pattern.'],
  ['nul_character', 'The note contains an unsupported NUL character.'],
  ['invalid_utf8', 'The note is not valid UTF-8 text.'],
  ['empty_edits', 'At least one edit is required.'],
  ['empty_search', 'Edit old_text must not be empty.'],
  ['invalid_regex', 'The edit contains an invalid regular expression.'],
  [
    'invalid_replacement',
    'The replacement string contains an invalid capture reference.',
  ],
  ['no_match', 'The edit did not match any text.'],
  [
    'match_count',
    'The edit must match exactly once unless replace_all is true.',
  ],
  [
    'before_snapshot_failed',
    'Before-write snapshot failed; no changes were made.',
  ],
  ['write_rejected', 'LiveSync rejected the write.'],
  ['write_timed_out', 'Note write timed out; no changes were made.'],
  [
    'write_outcome_unknown',
    'Note write timed out and it is unknown whether the note was saved. Fetch the note and check for your change before retrying.',
  ],
])

const publicWriteErrorMessage = (error: Error): string =>
  (error instanceof NoteWriterError
    ? publicWriteErrors.get(error.code)
    : undefined) ?? 'Note write failed due to an internal error.'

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
      description:
        'Fetch a complete note and its revision, when available, by the ID returned from search.',
      inputSchema: { id: z.string().min(1) },
      outputSchema: {
        id: z.string(),
        title: z.string(),
        text: z.string(),
        rev: z.string().optional(),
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
        ...(note.rev === undefined ? {} : { rev: note.rev }),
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
      const result = await ResultAsync.fromPromise(
        Promise.resolve().then(() => writer.write(request)),
        () => new Error('write request failed'),
      ).andThen((writeResult) => writeResult)
      return result.match(
        (value) =>
          jsonResult({
            path: value.path,
            ...(value.rev === undefined ? {} : { rev: value.rev }),
            replacements: value.replacements,
          }),
        (error) => ({
          content: [
            { type: 'text' as const, text: publicWriteErrorMessage(error) },
          ],
          isError: true as const,
        }),
      )
    }

    server.registerTool(
      'create_note',
      {
        description: 'Create a new Markdown note.',
        inputSchema: { path: z.string().min(1), content: z.string() },
        outputSchema: writeOutputSchema,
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
        outputSchema: writeOutputSchema,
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
                old_text: z.string().min(1),
                new_text: z.string(),
                regex: z.boolean().optional(),
                replace_all: z.boolean().optional(),
              }),
            )
            .min(1)
            .optional(),
        },
        outputSchema: writeOutputSchema,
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
