import type { ExcludeConfig } from 'livesync/config'
import { err, ok } from 'neverthrow'

import { VaultIndex } from '#vault-index'
import { NoteWriter } from '#write-service'

export type VaultWriteBackend = ConstructorParameters<
  typeof NoteWriter
>[0]['backend']

export class MemoryBackend implements VaultWriteBackend {
  readonly files = new Map<string, { content: Buffer; rev: string }>()
  writes = 0

  read(path: string): ReturnType<VaultWriteBackend['read']> {
    const file = this.files.get(path)
    return Promise.resolve(
      ok({
        content: file?.content,
        rev: file?.rev,
      }),
    )
  }

  put(
    path: string,
    content: Buffer,
    expectedRevision: string | undefined,
  ): ReturnType<VaultWriteBackend['put']> {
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
  const events: { readonly event: string; readonly fields?: unknown }[] = []
  const index = new VaultIndex(exclude)
  const writer = new NoteWriter({
    backend,
    exclude,
    handleFilenameCaseSensitive,
    snapshotUrl: 'http://backup.example.invalid/snapshots',
    index,
    logger: {
      error: (event, fields) => events.push({ event, fields }),
      info: (event) => events.push({ event }),
    },
    fetcher,
  })
  return { writer, backend, index, events }
}
