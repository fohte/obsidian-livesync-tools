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
})
