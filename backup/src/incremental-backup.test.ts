import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { VaultFetcher, VaultNote } from 'livesync/vault-fetcher'
import { okAsync } from 'neverthrow'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { type BackupStateStore, runBackup } from '#backup'
import { BackupDaemon } from '#backup-daemon'
import type { BackupConfig } from '#config'
import { GitBackup, GitOperationError, type SnapshotRequest } from '#git-backup'
import { SafeLogger } from '#logger'

const logger = new SafeLogger({ write: () => undefined })

const git = (directory: string, ...args: string[]): string =>
  execFileSync(
    'git',
    [
      '-C',
      directory,
      '-c',
      'user.name=Fixture Author',
      '-c',
      'user.email=author@example.invalid',
      ...args,
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )

/** Documents keyed by ID, listed in ID order as CouchDB does. */
class FakeVault {
  private readonly docs = new Map<
    string,
    { path: string; rev: number; body: string }
  >()
  private reads: string[] = []

  put(id: string, body: string, path: string = id): void {
    const rev = (this.docs.get(id)?.rev ?? 0) + 1
    this.docs.set(id, { path, rev, body })
  }

  remove(id: string): void {
    this.docs.delete(id)
  }

  takeReads(): string[] {
    return this.reads.splice(0)
  }

  fetcher(): VaultFetcher {
    const list = async function* (vault: FakeVault): AsyncIterable<VaultNote> {
      const docs = [...vault.docs].sort(([a], [b]) => (a < b ? -1 : 1))
      for (const [id, { path, rev, body }] of docs) {
        yield {
          path,
          id,
          rev: rev.toString(),
          read: () => {
            vault.reads.push(id)
            return okAsync({ path, content: { kind: 'text', text: body } })
          },
        }
      }
    }
    return { listNotes: () => list(this), close: async () => undefined }
  }
}

const backupConfig = (repository: string): BackupConfig => ({
  couchdb: {
    url: 'http://couchdb.invalid:5984',
    username: 'backup-user',
    password: 'x',
    database: 'vault',
    passphrase: 'passphrase',
    obfuscatePassphrase: 'passphrase',
    enableChunkSplitterV2: true,
    enableCompression: false,
    handleFilenameCaseSensitive: false,
  },
  schedule: { debounceMs: 5_000, maxWaitMs: 30_000 },
  git: { repository, branch: 'main', vaultSubdir: 'notes' },
  octoSts: {
    url: 'https://sts.example.invalid',
    scope: 'example/vault',
    identity: 'backup-service',
    saTokenPath: '/token',
  },
  exclude: { paths: [], secretPatterns: ['token_[a-z]+'] },
})

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'incremental-backup-test-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/** A bare repository and a backup process pushing to it. */
const createBackup = (
  name: string,
  vault: FakeVault,
  stateStore?: BackupStateStore,
) => {
  const remote = join(root, `${name}.git`)
  const checkout = join(root, `${name}-checkout`)
  execFileSync('git', ['init', '--bare', '--initial-branch=main', remote])
  execFileSync('git', ['init', '--initial-branch=main', checkout])
  writeFileSync(join(checkout, 'README.md'), 'fixture')
  git(checkout, 'add', 'README.md')
  git(checkout, 'commit', '-m', 'initial')
  git(checkout, 'remote', 'add', 'origin', remote)
  git(checkout, 'push', 'origin', 'main')
  let clones = 0

  return {
    remote,
    run: (requests: readonly SnapshotRequest[] = []) =>
      runBackup(
        backupConfig(pathToFileURL(remote).toString()),
        {
          fetcherFactory: () => vault.fetcher(),
          gitFactory: (config) => {
            clones += 1
            return new GitBackup({ ...config.git, token: 'fixture-token' })
          },
          logger,
          now: () => new Date('2026-01-01T00:00:00.000Z'),
          ...(stateStore && { stateStore }),
        },
        requests,
      ),
    clones: () => clones,
    /** Commits a file to the repository as someone other than the backup. */
    commitExternally: (path: string, body: string) => {
      git(checkout, 'pull', 'origin', 'main')
      mkdirSync(dirname(join(checkout, path)), { recursive: true })
      writeFileSync(join(checkout, path), body)
      git(checkout, 'add', path)
      git(checkout, 'commit', '-m', 'external change')
      git(checkout, 'push', 'origin', 'main')
    },
    notes: (): Record<string, string> =>
      Object.fromEntries(
        git(remote, 'ls-tree', '-r', '-z', '--name-only', 'main', '--', 'notes')
          .split('\0')
          .filter((path) => path.length > 0)
          .map((path) => [path, git(remote, 'show', `main:${path}`)]),
      ),
  }
}

/** What a run without any previous state leaves in the repository. */
const fullBackupOf = async (
  vault: FakeVault,
): Promise<Record<string, string>> => {
  const full = createBackup('full', vault)
  ;(await full.run())._unsafeUnwrap()
  vault.takeReads()
  return full.notes()
}

/**
 * The notes read since the last observation and what the backup has done,
 * along with the outcome of a run when the test is about it.
 */
const observe = (
  vault: FakeVault,
  backup: ReturnType<typeof createBackup>,
  outcome?: unknown,
) => ({
  outcome,
  reads: vault.takeReads(),
  clones: backup.clones(),
  notes: backup.notes(),
})

const observeWithFullBackup = async (
  vault: FakeVault,
  backup: ReturnType<typeof createBackup>,
) => {
  const incremental = observe(vault, backup)
  return { ...incremental, full: await fullBackupOf(vault) }
}

interface Scenario {
  readonly name: string
  readonly before: (vault: FakeVault) => void
  readonly change: (vault: FakeVault) => void
  readonly reads: readonly string[]
  readonly notes: Record<string, string>
}

const scenarios: readonly Scenario[] = [
  {
    name: 'adds, updates and deletes notes',
    before: (vault) => {
      vault.put('keep.md', 'keep')
      vault.put('edit.md', 'old')
      vault.put('drop.md', 'drop')
    },
    change: (vault) => {
      vault.put('add.md', 'token_abc added')
      vault.put('edit.md', 'new')
      vault.remove('drop.md')
    },
    reads: ['add.md', 'edit.md'],
    notes: {
      'notes/add.md': '***REDACTED*** added',
      'notes/edit.md': 'new',
      'notes/keep.md': 'keep',
    },
  },
  {
    name: 'removes only the named note when its name has glob characters',
    before: (vault) => {
      vault.put('a[1].md', 'bracketed')
      vault.put('a1.md', 'plain')
    },
    change: (vault) => {
      vault.remove('a[1].md')
    },
    reads: [],
    notes: { 'notes/a1.md': 'plain' },
  },
  {
    name: 'moves a renamed note',
    before: (vault) => {
      vault.put('old/a.md', 'body')
    },
    change: (vault) => {
      vault.remove('old/a.md')
      vault.put('new/a.md', 'body')
    },
    reads: ['new/a.md'],
    notes: { 'notes/new/a.md': 'body' },
  },
  {
    name: 'renames a note whose path changes only in letter case',
    before: (vault) => {
      vault.put('a.md', 'body', 'A.md')
    },
    change: (vault) => {
      vault.put('a.md', 'body', 'a.md')
    },
    reads: ['a.md'],
    notes: { 'notes/a.md': 'body' },
  },
  {
    name: 'replaces a file with a directory of the same name',
    before: (vault) => {
      vault.put('a', 'file')
    },
    change: (vault) => {
      vault.remove('a')
      vault.put('a/b.md', 'nested')
    },
    reads: ['a/b.md'],
    notes: { 'notes/a/b.md': 'nested' },
  },
  {
    name: 'replaces a directory with a file of the same name',
    before: (vault) => {
      vault.put('a/b/c.md', 'nested')
    },
    change: (vault) => {
      vault.remove('a/b/c.md')
      vault.put('a', 'file')
    },
    reads: ['a'],
    notes: { 'notes/a': 'file' },
  },
  {
    name: 'empties the vault',
    before: (vault) => {
      vault.put('a.md', 'body')
    },
    change: (vault) => {
      vault.remove('a.md')
    },
    reads: [],
    notes: {},
  },
  {
    name: 'takes the later of two documents with the same path',
    before: (vault) => {
      vault.put('1', 'first', 'a.md')
    },
    change: (vault) => {
      vault.put('2', 'second', 'a.md')
    },
    reads: ['2'],
    notes: { 'notes/a.md': 'second' },
  },
  {
    name: 'falls back to the earlier document when the later one is removed',
    before: (vault) => {
      vault.put('1', 'first', 'a.md')
      vault.put('2', 'second', '/a.md')
    },
    change: (vault) => {
      vault.remove('2')
    },
    reads: ['1'],
    notes: { 'notes/a.md': 'first' },
  },
]

describe('incremental backup', () => {
  it.each(scenarios)(
    '$name, reading only what changed, like a full backup',
    async ({ before, change, reads, notes }) => {
      const vault = new FakeVault()
      before(vault)
      const backup = createBackup('incremental', vault, {})
      ;(await backup.run())._unsafeUnwrap()
      vault.takeReads()

      change(vault)
      ;(await backup.run())._unsafeUnwrap()

      expect(await observeWithFullBackup(vault, backup)).toEqual({
        reads,
        clones: 2,
        notes,
        full: notes,
      })
    },
    30_000,
  )

  it('neither reads nor clones when nothing it backs up has changed', async () => {
    const vault = new FakeVault()
    vault.put('a.md', 'body')
    const backup = createBackup('incremental', vault, {})
    ;(await backup.run())._unsafeUnwrap()
    vault.takeReads()
    vault.put('.trash/old.md', 'excluded')

    const result = (await backup.run())._unsafeUnwrap()

    expect(observe(vault, backup, result)).toEqual({
      outcome: {
        fetched: 0,
        excluded: 1,
        masked: 0,
        written: 0,
        committed: false,
      },
      reads: [],
      clones: 1,
      notes: { 'notes/a.md': 'body' },
    })
  })

  it.each([
    {
      name: 'rewrites the whole vault after someone else changes it',
      path: 'notes/a.md',
      reads: ['a.md', 'b.md'],
    },
    {
      name: 'stays incremental after someone else changes another directory',
      path: 'docs/a.md',
      reads: ['b.md'],
    },
  ])(
    '$name',
    async ({ path, reads }) => {
      const vault = new FakeVault()
      vault.put('a.md', 'a')
      vault.put('b.md', 'b')
      const backup = createBackup('incremental', vault, {})
      ;(await backup.run())._unsafeUnwrap()
      vault.takeReads()
      backup.commitExternally(path, 'external')

      vault.put('b.md', 'b2')
      ;(await backup.run())._unsafeUnwrap()

      expect(observe(vault, backup)).toEqual({
        reads,
        clones: 2,
        notes: { 'notes/a.md': 'a', 'notes/b.md': 'b2' },
      })
    },
    30_000,
  )

  it('includes the changes of a failed push in the next backup', async () => {
    const vault = new FakeVault()
    vault.put('a.md', 'a')
    vault.put('b.md', 'b')
    const backup = createBackup('incremental', vault, {})
    ;(await backup.run())._unsafeUnwrap()
    vault.takeReads()
    const hook = join(backup.remote, 'hooks', 'update')
    mkdirSync(dirname(hook), { recursive: true })
    writeFileSync(hook, '#!/bin/sh\nexit 1\n')
    chmodSync(hook, 0o755)
    vault.put('a.md', 'a2')
    vault.remove('b.md')
    const failed = await backup.run()
    vault.takeReads()
    rmSync(hook)

    vault.put('c.md', 'c')
    ;(await backup.run())._unsafeUnwrap()

    expect(observe(vault, backup, failed._unsafeUnwrapErr())).toEqual({
      outcome: new GitOperationError('push'),
      reads: ['a.md', 'c.md'],
      clones: 3,
      notes: { 'notes/a.md': 'a2', 'notes/c.md': 'c' },
    })
  }, 30_000)

  it('does not treat the revision of a failed push as backed up', async () => {
    const vault = new FakeVault()
    vault.put('a.md', 'a')
    const stateStore: BackupStateStore = {}
    const backup = createBackup('incremental', vault, stateStore)
    const daemon = new BackupDaemon({
      monitor: {
        start: async () => undefined,
        stop: async () => undefined,
      },
      runBackup: backup.run,
      captureFailure: () => undefined,
      logger,
      debounceMs: 5_000,
      maxWaitMs: 30_000,
      stateStore,
    })
    const snapshot = async (rev: string) => {
      const result = await daemon.requestSnapshot({
        stage: 'before',
        path: 'a.md',
        rev,
      })
      return [result.isOk(), backup.clones()]
    }
    const snapshotAfterFailedPush = async () => {
      await daemon.start()
      const hook = join(backup.remote, 'hooks', 'update')
      mkdirSync(dirname(hook), { recursive: true })
      writeFileSync(hook, '#!/bin/sh\nexit 1\n')
      chmodSync(hook, 0o755)
      vault.put('a.md', 'a2')
      const timeline = [
        await snapshot('2'),
        await snapshot('2'),
        await snapshot('1'),
      ]
      await daemon.stop()
      return timeline
    }

    // Each failed run clones once per push attempt.
    expect(await snapshotAfterFailedPush()).toEqual([
      [false, 4],
      [false, 7],
      [true, 7],
    ])
  }, 30_000)

  it('reads only changed notes across repeated before and after snapshots', async () => {
    const vault = new FakeVault()
    vault.put('a.md', 'a')
    vault.put('b.md', 'b')
    const backup = createBackup('incremental', vault, {})
    const daemon = new BackupDaemon({
      monitor: {
        start: async () => undefined,
        stop: async () => undefined,
      },
      runBackup: backup.run,
      captureFailure: () => undefined,
      logger,
      debounceMs: 5_000,
      maxWaitMs: 30_000,
    })
    const snapshot = async (stage: SnapshotRequest['stage'], path: string) => {
      const result = await daemon.requestSnapshot({ stage, path })
      return [result.isOk(), vault.takeReads(), backup.clones()]
    }
    const writeTwoNotes = async () => {
      await daemon.start()
      const timeline: unknown[] = [vault.takeReads()]
      for (const path of ['a.md', 'b.md']) {
        timeline.push(await snapshot('before', path))
        vault.put(path, 'written')
        timeline.push(await snapshot('after', path))
      }
      await daemon.stop()
      return timeline
    }

    expect(await writeTwoNotes()).toEqual([
      ['a.md', 'b.md'],
      [true, [], 1],
      [true, ['a.md'], 2],
      [true, [], 2],
      [true, ['b.md'], 3],
    ])
  }, 30_000)
})
