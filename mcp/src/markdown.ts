const titleFromPath = (path: string): string => {
  const name = path.split('/').at(-1) ?? path
  return name.replace(/\.(?:md|markdown)$/i, '')
}

export const isMarkdownPath = (path: string): boolean =>
  /\.(?:md|markdown)$/iu.test(path)

const parseFrontmatter = (
  content: string,
): {
  readonly body: string
  readonly title: string | undefined
  readonly tags: string[]
} => {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content)
  if (!match) return { body: content, title: undefined, tags: [] }

  let title: string | undefined
  const tags: string[] = []
  let inTagList = false
  for (const line of (match[1] ?? '').split(/\r?\n/u)) {
    const titleMatch = /^title:\s*(.*?)\s*$/u.exec(line)
    if (titleMatch) {
      title = unquote(titleMatch[1] ?? '')
      inTagList = false
      continue
    }
    const tagMatch = /^tags:\s*(.*?)\s*$/u.exec(line)
    if (tagMatch) {
      const value = tagMatch[1] ?? ''
      inTagList = value.length === 0
      if (value.startsWith('[') && value.endsWith(']')) {
        tags.push(...value.slice(1, -1).split(',').map(unquote))
      } else if (value.length > 0) {
        tags.push(unquote(value))
      }
      continue
    }
    const listTag = /^\s+-\s*(.*?)\s*$/u.exec(line)
    if (inTagList && listTag) {
      tags.push(unquote(listTag[1] ?? ''))
    } else if (line.length > 0 && !/^\s/u.test(line)) {
      inTagList = false
    }
  }
  return {
    body: content.slice(match[0].length),
    title: title === undefined || title.length === 0 ? undefined : title,
    tags: tags.map(normalizeTag).filter((tag) => tag.length > 0),
  }
}

const unquote = (value: string): string =>
  value.replace(/^['"]|['"]$/gu, '').trim()

const normalizeTag = (tag: string): string => tag.replace(/^#/u, '').trim()

export interface ParsedMarkdown {
  readonly title: string
  readonly body: string
  readonly tags: readonly string[]
}

export const parseMarkdown = (
  path: string,
  content: string,
): ParsedMarkdown => {
  const frontmatter = parseFrontmatter(content)
  const tags = new Set(frontmatter.tags)
  for (const match of frontmatter.body.matchAll(
    /(?:^|\s)#([\p{L}\p{N}_/-]+)/gu,
  )) {
    const tag = normalizeTag(match[1] ?? '')
    if (tag.length > 0) tags.add(tag)
  }
  return {
    title: frontmatter.title ?? titleFromPath(path),
    body: frontmatter.body,
    tags: [...tags].sort((a, b) => a.localeCompare(b)),
  }
}

export const createSnippet = (
  content: string,
  terms: readonly string[],
  maxLength = 240,
): string => {
  const lower = content.toLocaleLowerCase()
  const positions = terms
    .map((term) => lower.indexOf(term.toLocaleLowerCase()))
    .filter((position) => position >= 0)
  const position = positions.length > 0 ? Math.min(...positions) : 0
  const start = Math.max(0, position - Math.floor(maxLength / 3))
  const end = Math.min(content.length, start + maxLength)
  const excerpt = content.slice(start, end).trim()
  return `${start > 0 ? '…' : ''}${excerpt}${end < content.length ? '…' : ''}`
}
