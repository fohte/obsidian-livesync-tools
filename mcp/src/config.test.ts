import { describe, expect, it } from 'vitest'

import { loadMcpConfig } from '#config'

const fixtureValue = 'fixture'
const validEnv = {
  COUCHDB_URL: 'https://couchdb.example.invalid',
  COUCHDB_USERNAME: 'example-user',
  COUCHDB_PASSWORD: fixtureValue,
  COUCHDB_DATABASE: 'example-vault',
  LIVESYNC_PASSPHRASE: 'example-passphrase',
}

describe('loadMcpConfig', () => {
  it('uses loopback and the web app port by default', () => {
    const config = loadMcpConfig(validEnv).match(
      (value) => value,
      (error) => error.message,
    )

    expect(config).toEqual({
      couchdb: {
        url: 'https://couchdb.example.invalid',
        username: 'example-user',
        password: fixtureValue,
        database: 'example-vault',
        passphrase: 'example-passphrase',
        obfuscatePassphrase: 'example-passphrase',
        enableChunkSplitterV2: true,
        enableCompression: false,
        handleFilenameCaseSensitive: false,
      },
      exclude: { paths: [], secretPatterns: [] },
      writeEnabled: false,
      snapshotUrl: undefined,
      host: '127.0.0.1',
      port: 8080,
    })
  })

  it('reports missing required settings and invalid ports', () => {
    const toOutput = (result: ReturnType<typeof loadMcpConfig>): unknown =>
      result.match(
        () => ({ kind: 'ok' }),
        (error) => ({
          kind: 'error',
          name: error.name,
          message: error.message,
        }),
      )

    const output = (): unknown => ({
      missing: toOutput(
        loadMcpConfig({ ...validEnv, COUCHDB_DATABASE: undefined }),
      ),
      invalidPort: toOutput(loadMcpConfig({ ...validEnv, PORT: '70000' })),
    })

    expect(output()).toEqual({
      missing: {
        kind: 'error',
        name: 'ConfigError',
        message: 'missing required env: COUCHDB_DATABASE',
      },
      invalidPort: {
        kind: 'error',
        name: 'ConfigError',
        message: 'PORT must be an integer between 1 and 65535',
      },
    })
  })

  it('enables writing only with the exact opt-in and accepts an HTTP snapshot URL', () => {
    const parseWriteSettings = (
      env: Record<string, string | undefined>,
    ): unknown =>
      loadMcpConfig(env).match(
        (value) => ({
          writeEnabled: value.writeEnabled,
          snapshotUrl: value.snapshotUrl,
        }),
        (error) => ({ error: error.message }),
      )

    const output = () => [
      parseWriteSettings({
        ...validEnv,
        MCP_WRITE_ENABLED: 'true',
        MCP_SNAPSHOT_URL: 'http://backup.example.invalid/snapshots',
      }),
      parseWriteSettings({
        ...validEnv,
        MCP_WRITE_ENABLED: 'true',
      }),
      parseWriteSettings({
        ...validEnv,
        MCP_SNAPSHOT_URL: 'http://backup.example.invalid/snapshots',
      }),
      parseWriteSettings({
        ...validEnv,
        MCP_WRITE_ENABLED: '1',
        MCP_SNAPSHOT_URL: 'http://backup.example.invalid/snapshots',
      }),
    ]

    expect(output()).toEqual([
      {
        writeEnabled: true,
        snapshotUrl: 'http://backup.example.invalid/snapshots',
      },
      { writeEnabled: true, snapshotUrl: undefined },
      {
        writeEnabled: false,
        snapshotUrl: 'http://backup.example.invalid/snapshots',
      },
      {
        writeEnabled: false,
        snapshotUrl: 'http://backup.example.invalid/snapshots',
      },
    ])
  })

  it('rejects non-HTTP snapshot URLs', () => {
    const config = loadMcpConfig({
      ...validEnv,
      MCP_SNAPSHOT_URL: 'file:///private/snapshot',
    })

    expect(
      config.match(
        () => ({ kind: 'ok' }),
        (error) => ({ kind: 'error', message: error.message }),
      ),
    ).toEqual({
      kind: 'error',
      message: 'MCP_SNAPSHOT_URL must be a valid HTTP URL',
    })
  })
})
