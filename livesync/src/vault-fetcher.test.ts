import { ResultAsync } from 'neverthrow'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { CouchDbConfig } from '#config'

interface FakeEntry {
  _id: string
  _rev: string
  path: string
  data: string[]
  deleted?: boolean
  type?: string
}

const state = vi.hoisted(() => ({
  resolveReady: undefined as (() => void) | undefined,
  entries: [] as FakeEntry[],
  ranges: [] as [string, string][],
  readIds: [] as string[],
  lastInstance: undefined as
    | {
        $$getReplicator: () => unknown
        putSyncParameters: () => Promise<boolean>
        getReplicationPBKDF2Salt: (
          setting: unknown,
          refresh?: boolean,
        ) => Promise<Uint8Array>
      }
    | undefined,
  listError: undefined as Error | undefined,
  readError: undefined as Error | undefined,
  requireSalt: false,
  syncParamWriteCount: 0,
  rawGetCount: 0,
}))

vi.mock('../vendor-dist/direct-file-manipulator.mjs', () => {
  class DirectFileManipulator {
    readonly ready: { promise: Promise<void> }
    // Mirrors the real upstream stub: it throws until vault-fetcher.ts
    // overwrites it right after construction.
    $$getReplicator: () => unknown = () => {
      throw new Error('Method not implemented.')
    }
    async putSyncParameters(): Promise<boolean> {
      state.syncParamWriteCount++
      return true
    }
    async rawGet(): Promise<false> {
      state.rawGetCount++
      return false
    }
    constructor() {
      this.ready = {
        promise: new Promise<void>((resolve) => {
          state.resolveReady = resolve
        }),
      }
      state.lastInstance = this
    }
    async getReplicationPBKDF2Salt(
      _setting: unknown,
      _refresh?: boolean,
    ): Promise<Uint8Array> {
      void _setting
      void _refresh
      const stored = await this.putSyncParameters()
      if (!stored) throw new Error('Failed to fetch synchronisation parameters')
      return new Uint8Array([1])
    }
    readonly liveSyncLocalDB = {
      findEntries: (startKey: string, endKey: string) =>
        this.findEntries(startKey, endKey),
    }
    private async *findEntries(startKey: string, endKey: string) {
      state.ranges.push([startKey, endKey])
      if (state.requireSalt) {
        await this.getReplicationPBKDF2Salt({}, false)
      }
      if (state.listError) throw state.listError
      // The fake database holds every document in the first range.
      if (startKey === '') yield* state.entries
    }
    async getByMeta(meta: FakeEntry) {
      state.readIds.push(meta._id)
      if (state.readError) throw state.readError
      return meta
    }
    async close() {}
  }
  return { DirectFileManipulator }
})

const { LivesyncVaultFetcher, MissingChunkError, VaultFetcherTimeoutError } =
  await import('#vault-fetcher')

// Every field is irrelevant to the contracts under test: DirectFileManipulator
// itself is replaced by the mock above, so none of these values are read.
const couchdbConfig = (): CouchDbConfig => ({
  url: 'http://couchdb:5984',
  username: 'u',
  password: 'pw',
  database: 'obsidian-v2',
  passphrase: 'phrase',
  obfuscatePassphrase: 'phrase',
  enableChunkSplitterV2: true,
  enableCompression: false,
  handleFilenameCaseSensitive: false,
})

const entry = (
  id: string,
  path: string,
  data: string[],
  rest: Partial<FakeEntry> = {},
): FakeEntry => ({
  _id: id,
  _rev: `1-${id}`,
  path,
  data,
  type: 'plain',
  ...rest,
})

const collect = async <T>(iterable: AsyncIterable<T>): Promise<T[]> => {
  const items: T[] = []
  for await (const item of iterable) items.push(item)
  return items
}

const readyNotes = async () => {
  const fetcher = new LivesyncVaultFetcher(couchdbConfig())
  const done = collect(fetcher.listNotes())
  state.resolveReady?.()
  return done
}

const flushMicrotasks = async (): Promise<void> => {
  await new Promise((resolve) => setImmediate(resolve))
}

const rangesAroundReady = async () => {
  const fetcher = new LivesyncVaultFetcher(couchdbConfig())
  const done = collect(fetcher.listNotes())

  await flushMicrotasks()
  const beforeReady = [...state.ranges]
  state.resolveReady?.()
  await done

  return { beforeReady, afterReady: state.ranges }
}

const listedNotesAndReads = async () => {
  const notes = await readyNotes()
  return {
    notes: notes.map(({ path, id, rev }) => [path, id, rev]),
    readIds: state.readIds,
  }
}

const firstReadError = async () => {
  const [note] = await readyNotes()
  return (await note?.read())?._unsafeUnwrapErr()
}

beforeEach(() => {
  state.resolveReady = undefined
  state.entries = []
  state.ranges = []
  state.readIds = []
  state.lastInstance = undefined
  state.listError = undefined
  state.readError = undefined
  state.requireSalt = false
  state.syncParamWriteCount = 0
  state.rawGetCount = 0
})

describe('LivesyncVaultFetcher.listNotes', () => {
  it('walks the note ID ranges only after the CouchDB connection is ready', async () => {
    expect(await rangesAroundReady()).toEqual({
      beforeReady: [],
      afterReady: [
        ['', 'h:'],
        ['h:\u{10ffff}', 'i:'],
        ['i:\u{10ffff}', 'ix:'],
        ['ix:\u{10ffff}', 'ps:'],
        ['ps:\u{10ffff}', '\u{10ffff}'],
      ],
    })
  })

  it('lists usable notes without reading their bodies', async () => {
    state.entries = [
      entry('a', 'notes/a.md', ['a']),
      entry('b', 'attachments/photo.jpg', [], { type: 'newnote' }),
      entry('c', 'notes/deleted.md', ['gone'], { deleted: true }),
      entry('d', '', ['x']),
      entry('e', 'internal/ignored', ['x'], { type: 'other' }),
    ]

    expect(await listedNotesAndReads()).toEqual({
      notes: [
        ['notes/a.md', 'a', '1-a'],
        ['attachments/photo.jpg', 'b', '1-b'],
      ],
      readIds: [],
    })
  })

  it('reads text and multi-chunk binary content', async () => {
    state.entries = [
      entry('a', 'notes/a.md', ['hello ', 'world']),
      entry(
        'b',
        'attachments/multi-chunk.bin',
        [
          Buffer.from([0, 1]).toString('base64'),
          Buffer.from([2, 3, 255]).toString('base64'),
        ],
        { type: 'newnote' },
      ),
    ]

    const notes = await readyNotes()

    const files = await ResultAsync.combine(notes.map((note) => note.read()))

    expect(files._unsafeUnwrap()).toEqual([
      { path: 'notes/a.md', content: { kind: 'text', text: 'hello world' } },
      {
        path: 'attachments/multi-chunk.bin',
        content: { kind: 'binary', bytes: Buffer.from([0, 1, 2, 3, 255]) },
      },
    ])
  })

  it('fails on missing encryption salt without writing sync parameters', async () => {
    state.requireSalt = true

    expect(
      await readyNotes()
        .catch((error: unknown) => error)
        .then((error) => [error, state.syncParamWriteCount, state.rawGetCount]),
    ).toEqual([
      new Error('CouchDB sync parameters do not contain a PBKDF2 salt'),
      0,
      1,
    ])
  })

  it('rejects with VaultFetcherTimeoutError when the connection never becomes ready', async () => {
    vi.useFakeTimers()
    try {
      const fetcher = new LivesyncVaultFetcher(couchdbConfig())
      const done = collect(fetcher.listNotes())
      const advance = vi.advanceTimersByTimeAsync(30_000)

      await expect(done).rejects.toBeInstanceOf(VaultFetcherTimeoutError)
      await advance
    } finally {
      vi.useRealTimers()
    }
  })

  // This checks the constructor patches the stub itself, not the downstream
  // crash-avoidance effect: reproducing that would require mocking
  // ChunkFetcher's internal setTimeout/EventTarget dispatch, which is out of
  // scope for this file's third-party boundary.
  it('replaces the upstream $$getReplicator stub, which otherwise throws on every missing-chunk fetch attempt', () => {
    new LivesyncVaultFetcher(couchdbConfig())
    expect(state.lastInstance?.$$getReplicator()).toBeUndefined()
  })

  it('wraps a "Corrupted document" read failure as MissingChunkError, extracting the path', async () => {
    state.entries = [entry('a', 'notes/inbox/broken.md', [])]
    state.readError = new Error('Corrupted document: notes/inbox/broken.md')

    expect(await firstReadError()).toEqual(
      new MissingChunkError('notes/inbox/broken.md', state.readError),
    )
  })

  it('propagates listing failures unchanged', async () => {
    const boom = new Error('boom')
    state.listError = boom

    await expect(readyNotes()).rejects.toBe(boom)
  })

  it('propagates read failures unrelated to missing chunks unchanged', async () => {
    const boom = new Error('boom')
    state.entries = [entry('a', 'notes/a.md', [])]
    state.readError = boom

    expect(await firstReadError()).toBe(boom)
  })
})
