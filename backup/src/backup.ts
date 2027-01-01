import { BoundaryError } from 'livesync/errors'
import { ExcludeFilter } from 'livesync/exclude'
import type { VaultFetcher, VaultFile, VaultNote } from 'livesync/vault-fetcher'
import { err, ok, Result, ResultAsync } from 'neverthrow'

import type { BackupConfig } from '#config'
import type {
  CommitOutcome,
  GitOperationError,
  SnapshotRequest,
} from '#git-backup'
import { makeCommitMessage, toRepoPath } from '#git-backup'
import type { Logger } from '#logger'

interface GitBackend {
  clone(): Promise<Result<void, GitOperationError>>
  vaultTreeId(): Promise<Result<string, GitOperationError>>
  beginVaultSync(): Promise<Result<void, GitOperationError>>
  removeFiles(
    paths: readonly string[],
  ): Promise<Result<void, GitOperationError>>
  writeFile(file: VaultFile): Promise<Result<void, GitOperationError>>
  commitAndPush(
    message: string,
  ): Promise<Result<CommitOutcome, GitOperationError>>
  cleanup(): Result<void, GitOperationError>
}

type NoteVersion = Pick<VaultNote, 'id' | 'rev'>

/** What the last successful backup left in the repository. */
interface BackupState {
  readonly vaultTree: string
  /** Keyed by the path relative to the vault subdir. */
  readonly notes: ReadonlyMap<string, NoteVersion>
}

export interface BackupStateStore {
  last?: BackupState
}

export interface BackupDependencies {
  readonly fetcherFactory: (config: BackupConfig) => VaultFetcher
  readonly gitFactory: (config: BackupConfig) => GitBackend
  readonly logger: Logger
  readonly now: () => Date
  /** Without it, every run reads and rewrites the whole vault. */
  readonly stateStore?: BackupStateStore
}

export interface BackupResult {
  readonly fetched: number
  readonly excluded: number
  readonly masked: number
  readonly written: number
  readonly committed: boolean
}

// The VaultFetcher contract is throwing promises (a PouchDB-backed third-party
// client), not Results — wrap its rejections at this boundary.
export class VaultFetchError extends BoundaryError {}

type BackupError = VaultFetchError | GitOperationError

interface VaultListing {
  /** Keyed by the path relative to the vault subdir. */
  readonly notes: ReadonlyMap<string, VaultNote>
  readonly excluded: number
}

interface NoteChanges {
  readonly changed: readonly VaultNote[]
  readonly removed: readonly string[]
}

const closeFetcherSafely = async (
  fetcher: VaultFetcher,
  logger: Logger,
): Promise<void> => {
  const result = await ResultAsync.fromPromise(
    fetcher.close(),
    (cause) => cause,
  )
  if (result.isErr()) {
    // Closing failures must not mask the primary backup error.
    logger.warn('fetcher_close_failed', { kind: 'close' })
  }
}

const cleanupGitSafely = (git: GitBackend, logger: Logger): void => {
  const result = git.cleanup()
  if (result.isErr()) {
    logger.warn('git_cleanup_failed', { kind: 'cleanup' })
  }
}

const listVault = (
  fetcher: VaultFetcher,
  filter: ExcludeFilter,
): ResultAsync<VaultListing, VaultFetchError> => {
  const iterate = async (): Promise<VaultListing> => {
    const notes = new Map<string, VaultNote>()
    let excluded = 0
    for await (const note of fetcher.listNotes()) {
      if (filter.isPathExcluded(note.path)) {
        excluded += 1
        continue
      }
      // A later document with the same path wins.
      notes.set(toRepoPath(note.path), note)
    }
    return { notes, excluded }
  }

  return ResultAsync.fromPromise(
    iterate(),
    (cause) => new VaultFetchError('failed to list vault files', cause),
  )
}

const diffNotes = (
  previous: BackupState['notes'],
  current: VaultListing['notes'],
): NoteChanges => ({
  changed: [...current]
    .filter(([path, note]) => {
      const before = previous.get(path)
      return before?.id !== note.id || before.rev !== note.rev
    })
    .map(([, note]) => note),
  removed: [...previous.keys()].filter((path) => !current.has(path)),
})

const writeNotes = async (
  notes: Iterable<VaultNote>,
  git: GitBackend,
  filter: ExcludeFilter,
): Promise<
  Result<{ readonly written: number; readonly masked: number }, BackupError>
> => {
  let written = 0
  let masked = 0
  for (const note of notes) {
    const readResult = await note
      .read()
      .mapErr(
        (cause) => new VaultFetchError('failed to read a vault file', cause),
      )
    if (readResult.isErr()) return err(readResult.error)
    let file = readResult.value
    if (file.content.kind === 'text') {
      const scan = filter.scanContent(file.content.text)
      masked += scan.maskedCount
      file = {
        path: file.path,
        content: { kind: 'text', text: scan.content },
      }
    }
    const writeResult = await git.writeFile(file)
    if (writeResult.isErr()) return err(writeResult.error)
    written += 1
  }
  return ok({ written, masked })
}

const updateRepository = async (
  deps: BackupDependencies,
  git: GitBackend,
  filter: ExcludeFilter,
  listing: VaultListing,
  changes: NoteChanges | undefined,
  commitMessage: string,
): Promise<Result<BackupResult, BackupError>> => {
  const { logger, stateStore } = deps

  logger.info('git_clone_start')
  const cloneResult = await git.clone()
  if (cloneResult.isErr()) return err(cloneResult.error)

  const clonedTree = await git.vaultTreeId()
  if (clonedTree.isErr()) return err(clonedTree.error)

  // The differences apply only on top of exactly what the last backup left.
  const incremental =
    stateStore?.last?.vaultTree === clonedTree.value ? changes : undefined
  if (incremental === undefined) {
    const beginResult = await git.beginVaultSync()
    if (beginResult.isErr()) return err(beginResult.error)
  } else {
    const removeResult = await git.removeFiles(incremental.removed)
    if (removeResult.isErr()) return err(removeResult.error)
  }

  const writeResult = await writeNotes(
    incremental?.changed ?? listing.notes.values(),
    git,
    filter,
  )
  if (writeResult.isErr()) return err(writeResult.error)
  const { written, masked } = writeResult.value
  const counts = {
    fetched: written,
    excluded: listing.excluded,
    masked,
    written,
  }
  logger.info('fetch_done', counts)

  const commitResult = await git.commitAndPush(commitMessage)
  if (commitResult.isErr()) return err(commitResult.error)
  const { committed } = commitResult.value
  logger.info('git_done', { written, committed: committed ? 1 : 0 })

  if (stateStore !== undefined) {
    const pushedTree = await git.vaultTreeId()
    if (pushedTree.isErr()) return err(pushedTree.error)
    stateStore.last = {
      vaultTree: pushedTree.value,
      notes: new Map(
        [...listing.notes].map(([path, { id, rev }]) => [path, { id, rev }]),
      ),
    }
  }
  return ok({ ...counts, committed })
}

const performBackup = async (
  config: BackupConfig,
  deps: BackupDependencies,
  fetcher: VaultFetcher,
  snapshotRequests: readonly SnapshotRequest[],
): Promise<Result<BackupResult, BackupError>> => {
  const { logger, now, stateStore } = deps
  const snapshotAt = now()
  const filter = new ExcludeFilter(config.exclude)

  logger.info('fetch_start')
  const listing = await listVault(fetcher, filter)
  if (listing.isErr()) return err(listing.error)
  const { notes, excluded } = listing.value

  const previous = stateStore?.last
  const changes = previous && diffNotes(previous.notes, notes)
  if (changes?.changed.length === 0 && changes.removed.length === 0) {
    const counts = { fetched: 0, excluded, masked: 0, written: 0 }
    logger.info('fetch_done', counts)
    return ok({ ...counts, committed: false })
  }

  const git = deps.gitFactory(config)
  const result = await updateRepository(
    deps,
    git,
    filter,
    listing.value,
    changes,
    makeCommitMessage({ snapshotAt, snapshotRequests }),
  )
  cleanupGitSafely(git, logger)
  return result
}

export const runBackup = async (
  config: BackupConfig,
  deps: BackupDependencies,
  snapshotRequests: readonly SnapshotRequest[] = [],
  // Spelled out because knip reports VaultFetchError as unused when the exported
  // signature reaches it only through the local alias.
): Promise<Result<BackupResult, VaultFetchError | GitOperationError>> => {
  // deps.fetcherFactory constructs a third-party client (e.g. LivesyncVaultFetcher
  // wraps DirectFileManipulator) that may throw synchronously.
  const fetcherResult = Result.fromThrowable(
    () => deps.fetcherFactory(config),
    (cause) => new VaultFetchError('failed to construct vault fetcher', cause),
  )()
  if (fetcherResult.isErr()) return err(fetcherResult.error)
  const fetcher = fetcherResult.value

  const result = await performBackup(config, deps, fetcher, snapshotRequests)
  await closeFetcherSafely(fetcher, deps.logger)
  return result
}
