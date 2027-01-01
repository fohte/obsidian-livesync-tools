import type { CouchDbConfig } from '#config'
import { BoundaryError } from '#errors'
import { createLivesyncClient, waitForLivesyncReady } from '#livesync-client'

type VaultFileContent =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'binary'; readonly bytes: Buffer }

export interface VaultFile {
  readonly path: string
  readonly content: VaultFileContent
}

export interface VaultNote {
  readonly path: string
  readonly id: string
  readonly rev: string
  read(): Promise<VaultFile>
}

export interface VaultFetcher {
  listNotes(): AsyncIterable<VaultNote>
  close(): Promise<void>
}

// Self-hosted LiveSync entry types (see livesync-bridge common/types.ts):
// - "plain"   → text file (data is UTF-8 string chunks)
// - "newnote" → binary file (data is base64 chunks)
const TEXT_ENTRY_TYPE = 'plain'
const BINARY_ENTRY_TYPE = 'newnote'

// DirectFileManipulatorV2.ts's constructor never calls `ready.reject()` on a
// connection failure, so an unbounded await would hang forever instead of
// surfacing through the normal error-logging path.
const READY_TIMEOUT_MS = 30_000

// The same ID ranges, in the same order, as enumerateAllNormalDocs(). Its
// `metaOnly: true` mode yields nothing, so the ranges are walked here.
const NOTE_ID_RANGES: readonly (readonly [string, string])[] = [
  ['', 'h:'],
  ['h:\u{10ffff}', 'i:'],
  ['i:\u{10ffff}', 'ix:'],
  ['ix:\u{10ffff}', 'ps:'],
  ['ps:\u{10ffff}', '\u{10ffff}'],
]

export class VaultFetcherTimeoutError extends Error {
  override readonly name = 'VaultFetcherTimeoutError'
}

// DirectFileManipulatorV2's getByMeta() throws this exact message (with the
// file path appended) whenever it fails to fully load a document — most
// commonly because a chunk never arrived, but also for other
// DirectFileManipulatorV2/EntryManager read failures. There is no
// structured field for the path, so it has to be parsed out of the message.
const CORRUPTED_DOCUMENT_PREFIX = 'Corrupted document: '

// The DirectFileManipulator/ChunkFetcher stack doesn't expose the missing
// chunk case as a Result; wrap it at this interop boundary so callers get a
// domain error that identifies which file failed instead of a bare Error.
export class MissingChunkError extends BoundaryError {
  constructor(
    public readonly path: string,
    cause: unknown,
  ) {
    super(`missing chunk(s), cannot back up file: ${path}`, cause)
  }
}

export class LivesyncVaultFetcher implements VaultFetcher {
  private readonly dfm: ReturnType<typeof createLivesyncClient>

  constructor(config: CouchDbConfig) {
    this.dfm = createLivesyncClient(config, { requireExistingSalt: true })
  }

  async *listNotes(): AsyncIterable<VaultNote> {
    // DirectFileManipulator connects to CouchDB asynchronously in its
    // constructor; reading before it is ready throws.
    await waitForLivesyncReady(
      this.dfm.ready.promise,
      READY_TIMEOUT_MS,
      (timeoutMs) =>
        new VaultFetcherTimeoutError(
          `timed out after ${timeoutMs.toString()}ms waiting for the CouchDB connection to become ready`,
        ),
    )
    for (const [startKey, endKey] of NOTE_ID_RANGES) {
      for await (const meta of this.dfm.liveSyncLocalDB.findEntries(
        startKey,
        endKey,
        {},
      )) {
        const { path, type } = meta
        if (path.length === 0 || meta.deleted === true) continue
        // Other entry types (legacy, internal, etc.) are skipped.
        if (type !== TEXT_ENTRY_TYPE && type !== BINARY_ENTRY_TYPE) continue
        yield {
          path,
          id: meta._id,
          rev: meta._rev,
          read: () => this.readNote(meta),
        }
      }
    }
  }

  private async readNote(
    meta: Parameters<LivesyncVaultFetcher['dfm']['getByMeta']>[0],
  ): Promise<VaultFile> {
    // eslint-disable-next-line no-restricted-syntax -- interop boundary: getByMeta() is a throwing third-party call
    try {
      const { data } = await this.dfm.getByMeta(meta)
      return {
        path: meta.path,
        content:
          meta.type === BINARY_ENTRY_TYPE
            ? {
                kind: 'binary',
                bytes: Buffer.concat(
                  data.map((chunk) => Buffer.from(chunk, 'base64')),
                ),
              }
            : { kind: 'text', text: data.join('') },
      }
    } catch (cause) {
      if (
        cause instanceof Error &&
        cause.message.startsWith(CORRUPTED_DOCUMENT_PREFIX)
      ) {
        // eslint-disable-next-line no-restricted-syntax -- interop boundary
        throw new MissingChunkError(
          cause.message.slice(CORRUPTED_DOCUMENT_PREFIX.length),
          cause,
        )
      }
      // eslint-disable-next-line no-restricted-syntax -- interop boundary: VaultNote.read() rejects like the underlying call, so unrelated failures propagate unchanged
      throw cause
    }
  }

  async close(): Promise<void> {
    await this.dfm.close()
  }
}
