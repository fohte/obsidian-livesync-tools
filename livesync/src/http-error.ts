export const hasHttpStatus = (cause: unknown, status: number): boolean =>
  typeof cause === 'object' &&
  cause !== null &&
  'status' in cause &&
  cause.status === status

export const isMissingDocumentError = (cause: unknown): boolean =>
  hasHttpStatus(cause, 404)
