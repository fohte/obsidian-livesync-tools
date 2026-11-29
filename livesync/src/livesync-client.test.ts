import { describe, expect, it, vi } from 'vitest'

import type { CouchDbConfig } from '#config'

const state = vi.hoisted(() => ({ putCount: 0 }))

vi.mock('../vendor-dist/direct-file-manipulator.mjs', () => {
  class DirectFileManipulator {
    $$getReplicator: () => unknown = () => undefined

    async putSyncParameters(): Promise<boolean> {
      state.putCount++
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
    const applyClient = createLivesyncClient(couchdbConfig())
    const readerClient = createLivesyncClient(couchdbConfig(), {
      readOnly: true,
    })

    const writes = Promise.all([
      applyClient.putSyncParameters({}, {}),
      readerClient.putSyncParameters({}, {}),
    ])
    expect(
      await writes.then((results) => [...results, state.putCount]),
    ).toEqual([true, false, 1])
  })
})
