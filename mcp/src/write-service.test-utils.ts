import type { ExcludeConfig } from 'livesync/config'
import { err, ok, type Result as NeverthrowResult } from 'neverthrow'

import { VaultIndex } from '#vault-index'
import {
  NoteWriter,
  type VaultRead,
  type VaultWriteBackend,
} from '#write-service'

export class MemoryBackend implements VaultWriteBackend {
  readonly files = new Map<string, { content: Buffer; rev: string }>()
  writes = 0

  read(path: string): Promise<NeverthrowResult<VaultRead, Error>> {
    const file = this.files.get(path)
    return Promise.resolve(
      ok<VaultRead>({
        content: file?.content,
        rev: file?.rev,
      }),
    )
  }

  put(path: string, content: Buffer, expectedRevision: string | undefined) {
    const existing = this.files.get(path)
    if (existing?.rev !== expectedRevision) {
      return Promise.resolve(err(new Error('revision conflict')))
    }
    this.writes += 1
    this.files.set(path, {
      content,
      rev: existing === undefined ? '1-test' : '2-test',
    })
    return Promise.resolve(ok(true))
  }
}

export const defaultExclude: ExcludeConfig = { paths: [], secretPatterns: [] }
export const snapshotResponse = (): Response =>
  new Response(JSON.stringify({ ok: true }), { status: 200 })

export const createWriter = (
  backend: VaultWriteBackend = new MemoryBackend(),
  exclude = defaultExclude,
  fetcher: typeof fetch = () => Promise.resolve(snapshotResponse()),
  handleFilenameCaseSensitive = false,
) => {
  const events: { readonly event: string; readonly fields: unknown }[] = []
  const index = new VaultIndex(exclude)
  const writer = new NoteWriter({
    backend,
    exclude,
    handleFilenameCaseSensitive,
    snapshotUrl: 'http://backup.example.invalid/snapshots',
    index,
    logger: {
      error: (event, fields) => events.push({ event, fields }),
    },
    fetcher,
  })
  return { writer, backend, index, events }
}
