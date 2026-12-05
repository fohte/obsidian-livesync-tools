import { describe, expect, it } from 'vitest'

import { ConfigError, loadApplyConfig, loadConfig } from '#config'

const fullEnv = (): Record<string, string> => ({
  COUCHDB_URL: 'http://couchdb.local:5984',
  COUCHDB_USERNAME: 'obsidian-livesync-backup',
  COUCHDB_PASSWORD: 'pw',
  COUCHDB_DATABASE: 'obsidian-v2',
  LIVESYNC_PASSPHRASE: 'phrase',
  GIT_REPOSITORY: 'https://github.com/example/repo.git',
  GIT_BRANCH: 'main',
  GIT_VAULT_SUBDIR: 'src',
  OCTO_STS_URL: 'https://octo-sts.fohte.net',
  OCTO_STS_SCOPE: 'fohte/obsidian-v2',
  OCTO_STS_IDENTITY: 'obsidian-livesync-backup',
  OCTO_STS_SA_TOKEN_PATH: '/var/run/secrets/tokens/octo-sts-token',
  EXCLUDE_PATHS: 'foo/**\nbar/baz',
  EXCLUDE_SECRET_PATTERNS: 'sk-[A-Za-z0-9]+',
})

const errorOutput = (error: ConfigError) => ({
  name: error.name,
  message: error.message,
})

describe('loadConfig', () => {
  it('parses a complete env into BackupConfig', () => {
    expect(loadConfig(fullEnv())._unsafeUnwrap()).toEqual({
      couchdb: {
        url: 'http://couchdb.local:5984',
        username: 'obsidian-livesync-backup',
        password: 'pw',
        database: 'obsidian-v2',
        passphrase: 'phrase',
        obfuscatePassphrase: 'phrase',
        enableChunkSplitterV2: true,
        enableCompression: false,
        handleFilenameCaseSensitive: false,
      },
      schedule: {
        debounceMs: 5 * 60_000,
        maxWaitMs: 30 * 60_000,
      },
      git: {
        repository: 'https://github.com/example/repo.git',
        branch: 'main',
        vaultSubdir: 'src',
      },
      octoSts: {
        url: 'https://octo-sts.fohte.net',
        scope: 'fohte/obsidian-v2',
        identity: 'obsidian-livesync-backup',
        saTokenPath: '/var/run/secrets/tokens/octo-sts-token',
      },
      exclude: {
        paths: ['foo/**', 'bar/baz'],
        secretPatterns: ['sk-[A-Za-z0-9]+'],
      },
    })
  })

  it('defaults optional lists to empty arrays', () => {
    const env = fullEnv()
    delete env['EXCLUDE_PATHS']
    delete env['EXCLUDE_SECRET_PATTERNS']
    const cfg = loadConfig(env)._unsafeUnwrap()
    expect(cfg.exclude).toEqual({ paths: [], secretPatterns: [] })
  })

  it('loads configured debounce and maximum wait intervals', () => {
    expect(
      loadConfig({
        ...fullEnv(),
        BACKUP_DEBOUNCE_MS: '1000',
        BACKUP_MAX_WAIT_MS: '2500',
      })._unsafeUnwrap().schedule,
    ).toEqual({ debounceMs: 1000, maxWaitMs: 2500 })
  })

  it('enables the snapshot endpoint only when its port is configured', () => {
    expect(
      loadConfig({
        ...fullEnv(),
        BACKUP_SNAPSHOT_PORT: '8123',
        BACKUP_SNAPSHOT_HOST: '0.0.0.0',
      })._unsafeUnwrap().snapshotHttp,
    ).toEqual({ host: '0.0.0.0', port: 8123 })
  })

  it('defaults the snapshot endpoint bind address to loopback', () => {
    expect(
      loadConfig({
        ...fullEnv(),
        BACKUP_SNAPSHOT_PORT: '8123',
      })._unsafeUnwrap().snapshotHttp,
    ).toEqual({ host: '127.0.0.1', port: 8123 })
  })

  it('keeps the snapshot endpoint disabled when its port is unset', () => {
    expect(loadConfig(fullEnv())._unsafeUnwrap().snapshotHttp).toEqual(
      undefined,
    )
  })

  it('rejects a snapshot bind address without a port', () => {
    const error = loadConfig({
      ...fullEnv(),
      BACKUP_SNAPSHOT_HOST: '0.0.0.0',
    })._unsafeUnwrapErr()
    expect(errorOutput(error)).toEqual({
      name: 'ConfigError',
      message: 'BACKUP_SNAPSHOT_HOST requires BACKUP_SNAPSHOT_PORT',
    })
  })

  it.each(['0', '-1', '65536', '1.5', 'invalid'])(
    'rejects invalid snapshot ports %s',
    (value) => {
      const error = loadConfig({
        ...fullEnv(),
        BACKUP_SNAPSHOT_PORT: value,
      })._unsafeUnwrapErr()
      expect(errorOutput(error)).toEqual({
        name: 'ConfigError',
        message: 'invalid port env: BACKUP_SNAPSHOT_PORT',
      })
    },
  )

  it.each(['0', '-1', '1.5', 'invalid'])(
    'rejects invalid backup intervals %s',
    (value) => {
      const error = loadConfig({
        ...fullEnv(),
        BACKUP_DEBOUNCE_MS: value,
      })._unsafeUnwrapErr()

      expect(errorOutput(error)).toEqual({
        name: 'ConfigError',
        message: 'invalid positive integer env: BACKUP_DEBOUNCE_MS',
      })
    },
  )

  it.each([
    'COUCHDB_URL',
    'COUCHDB_USERNAME',
    'COUCHDB_PASSWORD',
    'COUCHDB_DATABASE',
    'LIVESYNC_PASSPHRASE',
    'GIT_REPOSITORY',
    'GIT_BRANCH',
    'GIT_VAULT_SUBDIR',
    'OCTO_STS_URL',
    'OCTO_STS_SCOPE',
    'OCTO_STS_IDENTITY',
    'OCTO_STS_SA_TOKEN_PATH',
  ])('returns a ConfigError when %s is missing', (key) => {
    const env: Record<string, string | undefined> = fullEnv()
    env[key] = undefined
    expect(loadConfig(env)._unsafeUnwrapErr()).toBeInstanceOf(ConfigError)
  })

  it('rejects empty-string values for required keys', () => {
    const env = fullEnv()
    env['COUCHDB_PASSWORD'] = ''
    expect(loadConfig(env)._unsafeUnwrapErr()).toBeInstanceOf(ConfigError)
  })
})

describe('loadApplyConfig', () => {
  it('loads CouchDB and exclusion settings without backup-only credentials', () => {
    const env = fullEnv()
    delete env['GIT_REPOSITORY']
    delete env['GIT_BRANCH']
    delete env['GIT_VAULT_SUBDIR']
    delete env['OCTO_STS_URL']
    delete env['OCTO_STS_SCOPE']
    delete env['OCTO_STS_IDENTITY']
    delete env['OCTO_STS_SA_TOKEN_PATH']

    expect(loadApplyConfig(env)._unsafeUnwrap()).toEqual({
      couchdb: {
        url: 'http://couchdb.local:5984',
        username: 'obsidian-livesync-backup',
        password: 'pw',
        database: 'obsidian-v2',
        passphrase: 'phrase',
        obfuscatePassphrase: 'phrase',
        enableChunkSplitterV2: true,
        enableCompression: false,
        handleFilenameCaseSensitive: false,
      },
      exclude: {
        paths: ['foo/**', 'bar/baz'],
        secretPatterns: ['sk-[A-Za-z0-9]+'],
      },
    })
  })

  it('disables path obfuscation when its passphrase is explicitly empty', () => {
    expect(
      loadApplyConfig({
        ...fullEnv(),
        LIVESYNC_OBFUSCATE_PASSPHRASE: '',
      })._unsafeUnwrap(),
    ).toEqual({
      couchdb: {
        url: 'http://couchdb.local:5984',
        username: 'obsidian-livesync-backup',
        password: 'pw',
        database: 'obsidian-v2',
        passphrase: 'phrase',
        obfuscatePassphrase: undefined,
        enableChunkSplitterV2: true,
        enableCompression: false,
        handleFilenameCaseSensitive: false,
      },
      exclude: {
        paths: ['foo/**', 'bar/baz'],
        secretPatterns: ['sk-[A-Za-z0-9]+'],
      },
    })
  })
})
