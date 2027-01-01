import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { describe, expect, it, vi } from 'vitest'

import { createHttpApp } from '#http-server'
import { VaultIndex } from '#vault-index'
import {
  createWriter,
  savedNotes,
  SlowPutBackend,
} from '#write-service.test-utils'

const retryGuidance =
  'If you are retrying a call that timed out, fetch the note and check whether your change is already there; if it is not, retry with the latest revision.'
const conflictMessage = `Revision conflict. Fetch the latest note revision and retry. ${retryGuidance}`

describe('createHttpApp', () => {
  it.each([
    {
      name: 'create_note',
      arguments: { path: 'Notes/New.md', content: 'first content' },
      message: `Note already exists. ${retryGuidance}`,
      notes: {
        'Notes/Entry.md': 'original',
        'Notes/New.md': 'first content',
      },
    },
    {
      name: 'append_note',
      arguments: { path: 'Notes/Entry.md', rev: '1-test', text: 'appended' },
      message: conflictMessage,
      notes: { 'Notes/Entry.md': 'original\nappended' },
    },
    {
      name: 'update_note',
      arguments: {
        path: 'Notes/Entry.md',
        rev: '1-test',
        edits: [{ old_text: 'original', new_text: 'original, edited' }],
      },
      message: conflictMessage,
      notes: { 'Notes/Entry.md': 'original, edited' },
    },
  ])(
    'applies $name once when retried after a disconnect',
    async ({ name, arguments: args, message, notes }) => {
      const backend = new SlowPutBackend()
      backend.files.set('Notes/Entry.md', {
        content: Buffer.from('original'),
        rev: '1-test',
      })
      const { writer, index } = createWriter(backend)
      const write = vi.spyOn(writer, 'write')
      const listener = createHttpApp(
        index,
        '127.0.0.1',
        undefined,
        writer,
      ).listen(0, '127.0.0.1')
      try {
        await new Promise<void>((resolve) => {
          listener.once('listening', resolve)
        })
        const disconnected = new Promise<void>((resolve) => {
          listener.once('request', (_request, response) => {
            response.once('close', resolve)
          })
        })
        const address = listener.address()
        const port =
          typeof address === 'object' && address !== null ? address.port : 0
        const call = (signal?: AbortSignal) =>
          fetch(`http://127.0.0.1:${port.toString()}/mcp`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name, arguments: args },
            }),
            ...(signal === undefined ? {} : { signal }),
          })

        const client = new AbortController()
        const first = call(client.signal).then(
          () => 'answered',
          () => 'disconnected',
        )
        await backend.entered
        client.abort()
        await disconnected
        const retry = call()
        await vi.waitFor(() => {
          expect(write).toHaveBeenCalledTimes(2)
        })
        backend.release()
        const firstOutcome = await first
        const retryBody: unknown = await (await retry).json()
        const output = () => ({
          first: firstOutcome,
          retry: retryBody,
          notes: savedNotes(backend),
          writes: backend.writes,
        })

        expect(output()).toEqual({
          first: 'disconnected',
          retry: {
            jsonrpc: '2.0',
            id: 1,
            result: {
              content: [{ type: 'text', text: message }],
              isError: true,
            },
          },
          notes,
          writes: 1,
        })
      } finally {
        listener.closeAllConnections()
        listener.close()
      }
    },
  )

  it('serves stateless MCP requests on the loopback interface', async () => {
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    index.upsert('Journal/Entry.md', 'A quiet walk beside the river.', '1-test')
    const app = createHttpApp(index, '127.0.0.1')
    const listener = app.listen(0, '127.0.0.1')
    const client = new Client({ name: 'http-test-client', version: '1.0.0' })
    try {
      await new Promise<void>((resolve) => {
        listener.once('listening', resolve)
      })
      const address = listener.address()
      const port =
        typeof address === 'object' && address !== null ? address.port : 0
      const transport = new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${port.toString()}/mcp`),
      )
      await client.connect(transport)
      const result = await client.callTool({
        name: 'search',
        arguments: { query: 'river' },
      })
      const output = (): unknown => ({
        structuredContent: result.structuredContent,
        content: result.content,
      })

      expect(output()).toEqual({
        structuredContent: {
          results: [
            {
              id: 'Journal/Entry.md',
              title: 'Entry',
              url: 'obsidian://open?file=Journal%2FEntry.md',
              snippet: 'A quiet walk beside the river.',
            },
          ],
        },
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              results: [
                {
                  id: 'Journal/Entry.md',
                  title: 'Entry',
                  url: 'obsidian://open?file=Journal%2FEntry.md',
                  snippet: 'A quiet walk beside the river.',
                },
              ],
            }),
          },
        ],
      })
    } finally {
      await Promise.allSettled([
        client.close(),
        new Promise<void>((resolve) => {
          listener.close(() => {
            resolve()
          })
        }),
      ])
    }
  })
})
