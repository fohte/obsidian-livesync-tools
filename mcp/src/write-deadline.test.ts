import type { Result } from 'neverthrow'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { NoteWriterError, type NoteWriteResult } from '#write-service'
import {
  createWriter,
  defaultExclude,
  deferred,
  MemoryBackend,
  savedNotes,
  SlowPutBackend,
  snapshotResponse,
} from '#write-service.test-utils'

const outcome = (result: Result<NoteWriteResult, Error>): string =>
  result.match(
    () => 'saved',
    (error) => (error instanceof NoteWriterError ? error.code : error.message),
  )

const create = (name: string) =>
  ({ kind: 'create', path: `Notes/${name}.md`, content: name }) as const

const update = {
  kind: 'update_content',
  path: 'Notes/Existing.md',
  rev: '1-test',
  content: 'replacement',
} as const

const withExistingNote = <T extends MemoryBackend>(backend: T): T => {
  backend.files.set('Notes/Existing.md', {
    content: Buffer.from('original'),
    rev: '1-test',
  })
  return backend
}

describe('NoteWriter deadline', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('saves consecutive and simultaneous notes while after snapshots are still running', async () => {
    const fetcher: typeof fetch = () => new Promise<Response>(() => undefined)
    const backend = new MemoryBackend()
    const { writer } = createWriter(backend, defaultExclude, fetcher)

    const first = await writer.write(create('First'))
    const second = await writer.write(create('Second'))
    const simultaneous = await Promise.all([
      writer.write(create('Third')),
      writer.write(create('Fourth')),
    ])

    const output = () => ({
      outcomes: [first, second, ...simultaneous].map(outcome),
      notes: savedNotes(backend),
    })

    expect(output()).toEqual({
      outcomes: ['saved', 'saved', 'saved', 'saved'],
      notes: {
        'Notes/First.md': 'First',
        'Notes/Second.md': 'Second',
        'Notes/Third.md': 'Third',
        'Notes/Fourth.md': 'Fourth',
      },
    })
  })

  it('reports an unknown outcome during put and cancels the write queued behind it', async () => {
    const backend = new SlowPutBackend()
    const { writer, events } = createWriter(backend)
    let settled = 0
    const writes = [create('Slow'), create('Queued')].map((request) =>
      writer.write(request).then((result) => {
        settled += 1
        return outcome(result)
      }),
    )
    await vi.advanceTimersByTimeAsync(49_999)
    const settledBeforeDeadline = settled
    await vi.advanceTimersByTimeAsync(1)
    const outcomes = await Promise.all(writes)
    const following = writer.write(create('Following'))
    await vi.advanceTimersByTimeAsync(0)
    const notesBeforeRelease = savedNotes(backend)
    backend.release()
    const followingOutcome = outcome(await following)
    await vi.runAllTimersAsync()

    const output = () => ({
      settledBeforeDeadline,
      outcomes,
      notesBeforeRelease,
      followingOutcome,
      notes: savedNotes(backend),
      events,
    })

    expect(output()).toEqual({
      settledBeforeDeadline: 0,
      outcomes: ['write_outcome_unknown', 'write_timed_out'],
      notesBeforeRelease: {},
      followingOutcome: 'saved',
      notes: { 'Notes/Slow.md': 'Slow', 'Notes/Following.md': 'Following' },
      events: [
        {
          event: 'mcp_write_deadline_exceeded',
          fields: { kind: 'after_put' },
        },
        {
          event: 'mcp_write_deadline_exceeded',
          fields: { kind: 'before_put' },
        },
      ],
    })
  })

  it('cancels a write waiting for its before snapshot and never puts it', async () => {
    const before = deferred<Response>()
    const signals: AbortSignal[] = []
    // Ignores the abort signal so that the snapshot can still succeed late.
    const fetcher: typeof fetch = (_input, init) => {
      if (init?.signal) signals.push(init.signal)
      return signals.length === 1
        ? before.promise
        : Promise.resolve(snapshotResponse())
    }
    const backend = withExistingNote(new MemoryBackend())
    const { writer } = createWriter(backend, defaultExclude, fetcher)
    const stuck = writer.write(update)
    await vi.advanceTimersByTimeAsync(30_000)
    const queued = writer.write(create('Queued'))
    await vi.advanceTimersByTimeAsync(20_000)
    const outcomes = [outcome(await stuck), outcome(await queued)]
    const aborted = signals[0]?.aborted
    before.resolve(snapshotResponse())
    await vi.runAllTimersAsync()

    const output = () => ({
      outcomes,
      aborted,
      notes: savedNotes(backend),
      writes: backend.writes,
    })

    expect(output()).toEqual({
      outcomes: ['write_timed_out', 'saved'],
      aborted: true,
      notes: { 'Notes/Existing.md': 'original', 'Notes/Queued.md': 'Queued' },
      writes: 1,
    })
  })
})
