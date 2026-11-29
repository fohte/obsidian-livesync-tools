import { describe, expect, it, vi } from 'vitest'

import type { CouchDbConfig } from '#config'

const state = vi.hoisted(
  (): {
    putCount: number
    rawGetCount: number
    rawGetResult: false | { readonly pbkdf2salt?: string }
  } => ({ putCount: 0, rawGetCount: 0, rawGetResult: false }),
)

vi.mock('../vendor-dist/direct-file-manipulator.mjs', () => {
  class DirectFileManipulator {
    $$getReplicator: () => unknown = () => undefined

    async putSyncParameters(): Promise<boolean> {
      state.putCount++
      return true
    }
    async rawGet(): Promise<false | { readonly pbkdf2salt?: string }> {
      state.rawGetCount++
      return state.rawGetResult
    }
    async getReplicationPBKDF2Salt(): Promise<Uint8Array> {
      await this.putSyncParameters()
      return new Uint8Array([1])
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
})
