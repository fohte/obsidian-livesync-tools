import { err, ok } from 'neverthrow'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(
  (): {
    writerOptions: { readonly requireExistingSalt?: boolean } | undefined
    putResult: 'success' | 'conflict'
    readResult: 'success' | 'timeout'
  } => ({
    writerOptions: undefined,
    putResult: 'success',
    readResult: 'success',
  }),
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
      if (state.readResult === 'timeout') {
        return err(
          new Error('failed to read a LiveSync file', {
            cause: new Error('timed out after 120000ms waiting for CouchDB'),
          }),
        )
      }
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

beforeEach(() => {
  state.writerOptions = undefined
  state.putResult = 'success'
  state.readResult = 'success'
})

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

describe('LivesyncApplyStore', () => {
  it('requires an existing salt for apply writes', () => {
    state.writerOptions = undefined
    new LivesyncApplyStore(couchdbConfig())

    expect(state.writerOptions).toEqual({ requireExistingSalt: true })
  })

  it('maps a revision conflict to an apply retry', async () => {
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

    expect(summary).toEqual({ kind: 'ok', value: false })
  })

  it('preserves connect context when the writer readiness wait times out', async () => {
    state.readResult = 'timeout'
    const store = new LivesyncApplyStore(couchdbConfig())

    const result = await store.read('notes/unavailable.md')
    const summary = result.match(
      (value) => ({ kind: 'ok' as const, value }),
      (error) => ({
        kind: 'err' as const,
        name: error.name,
        message: error.message,
        context: error.context,
      }),
    )

    expect(summary).toEqual({
      kind: 'err',
      name: 'ApplyError',
      message: 'timed out after 120000ms waiting for CouchDB',
      context: { path: 'notes/unavailable.md', operation: 'connect' },
    })
  })
})
