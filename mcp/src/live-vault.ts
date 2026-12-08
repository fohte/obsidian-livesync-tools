import {
  type CouchDbConfig,
  createLivesyncClient,
  waitForLivesyncReady,
} from 'livesync'
import { isMissingDocumentError } from 'livesync/http-error'
import {
  err,
  ok,
  type Result as NeverthrowResult,
  ResultAsync,
} from 'neverthrow'

import { LiveVaultStartupError, type LiveVaultStartupKind } from '#errors'
import { classifyErrorKind, SafeLogger } from '#logger'
import { isMarkdownPath } from '#markdown'
import { VaultIndex } from '#vault-index'

export interface VaultChange {
  readonly id: string
  readonly seq: string | number
  readonly doc?: {
    readonly path?: string
  }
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
        readonly _rev?: string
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

const INITIAL_REFRESH_BATCH_SIZE = 16

type RefreshOutcome = 'present' | 'missing'

const toError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error('LiveSync operation failed')

export class LiveVaultIndex {
  private readonly dfm: LiveVaultClient
  private readonly pathsById = new Map<string, string>()
  private readonly pendingIds = new Map<string, string | undefined>()
  private readonly refreshQueues = new Map<
    string,
    Promise<NeverthrowResult<RefreshOutcome, Error>>
  >()
  private feed: ChangesFeed | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private lastSequence: string | number = 0
  private loading = true
  private closed = false
  private writeSafe = true

  constructor(
    couchdb: CouchDbConfig,
    private readonly index: VaultIndex,
    private readonly logger = new SafeLogger(),
    clientFactory: LivesyncClientFactory = (config, options) =>
      createLivesyncClient(config, options),
  ) {
    this.dfm = clientFactory(couchdb, { requireExistingSalt: true })
  }

  start(): ResultAsync<void, LiveVaultStartupError> {
    const phase: { kind: LiveVaultStartupKind } = { kind: 'connection' }
    return ResultAsync.fromPromise(
      this.initialize(phase),
      (cause) => new LiveVaultStartupError(phase.kind, cause),
    )
  }

  get canWrite(): boolean {
    return this.writeSafe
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

  private async initialize(phase: {
    kind: LiveVaultStartupKind
  }): Promise<void> {
    await waitForLivesyncReady(
      this.dfm.ready.promise,
      30_000,
      (timeoutMs) =>
        new Error(
          `timed out after ${timeoutMs.toString()}ms waiting for CouchDB`,
        ),
    )
    phase.kind = 'database_info'
    const { update_seq: sequence } =
      await this.dfm.liveSyncLocalDB.localDatabase.info()
    this.lastSequence = sequence
    this.watchChanges(sequence)
    phase.kind = 'document_enumeration'
    const initialRefreshes: Promise<string | undefined>[] = []
    const missingStartupPaths: string[] = []
    const collectInitialRefreshes = async (): Promise<void> => {
      const missingPaths = (await Promise.all(initialRefreshes)).filter(
        (path): path is string => path !== undefined,
      )
      missingStartupPaths.push(...missingPaths)
      initialRefreshes.length = 0
    }
    for await (const file of this.dfm.enumerateAllNormalDocs({
      metaOnly: false,
    })) {
      if (file === false) continue
      const path = file.path
      if (path.length === 0 || file.deleted === true || file.type !== 'plain') {
        continue
      }
      const idResult = await ResultAsync.fromPromise(
        this.dfm.path2id(path),
        toError,
      )
      const id = idResult.match(
        (value) => value,
        (error) => {
          this.logger.error('mcp_index_initial_id_failed', {
            kind: classifyErrorKind(error),
          })
          return undefined
        },
      )
      if (id === undefined) continue
      this.pathsById.set(id, path)
      if (isMarkdownPath(path)) {
        initialRefreshes.push(
          this.refreshDuringStartup(id, {
            path,
            data: file.data,
          }),
        )
        if (initialRefreshes.length === INITIAL_REFRESH_BATCH_SIZE)
          await collectInitialRefreshes()
      }
    }
    await collectInitialRefreshes()
    await this.checkStartupDocumentIds(missingStartupPaths)
    phase.kind = 'document_indexing'
    this.loading = false
    const pending = [...this.pendingIds]
    this.pendingIds.clear()
    for (const [id, path] of pending) {
      if (path !== undefined && !this.pathsById.has(id)) {
        this.pathsById.set(id, path)
      }
      await this.refreshDuringStartup(id)
    }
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
        this.pendingIds.set(
          change.id,
          change.doc?.path ?? this.pendingIds.get(change.id),
        )
        return
      }
      if (!this.pathsById.has(change.id) && change.doc?.path !== undefined) {
        this.pathsById.set(change.id, change.doc.path)
      }
      void this.queueRefresh(change.id).then(
        (result) =>
          result.match(
            () => undefined,
            (error) => {
              this.logger.error('mcp_index_change_failed', {
                kind: classifyErrorKind(error),
              })
            },
          ),
        (cause: unknown) => {
          this.logger.error('mcp_index_change_failed', {
            kind: classifyErrorKind(cause),
          })
        },
      )
    })
    feed.on('error', (error) => {
      this.logger.error('mcp_changes_feed_failed', {
        kind: classifyErrorKind(error),
      })
      feed.cancel()
      if (this.reconnectTimer !== undefined || this.closed) return
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined
        this.watchChanges()
      }, 10_000)
    })
  }

  private async refresh(
    id: string,
  ): Promise<NeverthrowResult<RefreshOutcome, Error>> {
    const previousPath = this.pathsById.get(id)
    const entryResult = await ResultAsync.fromPromise(
      this.dfm.getById(id),
      (cause: unknown) => cause,
    )
    if (entryResult.isErr()) {
      if (isMissingDocumentError(entryResult.error)) {
        this.removeMissingDocument(id, previousPath)
        return ok('missing')
      }
      return err(toError(entryResult.error))
    }
    const entry = entryResult.value
    if (entry === false) {
      this.removeMissingDocument(id, previousPath)
      return ok('missing')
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
      return ok('present')
    }
    this.pathsById.set(id, path)
    this.index.upsert(path, entry.data.join(''), entry._rev)
    return ok('present')
  }

  private removeMissingDocument(
    id: string,
    previousPath: string | undefined,
  ): void {
    if (previousPath !== undefined) this.index.delete(previousPath)
    this.pathsById.delete(id)
  }

  private async refreshDuringStartup(
    id: string,
    fallback?: { readonly path: string; readonly data: readonly string[] },
  ): Promise<string | undefined> {
    const result = await ResultAsync.fromPromise(
      this.refresh(id),
      toError,
    ).andThen((refreshResult) => refreshResult)
    return result.match(
      (outcome) => {
        if (fallback === undefined || outcome !== 'missing') return undefined
        this.pathsById.set(id, fallback.path)
        this.index.upsert(fallback.path, fallback.data.join(''))
        return fallback.path
      },
      (error) => {
        this.logger.error('mcp_index_initial_refresh_failed', {
          kind: classifyErrorKind(error),
        })
        if (fallback !== undefined) {
          this.pathsById.set(id, fallback.path)
          this.index.upsert(fallback.path, fallback.data.join(''))
        }
        return undefined
      },
    )
  }

  private async checkStartupDocumentIds(
    missingStartupPaths: readonly string[],
  ): Promise<void> {
    if (missingStartupPaths.length === 0) return

    const pathsToCheck = new Set(missingStartupPaths)
    const existingPaths = new Set<string>()
    const result = await ResultAsync.fromPromise(
      (async () => {
        for await (const file of this.dfm.enumerateAllNormalDocs({
          metaOnly: true,
        })) {
          if (
            file !== false &&
            file.deleted !== true &&
            file.type === 'plain' &&
            pathsToCheck.has(file.path)
          ) {
            existingPaths.add(file.path)
            pathsToCheck.delete(file.path)
            if (pathsToCheck.size === 0) break
          }
        }
      })(),
      toError,
    )

    result.match(
      () => {
        let mismatchCount = 0
        for (const path of missingStartupPaths) {
          if (existingPaths.has(path)) {
            mismatchCount += 1
          } else {
            this.logger.error('mcp_index_initial_refresh_failed', {
              kind: 'not_found',
            })
          }
        }
        if (mismatchCount === 0) return
        this.writeSafe = false
        this.logger.error('mcp_livesync_settings_mismatch', {
          kind: 'document_id_mismatch',
          count: mismatchCount,
        })
      },
      (error) => {
        if (existingPaths.size > 0) {
          this.writeSafe = false
          this.logger.error('mcp_livesync_settings_mismatch', {
            kind: 'document_id_mismatch',
            count: existingPaths.size,
          })
        }
        this.logger.error('mcp_index_initial_id_check_failed', {
          kind: classifyErrorKind(error),
        })
      },
    )
  }

  private queueRefresh(
    id: string,
  ): Promise<NeverthrowResult<RefreshOutcome, Error>> {
    const previous = this.refreshQueues.get(id)
    const refresh =
      previous === undefined
        ? this.refresh(id)
        : previous.then(
            () => this.refresh(id),
            () => this.refresh(id),
          )
    this.refreshQueues.set(id, refresh)
    const clearQueue = (): void => {
      if (this.refreshQueues.get(id) === refresh) {
        this.refreshQueues.delete(id)
      }
    }
    void refresh.then(clearQueue, clearQueue)
    return refresh
  }
}
