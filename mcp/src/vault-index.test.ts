import { describe, expect, it } from 'vitest'

import { VaultIndex } from '#vault-index'

describe('VaultIndex', () => {
  it('keeps case-insensitive path lookup in sync with deletions', () => {
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    index.upsert('Notes/A.md', 'note content')
    const found = index.findByPath('notes/a.md', false)
    index.delete('Notes/A.md')
    const missing = index.findByPath('notes/a.md', false)
    index.upsert('Notes/A.md', 'restored note content')
    const restored = index.findByPath('notes/a.md', false)

    const output = (): unknown => ({
      foundPath: found?.path,
      missing,
      restoredPath: restored?.path,
    })

    expect(output()).toEqual({
      foundPath: 'Notes/A.md',
      missing: undefined,
      restoredPath: 'Notes/A.md',
    })
  })

  it('masks secret patterns in search snippets and fetched note text', () => {
    const index = new VaultIndex({
      paths: [],
      secretPatterns: ['token: [A-Za-z0-9]+'],
    })
    index.upsert(
      'Projects/Example.md',
      [
        '---',
        'title: Example project',
        'tags: [work, planning]',
        '---',
        'The deployment token: abc123 is private.',
      ].join('\n'),
      '1-test',
    )

    const result = (): unknown => ({
      search: index.search('deployment'),
      fetched: index.fetch('Projects/Example.md'),
    })

    expect(result()).toEqual({
      search: [
        {
          id: 'Projects/Example.md',
          title: 'Example project',
          url: 'obsidian://open?file=Projects%2FExample.md',
          snippet: 'The deployment ***REDACTED*** is private.',
        },
      ],
      fetched: {
        id: 'Projects/Example.md',
        path: 'Projects/Example.md',
        title: 'Example project',
        url: 'obsidian://open?file=Projects%2FExample.md',
        text: [
          '---',
          'title: Example project',
          'tags: [work, planning]',
          '---',
          'The deployment ***REDACTED*** is private.',
        ].join('\n'),
        rev: '1-test',
        snippetSource: 'The deployment ***REDACTED*** is private.',
        tags: ['planning', 'work'],
      },
    })
  })

  it('excludes configured paths and lists note tags', () => {
    const index = new VaultIndex({
      paths: ['Private/**'],
      secretPatterns: [],
    })
    index.upsert('Private/Hidden.md', 'hidden note #secret', '1-test')
    index.upsert('Public/Visible.md', 'visible note #daily', '1-test')

    const output = (): unknown => ({
      search: index.search('hidden'),
      notes: index.listNotes(),
      tags: index.listTags(),
    })

    expect(output()).toEqual({
      search: [],
      notes: [
        {
          id: 'Public/Visible.md',
          title: 'Visible',
          url: 'obsidian://open?file=Public%2FVisible.md',
          tags: ['daily'],
        },
      ],
      tags: [{ tag: 'daily', count: 1 }],
    })
  })

  it('ranks matches in titles and paths ahead of body-only matches', () => {
    const index = new VaultIndex({ paths: [], secretPatterns: [] })
    index.upsert('Notes/Body.md', 'A garden grows near the window.', '1-test')
    index.upsert('Gardens/Notes.md', 'A notebook for planting ideas.', '1-test')

    expect(index.search('garden')).toEqual([
      {
        id: 'Gardens/Notes.md',
        title: 'Notes',
        url: 'obsidian://open?file=Gardens%2FNotes.md',
        snippet: 'A notebook for planting ideas.',
      },
      {
        id: 'Notes/Body.md',
        title: 'Body',
        url: 'obsidian://open?file=Notes%2FBody.md',
        snippet: 'A garden grows near the window.',
      },
    ])
  })
})
