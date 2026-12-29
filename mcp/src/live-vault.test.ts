import { EventEmitter } from 'node:events'

import type { CouchDbConfig } from 'livesync/config'
import { describe, expect, it, vi } from 'vitest'

import {
  type ChangesFeed,
  type LiveVaultClient,
  LiveVaultIndex,
} from '#live-vault'
import { VaultIndex } from '#vault-index'
import { NoteWriter, NoteWriterError } from '#write-service'
import {
  defaultExclude,
  MemoryBackend,
  snapshotResponse,
} from '#write-service.test-utils'

vi.mock('livesync', () => ({
  createLivesyncClient: () => undefined,
  waitForLivesyncReady: (ready: Promise<void>) => ready,
}))

type VaultChange = ChangesFeed['on'] extends {
  (event: 'change', listener: (change: infer Change) => void): unknown
  (event: 'error', listener: (error: Error) => void): unknown
}
  ? Change
  : never

type VaultFile = {
  readonly _id?: string
  readonly path: string
  readonly data: string[]
  readonly _rev?: string
  readonly type?: string
  readonly deleted?: boolean
}

type ChangesOptions = {
  readonly since: string | number
  readonly include_docs: true
  readonly live: true
  readonly selector: { readonly type: { readonly $ne: 'leaf' } }
}

class FakeChangesFeed extends EventEmitter implements ChangesFeed {
  cancelled = false

  cancel(): void {
    this.cancelled = true
  }

  emitChange(change: VaultChange): void {
    super.emit('change', change)
  }
}

class FakeChangesDatabase {
  readonly options: ChangesOptions[] = []
  feed: FakeChangesFeed | undefined

  info(): Promise<{ readonly update_seq: string | number }> {
    return Promise.resolve({ update_seq: 41 })
  }

  changes(options: ChangesOptions): FakeChangesFeed {
    this.options.push(options)
    this.feed = new FakeChangesFeed()
    return this.feed
  }
}

class FakeLivesyncClient implements LiveVaultClient {
  readonly ready = { promise: Promise.resolve() }
  readonly liveSyncLocalDB: {
    readonly localDatabase: FakeChangesDatabase
  }
  readonly files = new Map<string, VaultFile>()
  readonly initialFiles: (false | VaultFile)[]
  readonly pathIds = new Map<string, string>()
  readonly path2idErrors = new Map<string, Error>()
  readonly getByIdErrors = new Map<string, Error>()
  enumerationDelayMs = 0
  enumerationPause: (() => Promise<void>) | undefined
  delayedRead: Promise<false | VaultFile> | undefined
  readCount = 0
  closed = false

  constructor(
    database: FakeChangesDatabase,
    initialFiles: (false | VaultFile)[],
  ) {
    this.liveSyncLocalDB = { localDatabase: database }
    this.initialFiles = initialFiles
    for (const file of initialFiles) {
      if (file !== false) {
        this.files.set(file.path, { ...file, _rev: file._rev ?? '1-test' })
      }
    }
  }

  getById(id: string): Promise<false | VaultFile> {
    this.readCount += 1
    const error = this.getByIdErrors.get(id)
    if (error !== undefined) return Promise.reject(error)
    if (this.delayedRead !== undefined) {
      const delayedRead = this.delayedRead
      this.delayedRead = undefined
      return delayedRead
    }
    const path =
      [...this.pathIds].find(([, pathId]) => pathId === id)?.[0] ?? id
    const file = this.files.get(path)
    return Promise.resolve(
      file === undefined ? false : { ...file, _rev: file._rev ?? '1-test' },
    )
  }

  path2id(path: string): Promise<string> {
    const error = this.path2idErrors.get(path)
    if (error !== undefined) return Promise.reject(error)
    return Promise.resolve(this.pathIds.get(path) ?? path)
  }

  async *enumerateAllNormalDocs(): AsyncIterable<
    false | (VaultFile & { readonly _id: string })
  > {
    for (const file of this.initialFiles) {
      yield file === false
        ? false
        : {
            ...file,
            _id: file._id ?? file.path,
            _rev: file._rev ?? '1-test',
          }
      if (this.enumerationDelayMs > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, this.enumerationDelayMs),
        )
      }
      if (this.enumerationPause !== undefined) {
        const pause = this.enumerationPause
        this.enumerationPause = undefined
        await pause()
      }
    }
  }

  close(): Promise<void> {
    this.closed = true
    return Promise.resolve()
  }
}

const fixtureValue = 'fixture'

const couchdb = {
  url: 'https://couchdb.example.invalid',
  username: 'example-user',
  password: fixtureValue,
  database: 'example-vault',
  passphrase: 'example-passphrase',
  obfuscatePassphrase: 'example-passphrase',
  enableChunkSplitterV2: true,
  enableCompression: false,
  handleFilenameCaseSensitive: false,
} satisfies CouchDbConfig

describe('LiveVaultIndex', () => {
  it('continues startup when a path cannot be converted to an id', async () => {
    const unresolvedFile: VaultFile = {
      path: 'Journal/Unresolved.md',
      type: 'plain',
      data: ['This note has no resolvable id.'],
    }
    const availableFile: VaultFile = {
      path: 'Journal/Available.md',
      type: 'plain',
      data: ['This note remains indexed.'],
    }
    const database = new FakeChangesDatabase()
    const client = new FakeLivesyncClient(database, [
      unresolvedFile,
      availableFile,
    ])
    client.path2idErrors.set(
      unresolvedFile.path,
      Object.assign(new Error('missing path mapping'), { name: 'not_found' }),
    )
    const logger = {
      info: vi.fn(),
      error: vi.fn(),
    }
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const vault = new LiveVaultIndex(couchdb, index, logger, () => client)

    const start = await vault.start()
    const output = (): unknown => ({
      started: start.isOk(),
      notes: index.listNotes(),
      unresolved: index.fetch(unresolvedFile.path),
      errors: logger.error.mock.calls,
    })

    expect(output()).toEqual({
      started: true,
      notes: [
        {
          id: 'Journal/Available.md',
          title: 'Available',
          url: 'obsidian://open?file=Journal%2FAvailable.md',
          tags: [],
        },
      ],
      unresolved: undefined,
      errors: [['mcp_index_initial_id_failed', { kind: 'not_found' }]],
    })
  })

  it('disables writes when a missing derived id still has an enumerated note', async () => {
    const file: VaultFile = {
      _id: 'f%3Aactual-vault-id',
      path: 'Journal/Welcome.md',
      type: 'plain',
      data: ['The note remains in the vault.'],
    }
    const database = new FakeChangesDatabase()
    const client = new FakeLivesyncClient(database, [file])
    const derivedId = 'f%3Awrong-derived-id'
    client.pathIds.set(file.path, derivedId)
    client.getByIdErrors.set(
      derivedId,
      Object.assign(new Error('document is missing'), { status: 404 }),
    )
    const logger = { info: vi.fn(), error: vi.fn() }
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const vault = new LiveVaultIndex(couchdb, index, logger, () => client)

    const start = await vault.start()
    const output = (): unknown => ({
      started: start.isOk(),
      canWrite: vault.canWrite,
      notes: index.listNotes(),
      errors: logger.error.mock.calls,
    })

    expect(output()).toEqual({
      started: true,
      canWrite: false,
      notes: [
        {
          id: file.path,
          title: 'Welcome',
          url: 'obsidian://open?file=Journal%2FWelcome.md',
          tags: [],
        },
      ],
      errors: [
        [
          'mcp_livesync_settings_mismatch',
          { kind: 'document_id_mismatch', count: 1 },
        ],
      ],
    })
  })

  it('keeps writes enabled when uppercase-path mismatches are a minority', async () => {
    const mismatch: VaultFile = {
      _id: 'stored-mismatch-id',
      path: 'Notes/Mismatch.md',
      type: 'plain',
      data: ['This note has a different stored id.'],
    }
    const temporaryMismatch: VaultFile = {
      _id: 'stored-temporary-id',
      path: 'journal/temporary.md',
      type: 'plain',
      data: ['This note has a temporary read failure.'],
    }
    const presentMismatch: VaultFile = {
      _id: 'stored-present-id',
      path: 'journal/present.md',
      type: 'plain',
      data: ['The derived id reads another document.'],
    }
    const healthyFile: VaultFile = {
      path: 'Notes/First.md',
      type: 'plain',
      data: ['This note has a matching id.'],
    }
    const matching: VaultFile[] = [
      healthyFile,
      {
        path: 'Notes/Second.md',
        type: 'plain',
        data: ['This note has a matching id.'],
      },
    ]
    const database = new FakeChangesDatabase()
    const client = new FakeLivesyncClient(database, [
      mismatch,
      temporaryMismatch,
      presentMismatch,
      ...matching,
    ])
    const mismatchId = 'derived-missing-id'
    const temporaryId = 'derived-temporary-id'
    const presentId = 'derived-present-id'
    client.pathIds.set(mismatch.path, mismatchId)
    client.pathIds.set(temporaryMismatch.path, temporaryId)
    client.pathIds.set('journal/other-document.md', presentId)
    client.files.set('journal/other-document.md', {
      path: 'journal/other-document.md',
      type: 'plain',
      data: ['A different document.'],
    })
    client.pathIds.set(presentMismatch.path, presentId)
    client.getByIdErrors.set(
      mismatchId,
      Object.assign(new Error('document is missing'), { status: 404 }),
    )
    client.getByIdErrors.set(
      temporaryId,
      Object.assign(new Error('temporary read failure'), { status: 503 }),
    )
    const logger = { info: vi.fn(), error: vi.fn() }
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const vault = new LiveVaultIndex(couchdb, index, logger, () => client)

    const start = await vault.start()
    const backend = new MemoryBackend()
    backend.files.set(healthyFile.path, {
      content: Buffer.from('healthy note'),
      rev: '1-test',
    })
    const writer = new NoteWriter({
      backend,
      exclude: defaultExclude,
      handleFilenameCaseSensitive: false,
      snapshotUrl: 'http://backup.example.invalid/snapshots',
      index,
      logger: { error: vi.fn() },
      fetcher: async () => snapshotResponse(),
    })
    const createMismatch = await writer.write({
      kind: 'create',
      path: mismatch.path,
      content: 'replacement',
    })
    const appendMismatch = await writer.write({
      kind: 'append',
      path: mismatch.path,
      rev: '1-test',
      text: 'append attempt',
    })
    const updateMismatch = await writer.write({
      kind: 'update_content',
      path: mismatch.path,
      rev: '1-test',
      content: 'update attempt',
    })
    const healthyWrite = await writer.write({
      kind: 'append',
      path: healthyFile.path,
      rev: '1-test',
      text: 'accepted update',
    })
    const output = (): unknown => ({
      started: start.isOk(),
      canWrite: vault.canWrite,
      errors: logger.error.mock.calls,
      mismatchedNote: {
        text: index.fetch(mismatch.path)?.text,
        rev: index.fetch(mismatch.path)?.rev,
      },
      mismatchedErrors: [createMismatch, appendMismatch, updateMismatch].map(
        (result) =>
          result.isErr() && result.error instanceof NoteWriterError
            ? result.error.code
            : undefined,
      ),
      healthyWrite: healthyWrite.isOk(),
      savedHealthyNote: backend.files
        .get(healthyFile.path)
        ?.content.toString('utf8'),
      writeCount: backend.writes,
    })

    expect(output()).toEqual({
      started: true,
      canWrite: true,
      errors: [
        ['mcp_index_initial_refresh_failed', { kind: 'error' }],
        ['mcp_document_id_mismatch', { count: 1 }],
      ],
      mismatchedNote: {
        text: 'This note has a different stored id.',
        rev: undefined,
      },
      mismatchedErrors: [
        'note_exists',
        'revision_unavailable',
        'revision_unavailable',
      ],
      healthyWrite: true,
      savedHealthyNote: 'healthy note\naccepted update',
      writeCount: 1,
    })
  })

  it('disables writes when every uppercase-path note has a mismatched id', async () => {
    const uppercaseFiles: VaultFile[] = [
      {
        _id: 'stored-upper-one',
        path: 'Notes/UpperOne.md',
        type: 'plain',
        data: ['An uppercase-path mismatch.'],
      },
      {
        _id: 'stored-upper-two',
        path: 'Notes/UpperTwo.md',
        type: 'plain',
        data: ['Another uppercase-path mismatch.'],
      },
    ]
    const matchingFiles: VaultFile[] = [
      'journal/one.md',
      'journal/two.md',
      'journal/three.md',
      'journal/four.md',
    ].map((path) => ({ path, type: 'plain', data: ['A matching note.'] }))
    const database = new FakeChangesDatabase()
    const client = new FakeLivesyncClient(database, [
      ...uppercaseFiles,
      ...matchingFiles,
    ])
    const missingIds = uppercaseFiles.map((file, index) => {
      const id = `derived-upper-${index.toString()}`
      client.pathIds.set(file.path, id)
      client.getByIdErrors.set(
        id,
        Object.assign(new Error('document is missing'), { status: 404 }),
      )
      return id
    })
    const logger = { info: vi.fn(), error: vi.fn() }
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const vault = new LiveVaultIndex(couchdb, index, logger, () => client)

    const start = await vault.start()
    const output = (): unknown => ({
      started: start.isOk(),
      canWrite: vault.canWrite,
      missingIds,
      errors: logger.error.mock.calls,
    })

    expect(output()).toEqual({
      started: true,
      canWrite: false,
      missingIds: ['derived-upper-0', 'derived-upper-1'],
      errors: [
        [
          'mcp_livesync_settings_mismatch',
          { kind: 'document_id_mismatch', count: 2 },
        ],
      ],
    })
  })

  it('keeps writes enabled for one lowercase-path mismatch among two matches', async () => {
    const mismatch: VaultFile = {
      _id: 'stored-mismatch-id',
      path: 'journal/mismatch.md',
      type: 'plain',
      data: ['A note with a different stored id.'],
    }
    const matching: VaultFile[] = [
      {
        path: 'journal/first.md',
        type: 'plain',
        data: ['A matching note.'],
      },
      {
        path: 'journal/second.md',
        type: 'plain',
        data: ['Another matching note.'],
      },
    ]
    const database = new FakeChangesDatabase()
    const client = new FakeLivesyncClient(database, [mismatch, ...matching])
    const derivedId = 'derived-missing-id'
    client.pathIds.set(mismatch.path, derivedId)
    client.getByIdErrors.set(
      derivedId,
      Object.assign(new Error('document is missing'), { status: 404 }),
    )
    const logger = { info: vi.fn(), error: vi.fn() }
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const vault = new LiveVaultIndex(couchdb, index, logger, () => client)

    const start = await vault.start()
    const output = (): unknown => ({
      started: start.isOk(),
      canWrite: vault.canWrite,
      errors: logger.error.mock.calls,
    })

    expect(output()).toEqual({
      started: true,
      canWrite: true,
      errors: [['mcp_document_id_mismatch', { count: 1 }]],
    })
  })

  it('disables writes when uppercase-path mismatch and match counts are equal', async () => {
    const uppercaseMismatch: VaultFile = {
      _id: 'stored-mismatch-id',
      path: 'Notes/Mismatch.md',
      type: 'plain',
      data: ['A note with a different stored id.'],
    }
    const uppercaseMatch: VaultFile = {
      path: 'Notes/Matching.md',
      type: 'plain',
      data: ['A matching uppercase-path note.'],
    }
    const lowercaseMatches: VaultFile[] = [
      'journal/first.md',
      'journal/second.md',
      'journal/third.md',
    ].map((path) => ({ path, type: 'plain', data: ['A matching note.'] }))
    const database = new FakeChangesDatabase()
    const client = new FakeLivesyncClient(database, [
      uppercaseMismatch,
      uppercaseMatch,
      ...lowercaseMatches,
    ])
    const derivedId = 'derived-upper-mismatch-id'
    client.pathIds.set(uppercaseMismatch.path, derivedId)
    client.getByIdErrors.set(
      derivedId,
      Object.assign(new Error('document is missing'), { status: 404 }),
    )
    const logger = { info: vi.fn(), error: vi.fn() }
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const vault = new LiveVaultIndex(couchdb, index, logger, () => client)

    const start = await vault.start()
    const output = (): unknown => ({
      started: start.isOk(),
      canWrite: vault.canWrite,
      errors: logger.error.mock.calls,
    })

    expect(output()).toEqual({
      started: true,
      canWrite: false,
      errors: [
        [
          'mcp_livesync_settings_mismatch',
          { kind: 'document_id_mismatch', count: 1 },
        ],
      ],
    })
  })

  it('does not count a temporary read failure when mismatch and match counts tie', async () => {
    const mismatch: VaultFile = {
      _id: 'stored-mismatch-id',
      path: 'journal/mismatch.md',
      type: 'plain',
      data: ['A note with a different stored id.'],
    }
    const temporarilyUnavailable: VaultFile = {
      _id: 'stored-temporary-id',
      path: 'journal/temporary.md',
      type: 'plain',
      data: ['A note with a temporary read failure.'],
    }
    const matching: VaultFile = {
      path: 'journal/matching.md',
      type: 'plain',
      data: ['A matching note.'],
    }
    const database = new FakeChangesDatabase()
    const client = new FakeLivesyncClient(database, [
      mismatch,
      temporarilyUnavailable,
      matching,
    ])
    const missingId = 'derived-missing-id'
    const temporaryId = 'derived-temporary-id'
    client.pathIds.set(mismatch.path, missingId)
    client.pathIds.set(temporarilyUnavailable.path, temporaryId)
    client.getByIdErrors.set(
      missingId,
      Object.assign(new Error('document is missing'), { status: 404 }),
    )
    client.getByIdErrors.set(
      temporaryId,
      Object.assign(new Error('temporary read failure'), { status: 503 }),
    )
    const logger = { info: vi.fn(), error: vi.fn() }
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const vault = new LiveVaultIndex(couchdb, index, logger, () => client)

    const start = await vault.start()
    const output = (): unknown => ({
      started: start.isOk(),
      canWrite: vault.canWrite,
      errors: logger.error.mock.calls,
    })

    expect(output()).toEqual({
      started: true,
      canWrite: false,
      errors: [
        ['mcp_index_initial_refresh_failed', { kind: 'error' }],
        [
          'mcp_livesync_settings_mismatch',
          { kind: 'document_id_mismatch', count: 1 },
        ],
      ],
    })
  })

  it.each([
    {
      name: 'all notes mismatch',
      files: [
        {
          _id: 'stored-first',
          path: 'journal/first.md',
          type: 'plain',
          data: ['First note.'],
        },
        {
          _id: 'stored-second',
          path: 'journal/second.md',
          type: 'plain',
          data: ['Second note.'],
        },
      ] satisfies VaultFile[],
      expectedMismatchCount: 2,
    },
    {
      name: 'mismatches equal matches',
      files: [
        {
          _id: 'stored-mismatch',
          path: 'journal/mismatch.md',
          type: 'plain',
          data: ['A mismatched note.'],
        },
        {
          path: 'journal/matching.md',
          type: 'plain',
          data: ['A matching note.'],
        },
      ] satisfies VaultFile[],
      expectedMismatchCount: 1,
    },
  ])('disables writes when $name', async ({ files, expectedMismatchCount }) => {
    const database = new FakeChangesDatabase()
    const client = new FakeLivesyncClient(database, files)
    const mismatchFiles = files.filter((file) => file._id !== undefined)
    mismatchFiles.forEach((file, index) => {
      const id = `derived-mismatch-${index.toString()}`
      client.pathIds.set(file.path, id)
      client.getByIdErrors.set(
        id,
        Object.assign(new Error('document is missing'), { status: 404 }),
      )
    })
    const logger = { info: vi.fn(), error: vi.fn() }
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const vault = new LiveVaultIndex(couchdb, index, logger, () => client)

    const start = await vault.start()
    const output = (): unknown => ({
      started: start.isOk(),
      canWrite: vault.canWrite,
      errors: logger.error.mock.calls,
    })

    expect(output()).toEqual({
      started: true,
      canWrite: false,
      errors: [
        [
          'mcp_livesync_settings_mismatch',
          { kind: 'document_id_mismatch', count: expectedMismatchCount },
        ],
      ],
    })
  })

  it('keeps writes enabled when derived ids match the vault', async () => {
    const file: VaultFile = {
      path: 'Journal/Welcome.md',
      type: 'plain',
      data: ['The note can be fetched by its derived id.'],
    }
    const database = new FakeChangesDatabase()
    const client = new FakeLivesyncClient(database, [file])
    const logger = { info: vi.fn(), error: vi.fn() }
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const vault = new LiveVaultIndex(couchdb, index, logger, () => client)

    const start = await vault.start()
    const output = (): unknown => ({
      started: start.isOk(),
      canWrite: vault.canWrite,
      note: index.fetch(file.path),
      errors: logger.error.mock.calls,
    })

    expect(output()).toEqual({
      started: true,
      canWrite: true,
      note: {
        id: file.path,
        path: file.path,
        title: 'Welcome',
        url: 'obsidian://open?file=Journal%2FWelcome.md',
        text: 'The note can be fetched by its derived id.',
        snippetSource: 'The note can be fetched by its derived id.',
        tags: [],
        rev: '1-test',
      },
      errors: [],
    })
  })

  it('keeps writes enabled when a missing note was deleted during startup', async () => {
    const file: VaultFile = {
      _id: 'f%3Adeleted-note',
      path: 'Journal/Deleted.md',
      type: 'plain',
      data: ['This note was deleted during startup.'],
    }
    const database = new FakeChangesDatabase()
    const client = new FakeLivesyncClient(database, [file])
    const derivedId = 'f%3Adeleted-note'
    client.pathIds.set(file.path, derivedId)
    client.getByIdErrors.set(
      derivedId,
      Object.assign(new Error('document is missing'), { status: 404 }),
    )
    const logger = { info: vi.fn(), error: vi.fn() }
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const vault = new LiveVaultIndex(couchdb, index, logger, () => client)

    const start = await vault.start()
    const output = (): unknown => ({
      started: start.isOk(),
      canWrite: vault.canWrite,
      note: index.fetch(file.path),
      errors: logger.error.mock.calls,
    })

    expect(output()).toEqual({
      started: true,
      canWrite: true,
      note: {
        id: file.path,
        path: file.path,
        title: 'Deleted',
        url: 'obsidian://open?file=Journal%2FDeleted.md',
        text: 'This note was deleted during startup.',
        snippetSource: 'This note was deleted during startup.',
        tags: [],
      },
      errors: [['mcp_index_initial_refresh_failed', { kind: 'not_found' }]],
    })
  })

  it('continues startup when an enumerated note cannot be re-fetched', async () => {
    const unavailableFile: VaultFile = {
      _id: 'f%3Aderived-unavailable',
      path: 'Journal/Unavailable.md',
      type: 'plain',
      data: ['This note cannot be re-fetched.'],
    }
    const temporarilyUnavailableFile: VaultFile = {
      _id: 'f%3Aderived-temporary',
      path: 'Journal/TemporarilyUnavailable.md',
      type: 'plain',
      data: ['This note has a temporary read failure.'],
    }
    const availableFile: VaultFile = {
      path: 'Journal/Available.md',
      type: 'plain',
      data: ['This note remains indexed.'],
    }
    const failedId = 'f%3Aderived-unavailable'
    const temporarilyUnavailableId = 'f%3Aderived-temporary'
    const database = new FakeChangesDatabase()
    const client = new FakeLivesyncClient(database, [
      unavailableFile,
      temporarilyUnavailableFile,
      availableFile,
    ])
    client.pathIds.set(unavailableFile.path, failedId)
    client.pathIds.set(
      temporarilyUnavailableFile.path,
      temporarilyUnavailableId,
    )
    client.getByIdErrors.set(
      failedId,
      Object.assign(new Error('missing document'), { status: 404 }),
    )
    client.getByIdErrors.set(
      temporarilyUnavailableId,
      Object.assign(new Error('temporary read failure'), { status: 503 }),
    )
    client.enumerationDelayMs = 25
    const logger = {
      info: vi.fn(),
      error: vi.fn(),
    }
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const vault = new LiveVaultIndex(couchdb, index, logger, () => client)

    const start = await vault.start()
    const output = (): unknown => ({
      started: start.isOk(),
      canWrite: vault.canWrite,
      notes: index.listNotes(),
      unavailable: index.fetch(unavailableFile.path),
      temporarilyUnavailable: {
        text: index.fetch(temporarilyUnavailableFile.path)?.text,
        rev: index.fetch(temporarilyUnavailableFile.path)?.rev,
      },
      errors: logger.error.mock.calls,
    })

    expect(output()).toEqual({
      started: true,
      canWrite: true,
      notes: [
        {
          id: 'Journal/Available.md',
          title: 'Available',
          url: 'obsidian://open?file=Journal%2FAvailable.md',
          tags: [],
        },
        {
          id: 'Journal/TemporarilyUnavailable.md',
          title: 'TemporarilyUnavailable',
          url: 'obsidian://open?file=Journal%2FTemporarilyUnavailable.md',
          tags: [],
        },
        {
          id: 'Journal/Unavailable.md',
          title: 'Unavailable',
          url: 'obsidian://open?file=Journal%2FUnavailable.md',
          tags: [],
        },
      ],
      unavailable: {
        id: 'Journal/Unavailable.md',
        path: 'Journal/Unavailable.md',
        title: 'Unavailable',
        url: 'obsidian://open?file=Journal%2FUnavailable.md',
        text: 'This note cannot be re-fetched.',
        snippetSource: 'This note cannot be re-fetched.',
        tags: [],
      },
      temporarilyUnavailable: {
        text: 'This note has a temporary read failure.',
        rev: undefined,
      },
      errors: [
        ['mcp_index_initial_refresh_failed', { kind: 'error' }],
        ['mcp_index_initial_refresh_failed', { kind: 'not_found' }],
      ],
    })
  })

  it('loads Markdown notes and applies changes after startup', async () => {
    const initialFile: VaultFile = {
      path: 'Journal/Welcome.md',
      type: 'plain',
      data: [
        '---\ntitle: Welcome\ntags: [daily]\n---\nA walking route for today. #travel',
      ],
    }
    const ignoredFile: VaultFile = {
      path: 'Assets/Cover.png',
      type: 'plain',
      data: ['binary asset'],
    }
    const database = new FakeChangesDatabase()
    const client = new FakeLivesyncClient(database, [
      false,
      initialFile,
      ignoredFile,
    ])
    const index = new VaultIndex({
      paths: [],
      secretPatterns: ['token: [A-Za-z0-9-]+'],
    })
    const vault = new LiveVaultIndex(couchdb, index, undefined, () => client)
    const start = await vault.start()
    const beforeChange = (): unknown => ({
      notes: index.listNotes(),
      search: index.search('walking'),
      fetched: index.fetch('Journal/Welcome.md'),
    })
    const initial = beforeChange()

    const staleFile: VaultFile = {
      path: 'Journal/Welcome.md',
      type: 'plain',
      data: [
        'The deployment is an outdated revision. token: older is private.',
      ],
    }
    let resolveStaleRead: (file: VaultFile) => void = () => undefined
    client.delayedRead = new Promise((resolve) => {
      resolveStaleRead = resolve
    })
    client.files.set(staleFile.path, staleFile)
    database.feed?.emitChange({ id: 'Journal/Welcome.md', seq: 42 })
    await Promise.resolve()

    client.files.set('Journal/Welcome.md', {
      path: 'Journal/Welcome.md',
      type: 'plain',
      data: [
        'The deployment is the current revision. token: newer is private.',
      ],
    })
    database.feed?.emitChange({ id: 'Journal/Welcome.md', seq: 43 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const readsBeforeStaleRead = client.readCount
    resolveStaleRead(staleFile)
    await new Promise((resolve) => setTimeout(resolve, 0))

    const afterChange = (): unknown => ({
      search: index.search('deployment'),
      fetched: index.fetch('Journal/Welcome.md'),
      tags: index.listTags(),
    })
    const afterUpdate = afterChange()
    client.files.delete('Journal/Welcome.md')
    database.feed?.emitChange({ id: 'Journal/Welcome.md', seq: 44 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const afterDelete = (): unknown => ({
      search: index.search('deployment'),
      notes: index.listNotes(),
      fetched: index.fetch('Journal/Welcome.md'),
      tags: index.listTags(),
    })
    const deleted = afterDelete()
    const close = await vault.close()
    const output = (): unknown => ({
      started: start.isOk(),
      initial,
      readsBeforeStaleRead,
      afterUpdate,
      deleted,
      changeOptions: database.options,
      feedCancelled: database.feed?.cancelled,
      clientClosed: client.closed,
      closed: close.isOk(),
    })

    expect(output()).toEqual({
      started: true,
      initial: {
        notes: [
          {
            id: 'Journal/Welcome.md',
            title: 'Welcome',
            url: 'obsidian://open?file=Journal%2FWelcome.md',
            tags: ['daily', 'travel'],
          },
        ],
        search: [
          {
            id: 'Journal/Welcome.md',
            title: 'Welcome',
            url: 'obsidian://open?file=Journal%2FWelcome.md',
            snippet: 'A walking route for today. #travel',
          },
        ],
        fetched: {
          id: 'Journal/Welcome.md',
          path: 'Journal/Welcome.md',
          title: 'Welcome',
          url: 'obsidian://open?file=Journal%2FWelcome.md',
          text: '---\ntitle: Welcome\ntags: [daily]\n---\nA walking route for today. #travel',
          rev: '1-test',
          snippetSource: 'A walking route for today. #travel',
          tags: ['daily', 'travel'],
        },
      },
      readsBeforeStaleRead: 2,
      afterUpdate: {
        search: [
          {
            id: 'Journal/Welcome.md',
            title: 'Welcome',
            url: 'obsidian://open?file=Journal%2FWelcome.md',
            snippet:
              'The deployment is the current revision. ***REDACTED*** is private.',
          },
        ],
        fetched: {
          id: 'Journal/Welcome.md',
          path: 'Journal/Welcome.md',
          title: 'Welcome',
          url: 'obsidian://open?file=Journal%2FWelcome.md',
          text: 'The deployment is the current revision. ***REDACTED*** is private.',
          rev: '1-test',
          snippetSource:
            'The deployment is the current revision. ***REDACTED*** is private.',
          tags: [],
        },
        tags: [],
      },
      deleted: { search: [], notes: [], fetched: undefined, tags: [] },
      changeOptions: [
        {
          since: 41,
          include_docs: true,
          live: true,
          selector: { type: { $ne: 'leaf' } },
        },
      ],
      feedCancelled: true,
      clientClosed: true,
      closed: true,
    })
  })

  it('removes a note when getById rejects with a 404', async () => {
    const file: VaultFile = {
      path: 'Journal/Removed.md',
      type: 'plain',
      data: ['A note removed from the vault.'],
    }
    const database = new FakeChangesDatabase()
    const client = new FakeLivesyncClient(database, [file])
    const logger = {
      info: vi.fn(),
      error: vi.fn(),
    }
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const vault = new LiveVaultIndex(couchdb, index, logger, () => client)
    const start = await vault.start()

    client.files.delete(file.path)
    client.getByIdErrors.set(
      file.path,
      Object.assign(new Error('missing document'), { status: 404 }),
    )
    database.feed?.emitChange({ id: file.path, seq: 42 })
    await new Promise((resolve) => setTimeout(resolve, 0))

    const output = (): unknown => ({
      started: start.isOk(),
      notes: index.listNotes(),
      fetched: index.fetch(file.path),
      errors: logger.error.mock.calls,
    })

    expect(output()).toEqual({
      started: true,
      notes: [],
      fetched: undefined,
      errors: [],
    })
    await vault.close()
  })

  it('keeps an indexed note after a non-404 refresh rejection', async () => {
    const file: VaultFile = {
      path: 'Journal/Stable.md',
      type: 'plain',
      data: ['The indexed note remains available.'],
    }
    const database = new FakeChangesDatabase()
    const client = new FakeLivesyncClient(database, [file])
    const logger = {
      info: vi.fn(),
      error: vi.fn(),
    }
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    const vault = new LiveVaultIndex(couchdb, index, logger, () => client)
    const start = await vault.start()

    client.getByIdErrors.set(
      file.path,
      Object.assign(new Error('temporary read failure'), { status: 503 }),
    )
    database.feed?.emitChange({ id: file.path, seq: 42 })
    await new Promise((resolve) => setTimeout(resolve, 0))

    const output = (): unknown => ({
      started: start.isOk(),
      notes: index.listNotes(),
      text: index.fetch(file.path)?.text,
      rev: index.fetch(file.path)?.rev,
      errors: logger.error.mock.calls,
    })

    expect(output()).toEqual({
      started: true,
      notes: [
        {
          id: 'Journal/Stable.md',
          title: 'Stable',
          url: 'obsidian://open?file=Journal%2FStable.md',
          tags: [],
        },
      ],
      text: 'The indexed note remains available.',
      rev: '1-test',
      errors: [['mcp_index_change_failed', { kind: 'error' }]],
    })
    await vault.close()
  })
})
