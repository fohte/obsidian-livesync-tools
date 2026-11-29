import type { CouchDbConfig } from 'livesync/config'
import { err, ok, type Result, ResultAsync } from 'neverthrow'

export type CouchDbSequence = string | number | boolean | null | object

export interface ChangesResponse {
  readonly last_seq: CouchDbSequence
  readonly results: readonly unknown[]
}

export class ChangesFeedError extends Error {
  override readonly name = 'ChangesFeedError'
}

export interface ChangesFeedClient {
  currentSequence(
    signal: AbortSignal,
  ): Promise<Result<CouchDbSequence, ChangesFeedError>>
  poll(
    since: CouchDbSequence,
    signal: AbortSignal,
  ): Promise<Result<ChangesResponse, ChangesFeedError>>
}

type Fetch = typeof fetch

const encodeSequence = (sequence: CouchDbSequence): string =>
  typeof sequence === 'string' || typeof sequence === 'number'
    ? String(sequence)
    : JSON.stringify(sequence)

const parseResponse = (
  value: unknown,
): Result<ChangesResponse, ChangesFeedError> => {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('last_seq' in value) ||
    !('results' in value) ||
    !isCouchDbSequence(value.last_seq) ||
    !Array.isArray(value.results)
  ) {
    return err(new ChangesFeedError('invalid changes response'))
  }
  return ok({ last_seq: value.last_seq, results: value.results })
}

const isCouchDbSequence = (value: unknown): value is CouchDbSequence =>
  value === null ||
  typeof value === 'string' ||
  typeof value === 'number' ||
  typeof value === 'boolean' ||
  typeof value === 'object'

export class CouchDbChangesFeed implements ChangesFeedClient {
  private readonly endpoint: URL
  private readonly authorization: string

  constructor(
    config: CouchDbConfig,
    private readonly fetcher: Fetch = fetch,
  ) {
    const base = new URL(config.url)
    const prefix = base.pathname.replace(/\/+$/, '')
    base.pathname = `${prefix}/${encodeURIComponent(config.database)}/_changes`
    base.search = ''
    base.hash = ''
    this.endpoint = base
    this.authorization = `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}`
  }

  async currentSequence(
    signal: AbortSignal,
  ): Promise<Result<CouchDbSequence, ChangesFeedError>> {
    const result = await this.request({ since: 'now', limit: '0' }, signal)
    return result.map((response) => response.last_seq)
  }

  poll(
    since: CouchDbSequence,
    signal: AbortSignal,
  ): Promise<Result<ChangesResponse, ChangesFeedError>> {
    return this.request(
      {
        feed: 'longpoll',
        since: encodeSequence(since),
        include_docs: 'false',
        timeout: '60000',
      },
      signal,
    )
  }

  private async request(
    parameters: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<Result<ChangesResponse, ChangesFeedError>> {
    const url = new URL(this.endpoint)
    for (const [name, value] of Object.entries(parameters)) {
      url.searchParams.set(name, value)
    }
    const responseResult = await ResultAsync.fromPromise(
      this.fetcher(url, {
        headers: { authorization: this.authorization },
        signal,
      }),
      () => new ChangesFeedError('changes request failed'),
    )
    if (responseResult.isErr()) return err(responseResult.error)
    if (!responseResult.value.ok) {
      return err(
        new ChangesFeedError(
          `changes request returned HTTP ${responseResult.value.status.toString()}`,
        ),
      )
    }
    const bodyResult = await ResultAsync.fromPromise(
      responseResult.value.json(),
      () => new ChangesFeedError('invalid changes response JSON'),
    )
    if (bodyResult.isErr()) return err(bodyResult.error)
    return parseResponse(bodyResult.value)
  }
}
