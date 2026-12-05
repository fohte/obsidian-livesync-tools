import { describe, expect, it } from 'vitest'

import type { NoteEdit } from '#write-service'
import { createWriter, MemoryBackend } from '#write-service.test-utils'

const applyNoteEdits = async (content: string, edits: readonly NoteEdit[]) => {
  const backend = new MemoryBackend()
  backend.files.set('Notes/Entry.md', {
    content: Buffer.from(content),
    rev: '1-test',
  })
  const { writer } = createWriter(backend)
  const result = await writer.write({
    kind: 'update_edits',
    path: 'Notes/Entry.md',
    rev: '1-test',
    edits,
  })

  return {
    result: result.match(
      (value) => value,
      (error) => ({ error: error.message }),
    ),
    saved: backend.files.get('Notes/Entry.md')?.content.toString('utf8'),
    writes: backend.writes,
  }
}

describe('NoteWriter edits', () => {
  it('applies ordered exact and RE2 edits and reports replacement counts', async () => {
    expect(
      await applyNoteEdits('red blue blue', [
        { old_text: 'red', new_text: 'green' },
        {
          old_text: '(blue)',
          new_text: '[$1]',
          regex: true,
          replace_all: true,
        },
      ]),
    ).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [1, 2],
        afterSnapshot: 'succeeded',
      },
      saved: 'green [blue] [blue]',
      writes: 1,
    })
  })

  it('replaces a regex match after a surrogate pair', async () => {
    expect(
      await applyNoteEdits('😀x', [
        { old_text: 'x', new_text: 'Y', regex: true },
      ]),
    ).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [1],
        afterSnapshot: 'succeeded',
      },
      saved: '😀Y',
      writes: 1,
    })
  })

  it('replaces all regex matches after surrogate pairs', async () => {
    expect(
      await applyNoteEdits('😀x😀x', [
        { old_text: 'x', new_text: 'Y', regex: true, replace_all: true },
      ]),
    ).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [2],
        afterSnapshot: 'succeeded',
      },
      saved: '😀Y😀Y',
      writes: 1,
    })
  })

  it('replaces successive astral matches in replace_all mode', async () => {
    expect(
      await applyNoteEdits('😀😀', [
        { old_text: '.', new_text: 'X', regex: true, replace_all: true },
      ]),
    ).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [2],
        afterSnapshot: 'succeeded',
      },
      saved: 'XX',
      writes: 1,
    })
  })

  it('counts successive astral matches in exact-once mode', async () => {
    expect(
      await applyNoteEdits('😀😀', [
        { old_text: '.', new_text: 'X', regex: true },
      ]),
    ).toEqual({
      result: { error: 'edit must match exactly once' },
      saved: '😀😀',
      writes: 0,
    })
  })

  it('follows JavaScript replacement behavior for zero-width matches', async () => {
    expect(
      await applyNoteEdits('baa', [
        { old_text: 'a*', new_text: 'X', regex: true, replace_all: true },
      ]),
    ).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [3],
        afterSnapshot: 'succeeded',
      },
      saved: 'XbXX',
      writes: 1,
    })
  })

  it('includes a terminal zero-width match after a non-empty match', async () => {
    expect(
      await applyNoteEdits('ab', [
        { old_text: 'b*', new_text: 'X', regex: true, replace_all: true },
      ]),
    ).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [3],
        afterSnapshot: 'succeeded',
      },
      saved: 'XaXX',
      writes: 1,
    })
  })

  it('keeps zero-width replacement positions after astral text', async () => {
    expect(
      await applyNoteEdits('😀aa😀', [
        { old_text: 'a*', new_text: 'X', regex: true, replace_all: true },
      ]),
    ).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [4],
        afterSnapshot: 'succeeded',
      },
      saved: 'X😀XX😀X',
      writes: 1,
    })
  })

  it('inserts around a surrogate pair at zero-width matches', async () => {
    expect(
      await applyNoteEdits('😀', [
        { old_text: '^|$', new_text: '|', regex: true, replace_all: true },
      ]),
    ).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [2],
        afterSnapshot: 'succeeded',
      },
      saved: '|😀|',
      writes: 1,
    })
  })

  it('inserts at each line start for a multiline zero-width match', async () => {
    expect(
      await applyNoteEdits('alpha\nbeta', [
        {
          old_text: '(?m)^',
          new_text: '- ',
          regex: true,
          replace_all: true,
        },
      ]),
    ).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [2],
        afterSnapshot: 'succeeded',
      },
      saved: '- alpha\n- beta',
      writes: 1,
    })
  })

  it('allows one zero-width match without replace_all', async () => {
    expect(
      await applyNoteEdits('😀', [
        { old_text: '^', new_text: '|', regex: true },
      ]),
    ).toEqual({
      result: {
        path: 'Notes/Entry.md',
        rev: '2-test',
        replacements: [1],
        afterSnapshot: 'succeeded',
      },
      saved: '|😀',
      writes: 1,
    })
  })

  it('requires a zero-width regex to match exactly once without replace_all', async () => {
    expect(
      await applyNoteEdits('blue', [
        { old_text: 'x*', new_text: '|', regex: true },
      ]),
    ).toEqual({
      result: { error: 'edit must match exactly once' },
      saved: 'blue',
      writes: 0,
    })
  })
})
