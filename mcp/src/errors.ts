export class ConfigError extends Error {
  override readonly name = 'ConfigError'
}

export type LiveVaultStartupKind =
  'connection' | 'database_info' | 'document_enumeration' | 'document_indexing'

export class LiveVaultStartupError extends Error {
  override readonly name = 'LiveVaultStartupError'

  constructor(
    readonly kind: LiveVaultStartupKind,
    cause: unknown,
  ) {
    super(`LiveSync startup failed during ${kind}`, { cause })
  }
}
