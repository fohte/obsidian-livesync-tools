import { err, ok } from 'neverthrow'
import { describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(
  (): {
    writerOptions: { readonly requireExistingSalt?: boolean } | undefined
    putResult: 'success' | 'conflict'
  } => ({ writerOptions: undefined, putResult: 'success' }),
)

vi.mock('livesync/revision-writer', () => {
  class LivesyncRevisionConflictError extends Error {}

  class LivesyncRevisionWriter {
    constructor(
      _config: unknown,
      options: { readonly requireExistingSalt?: boolean },
    ) {
      state.writerOptions = options
    }

    async read() {
      return ok({ content: undefined, rev: undefined })
    }

    async readRevision() {
      return ok(undefined)
    }

    async put() {
      if (state.putResult === 'conflict') {
        return err(new LivesyncRevisionConflictError())
      }
      return ok(true)
    }

    async delete() {
      return ok(true)
    }

    async close() {
      return ok(undefined)
    }
  }

  return { LivesyncRevisionConflictError, LivesyncRevisionWriter }
})

const { LivesyncApplyStore } = await import('#apply-vault')

const couchdbConfig = () => ({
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

const snapshotApplyResult = (result: unknown) => ({
  options: state.writerOptions,
  result,
})

describe('LivesyncApplyStore', () => {
  it('requires an existing salt and maps a revision conflict to an apply retry', async () => {
    state.writerOptions = undefined
    state.putResult = 'conflict'
    const store = new LivesyncApplyStore(couchdbConfig())

    const result = await store.put(
      'notes/example.md',
      Buffer.from('content'),
      'expected-revision',
    )

    const summary = result.match(
      (value) => ({ kind: 'ok' as const, value }),
      (error) => ({ kind: 'err' as const, name: error.name }),
    )

    expect(snapshotApplyResult(summary)).toEqual({
      options: { requireExistingSalt: true },
      result: { kind: 'ok', value: false },
    })
  })
})
