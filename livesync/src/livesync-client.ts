import type { CouchDbConfig } from '#config'

// eslint-disable-next-line no-restricted-imports -- the generated vendor bundle is external to the app build
import { DirectFileManipulator } from '../vendor-dist/direct-file-manipulator.mjs'

const SYNC_PARAMETERS_DOCUMENT_ID = '_local/obsidian_livesync_sync_parameters'

const normalizeDocumentIdPath = (filename: string): string => {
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

class ObsidianPathDirectFileManipulator extends DirectFileManipulator {
  override path2id(filename: string, prefix?: string): Promise<string> {
    return super.path2id(normalizeDocumentIdPath(filename), prefix)
  }

  override $$path2id(filename: string, prefix?: string): Promise<string> {
    return super.$$path2id(normalizeDocumentIdPath(filename), prefix)
  }
}

export const createLivesyncClient = (
  config: CouchDbConfig,
  options: { readonly requireExistingSalt?: boolean } = {},
): DirectFileManipulator => {
  const dfm = new ObsidianPathDirectFileManipulator({
    url: config.url,
    username: config.username,
    password: config.password,
    database: config.database,
    passphrase: config.passphrase,
    obfuscatePassphrase: config.obfuscatePassphrase,
    enableChunkSplitterV2: config.enableChunkSplitterV2,
    enableCompression: config.enableCompression,
    handleFilenameCaseSensitive: config.handleFilenameCaseSensitive,
  })
  // $$getReplicator is a stub in CLI usage. Replacing it avoids detached
  // chunk-fetch callbacks throwing when no replica is configured.
  dfm.$$getReplicator = () => undefined
  if (options.requireExistingSalt === true) {
    let saltPromise: Promise<Uint8Array> | undefined
    dfm.getReplicationPBKDF2Salt = (_setting, refresh = false) => {
      if (refresh) saltPromise = undefined
      if (!saltPromise) {
        saltPromise = dfm
          .rawGet<{ readonly pbkdf2salt?: string }>(SYNC_PARAMETERS_DOCUMENT_ID)
          .then((syncParams) => {
            const pbkdf2salt =
              syncParams === false ? undefined : syncParams.pbkdf2salt
            if (pbkdf2salt === undefined || pbkdf2salt.length === 0) {
              return Promise.reject(
                new Error(
                  'CouchDB sync parameters do not contain a PBKDF2 salt',
                ),
              )
            }
            const salt = Buffer.from(pbkdf2salt, 'base64')
            if (salt.length === 0) {
              return Promise.reject(
                new Error(
                  'CouchDB sync parameters do not contain a PBKDF2 salt',
                ),
              )
            }
            return salt
          })
          .catch((cause: unknown) => {
            saltPromise = undefined
            return Promise.reject(
              cause instanceof Error ? cause : new Error(String(cause)),
            )
          })
      }
      return saltPromise
    }
  }
  return dfm
}

export { waitForLivesyncReady } from '#ready'
