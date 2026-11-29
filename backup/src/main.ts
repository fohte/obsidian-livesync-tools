// eslint-disable-next-line simple-import-sort/imports -- must evaluate before any other module, see src/bootstrap.ts
import { observability } from '#bootstrap'

import { captureWithFingerprint } from '@fohte/service-kit/observability'
import { err } from 'neverthrow'

import { exchangeOctoStsToken } from '#auth/octo-sts'
import { runApply } from '#apply-command'
import { runBackup } from '#backup'
import { BackupDaemon, CouchDbChangesMonitor } from '#backup-daemon'
import { CouchDbChangesFeed } from '#changes-feed'
import { loadConfig } from '#config'
import { GitBackup } from '#git-backup'
import { SafeLogger } from '#logger'
import { LivesyncVaultFetcher } from 'livesync/vault-fetcher'

const main = async (): Promise<void> => {
  const logger = new SafeLogger()

  const configResult = loadConfig()
  if (configResult.isErr()) {
    logger.error('config_invalid', { kind: 'config' })
    await observability?.shutdown()
    process.exit(2)
  }
  const config = configResult.value

  const daemon = new BackupDaemon({
    monitor: new CouchDbChangesMonitor(
      new CouchDbChangesFeed(config.couchdb),
      logger,
    ),
    runBackup: async () => {
      const tokenResult = await exchangeOctoStsToken(config.octoSts)
      if (tokenResult.isErr()) return err(tokenResult.error)
      return runBackup(config, {
        fetcherFactory: (c) => new LivesyncVaultFetcher(c.couchdb),
        gitFactory: (c) =>
          new GitBackup({ ...c.git, token: tokenResult.value }),
        logger,
        now: () => new Date(),
      })
    },
    captureFailure: (error) => {
      captureWithFingerprint(error, 'backup-push-failed', {
        tags: { component: 'backup' },
      })
    },
    logger,
    debounceMs: config.schedule.debounceMs,
    maxWaitMs: config.schedule.maxWaitMs,
  })
  await daemon.start()
}

const args = process.argv.slice(2)
if (args[0] === 'apply') {
  const exitCode = await runApply(args.slice(1))
  await observability?.shutdown()
  process.exit(exitCode)
}
await main()
