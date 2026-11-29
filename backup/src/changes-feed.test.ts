import { describe, expect, it, vi } from 'vitest'

import { CouchDbChangesFeed } from '#changes-feed'

const config = {
  url: 'http://couchdb.invalid:5984/prefix',
  username: 'backup-user',
  password: 'x',
  database: 'vault',
  passphrase: 'passphrase',
  obfuscatePassphrase: 'passphrase',
  enableChunkSplitterV2: true,
  enableCompression: false,
  handleFilenameCaseSensitive: false,
}

const response = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200 })

const expectOutput = (actual: unknown, expected: unknown): void => {
  expect(actual).toEqual(expected)
}

const requestUrl = (input: Request | URL | string): string => {
  if (input instanceof URL) return input.href
  if (typeof input === 'string') return input
  return input.url
}

describe('CouchDbChangesFeed', () => {
  it('captures the current sequence with CouchDB credentials', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(response({ last_seq: '7-g1', results: [] }))
    const feed = new CouchDbChangesFeed(config, fetcher)
    const result = await feed.currentSequence(new AbortController().signal)

    const actual = {
      result: result._unsafeUnwrap(),
      requests: fetcher.mock.calls.map(([url, init]) => ({
        url: requestUrl(url),
        authorization: new Headers(init?.headers).get('authorization'),
        signalAborted: init?.signal?.aborted,
      })),
    }
    expectOutput(actual, {
      result: '7-g1',
      requests: [
        {
          url: 'http://couchdb.invalid:5984/prefix/vault/_changes?since=now&limit=0',
          authorization: `Basic ${Buffer.from('backup-user:x').toString('base64')}`,
          signalAborted: false,
        },
      ],
    })
  })

  it('longpolls from the last sequence', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        response({ last_seq: '8-g1', results: [{ id: 'note' }] }),
      )
    const feed = new CouchDbChangesFeed(config, fetcher)
    const result = await feed.poll('7-g1', new AbortController().signal)

    const actual = {
      result: result._unsafeUnwrap(),
      url: fetcher.mock.calls.map(([input]) => requestUrl(input))[0],
    }
    expectOutput(actual, {
      result: { last_seq: '8-g1', results: [{ id: 'note' }] },
      url: 'http://couchdb.invalid:5984/prefix/vault/_changes?feed=longpoll&since=7-g1&include_docs=false&timeout=60000',
    })
  })

  it('returns a feed error when the request transport rejects', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error('connection refused'))
    const feed = new CouchDbChangesFeed(config, fetcher)
    const result = await feed.currentSequence(new AbortController().signal)

    const actual = result.isErr()
      ? { error: { name: result.error.name, message: result.error.message } }
      : { value: result.value }
    expectOutput(actual, {
      error: {
        name: 'ChangesFeedError',
        message: 'changes request failed',
      },
    })
  })

  it('returns the HTTP status when CouchDB rejects a request', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('unavailable', { status: 503 }))
    const feed = new CouchDbChangesFeed(config, fetcher)
    const result = await feed.currentSequence(new AbortController().signal)

    const actual = result.isErr()
      ? { error: { name: result.error.name, message: result.error.message } }
      : { value: result.value }
    expectOutput(actual, {
      error: {
        name: 'ChangesFeedError',
        message: 'changes request returned HTTP 503',
      },
    })
  })

  it.each([
    {
      body: 'not-json',
      expected: 'invalid changes response JSON',
    },
    {
      body: JSON.stringify({ results: [] }),
      expected: 'invalid changes response',
    },
  ])(
    'rejects malformed changes response bodies',
    async ({ body, expected }) => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(body, { status: 200 }))
      const feed = new CouchDbChangesFeed(config, fetcher)
      const result = await feed.currentSequence(new AbortController().signal)

      const actual = result.isErr()
        ? { error: { name: result.error.name, message: result.error.message } }
        : { value: result.value }
      expectOutput(actual, {
        error: { name: 'ChangesFeedError', message: expected },
      })
    },
  )
})
