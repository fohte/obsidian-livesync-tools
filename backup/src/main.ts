// eslint-disable-next-line simple-import-sort/imports -- must evaluate before any other module, see src/bootstrap.ts
import { observability } from '#bootstrap'

import { captureWithFingerprint } from '@fohte/service-kit/observability'
import { createShutdownHandler } from '@fohte/service-kit/shutdown'
import { err } from 'neverthrow'

import { exchangeOctoStsToken } from '#auth/octo-sts'
import { runApply } from '#apply-command'
import { type BackupStateStore, runBackup } from '#backup'
import { BackupDaemon, CouchDbChangesMonitor } from '#backup-daemon'
import { CouchDbChangesFeed } from '#changes-feed'
import { loadConfig } from '#config'
import { GitBackup } from '#git-backup'
import { SafeLogger } from '#logger'
import { SnapshotHttpServer } from '#snapshot-http-server'
import { LivesyncVaultFetcher, MissingChunkError } from 'livesync/vault-fetcher'

const runBackupOnce = async (): Promise<number> => {
  const logger = new SafeLogger()

  const configResult = loadConfig()
  if (configResult.isErr()) {
    logger.error('config_invalid', { kind: 'config' })
    return 2
  }
  const config = configResult.value

  const tokenResult = await exchangeOctoStsToken(config.octoSts)
  if (tokenResult.isErr()) {
    logger.error('octo_sts_auth_failed', {
      kind: classifyError(tokenResult.error),
    })
    return 2
  }

  const backupResult = await runBackup(config, {
    fetcherFactory: (c) => new LivesyncVaultFetcher(c.couchdb),
    gitFactory: (c) => new GitBackup({ ...c.git, token: tokenResult.value }),
    logger,
    now: () => new Date(),
  })
  if (backupResult.isErr()) {
    const error = backupResult.error
    const missingChunk =
      error.cause instanceof MissingChunkError ? error.cause : undefined
    const fields: Record<string, number | string> = {
      kind: classifyError(error, missingChunk),
    }
    if (missingChunk) fields['path'] = missingChunk.path
    logger.error('backup_failed', fields)
    return 1
  }
  return 0
}

const runBackupDaemon = async (): Promise<void> => {
  const logger = new SafeLogger()
  const configResult = loadConfig()
  if (configResult.isErr()) {
    logger.error('config_invalid', { kind: 'config' })
    await observability?.shutdown()
    process.exit(2)
  }
  const config = configResult.value
  const stateStore: BackupStateStore = {}

  const daemon = new BackupDaemon({
    monitor: new CouchDbChangesMonitor(
      new CouchDbChangesFeed(config.couchdb),
      logger,
    ),
    runBackup: async (snapshotRequests) => {
      const tokenResult = await exchangeOctoStsToken(config.octoSts)
      if (tokenResult.isErr()) return err(tokenResult.error)
      return runBackup(
        config,
        {
          fetcherFactory: (c) => new LivesyncVaultFetcher(c.couchdb),
          gitFactory: (c) =>
            new GitBackup({ ...c.git, token: tokenResult.value }),
          logger,
          now: () => new Date(),
          stateStore,
        },
        snapshotRequests,
      )
    },
    captureFailure: (error) => {
      captureWithFingerprint(error, 'backup-push-failed', {
        tags: { component: 'backup' },
      })
    },
    logger,
    debounceMs: config.schedule.debounceMs,
    maxWaitMs: config.schedule.maxWaitMs,
    stateStore,
  })
  const snapshotServer = config.snapshotHttp
    ? new SnapshotHttpServer(daemon, config.snapshotHttp, logger)
    : undefined
  const shutdownSteps = snapshotServer
    ? [
        {
          name: 'backup daemon and snapshot HTTP server',
          run: async () => {
            const daemonStop = daemon.stop()
            await snapshotServer.stop()
            await daemonStop
          },
        },
      ]
    : [{ name: 'backup daemon', run: () => daemon.stop() }]
  const observabilityHandle = observability
  if (observabilityHandle) {
    shutdownSteps.push({
      name: 'observability',
      run: () => observabilityHandle.shutdown(),
    })
  }
  createShutdownHandler(shutdownSteps)
  await daemon.start()
  if (snapshotServer) {
    const listenResult = await snapshotServer.start()
    if (listenResult.isErr()) {
      logger.error('snapshot_http_listen_failed', { kind: 'listen' })
      await daemon.stop()
      await observability?.shutdown()
      process.exit(1)
    }
  }
}

const classifyError = (
  error: unknown,
  missingChunk?: MissingChunkError,
): string => {
  if (!(error instanceof Error)) return 'unknown'
  const name = missingChunk?.name ?? error.name
  if (/^[a-z][a-z0-9_]*$/i.test(name) && name.length <= 32) {
    return name.toLowerCase()
  }
  return 'error'
}

const args = process.argv.slice(2)
if (args[0] === 'apply') {
  const exitCode = await runApply(args.slice(1))
  await observability?.shutdown()
  process.exit(exitCode)
}
if (args[0] === 'daemon') {
  await runBackupDaemon()
} else {
  const exitCode = await runBackupOnce()
  await observability?.shutdown()
  process.exit(exitCode)
}
