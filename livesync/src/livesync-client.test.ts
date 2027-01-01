import { describe, expect, it, vi } from 'vitest'

import type { CouchDbConfig } from '#config'

const state = vi.hoisted(
  (): {
    putCount: number
    rawGetCount: number
    rawGetResult: false | { readonly pbkdf2salt?: string }
    rawGetError: unknown
    managerDeleteId: string | undefined
  } => ({
    putCount: 0,
    rawGetCount: 0,
    rawGetResult: false,
    rawGetError: undefined,
    managerDeleteId: undefined,
  }),
)

vi.mock('../vendor-dist/direct-file-manipulator.mjs', () => {
  class DirectFileManipulator {
    $$getReplicator: () => unknown = () => undefined
    readonly managers: {
      path2id: (filename: string, prefix?: string) => Promise<string>
    }

    constructor() {
      this.managers = { path2id: this.$$path2id.bind(this) }
    }

    async $$path2id(filename: string, prefix?: string): Promise<string> {
      return prefix !== undefined &&
        prefix !== '' &&
        !filename.startsWith(prefix)
        ? `${prefix}${filename}`
        : filename
    }

    async path2id(filename: string, prefix?: string): Promise<string> {
      return prefix !== undefined &&
        prefix !== '' &&
        !filename.startsWith(prefix)
        ? `${prefix}${filename}`
        : filename
    }

    async putSyncParameters(): Promise<boolean> {
      state.putCount++
      return true
    }
    async rawGet(): Promise<false | { readonly pbkdf2salt?: string }> {
      state.rawGetCount++
      if (state.rawGetError !== undefined) {
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- PouchDB can reject with a plain HTTP response object.
        return Promise.reject(state.rawGetError)
      }
      return state.rawGetResult
    }
    async getReplicationPBKDF2Salt(): Promise<Uint8Array> {
      await this.putSyncParameters()
      return new Uint8Array([1])
    }

    async delete(path: string): Promise<boolean> {
      state.managerDeleteId = await this.managers.path2id(path)
      return true
    }
  }

  return { DirectFileManipulator }
})

const { createLivesyncClient } = await import('#livesync-client')

const couchdbConfig = (): CouchDbConfig => ({
  url: 'http://couchdb.example.test:5984',
  username: 'test-user',
  password: 'placeholder',
  database: 'test-vault',
  passphrase: 'test-passphrase',
  obfuscatePassphrase: 'test-obfuscation-key',
  enableChunkSplitterV2: true,
  enableCompression: false,
  handleFilenameCaseSensitive: false,
})

describe('createLivesyncClient', () => {
  it('rejects sync parameter writes for readers while allowing apply clients to write', async () => {
    state.putCount = 0
    state.rawGetCount = 0
    state.rawGetResult = false
    state.rawGetError = undefined
    const applyClient = createLivesyncClient(couchdbConfig())
    const readerClient = createLivesyncClient(couchdbConfig(), {
      requireExistingSalt: true,
    })

    const saltResults = Promise.all([
      applyClient.getReplicationPBKDF2Salt({}, false),
      readerClient
        .getReplicationPBKDF2Salt({}, false)
        .catch((error: unknown) => error),
    ])
    expect(
      await saltResults.then((results) => [
        ...results,
        state.putCount,
        state.rawGetCount,
      ]),
    ).toEqual([
      new Uint8Array([1]),
      new Error('CouchDB sync parameters do not contain a PBKDF2 salt'),
      1,
      1,
    ])
  })

  it('reads an existing salt without writing sync parameters', async () => {
    state.putCount = 0
    state.rawGetCount = 0
    state.rawGetError = undefined
    state.rawGetResult = {
      pbkdf2salt: Buffer.from([1, 2, 3]).toString('base64'),
    }
    const readerClient = createLivesyncClient(couchdbConfig(), {
      requireExistingSalt: true,
    })

    const salt = await readerClient.getReplicationPBKDF2Salt({}, false)

    expect(
      await Promise.resolve(salt).then((value) => [
        value,
        state.putCount,
        state.rawGetCount,
      ]),
    ).toEqual([Buffer.from([1, 2, 3]), 0, 1])
  })

  it('preserves a plain HTTP error object when loading an existing salt fails', async () => {
    const cause = { error: 'unauthorized', status: 401 }
    state.putCount = 0
    state.rawGetCount = 0
    state.rawGetError = cause
    const readerClient = createLivesyncClient(couchdbConfig(), {
      requireExistingSalt: true,
    })

    const result = await readerClient.getReplicationPBKDF2Salt({}, false).then(
      (salt) => ({ kind: 'salt' as const, salt }),
      (error: unknown) =>
        error instanceof Error
          ? {
              kind: 'error' as const,
              message: error.message,
              cause: error.cause,
            }
          : { kind: 'unknown' as const, cause: error },
    )

    expect(result).toEqual({
      kind: 'error',
      message: '[object Object]',
      cause,
    })
  })

  it('normalizes Obsidian path characters before creating a document ID', async () => {
    const client = createLivesyncClient(couchdbConfig())

    expect(
      await client.path2id('/Example\\//Cafe\u0301\u00a0Memo\u202f.md'),
    ).toEqual('Example/Café Memo .md')
  })

  it('normalizes only the path after the final colon', async () => {
    const client = createLivesyncClient(couchdbConfig())

    expect(
      await client.path2id('Archive//section:Folder//Memo\u00a0.md'),
    ).toEqual('Archive//section:Folder/Memo .md')
  })

  it('preserves IDs for paths that need no normalization', async () => {
    const client = createLivesyncClient(couchdbConfig())

    expect(await client.path2id('Folder/Note.md', 'archive:')).toEqual(
      'archive:Folder/Note.md',
    )
  })

  it('returns the same normalized ID through the manager-bound path callback', async () => {
    state.managerDeleteId = undefined
    const client = createLivesyncClient(couchdbConfig())
    const path = '/Example//Folder\u202fMemo.md'
    const pathId = await client.path2id(path)

    expect(
      await client
        .delete(path)
        .then((deleted) => [pathId, deleted, state.managerDeleteId]),
    ).toEqual(['Example/Folder Memo.md', true, 'Example/Folder Memo.md'])
  })
})
