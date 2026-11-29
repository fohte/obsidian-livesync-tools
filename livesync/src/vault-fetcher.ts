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

export interface VaultFetcher {
  fetchAll(): AsyncIterable<VaultFile>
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

  async *fetchAll(): AsyncIterable<VaultFile> {
    // DirectFileManipulator connects to CouchDB asynchronously in its
    // constructor; enumerateAllNormalDocs() throws if called beforehand.
    await waitForLivesyncReady(
      this.dfm.ready.promise,
      READY_TIMEOUT_MS,
      (timeoutMs) =>
        new VaultFetcherTimeoutError(
          `timed out after ${timeoutMs.toString()}ms waiting for the CouchDB connection to become ready`,
        ),
    )
    // eslint-disable-next-line no-restricted-syntax -- interop boundary: enumerateAllNormalDocs() is a throwing third-party async generator
    try {
      for await (const entry of this.dfm.enumerateAllNormalDocs({
        metaOnly: false,
      })) {
        if (entry === false) continue
        const path = entry.path
        if (path.length === 0 || entry.deleted === true) continue
        if (entry.type === BINARY_ENTRY_TYPE) {
          yield {
            path,
            content: {
              kind: 'binary',
              bytes: Buffer.concat(
                entry.data.map((chunk) => Buffer.from(chunk, 'base64')),
              ),
            },
          }
        } else if (entry.type === TEXT_ENTRY_TYPE) {
          yield { path, content: { kind: 'text', text: entry.data.join('') } }
        }
        // Other entry types (legacy, internal, etc.) are skipped.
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
      // eslint-disable-next-line no-restricted-syntax -- interop boundary: VaultFetcher's contract is a throwing async iterable, so unrelated failures propagate unchanged
      throw cause
    }
  }

  async close(): Promise<void> {
    await this.dfm.close()
  }
}
