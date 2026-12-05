import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { describe, expect, it } from 'vitest'

import { createHttpApp } from '#http-server'
import { VaultIndex } from '#vault-index'

describe('createHttpApp', () => {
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
