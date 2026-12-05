import { err, ok } from 'neverthrow'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(
  (): {
    readResult: 'success' | 'connect' | 'error' | 'readiness-error'
    readRevisionResult: 'success' | 'error'
    putResult: 'success' | 'conflict' | 'error'
    deleteResult: 'success' | 'conflict' | 'error'
    closeResult: 'success' | 'error'
  } => ({
    readResult: 'success',
    readRevisionResult: 'success',
    putResult: 'success',
    deleteResult: 'success',
    closeResult: 'success',
  }),
)

vi.mock('livesync/revision-writer', () => {
  class LivesyncRevisionWriterError extends Error {
    constructor(
      message: string,
      readonly path: string | undefined,
      readonly operation:
        'connect' | 'read' | 'revision_check' | 'write' | 'delete' | 'close',
      cause: unknown,
    ) {
      super(message, { cause })
      this.name = new.target.name
    }
  }

  class LivesyncRevisionConflictError extends LivesyncRevisionWriterError {
    constructor(path: string, operation: 'write' | 'delete') {
      super(
        'LiveSync file revision changed',
        path,
        operation,
        new Error('revision changed'),
      )
    }
  }

  class LivesyncRevisionWriter {
    async read(path: string) {
      if (state.readResult === 'connect') {
        return err(
          new LivesyncRevisionWriterError(
            'connection unavailable',
            path,
            'connect',
            new Error('readiness timeout'),
          ),
        )
      }
      if (state.readResult === 'error') {
        return err(
          new LivesyncRevisionWriterError(
            'failed to read a LiveSync file',
            path,
            'read',
            new Error('read unavailable'),
          ),
        )
      }
      if (state.readResult === 'readiness-error') {
        return err(
          new LivesyncRevisionWriterError(
            'failed to read a LiveSync file',
            path,
            'read',
            new Error('dependency diagnostic'),
          ),
        )
      }
      return ok({ content: undefined, rev: undefined })
    }

    async readRevision(path: string) {
      if (state.readRevisionResult === 'error') {
        return err(
          new LivesyncRevisionWriterError(
            'read revision failed',
            path,
            'revision_check',
            new Error('revision unavailable'),
          ),
        )
      }
      return ok(undefined)
    }

    async put(path: string) {
      if (state.putResult === 'conflict') {
        return err(new LivesyncRevisionConflictError(path, 'write'))
      }
      if (state.putResult === 'error') {
        return err(
          new LivesyncRevisionWriterError(
            'write failed',
            path,
            'write',
            new Error('write unavailable'),
          ),
        )
      }
      return ok(true)
    }

    async delete(path: string) {
      if (state.deleteResult === 'conflict') {
        return err(new LivesyncRevisionConflictError(path, 'delete'))
      }
      if (state.deleteResult === 'error') {
        return err(
          new LivesyncRevisionWriterError(
            'delete failed',
            path,
            'delete',
            new Error('delete unavailable'),
          ),
        )
      }
      return ok(true)
    }

    async close() {
      if (state.closeResult === 'error') {
        return err(
          new LivesyncRevisionWriterError(
            'close failed',
            undefined,
            'close',
            new Error('close unavailable'),
          ),
        )
      }
      return ok(undefined)
    }
  }

  return { LivesyncRevisionConflictError, LivesyncRevisionWriter }
})

const { LivesyncApplyStore } = await import('#apply-vault')

beforeEach(() => {
  state.readResult = 'success'
  state.readRevisionResult = 'success'
  state.putResult = 'success'
  state.deleteResult = 'success'
  state.closeResult = 'success'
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
  it('maps a write revision conflict to an apply retry', async () => {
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

  it('maps a delete revision conflict to an apply retry', async () => {
    state.deleteResult = 'conflict'
    const store = new LivesyncApplyStore(couchdbConfig())
    const result = await store.delete('notes/example.md', 'expected-revision')

    const summary = result.match(
      (value) => ({ kind: 'ok' as const, value }),
      (error) => ({ kind: 'err' as const, name: error.name }),
    )
    expect(summary).toEqual({ kind: 'ok', value: false })
  })

  it('maps an ordinary write error to LivesyncWriteError with its cause', async () => {
    state.putResult = 'error'
    const store = new LivesyncApplyStore(couchdbConfig())
    const result = await store.put(
      'notes/example.md',
      Buffer.from('content'),
      'expected-revision',
    )

    const summary = result.match(
      (value) => ({ kind: 'ok' as const, value }),
      (error) => ({
        kind: 'err' as const,
        name: error.name,
        message: error.message,
        context: error.context,
        originalCause:
          'originalCause' in error && error.originalCause instanceof Error
            ? {
                name: error.originalCause.name,
                message: error.originalCause.message,
              }
            : undefined,
      }),
    )
    expect(summary).toEqual({
      kind: 'err',
      name: 'LivesyncWriteError',
      message: 'failed to update a LiveSync file',
      context: { path: 'notes/example.md', operation: 'write' },
      originalCause: { name: 'Error', message: 'write unavailable' },
    })
  })

  it('maps an ordinary delete error to LivesyncWriteError with its cause', async () => {
    state.deleteResult = 'error'
    const store = new LivesyncApplyStore(couchdbConfig())
    const result = await store.delete('notes/example.md', 'expected-revision')

    const summary = result.match(
      (value) => ({ kind: 'ok' as const, value }),
      (error) => ({
        kind: 'err' as const,
        name: error.name,
        message: error.message,
        context: error.context,
        originalCause:
          'originalCause' in error && error.originalCause instanceof Error
            ? {
                name: error.originalCause.name,
                message: error.originalCause.message,
              }
            : undefined,
      }),
    )
    expect(summary).toEqual({
      kind: 'err',
      name: 'LivesyncWriteError',
      message: 'failed to update a LiveSync file',
      context: { path: 'notes/example.md', operation: 'delete' },
      originalCause: { name: 'Error', message: 'delete unavailable' },
    })
  })

  it('preserves connect context when the writer readiness wait times out', async () => {
    state.readResult = 'connect'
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
      message: 'connection unavailable',
      context: { path: 'notes/unavailable.md', operation: 'connect' },
    })
  })

  it('maps ordinary read errors to LivesyncReadError with their cause', async () => {
    state.readResult = 'error'
    const store = new LivesyncApplyStore(couchdbConfig())
    const result = await store.read('notes/unavailable.md')
    const summary = result.match(
      (value) => ({ kind: 'ok' as const, value }),
      (error) => ({
        kind: 'err' as const,
        name: error.name,
        message: error.message,
        context: error.context,
        originalCause:
          'originalCause' in error && error.originalCause instanceof Error
            ? {
                name: error.originalCause.name,
                message: error.originalCause.message,
              }
            : undefined,
      }),
    )

    expect(summary).toEqual({
      kind: 'err',
      name: 'LivesyncReadError',
      message: 'failed to read a LiveSync file',
      context: { path: 'notes/unavailable.md', operation: 'read' },
      originalCause: { name: 'Error', message: 'read unavailable' },
    })
  })

  it('keeps readiness rejection details out of the apply read error message', async () => {
    state.readResult = 'readiness-error'
    const store = new LivesyncApplyStore(couchdbConfig())
    const result = await store.read('notes/unavailable.md')
    const summary = result.match(
      (value) => ({ kind: 'ok' as const, value }),
      (error) => ({
        kind: 'err' as const,
        name: error.name,
        message: error.message,
        context: error.context,
        originalCause:
          'originalCause' in error && error.originalCause instanceof Error
            ? {
                name: error.originalCause.name,
                message: error.originalCause.message,
              }
            : undefined,
      }),
    )

    expect(summary).toEqual({
      kind: 'err',
      name: 'LivesyncReadError',
      message: 'failed to read a LiveSync file',
      context: { path: 'notes/unavailable.md', operation: 'read' },
      originalCause: { name: 'Error', message: 'dependency diagnostic' },
    })
  })

  it('maps readRevision errors to the revision check context', async () => {
    state.readRevisionResult = 'error'
    const store = new LivesyncApplyStore(couchdbConfig())
    const result = await store.readRevision('notes/example.md')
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
      message: 'failed to read a LiveSync revision',
      context: { path: 'notes/example.md', operation: 'revision_check' },
    })
  })

  it('maps close errors to the close context', async () => {
    state.closeResult = 'error'
    const store = new LivesyncApplyStore(couchdbConfig())
    const result = await store.close()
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
      message: 'failed to close the LiveSync connection',
      context: { operation: 'close' },
    })
  })
})
