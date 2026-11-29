import { describe, expect, it } from 'vitest'

import { loadMcpConfig } from '#config'

const fixtureValue = 'fixture'

describe('loadMcpConfig', () => {
  it('uses loopback and the web app port by default', () => {
    const config = loadMcpConfig({
      COUCHDB_URL: 'https://couchdb.example.invalid',
      COUCHDB_USERNAME: 'example-user',
      COUCHDB_PASSWORD: fixtureValue,
      COUCHDB_DATABASE: 'example-vault',
      LIVESYNC_PASSPHRASE: 'example-passphrase',
    }).match(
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
      host: '127.0.0.1',
      port: 8080,
    })
  })
})
