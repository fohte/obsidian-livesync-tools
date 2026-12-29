import type { SafeLogger } from '#logger'

export type WriteDisabledReason = 'settings_mismatch' | 'snapshot_url_missing'

export interface WriteAvailability {
  readonly writeEnabled: boolean
  readonly snapshotUrl: string | undefined
  readonly canWrite: boolean
}

const WRITE_DISABLED_LOG_INTERVAL_MS = 60 * 60 * 1000

export const getWriteDisabledReason = (
  availability: WriteAvailability,
): WriteDisabledReason | undefined => {
  if (!availability.writeEnabled) return undefined
  if (!availability.canWrite) return 'settings_mismatch'
  if (availability.snapshotUrl === undefined) return 'snapshot_url_missing'
  return undefined
}

export const reportWritesDisabled = (
  logger: Pick<SafeLogger, 'error'>,
  reason: WriteDisabledReason,
): ReturnType<typeof setInterval> => {
  const report = (): void => {
    logger.error('mcp_writes_disabled', { reason })
  }
  report()
  return setInterval(report, WRITE_DISABLED_LOG_INTERVAL_MS)
}
