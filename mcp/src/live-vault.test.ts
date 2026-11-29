import { EventEmitter } from 'node:events'

import type { CouchDbConfig } from 'livesync/config'
import { describe, expect, it } from 'vitest'

import {
  type ChangesFeed,
  type LiveVaultClient,
  LiveVaultIndex,
  type VaultChange,
} from '#live-vault'
import { VaultIndex } from '#vault-index'

type VaultFile = {
  readonly path: string
  readonly data: string[]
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
  closed = false

  constructor(
    database: FakeChangesDatabase,
    initialFiles: (false | VaultFile)[],
  ) {
    this.liveSyncLocalDB = { localDatabase: database }
    this.initialFiles = initialFiles
    for (const file of initialFiles) {
      if (file !== false) this.files.set(file.path, file)
    }
  }

  getById(id: string): Promise<false | VaultFile> {
    return Promise.resolve(this.files.get(id) ?? false)
  }

  path2id(path: string): Promise<string> {
    return Promise.resolve(path)
  }

  async *enumerateAllNormalDocs(): AsyncIterable<false | VaultFile> {
    for (const file of this.initialFiles) yield file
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

    client.files.set('Journal/Welcome.md', {
      path: 'Journal/Welcome.md',
      type: 'plain',
      data: ['The deployment token: example-value is private.'],
    })
    database.feed?.emitChange({ id: 'Journal/Welcome.md', seq: 42 })
    await new Promise((resolve) => setTimeout(resolve, 0))

    const afterChange = (): unknown => ({
      search: index.search('deployment'),
      fetched: index.fetch('Journal/Welcome.md'),
      tags: index.listTags(),
    })
    const final = afterChange()
    const close = await vault.close()
    const output = (): unknown => ({
      started: start.isOk(),
      initial,
      final,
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
          snippetSource: 'A walking route for today. #travel',
          tags: ['daily', 'travel'],
        },
      },
      final: {
        search: [
          {
            id: 'Journal/Welcome.md',
            title: 'Welcome',
            url: 'obsidian://open?file=Journal%2FWelcome.md',
            snippet: 'The deployment ***REDACTED*** is private.',
          },
        ],
        fetched: {
          id: 'Journal/Welcome.md',
          path: 'Journal/Welcome.md',
          title: 'Welcome',
          url: 'obsidian://open?file=Journal%2FWelcome.md',
          text: 'The deployment ***REDACTED*** is private.',
          snippetSource: 'The deployment ***REDACTED*** is private.',
          tags: [],
        },
        tags: [],
      },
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
})
