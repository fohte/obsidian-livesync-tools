import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'

import { err, ok, Result, ResultAsync } from 'neverthrow'

import { type BackupDaemon, SnapshotQueueFullError } from '#backup-daemon'
import type { SnapshotRequest } from '#git-backup'
import type { Logger } from '#logger'

const MAX_REQUEST_BYTES = 8 * 1024
const MAX_PATH_LENGTH = 4_096

export interface SnapshotHttpConfig {
  readonly host: string
  readonly port: number
}

const asError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error('snapshot HTTP server failed')

const sendJson = (
  response: ServerResponse,
  status: number,
  body: Readonly<Record<string, boolean | string>>,
): void => {
  if (response.destroyed || response.writableEnded) return
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.end(JSON.stringify(body))
}

const parseSnapshotRequest = (
  body: unknown,
): Result<SnapshotRequest, Error> => {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return err(new Error('invalid snapshot request'))
  }
  const stage: unknown = Reflect.get(body, 'stage')
  const path: unknown = Reflect.get(body, 'path')
  const rev: unknown = Reflect.get(body, 'rev')
  if (
    (stage !== 'before' && stage !== 'after') ||
    typeof path !== 'string' ||
    path.trim().length === 0 ||
    path.length > MAX_PATH_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(path) ||
    (rev !== undefined && (typeof rev !== 'string' || rev.length === 0))
  ) {
    return err(new Error('invalid snapshot request'))
  }
  return ok({ stage, path, ...(rev === undefined ? {} : { rev }) })
}

export class SnapshotHttpServer {
  private readonly server = createServer((request, response) => {
    this.handleRequest(request, response)
  })

  constructor(
    private readonly daemon: BackupDaemon,
    private readonly config: SnapshotHttpConfig,
    private readonly logger: Logger,
  ) {
    this.server.on('error', () => {
      this.logger.error('snapshot_http_server_failed', { kind: 'server' })
    })
  }

  start(): Promise<Result<void, Error>> {
    const listening = new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.server.off('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        this.server.off('error', onError)
        resolve()
      }
      this.server.once('error', onError)
      this.server.once('listening', onListening)
      this.server.listen(this.config.port, this.config.host)
    })
    return ResultAsync.fromPromise(listening, asError).match(
      () => ok(undefined),
      (error) => err(error),
    )
  }

  address(): AddressInfo | string | null {
    return this.server.address()
  }

  async stop(): Promise<void> {
    if (!this.server.listening) return
    await new Promise<void>((resolve) => {
      this.server.close(() => {
        resolve()
      })
    })
  }

  private handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): void {
    const path = request.url?.split('?')[0]
    if (path !== '/snapshots') {
      sendJson(response, 404, { error: 'not_found' })
      return
    }
    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST')
      sendJson(response, 405, { error: 'method_not_allowed' })
      return
    }

    const chunks: Buffer[] = []
    let requestBytes = 0
    let tooLarge = false
    request.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      requestBytes += buffer.byteLength
      if (requestBytes > MAX_REQUEST_BYTES && !tooLarge) {
        tooLarge = true
        chunks.length = 0
        request.pause()
        response.setHeader('connection', 'close')
        sendJson(response, 413, { error: 'request_too_large' })
        response.once('finish', () => request.destroy())
      } else {
        if (!tooLarge) chunks.push(buffer)
      }
    })
    request.once('error', () => {
      sendJson(response, 400, { error: 'invalid_request' })
    })
    request.once('end', () => {
      if (tooLarge) {
        return
      }
      const parsed = Result.fromThrowable(
        () => JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown,
        asError,
      )()
      if (parsed.isErr()) {
        sendJson(response, 400, { error: 'invalid_json' })
        return
      }
      const snapshot = parseSnapshotRequest(parsed.value)
      if (snapshot.isErr()) {
        sendJson(response, 400, { error: 'invalid_snapshot_request' })
        return
      }
      void this.daemon.requestSnapshot(snapshot.value).then((result) => {
        if (result.isErr()) {
          if (result.error instanceof SnapshotQueueFullError) {
            sendJson(response, 503, { error: 'snapshot_queue_full' })
            return
          }
          sendJson(response, 500, { error: 'snapshot_failed' })
          return
        }
        sendJson(response, 200, { ok: true })
      })
    })
  }
}
