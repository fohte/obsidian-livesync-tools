import {
  type CouchDbConfig,
  createLivesyncClient,
  waitForLivesyncReady,
} from 'livesync'
import { ResultAsync } from 'neverthrow'

import { SafeLogger } from '#logger'
import { VaultIndex } from '#vault-index'

const isMarkdownPath = (path: string): boolean =>
  /\.(?:md|markdown)$/iu.test(path)

export interface VaultChange {
  readonly id: string
  readonly seq: string | number
}

export interface ChangesFeed {
  on(event: 'change', listener: (change: VaultChange) => void): this
  on(event: 'error', listener: (error: Error) => void): this
  cancel(): void
}

interface CouchDbChangeSource {
  info(): Promise<{ readonly update_seq: string | number }>
  changes(options: {
    readonly since: string | number
    readonly include_docs: true
    readonly live: true
    readonly selector: { readonly type: { readonly $ne: 'leaf' } }
  }): ChangesFeed
}

export interface LiveVaultClient {
  readonly ready: { readonly promise: Promise<void> }
  readonly liveSyncLocalDB: {
    readonly localDatabase: CouchDbChangeSource
  }
  getById(id: string): Promise<
    | false
    | {
        readonly path: string
        readonly data: string[]
        readonly type?: string
        readonly deleted?: boolean
      }
  >
  path2id(path: string): Promise<string>
  enumerateAllNormalDocs(options: {
    readonly metaOnly: boolean
  }): AsyncIterable<
    | false
    | {
        readonly path: string
        readonly data: string[]
        readonly type?: string
        readonly deleted?: boolean
      }
  >
  close(): Promise<void>
}

type LivesyncClientFactory = (
  couchdb: CouchDbConfig,
  options: { readonly requireExistingSalt: true },
) => LiveVaultClient

const toError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error('LiveSync operation failed')

export class LiveVaultIndex {
  private readonly dfm: LiveVaultClient
  private readonly pathsById = new Map<string, string>()
  private readonly pendingIds = new Set<string>()
  private feed: ChangesFeed | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private lastSequence: string | number = 0
  private loading = true
  private closed = false

  constructor(
    couchdb: CouchDbConfig,
    private readonly index: VaultIndex,
    private readonly logger = new SafeLogger(),
    clientFactory: LivesyncClientFactory = (config, options) =>
      createLivesyncClient(config, options),
  ) {
    this.dfm = clientFactory(couchdb, { requireExistingSalt: true })
  }

  start(): ResultAsync<void, Error> {
    return ResultAsync.fromPromise(this.initialize(), toError)
  }

  close(): ResultAsync<void, Error> {
    this.closed = true
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer)
    return ResultAsync.fromPromise(
      Promise.resolve().then(() => {
        this.feed?.cancel()
        return this.dfm.close()
      }),
      toError,
    )
  }

  private async initialize(): Promise<void> {
    await waitForLivesyncReady(
      this.dfm.ready.promise,
      30_000,
      (timeoutMs) =>
        new Error(
          `timed out after ${timeoutMs.toString()}ms waiting for CouchDB`,
        ),
    )
    const { update_seq: sequence } =
      await this.dfm.liveSyncLocalDB.localDatabase.info()
    this.lastSequence = sequence
    this.watchChanges(sequence)
    for await (const file of this.dfm.enumerateAllNormalDocs({
      metaOnly: false,
    })) {
      if (file === false) continue
      const path = file.path
      if (path.length === 0 || file.deleted === true || file.type !== 'plain') {
        continue
      }
      const id = await this.dfm.path2id(path)
      this.pathsById.set(id, path)
      if (isMarkdownPath(path)) this.index.upsert(path, file.data.join(''))
    }
    this.loading = false
    const pending = [...this.pendingIds]
    this.pendingIds.clear()
    for (const id of pending) await this.refresh(id)
  }

  private watchChanges(since: string | number = this.lastSequence): void {
    if (this.closed) return
    const database = this.dfm.liveSyncLocalDB.localDatabase
    const feed = database.changes({
      since,
      include_docs: true,
      live: true,
      selector: { type: { $ne: 'leaf' } },
    })
    this.feed = feed
    feed.on('change', (change) => {
      this.lastSequence = change.seq
      if (this.loading) {
        this.pendingIds.add(change.id)
        return
      }
      const result = ResultAsync.fromPromise(
        this.refresh(change.id),
        () => new Error('CouchDB change could not be indexed'),
      )
      void result.match(
        () => undefined,
        () => {
          this.logger.error('mcp_index_change_failed')
        },
      )
    })
    feed.on('error', () => {
      this.logger.error('mcp_changes_feed_failed')
      feed.cancel()
      if (this.reconnectTimer !== undefined || this.closed) return
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined
        this.watchChanges()
      }, 10_000)
    })
  }

  private async refresh(id: string): Promise<void> {
    const previousPath = this.pathsById.get(id)
    const entry = await this.dfm.getById(id)
    if (entry === false) {
      if (previousPath !== undefined) this.index.delete(previousPath)
      this.pathsById.delete(id)
      return
    }
    const path = entry.path
    if (previousPath !== undefined && previousPath !== path) {
      this.index.delete(previousPath)
    }
    if (
      entry.deleted === true ||
      entry.type !== 'plain' ||
      !isMarkdownPath(path)
    ) {
      this.index.delete(path)
      this.pathsById.set(id, path)
      return
    }
    this.pathsById.set(id, path)
    this.index.upsert(path, entry.data.join(''))
  }
}
