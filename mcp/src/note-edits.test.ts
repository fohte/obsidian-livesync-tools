import { describe, expect, it } from 'vitest'

import { createWriter, MemoryBackend } from '#write-service.test-utils'

describe('NoteWriter edits', () => {
  it('applies ordered exact and RE2 edits and reports replacement counts', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('red blue blue'),
      rev: '1-test',
    })
    const { writer } = createWriter(backend)
    const result = await writer.write({
      kind: 'update_edits',
      path: 'Notes/Entry.md',
      rev: '1-test',
      edits: [
        { old_text: 'red', new_text: 'green' },
        {
          old_text: '(blue)',
          new_text: '[$1]',
          regex: true,
          replace_all: true,
        },
      ],
    })

    const output = () => ({
      result: result._unsafeUnwrap(),
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
    })

    expect(output()).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [1, 2],
        afterSnapshot: 'succeeded',
      },
      saved: 'green [blue] [blue]',
    })
  })

  it('replaces a regex match after a surrogate pair', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('😀x'),
      rev: '1-test',
    })
    const { writer } = createWriter(backend)
    const result = await writer.write({
      kind: 'update_edits',
      path: 'Notes/Entry.md',
      rev: '1-test',
      edits: [{ old_text: 'x', new_text: 'Y', regex: true }],
    })

    const output = () => ({
      result: result._unsafeUnwrap(),
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
    })

    expect(output()).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [1],
        afterSnapshot: 'succeeded',
      },
      saved: '😀Y',
    })
  })

  it('replaces all regex matches after surrogate pairs', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('😀x😀x'),
      rev: '1-test',
    })
    const { writer } = createWriter(backend)
    const result = await writer.write({
      kind: 'update_edits',
      path: 'Notes/Entry.md',
      rev: '1-test',
      edits: [{ old_text: 'x', new_text: 'Y', regex: true, replace_all: true }],
    })

    const output = () => ({
      result: result._unsafeUnwrap(),
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
    })

    expect(output()).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [2],
        afterSnapshot: 'succeeded',
      },
      saved: '😀Y😀Y',
    })
  })

  it('replaces zero-width matches without repeating a terminal empty match', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('baa'),
      rev: '1-test',
    })
    const { writer } = createWriter(backend)
    const result = await writer.write({
      kind: 'update_edits',
      path: 'Notes/Entry.md',
      rev: '1-test',
      edits: [
        { old_text: 'a*', new_text: 'X', regex: true, replace_all: true },
      ],
    })

    const output = () => ({
      result: result._unsafeUnwrap(),
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
    })

    expect(output()).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [2],
        afterSnapshot: 'succeeded',
      },
      saved: 'XbX',
    })
  })

  it('inserts around a surrogate pair at zero-width matches', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('😀'),
      rev: '1-test',
    })
    const { writer } = createWriter(backend)
    const result = await writer.write({
      kind: 'update_edits',
      path: 'Notes/Entry.md',
      rev: '1-test',
      edits: [
        {
          old_text: '^|$',
          new_text: '|',
          regex: true,
          replace_all: true,
        },
      ],
    })

    const output = () => ({
      result: result._unsafeUnwrap(),
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
    })

    expect(output()).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [2],
        afterSnapshot: 'succeeded',
      },
      saved: '|😀|',
    })
  })

  it('inserts at each line start for a multiline zero-width match', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('alpha\nbeta'),
      rev: '1-test',
    })
    const { writer } = createWriter(backend)
    const result = await writer.write({
      kind: 'update_edits',
      path: 'Notes/Entry.md',
      rev: '1-test',
      edits: [
        {
          old_text: '(?m)^',
          new_text: '- ',
          regex: true,
          replace_all: true,
        },
      ],
    })

    const output = () => ({
      result: result._unsafeUnwrap(),
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
    })

    expect(output()).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [2],
        afterSnapshot: 'succeeded',
      },
      saved: '- alpha\n- beta',
    })
  })

  it('allows one zero-width match without replace_all', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('😀'),
      rev: '1-test',
    })
    const { writer } = createWriter(backend)
    const result = await writer.write({
      kind: 'update_edits',
      path: 'Notes/Entry.md',
      rev: '1-test',
      edits: [{ old_text: '^', new_text: '|', regex: true }],
    })

    const output = () => ({
      result: result._unsafeUnwrap(),
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
    })

    expect(output()).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [1],
        afterSnapshot: 'succeeded',
      },
      saved: '|😀',
    })
  })

  it('requires a zero-width regex to match exactly once without replace_all', async () => {
    const backend = new MemoryBackend()
    backend.files.set('Notes/Entry.md', {
      content: Buffer.from('blue'),
      rev: '1-test',
    })
    const { writer } = createWriter(backend)
    const result = await writer.write({
      kind: 'update_edits',
      path: 'Notes/Entry.md',
      rev: '1-test',
      edits: [{ old_text: 'x*', new_text: '|', regex: true }],
    })

    const output = () => ({
      error: result.isErr() ? result.error.message : undefined,
      saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
      writes: backend.writes,
    })

    expect(output()).toEqual({
      error: 'edit must match exactly once',
      saved: 'blue',
      writes: 0,
    })
  })
})
