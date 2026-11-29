import '#bootstrap'

import { loadMcpConfig } from '#config'
import { createHttpApp } from '#http-server'
import { LiveVaultIndex } from '#live-vault'
import { SafeLogger } from '#logger'
import { VaultIndex } from '#vault-index'

const logger = new SafeLogger()
const configResult = loadMcpConfig()
if (configResult.isErr()) {
  logger.error('mcp_config_invalid', { kind: 'config' })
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
    process.exitCode = 1
  } else {
    const app = createHttpApp(index, config.host, logger)
    app.listen(config.port, config.host, () => {
      logger.info('mcp_server_started')
    })
  }
}
