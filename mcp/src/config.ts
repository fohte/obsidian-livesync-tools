import type { CouchDbConfig, ExcludeConfig } from 'livesync/config'
import { err, ok, type Result as NeverthrowResult, Result } from 'neverthrow'

import { ConfigError } from '#errors'

export interface McpConfig {
  readonly couchdb: CouchDbConfig
  readonly exclude: ExcludeConfig
  readonly writeEnabled: boolean
  readonly snapshotUrl: string | undefined
  readonly host: string
  readonly port: number
}

type EnvSource = Readonly<Record<string, string | undefined>>

const required = (
  env: EnvSource,
  key: string,
): NeverthrowResult<string, ConfigError> => {
  const value = env[key]
  return value === undefined || value.length === 0
    ? err(new ConfigError(`missing required env: ${key}`))
    : ok(value)
}

const optionalBool = (
  env: EnvSource,
  key: string,
  fallback: boolean,
): boolean => {
  const value = env[key]
  if (value === undefined || value === '') return fallback
  return value === 'true' || value === '1'
}

const optionalList = (env: EnvSource, key: string): string[] => {
  const value = env[key]
  if (value === undefined || value === '') return []
  return value
    .split(/\r?\n|,/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

export const loadMcpConfig = (
  env: EnvSource = process.env,
): Result<McpConfig, ConfigError> => {
  const credentials = Result.combine([
    required(env, 'COUCHDB_URL'),
    required(env, 'COUCHDB_USERNAME'),
    required(env, 'COUCHDB_PASSWORD'),
    required(env, 'COUCHDB_DATABASE'),
    required(env, 'LIVESYNC_PASSPHRASE'),
  ])
  if (credentials.isErr()) return err(credentials.error)
  const [url, username, password, database, passphrase] = credentials.value
  const portText = env['PORT'] ?? '8080'
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return err(new ConfigError('PORT must be an integer between 1 and 65535'))
  }
  const obfuscatePassphrase = env['LIVESYNC_OBFUSCATE_PASSPHRASE']
  const snapshotUrl = env['MCP_SNAPSHOT_URL']
  if (snapshotUrl !== undefined && snapshotUrl.length > 0) {
    const parsedUrl = Result.fromThrowable(
      () => new URL(snapshotUrl),
      () => new ConfigError('MCP_SNAPSHOT_URL must be a valid HTTP URL'),
    )()
    if (
      parsedUrl.isErr() ||
      (parsedUrl.value.protocol !== 'http:' &&
        parsedUrl.value.protocol !== 'https:')
    ) {
      return err(new ConfigError('MCP_SNAPSHOT_URL must be a valid HTTP URL'))
    }
  }
  return ok({
    couchdb: {
      url,
      username,
      password,
      database,
      passphrase,
      obfuscatePassphrase:
        obfuscatePassphrase === undefined
          ? passphrase
          : obfuscatePassphrase.length === 0
            ? undefined
            : obfuscatePassphrase,
      enableChunkSplitterV2: optionalBool(
        env,
        'LIVESYNC_CHUNK_SPLITTER_V2',
        true,
      ),
      enableCompression: optionalBool(env, 'LIVESYNC_COMPRESSION', false),
      handleFilenameCaseSensitive: optionalBool(
        env,
        'LIVESYNC_FILENAME_CASE_SENSITIVE',
        false,
      ),
    },
    exclude: {
      paths: optionalList(env, 'EXCLUDE_PATHS'),
      secretPatterns: optionalList(env, 'EXCLUDE_SECRET_PATTERNS'),
    },
    writeEnabled: env['MCP_WRITE_ENABLED'] === 'true',
    snapshotUrl:
      snapshotUrl === undefined || snapshotUrl.length === 0
        ? undefined
        : snapshotUrl,
    host:
      env['HOST'] === undefined || env['HOST'].length === 0
        ? '127.0.0.1'
        : env['HOST'],
    port,
  })
}
