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
})
