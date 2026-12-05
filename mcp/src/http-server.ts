import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Express } from 'express'
import { ResultAsync } from 'neverthrow'

import { SafeLogger } from '#logger'
import { createMcpServer } from '#tools'
import type { VaultIndex } from '#vault-index'
import type { NoteWriter } from '#write-service'

export const createHttpApp = (
  index: VaultIndex,
  host: string,
  logger = new SafeLogger(),
  writer?: NoteWriter,
): Express => {
  const app = createMcpExpressApp({ host })
  app.all('/mcp', (request, response) => {
    const server = createMcpServer(index, writer)
    const transport = new StreamableHTTPServerTransport({
      enableJsonResponse: true,
    })
    response.once('close', () => {
      const closeResult = ResultAsync.fromPromise(
        Promise.all([transport.close(), server.close()]),
        () => new Error('MCP request cleanup failed'),
      )
      void closeResult.match(
        () => undefined,
        () => {
          logger.error('mcp_request_cleanup_failed', { kind: 'cleanup' })
        },
      )
    })
    const requestResult = ResultAsync.fromPromise(
      server
        .connect(transport)
        .then(() => transport.handleRequest(request, response, request.body)),
      () => new Error('MCP request failed'),
    )
    void requestResult.match(
      () => undefined,
      () => {
        logger.error('mcp_request_failed', { kind: 'request' })
        if (!response.headersSent)
          response.status(500).end('Internal server error')
      },
    )
  })
  return app
}
