export const normalizeDocumentIdPath = (filename: string): string => {
  const pathParts = filename.split(':')
  const path = pathParts.pop() ?? ''
  const normalizedPath =
    path
      .replace(/([\\/])+/g, '/')
      .replace(/(^\/+|\/+$)/g, '')
      .replace(/[\u00a0\u202f]/g, ' ')
      .normalize('NFC') || '/'

  pathParts.push(normalizedPath)
  return pathParts.join(':')
}
