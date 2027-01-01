// Type declarations for the esbuild-generated bundle produced by
// `scripts/build-vendor.mjs`. The bundle wraps the
// `DirectFileManipulator` from `vrtmrz/livesync-bridge` (vendored as a git
// submodule under `vendor/livesync-bridge`).
declare module '*/vendor-dist/direct-file-manipulator.mjs' {
  interface NoteMeta {
    readonly _id: string
    readonly _rev: string
    readonly path: string
    readonly deleted?: boolean
    /** "plain" for UTF-8 text, "newnote" for base64-encoded binary. */
    readonly type?: string
  }

  export class DirectFileManipulator {
    readonly liveSyncLocalDB: {
      // Yields note metadata in the document ID range, without reading chunks.
      findEntries(
        startKey: string,
        endKey: string,
        opt: Record<string, never>,
      ): AsyncIterable<NoteMeta>
      readonly localDatabase: {
        put(
          doc: { _id: string; _rev?: string },
          options?: { force?: boolean },
        ): Promise<unknown>
        changes(options: {
          since: string | number
          include_docs: true
          live: true
          selector: Record<string, unknown>
        }): {
          on(
            event: 'change',
            listener: (change: {
              readonly id: string
              readonly seq: string | number
              readonly deleted?: boolean
              readonly doc?: {
                readonly path?: string
                readonly deleted?: boolean
              }
            }) => void,
          ): this
          on(event: 'error', listener: (error: Error) => void): this
          cancel(): void
        }
        info(): Promise<{ readonly update_seq: string | number }>
      }
      deleteDBEntry(path: string, options?: { rev?: string }): Promise<boolean>
    }
    // Resolves once the underlying PouchDB instance has connected; methods
    // like enumerateAllNormalDocs() throw if called before this resolves.
    readonly ready: { promise: Promise<void> }
    $$path2id(path: string, prefix?: string): Promise<string>
    path2id(path: string, prefix?: string): Promise<string>
    get(
      path: string,
      metaOnly?: boolean,
    ): Promise<
      | false
      | {
          data: string[]
          type?: string
          deleted?: boolean
        }
    >
    getById(
      id: string,
      metaOnly?: boolean,
    ): Promise<
      | false
      | {
          path: string
          _rev?: string
          data: string[]
          type?: string
          deleted?: boolean
        }
    >
    rawGet<T>(id: string): Promise<false | T>
    getReplicationPBKDF2Salt(
      setting: unknown,
      refresh?: boolean,
    ): Promise<Uint8Array>
    putSyncParameters(setting: unknown, params: unknown): Promise<boolean>
    put(
      path: string,
      data: Blob,
      info: { ctime: number; mtime: number; size: number },
      type?: 'newnote' | 'plain',
    ): Promise<boolean>
    delete(path: string): Promise<boolean>
    constructor(options: {
      url: string
      username: string
      password: string
      passphrase: string | undefined
      database: string
      obfuscatePassphrase: string | undefined
      customChunkSize?: number
      enableChunkSplitterV2?: boolean
      enableCompression?: boolean
      handleFilenameCaseSensitive?: boolean
    })
    enumerateAllNormalDocs(opt: { metaOnly: boolean }): AsyncIterable<
      | false
      | {
          _id: string
          path: string
          data: string[]
          deleted?: boolean
          /** "plain" for UTF-8 text, "newnote" for base64-encoded binary. */
          type?: string
        }
    >
    // Reads the chunks of exactly the revision described by `meta`.
    getByMeta(
      meta: NoteMeta,
    ): Promise<{ readonly data: string[]; readonly type?: string }>
    close(): Promise<void>
    // Stub that unconditionally throws "Method not implemented." in CLI
    // usage (there is no replicator); see vault-fetcher.ts for why it gets
    // overwritten right after construction.
    $$getReplicator: () => unknown
  }
}
