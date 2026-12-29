// eslint-disable-next-line simple-import-sort/imports -- initialize observability before instrumented dependencies
import { shutdownObservability } from '#bootstrap'

import { LivesyncRevisionWriter } from 'livesync/revision-writer'

import { loadMcpConfig } from '#config'
import { createHttpApp } from '#http-server'
import { LiveVaultIndex } from '#live-vault'
import { SafeLogger } from '#logger'
import { VaultIndex } from '#vault-index'
import { getWriteDisabledReason, reportWritesDisabled } from '#write-disabled'
import { NoteWriter } from '#write-service'

const logger = new SafeLogger()
const configResult = loadMcpConfig()
if (configResult.isErr()) {
  logger.error('mcp_config_invalid', { kind: 'config' })
  await shutdownObservability()
  process.exitCode = 2
} else {
  const config = configResult.value
  const index = new VaultIndex(config.exclude)
  const vault = new LiveVaultIndex(config.couchdb, index, logger)
  const startResult = await vault.start()
  if (startResult.isErr()) {
    logger.error('mcp_vault_initialization_failed', {
      kind: startResult.error.kind,
    })
    const closeResult = await vault.close()
    if (closeResult.isErr()) {
      logger.error('mcp_vault_close_failed', { kind: 'cleanup' })
    }
    await shutdownObservability()
    process.exitCode = 1
  } else {
    const writeDisabledReason = getWriteDisabledReason({
      writeEnabled: config.writeEnabled,
      snapshotUrl: config.snapshotUrl,
      canWrite: vault.canWrite,
    })
    if (writeDisabledReason !== undefined) {
      reportWritesDisabled(logger, writeDisabledReason)
    }
    const writerEnabled =
      config.writeEnabled &&
      writeDisabledReason === undefined &&
      config.snapshotUrl !== undefined
    const writer = writerEnabled
      ? new NoteWriter({
          backend: new LivesyncRevisionWriter(config.couchdb),
          exclude: config.exclude,
          handleFilenameCaseSensitive:
            config.couchdb.handleFilenameCaseSensitive,
          snapshotUrl: config.snapshotUrl,
          index,
          logger,
        })
      : undefined
    const app = createHttpApp(index, config.host, logger, writer)
    app.listen(config.port, config.host, () => {
      logger.info('mcp_server_started')
    })
  }
}
