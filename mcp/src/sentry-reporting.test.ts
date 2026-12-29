import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import type { Socket } from 'node:net'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

interface SentryRequest {
  readonly method: string
  readonly url: string
  readonly body: string
}

const startSentryReceiver = async (respond = true) => {
  const requests: SentryRequest[] = []
  const sockets = new Set<Socket>()
  let requestCount = 0
  const server = createServer((request, response) => {
    requestCount += 1
    const chunks: Uint8Array[] = []
    request.on('data', (chunk: Uint8Array) => {
      chunks.push(chunk)
    })
    request.on('end', () => {
      requests.push({
        method: request.method ?? '',
        url: request.url ?? '',
        body: Buffer.concat(chunks).toString(),
      })
      if (respond) response.writeHead(200).end()
    })
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => {
      sockets.delete(socket)
    })
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('Sentry receiver did not bind to a TCP port')
  }
  const port = address.port

  return {
    requests,
    requestCount: (): number => requestCount,
    dsn: 'http://public@127.0.0.1:' + port.toString() + '/42',
    close: async (): Promise<void> => {
      const closePromise = new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error)
          } else {
            resolve()
          }
        })
      })
      for (const socket of sockets) socket.destroy()
      await closePromise
    },
  }
}

const waitForChild = (
  child: ChildProcess,
  timeoutMs: number,
): Promise<number | null> =>
  new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill('SIGKILL')
      reject(
        new Error(
          'Child process did not exit within ' + timeoutMs.toString() + ' ms',
        ),
      )
    }, timeoutMs)
    child.once('error', (error) => {
      clearTimeout(timeout)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timeout)
      resolve(code)
    })
  })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const normalizeFrames = (frames: readonly unknown[]): unknown[] => {
  const output: unknown[] = []
  let externalFrameKeys: Set<string> | undefined
  const flushExternalFrames = (): void => {
    if (externalFrameKeys === undefined) return
    output.push({ in_app: false, keys: [...externalFrameKeys].sort() })
    externalFrameKeys = undefined
  }

  for (const frame of frames) {
    const normalized = normalizeJson(frame)
    if (isRecord(normalized) && normalized['in_app'] === true) {
      flushExternalFrames()
      output.push(normalized)
      continue
    }
    externalFrameKeys ??= new Set()
    if (isRecord(normalized)) {
      for (const key of Object.keys(normalized)) externalFrameKeys.add(key)
    } else {
      externalFrameKeys.add('unknown')
    }
  }
  flushExternalFrames()
  return output
}

const runChild = async (
  script: string,
  dsn: string | undefined,
  timeoutMs = 15_000,
  preload?: string,
): Promise<number | null> => {
  const args = ['--import', 'tsx']
  if (preload !== undefined) {
    args.push('--import', `data:text/javascript,${encodeURIComponent(preload)}`)
  }
  args.push('--input-type=module', '--eval', script)
  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    env: {
      ...(process.env['PATH'] !== undefined
        ? { PATH: process.env['PATH'] }
        : {}),
      ...(dsn !== undefined ? { SENTRY_DSN: dsn } : {}),
      SENTRY_ENVIRONMENT: 'test',
    },
    stdio: 'ignore',
  })
  return waitForChild(child, timeoutMs)
}

const workspaceRoot = resolve(process.cwd(), '..')

const normalizeString = (value: string): string =>
  value
    .replaceAll(workspaceRoot, '<workspace>')
    .replace(
      /sentry_client=sentry\.javascript\.node%2F[^&]+/,
      'sentry_client=sentry.javascript.node%2F<version>',
    )

const normalizeJson = (value: unknown, keepExternalFrames = false): unknown => {
  if (Array.isArray(value)) {
    return value.map((nested) => normalizeJson(nested, keepExternalFrames))
  }
  if (typeof value === 'string') return normalizeString(value)
  if (value === null || typeof value !== 'object') return value

  return Object.fromEntries(
    Object.entries(value).map(([key, nested]) => {
      const normalized =
        key === 'frames' && Array.isArray(nested)
          ? keepExternalFrames
            ? nested.map((frame) => normalizeJson(frame, true))
            : normalizeFrames(nested)
          : [
                'event_id',
                'sent_at',
                'timestamp',
                'server_name',
                'version',
                'trace_id',
                'span_id',
                'lineno',
                'colno',
              ].includes(key)
            ? `<${key}>`
            : normalizeJson(nested, keepExternalFrames)
      return [key, normalized]
    }),
  )
}

const parseEnvelope = (body: string): unknown[] =>
  body
    .trimEnd()
    .split('\n')
    .map((line): unknown => JSON.parse(line) as unknown)

const capturedOutput = (
  exitCode: number | null,
  requests: ReadonlyArray<SentryRequest>,
  keepExternalFrames = false,
): unknown => ({
  exitCode,
  requests: requests.map(({ method, url, body }) => ({
    method,
    url: normalizeString(url),
    envelope: parseEnvelope(body).map((item) =>
      normalizeJson(item, keepExternalFrames),
    ),
  })),
})

const envelopeUrl =
  '/api/42/envelope/?sentry_version=7&sentry_key=public&sentry_client=sentry.javascript.node%2F<version>'

const sentrySdk = {
  integrations: [
    'InboundFilters',
    'FunctionToString',
    'LinkedErrors',
    'Console',
    'OnUncaughtException',
    'OnUnhandledRejection',
    'Http',
    'NodeFetch',
  ],
  name: 'sentry.javascript.node',
  packages: [{ name: 'npm:@sentry/node', version: '<version>' }],
  version: '<version>',
}

const envelopeHeader = {
  event_id: '<event_id>',
  sent_at: '<sent_at>',
  sdk: { name: 'sentry.javascript.node', version: '<version>' },
  trace: {
    environment: 'test',
    public_key: 'public',
    trace_id: '<trace_id>',
  },
}

const eventContext = {
  runtime: { name: 'node', version: '<version>' },
  trace: { trace_id: '<trace_id>', span_id: '<span_id>' },
}

const evalFrame = {
  filename: '<workspace>/mcp/[eval1]',
  function: '?',
  in_app: true,
  lineno: '<lineno>',
  colno: '<colno>',
  module: '[eval1]',
}

const externalFrame = {
  in_app: false,
  keys: ['colno', 'filename', 'function', 'in_app', 'lineno', 'module'],
}

const loggerFrame = {
  filename: '<workspace>/mcp/src/logger.ts',
  function: 'SafeLogger.error',
  in_app: true,
  lineno: '<lineno>',
  colno: '<colno>',
  module: 'src:logger.ts',
}

const indexFrame = {
  filename: '<workspace>/mcp/src/index.ts',
  function: '<anonymous>',
  in_app: true,
  lineno: '<lineno>',
  colno: '<colno>',
  module: 'src:index.ts',
}

const sentryRequest = (envelope: unknown[]): unknown => ({
  method: 'POST',
  url: envelopeUrl,
  envelope,
})

const clientReportEnvelope = [
  {},
  { type: 'client_report' },
  {
    timestamp: '<timestamp>',
    discarded_events: [
      { reason: 'no_parent_span', category: 'span', quantity: 1 },
    ],
  },
]

const expectedUncaughtEvent = (rejection: boolean): unknown => ({
  contexts: eventContext,
  environment: 'test',
  event_id: '<event_id>',
  exception: {
    values: [
      {
        mechanism: {
          exception_id: 1,
          handled: false,
          parent_id: 0,
          source: 'cause',
          type: rejection
            ? 'auto.node.onunhandledrejection'
            : 'auto.node.onuncaughtexception',
        },
        stacktrace: { frames: [evalFrame] },
        type: 'Error',
      },
      {
        mechanism: {
          exception_id: 0,
          handled: true,
          type: 'generic',
        },
        stacktrace: { frames: [evalFrame] },
        type: 'Error',
      },
    ],
  },
  ...(rejection ? { extra: { unhandledPromiseRejection: true } } : {}),
  level: rejection ? 'error' : 'fatal',
  platform: 'node',
  sdk: sentrySdk,
  server_name: '<server_name>',
  timestamp: '<timestamp>',
})

const expectedUnhandledOutput = (rejection: boolean): unknown => ({
  exitCode: rejection ? 0 : 1,
  requests: [
    sentryRequest([
      envelopeHeader,
      { type: 'event' },
      expectedUncaughtEvent(rejection),
    ]),
  ],
})

const expectedStartupFailureOutput = (
  exitCode: number,
  eventName: string,
  kind: string,
  frames: unknown[],
): unknown => ({
  exitCode,
  requests: [
    sentryRequest([
      envelopeHeader,
      { type: 'event' },
      {
        contexts: eventContext,
        environment: 'test',
        event_id: '<event_id>',
        exception: {
          values: [
            {
              mechanism: { handled: true, type: 'generic' },
              stacktrace: { frames },
              type: 'Error',
              value: `${eventName}: ${kind}`,
            },
          ],
        },
        extra: { kind },
        fingerprint: [eventName, kind],
        level: 'error',
        platform: 'node',
        sdk: sentrySdk,
        server_name: '<server_name>',
        tags: { event: eventName, kind, safe_logger: 'true' },
        timestamp: '<timestamp>',
      },
    ]),
    sentryRequest(clientReportEnvelope),
  ],
})

const expectedPlainRejectionOutput = (): unknown => ({
  exitCode: 0,
  requests: [
    sentryRequest([
      envelopeHeader,
      { type: 'event' },
      {
        contexts: eventContext,
        environment: 'test',
        event_id: '<event_id>',
        exception: {
          values: [
            {
              mechanism: {
                handled: false,
                synthetic: true,
                type: 'auto.node.onunhandledrejection',
              },
              stacktrace: { frames: [externalFrame] },
              type: 'Error',
            },
          ],
        },
        extra: { unhandledPromiseRejection: true },
        level: 'error',
        platform: 'node',
        sdk: sentrySdk,
        server_name: '<server_name>',
        timestamp: '<timestamp>',
      },
    ]),
  ],
})

describe('Sentry reporting', { timeout: 20_000 }, () => {
  it('keeps SafeLogger usable without a Sentry DSN', async () => {
    const script = `
      await import('./src/bootstrap.ts')
      const { SafeLogger } = await import('./src/logger.ts')
      new SafeLogger().error('mcp_config_invalid', { kind: 'config' })
    `
    const exitCode = await runChild(script, undefined)

    const output = (): unknown => ({ exitCode })
    expect(output()).toStrictEqual({ exitCode: 0 })
  })

  it('keeps SafeLogger usable when Sentry initialization fails', async () => {
    const script = `
      await import('./src/bootstrap.ts')
      const { SafeLogger } = await import('./src/logger.ts')
      new SafeLogger().error('mcp_config_invalid', { kind: 'config' })
    `
    const exitCode = await runChild(script, 'invalid-sentry-dsn')

    const output = (): unknown => ({ exitCode })
    expect(output()).toStrictEqual({ exitCode: 0 })
  })

  it('sends only safe SafeLogger data from an incoming request', async () => {
    const receiver = await startSentryReceiver()
    try {
      const script = `
        const { shutdownObservability } = await import('./src/bootstrap.ts')
        const { SafeLogger } = await import('./src/logger.ts')
        const express = (await import('express')).default
        const app = express()
        app.use(express.json())
        app.post('/fictional-note-path', (_request, response) => {
          new SafeLogger().error('mcp_write_backend_failed', { kind: 'snapshot' })
          response.end('ok')
        })
        const server = app.listen(0, '127.0.0.1', async () => {
          const address = server.address()
          await fetch('http://127.0.0.1:' + address.port + '/fictional-note-path?query=fictional-search-term', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: 'fictional-note-content' }),
          })
          await shutdownObservability()
          server.close()
          process.exit(0)
        })
      `
      const exitCode = await runChild(script, receiver.dsn)

      const output = (): unknown => capturedOutput(exitCode, receiver.requests)
      expect(output()).toStrictEqual({
        exitCode: 0,
        requests: [
          sentryRequest([
            envelopeHeader,
            { type: 'event' },
            {
              contexts: eventContext,
              environment: 'test',
              event_id: '<event_id>',
              exception: {
                values: [
                  {
                    mechanism: { handled: true, type: 'generic' },
                    stacktrace: {
                      frames: [externalFrame, evalFrame, loggerFrame],
                    },
                    type: 'Error',
                    value: 'mcp_write_backend_failed: snapshot',
                  },
                ],
              },
              extra: { kind: 'snapshot' },
              fingerprint: ['mcp_write_backend_failed', 'snapshot'],
              level: 'error',
              platform: 'node',
              sdk: sentrySdk,
              server_name: '<server_name>',
              tags: {
                event: 'mcp_write_backend_failed',
                kind: 'snapshot',
                safe_logger: 'true',
              },
              timestamp: '<timestamp>',
            },
          ]),
          sentryRequest(clientReportEnvelope),
        ],
      })
    } finally {
      await receiver.close()
    }
  })

  it('sends the config failure before exiting with code 2', async () => {
    const receiver = await startSentryReceiver()
    try {
      const exitCode = await runChild(
        "await import('./src/index.ts')",
        receiver.dsn,
      )

      const output = (): unknown => capturedOutput(exitCode, receiver.requests)
      expect(output()).toStrictEqual(
        expectedStartupFailureOutput(2, 'mcp_config_invalid', 'config', [
          externalFrame,
          indexFrame,
          loggerFrame,
        ]),
      )
    } finally {
      await receiver.close()
    }
  })

  it('sends the vault initialization failure before exiting with code 1', async () => {
    const receiver = await startSentryReceiver()
    try {
      const configSource = `
        export const loadMcpConfig = () => ({
          isErr: () => false,
          value: {
            couchdb: {},
            exclude: { paths: [], secretPatterns: [] },
            writeEnabled: false,
            snapshotUrl: undefined,
            host: '127.0.0.1',
            port: 8080,
          },
        })
      `
      const livesyncSource = `
        export const createLivesyncClient = () => ({
          ready: { promise: Promise.reject(new Error('fictional backend detail')) },
          close: async () => {},
        })
        export const waitForLivesyncReady = (promise) => promise
      `
      const livesyncHttpErrorSource =
        'export const isMissingDocumentError = () => false'
      const preload = [
        "import { registerHooks } from 'node:module'",
        `const sources = new Map([
          ['#config', ${JSON.stringify(configSource)}],
          ['livesync', ${JSON.stringify(livesyncSource)}],
          ['livesync/http-error', ${JSON.stringify(livesyncHttpErrorSource)}],
        ])`,
        `registerHooks({
          resolve(specifier, context, nextResolve) {
            const source = sources.get(specifier)
            if (source === undefined) return nextResolve(specifier, context)
            return {
              url: 'data:text/javascript,' + encodeURIComponent(source),
              shortCircuit: true,
            }
          },
        })`,
      ].join('\n')
      const exitCode = await runChild(
        "await import('./src/index.ts')",
        receiver.dsn,
        15_000,
        preload,
      )

      const output = (): unknown => capturedOutput(exitCode, receiver.requests)
      expect(output()).toStrictEqual(
        expectedStartupFailureOutput(
          1,
          'mcp_vault_initialization_failed',
          'connection',
          [indexFrame, loggerFrame],
        ),
      )
    } finally {
      await receiver.close()
    }
  })

  it('removes unhandled exception messages and causes while keeping their stacks', async () => {
    const receiver = await startSentryReceiver()
    try {
      const script = `
        await import('./src/bootstrap.ts')
        throw new Error('fictional exception detail', {
          cause: new Error('fictional cause detail'),
        })
      `
      const exitCode = await runChild(script, receiver.dsn)

      const output = (): unknown => capturedOutput(exitCode, receiver.requests)
      expect(output()).toStrictEqual(expectedUnhandledOutput(false))
    } finally {
      await receiver.close()
    }
  })

  it('removes frame values parsed from multiline exception messages', async () => {
    const receiver = await startSentryReceiver()
    try {
      const script = `
        await import('./src/bootstrap.ts')
        const credentials = ['fictional-user', 'fictional-secret'].join(String.fromCharCode(58))
        const destination = new URL('https://' + credentials + '@fictional.invalid/db')
        throw new Error('fictional exception detail\\n    at ' + destination.href + ':12:3', {
          cause: new Error('fictional cause detail\\n    at fictional cause function (fictional-cause-source:7:8)'),
        })
      `
      const exitCode = await runChild(script, receiver.dsn)

      const output = (): unknown =>
        capturedOutput(exitCode, receiver.requests, true)
      expect(output()).toStrictEqual(expectedUnhandledOutput(false))
    } finally {
      await receiver.close()
    }
  })

  it('removes unhandled rejection messages and causes while keeping their stacks', async () => {
    const receiver = await startSentryReceiver()
    try {
      const script = `
        const { shutdownObservability } = await import('./src/bootstrap.ts')
        Promise.reject(new Error('fictional rejection detail', {
          cause: new Error('fictional rejection cause'),
        }))
        await new Promise((resolve) => setTimeout(resolve, 20))
        await shutdownObservability()
        process.exit(0)
      `
      const exitCode = await runChild(script, receiver.dsn)

      const output = (): unknown => capturedOutput(exitCode, receiver.requests)
      expect(output()).toStrictEqual(expectedUnhandledOutput(true))
    } finally {
      await receiver.close()
    }
  })

  it('removes serialized details from unhandled object rejections', async () => {
    const receiver = await startSentryReceiver()
    try {
      const script = `
        const { shutdownObservability } = await import('./src/bootstrap.ts')
        Promise.reject({
          path: 'fictional-note-path',
          body: 'fictional-note-content',
          query: 'fictional-search-term',
          url: 'https://fictional.invalid/endpoint',
          authorization: 'fictional-auth-value',
        })
        await new Promise((resolve) => setTimeout(resolve, 20))
        await shutdownObservability()
        process.exit(0)
      `
      const exitCode = await runChild(script, receiver.dsn)

      const output = (): unknown => capturedOutput(exitCode, receiver.requests)
      expect(output()).toStrictEqual(expectedPlainRejectionOutput())
    } finally {
      await receiver.close()
    }
  })

  it('exits despite an unresponsive Sentry connection', async () => {
    const receiver = await startSentryReceiver(false)
    try {
      const script = `
        await import('./src/index.ts')
      `
      const exitCode = await runChild(script, receiver.dsn, 15_000)

      const output = (): unknown => ({
        exitCode,
        requestCount: receiver.requestCount(),
      })
      expect(output()).toStrictEqual({ exitCode: 2, requestCount: 2 })
    } finally {
      await receiver.close()
    }
  }, 20_000)
})
