import type { ExcludeConfig } from 'livesync/config'
import { ExcludeFilter } from 'livesync/exclude'

import { createSnippet, isMarkdownPath, parseMarkdown } from '#markdown'

export interface IndexedNote {
  readonly id: string
  readonly path: string
  readonly title: string
  readonly url: string
  readonly text: string
  readonly rev?: string
  readonly snippetSource: string
  readonly tags: readonly string[]
}

export interface SearchResult {
  readonly id: string
  readonly title: string
  readonly url: string
  readonly snippet: string
}

export interface ListedNote {
  readonly id: string
  readonly title: string
  readonly url: string
  readonly tags: readonly string[]
}

export interface ListedTag {
  readonly tag: string
  readonly count: number
}

const createNoteUrl = (path: string): string =>
  `obsidian://open?file=${encodeURIComponent(path)}`

const countOccurrences = (content: string, term: string): number => {
  let count = 0
  let position = 0
  while (position < content.length) {
    const match = content.indexOf(term, position)
    if (match < 0) break
    count += 1
    position = match + term.length
  }
  return count
}

export class VaultIndex {
  private readonly notes = new Map<string, IndexedNote>()
  private readonly pathsByCaseFoldedPath = new Map<string, Set<string>>()
  private readonly filter: ExcludeFilter

  constructor(exclude: ExcludeConfig) {
    this.filter = new ExcludeFilter(exclude)
  }

  upsert(path: string, content: string, rev?: string): void {
    if (!isMarkdownPath(path) || this.filter.isPathExcluded(path)) {
      this.delete(path)
      return
    }
    const safeContent = this.filter.scanContent(content).content
    const parsed = parseMarkdown(path, safeContent)
    this.notes.set(path, {
      id: path,
      path,
      title: parsed.title,
      url: createNoteUrl(path),
      text: safeContent,
      ...(rev === undefined ? {} : { rev }),
      snippetSource: parsed.body,
      tags: parsed.tags,
    })
    const foldedPath = path.toLowerCase()
    const paths =
      this.pathsByCaseFoldedPath.get(foldedPath) ?? new Set<string>()
    paths.add(path)
    this.pathsByCaseFoldedPath.set(foldedPath, paths)
  }

  delete(path: string): void {
    if (!this.notes.delete(path)) return
    const foldedPath = path.toLowerCase()
    const paths = this.pathsByCaseFoldedPath.get(foldedPath)
    paths?.delete(path)
    if (paths?.size === 0) this.pathsByCaseFoldedPath.delete(foldedPath)
  }

  search(query: string, limit = 10): readonly SearchResult[] {
    const terms = query
      .trim()
      .toLocaleLowerCase()
      .split(/\s+/u)
      .filter((term) => term.length > 0)
    if (terms.length === 0) return []

    return [...this.notes.values()]
      .map((note) => {
        const title = note.title.toLocaleLowerCase()
        const path = note.path.toLocaleLowerCase()
        const text = note.text.toLocaleLowerCase()
        const matchesAllTerms = terms.every(
          (term) =>
            title.includes(term) || path.includes(term) || text.includes(term),
        )
        const score = terms.reduce(
          (total, term) =>
            total +
            countOccurrences(title, term) * 10 +
            countOccurrences(path, term) * 5 +
            countOccurrences(text, term),
          0,
        )
        return { note, matchesAllTerms, score }
      })
      .filter(({ matchesAllTerms }) => matchesAllTerms)
      .sort(
        (a, b) => b.score - a.score || a.note.path.localeCompare(b.note.path),
      )
      .slice(0, limit)
      .map(({ note }) => ({
        id: note.id,
        title: note.title,
        url: note.url,
        snippet: createSnippet(note.snippetSource, terms),
      }))
  }

  fetch(id: string): IndexedNote | undefined {
    return this.notes.get(id)
  }

  findByPath(
    path: string,
    handleFilenameCaseSensitive: boolean,
  ): IndexedNote | undefined {
    if (handleFilenameCaseSensitive) return this.fetch(path)
    const paths = this.pathsByCaseFoldedPath.get(path.toLowerCase())
    if (paths === undefined) return undefined
    for (const indexedPath of paths) {
      const note = this.notes.get(indexedPath)
      if (note !== undefined) return note
    }
    return undefined
  }

  listNotes(offset = 0, limit = 100): readonly ListedNote[] {
    return [...this.notes.values()]
      .sort((a, b) => a.path.localeCompare(b.path))
      .slice(offset, offset + limit)
      .map(({ id, title, url, tags }) => ({ id, title, url, tags }))
  }

  listTags(): readonly ListedTag[] {
    const counts = new Map<string, number>()
    for (const note of this.notes.values()) {
      for (const tag of note.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1)
    }
    return [...counts]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([tag, count]) => ({ tag, count }))
  }
}
