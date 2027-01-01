# obsidian-livesync-tools

Tools for working with vaults synchronized through Self-hosted LiveSync. This monorepo contains `livesync` for reading and filtering vault data, `backup` for backing up vaults to Git and applying Git changes to CouchDB, and `mcp` for reading vault notes and optionally writing notes through MCP.

This project is not affiliated with or endorsed by Obsidian or the Self-hosted LiveSync project.

## Backup

The backup command reads a vault from CouchDB, applies path exclusions and secret masking, then commits the resulting files to a Git repository. The `daemon` command watches CouchDB changes and periodically creates backups. It can also expose an optional HTTP endpoint for MCP snapshot requests. The `apply` command reads commits from a local Git checkout and applies their file changes to CouchDB.

The prebuilt container image is `ghcr.io/fohte/obsidian-livesync-backup` and is published with the `latest` tag.

### Requirements

- A CouchDB database used by Self-hosted LiveSync, with credentials and the vault's E2E passphrase.
- For `apply`, the target database must already contain the LiveSync encryption salt; `apply` does not create it.
- A Git repository and branch where the backup process can push commits.
- An Octo STS compatible token exchange endpoint and a service account token file readable by the process. The endpoint must grant a GitHub token for the configured repository scope and identity.
- For `apply`, a local clone of the target Git repository containing the refs to compare.

The LiveSync chunk splitter, compression, filename case sensitivity, and passphrase settings must match the corresponding vault settings.

### Configure

Copy `.env.example` to `.env` and replace the example values. Keep credentials and passphrases out of version control. `OCTO_STS_SA_TOKEN_PATH` must point to a token file mounted or otherwise made available inside the container.

| Variable                                                                         | Required    | Description                                                                                                                             |
| -------------------------------------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `COUCHDB_URL`                                                                    | Yes         | CouchDB URL.                                                                                                                            |
| `COUCHDB_USERNAME`                                                               | Yes         | CouchDB username.                                                                                                                       |
| `COUCHDB_PASSWORD`                                                               | Yes         | CouchDB password.                                                                                                                       |
| `COUCHDB_DATABASE`                                                               | Yes         | LiveSync database name.                                                                                                                 |
| `LIVESYNC_PASSPHRASE`                                                            | Yes         | LiveSync E2E passphrase.                                                                                                                |
| `LIVESYNC_OBFUSCATE_PASSPHRASE`                                                  | No          | Path-obfuscation passphrase. Defaults to `LIVESYNC_PASSPHRASE`; an empty value disables path obfuscation.                               |
| `LIVESYNC_CHUNK_SPLITTER_V2`                                                     | No          | Enable chunk splitter v2; defaults to `true`.                                                                                           |
| `LIVESYNC_COMPRESSION`                                                           | No          | Enable LiveSync compression; defaults to `false`.                                                                                       |
| `LIVESYNC_FILENAME_CASE_SENSITIVE`                                               | No          | Enable case-sensitive filename handling; defaults to `false`.                                                                           |
| `EXCLUDE_PATHS`                                                                  | No          | Additional glob patterns for paths to exclude. Separate multiple patterns with commas or newlines.                                      |
| `EXCLUDE_SECRET_PATTERNS`                                                        | No          | Regular expressions whose matches in text files are replaced with `***REDACTED***`. Separate multiple patterns with commas or newlines. |
| `GIT_REPOSITORY`                                                                 | Backup only | Git repository URL.                                                                                                                     |
| `GIT_BRANCH`                                                                     | Backup only | Branch to update.                                                                                                                       |
| `GIT_VAULT_SUBDIR`                                                               | Backup only | Directory in the Git repository where vault files are stored.                                                                           |
| `OCTO_STS_URL`                                                                   | Backup only | Base URL of the Octo STS compatible endpoint.                                                                                           |
| `OCTO_STS_SCOPE`                                                                 | Backup only | Repository scope requested from the token exchange endpoint.                                                                            |
| `OCTO_STS_IDENTITY`                                                              | Backup only | Identity requested from the token exchange endpoint.                                                                                    |
| `OCTO_STS_SA_TOKEN_PATH`                                                         | Backup only | Path to the service account token file.                                                                                                 |
| `BACKUP_DEBOUNCE_MS`                                                             | No          | Daemon change debounce interval in milliseconds; defaults to `300000` (5 minutes).                                                      |
| `BACKUP_MAX_WAIT_MS`                                                             | No          | Maximum time in milliseconds to wait while changes continue; defaults to `1800000` (30 minutes).                                        |
| `BACKUP_SNAPSHOT_PORT`                                                           | No          | Enables `POST /snapshots` on this port; disabled when unset.                                                                            |
| `BACKUP_SNAPSHOT_HOST`                                                           | No          | Snapshot endpoint bind address; defaults to `127.0.0.1` and requires `BACKUP_SNAPSHOT_PORT`.                                            |
| `SENTRY_DSN`                                                                     | No          | Optional Sentry DSN. Set `SENTRY_ENVIRONMENT` as well when enabling Sentry.                                                             |
| `SENTRY_ENVIRONMENT`, `SENTRY_RELEASE`                                           | No          | Optional Sentry environment and release settings. `SENTRY_ENVIRONMENT` is required when `SENTRY_DSN` is set.                            |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME` | No          | Optional OpenTelemetry exporter settings.                                                                                               |

The backup command requires all variables marked `Backup only`, in addition to the CouchDB and LiveSync settings. The `apply` command requires the CouchDB and LiveSync settings, plus the optional exclusion settings.

Paths matching the built-in exclusions `.obsidian/plugins/obsidian-livesync/data.json`, `.trash/**`, and `**/*.tmp` are always excluded. Secret patterns mask matches in text content; they do not exclude the whole file.

### Run a one-time backup

The container's default command runs one backup and exits:

```sh
docker run --rm \
  --env-file .env \
  --mount type=bind,src=/path/to/service-account-token,dst=/run/secrets/service-account-token,readonly \
  -e OCTO_STS_SA_TOKEN_PATH=/run/secrets/service-account-token \
  ghcr.io/fohte/obsidian-livesync-backup:latest
```

### Run continuously

Pass `daemon` to monitor CouchDB changes. The daemon runs a backup on startup, debounces changes using `BACKUP_DEBOUNCE_MS` and `BACKUP_MAX_WAIT_MS`, and also runs a daily backup.

The daemon keeps in memory what its last successful backup pushed. Each later run lists the metadata of every note and reads only the notes whose document ID or revision changed. If none changed and none disappeared, the run succeeds without cloning or checking the repository. The first run after startup, the one-time command, and a run that finds `GIT_VAULT_SUBDIR` changed in the repository rewrite the whole vault. As a result, edits made to that directory in the repository stay until the vault next changes or the daemon restarts.

When `BACKUP_SNAPSHOT_PORT` is set, `POST /snapshots` accepts a JSON body with `stage` (`before` or `after`), `path`, and an optional `rev` (the LiveSync revision of the note, as a non-empty string). A `before` request whose `rev` matches the revision of that path in the last successful backup returns success at once, without starting or queuing a run. Any other request waits for a new backup run and returns success only if the run pushed successfully, had no changes to commit, or found the vault unchanged since the last successful backup. When the run creates a Git commit, it lists each handled request on a separate line. The endpoint is disabled by default and binds to loopback unless `BACKUP_SNAPSHOT_HOST` is set. It has no built-in authentication, so only expose it on a trusted network or behind an authenticated access boundary.
It returns HTTP 503 with `snapshot_queue_full` when 100 requests are already waiting.

To call it from the host, bind inside the container and publish the port only on host loopback:

```sh
docker run --rm \
  --env-file .env \
  --mount type=bind,src=/path/to/service-account-token,dst=/run/secrets/service-account-token,readonly \
  -e OCTO_STS_SA_TOKEN_PATH=/run/secrets/service-account-token \
  -e BACKUP_SNAPSHOT_HOST=0.0.0.0 \
  -e BACKUP_SNAPSHOT_PORT=8081 \
  -p 127.0.0.1:8081:8081 \
  ghcr.io/fohte/obsidian-livesync-backup:latest daemon

curl --request POST http://127.0.0.1:8081/snapshots \
  --header 'content-type: application/json' \
  --data '{"stage":"before","path":"notes/example.md"}'
```

```sh
docker run --rm \
  --env-file .env \
  --mount type=bind,src=/path/to/service-account-token,dst=/run/secrets/service-account-token,readonly \
  -e OCTO_STS_SA_TOKEN_PATH=/run/secrets/service-account-token \
  ghcr.io/fohte/obsidian-livesync-backup:latest daemon
```

### Apply Git changes to CouchDB

The apply command compares `--from` and `--to` in a local checkout and applies eligible file changes under `--vault-dir`. The `--from` ref must be an ancestor of `--to`. Commits authored by the backup process are skipped using the required `--exclude-author-email` value. Text edits that can be merged are applied; conflicting edits are reported while other eligible files continue to apply.

Mount the checkout into the container and pass its in-container path:

```sh
docker run --rm \
  --env-file .env \
  --mount type=bind,src="$PWD/backup-repository",dst=/workspace/repository,readonly \
  ghcr.io/fohte/obsidian-livesync-backup:latest apply \
  --checkout-path /workspace/repository \
  --from ref-before \
  --to ref-after \
  --vault-dir vault \
  --exclude-author-email backup@example.invalid
```

Replace the sample email with the exact author email used by backup commits; the comparison is exact.

Exit code `0` means all eligible changes were applied or already present. Exit code `1` means one or more paths conflicted; other eligible changes may still have been applied. Exit code `2` indicates invalid arguments or configuration, or a Git/CouchDB processing failure. Review reported conflicts before advancing the applied ref.

## MCP

The MCP server exposes vault search and browsing over Streamable HTTP at `/mcp`; note writing is disabled by default. Its container image is `ghcr.io/fohte/obsidian-livesync-tools/mcp:latest`.

The server decrypts the vault using the same E2E passphrase and LiveSync settings as the vault. Use a read-only CouchDB account when write tools are disabled; write-enabled deployments require an account with database write access. The database must already have its LiveSync encryption salt; the server does not create or change it.

Create an environment file such as `.env.mcp` with the required settings below, then start the container:

```sh
docker run --rm \
  --env-file .env.mcp \
  -e HOST=0.0.0.0 \
  -p 127.0.0.1:8080:8080 \
  ghcr.io/fohte/obsidian-livesync-tools/mcp:latest
```

The default listener is `127.0.0.1:8080`. The example binds the host port to loopback; set `HOST=0.0.0.0` so the process accepts connections from Docker's network. The MCP server has no built-in authentication. Protect it with an authenticated reverse proxy or access gateway before exposing it beyond the host. Configure the MCP client to use `http://127.0.0.1:8080/mcp` for this local example.

| Variable                                                                         | Required | Description                                                                                                                                |
| -------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `COUCHDB_URL`                                                                    | Yes      | CouchDB URL.                                                                                                                               |
| `COUCHDB_USERNAME`                                                               | Yes      | CouchDB username. Use a read-only account unless MCP writes are enabled; write access is required for write tools.                         |
| `COUCHDB_PASSWORD`                                                               | Yes      | CouchDB password.                                                                                                                          |
| `COUCHDB_DATABASE`                                                               | Yes      | LiveSync database name.                                                                                                                    |
| `LIVESYNC_PASSPHRASE`                                                            | Yes      | LiveSync E2E passphrase.                                                                                                                   |
| `LIVESYNC_OBFUSCATE_PASSPHRASE`                                                  | No       | Path-obfuscation passphrase. Defaults to `LIVESYNC_PASSPHRASE`; an empty value disables path obfuscation.                                  |
| `LIVESYNC_CHUNK_SPLITTER_V2`                                                     | No       | Enable chunk splitter v2; defaults to `true`.                                                                                              |
| `LIVESYNC_COMPRESSION`                                                           | No       | Enable LiveSync compression; defaults to `false`.                                                                                          |
| `LIVESYNC_FILENAME_CASE_SENSITIVE`                                               | No       | Enable case-sensitive filename handling; defaults to `false`.                                                                              |
| `EXCLUDE_PATHS`                                                                  | No       | Additional glob patterns for paths to exclude from the index. Separate multiple patterns with commas or newlines.                          |
| `EXCLUDE_SECRET_PATTERNS`                                                        | No       | Regular expressions whose matches in note text are replaced with `***REDACTED***`. Separate multiple patterns with commas or newlines.     |
| `HOST`                                                                           | No       | Listener address; defaults to `127.0.0.1`.                                                                                                 |
| `PORT`                                                                           | No       | Listener port; defaults to `8080`.                                                                                                         |
| `MCP_WRITE_ENABLED`                                                              | No       | Set to `true` to register `create_note`, `append_note`, and `update_note`; defaults to disabled.                                           |
| `MCP_SNAPSHOT_URL`                                                               | No       | `POST /snapshots` URL used for the before snapshot of overwrites and the best-effort after snapshot. Write tools stay disabled without it. |
| `SENTRY_DSN`, `SENTRY_ENVIRONMENT`, `SENTRY_RELEASE`                             | No       | Optional Sentry reporting settings. Set `SENTRY_ENVIRONMENT` when using `SENTRY_DSN`.                                                      |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME` | No       | Optional OpenTelemetry exporter settings.                                                                                                  |

The built-in path exclusions described in Backup apply to this index as well. Secret patterns are applied before indexing, so they mask both fetched note contents and search excerpts.

Read tools are always available and retain their read-only annotations. `fetch` includes the LiveSync revision from the same read as its note text when a revision is available; otherwise the response omits `rev`.

| Tool         | Description                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------ |
| `search`     | Find matching notes and return excerpts with citation URLs.                                            |
| `fetch`      | Retrieve a complete note and its LiveSync revision, when available, using the ID returned by `search`. |
| `list_notes` | List notes in path order, with offset and limit pagination.                                            |
| `list_tags`  | List tags and the number of notes using each tag.                                                      |

Write tools are registered only when `MCP_WRITE_ENABLED=true` and `MCP_SNAPSHOT_URL` is a valid HTTP or HTTPS URL. They accept `.md` paths outside excluded paths and refuse notes whose current or resulting text matches a configured secret pattern. `create_note` creates a missing note. `append_note` appends text at a supplied revision and inserts a newline when needed. `update_note` requires a revision and accepts either full replacement content or ordered exact-match and RE2 edits. Empty edit lists and empty search text are rejected. Zero-width match progression follows JavaScript's `String.prototype.replace`, including terminal matches after a non-empty match at the end of the note. A failed edit leaves the note unchanged. Deletion and renaming are not available.

### Operation and recovery

At startup, the server reads Markdown notes into memory and then applies CouchDB changes to its index. Memory use grows with the indexed vault content. If the process stops or the index is stale, check the CouchDB connection and server logs, then restart the container to rebuild the index from CouchDB. Change-feed errors are logged and the server retries the feed automatically. The index is not a backup: recover vault data from CouchDB or your configured backup, then restart the MCP server to reload it.

If startup detects a LiveSync settings mismatch, write tools are not registered, and with `MCP_WRITE_ENABLED=true` the server logs `mcp_writes_disabled` on startup and every hour. ID mismatches that are not treated as a settings mismatch do not disable writing to other notes. Search and reading stay available. Match `LIVESYNC_OBFUSCATE_PASSPHRASE` and `LIVESYNC_FILENAME_CASE_SENSITIVE` to the vault settings, then restart the container to restore writing after a settings mismatch. For the ID checks, individual note behavior, log reasons, and other recovery steps, see the [MCP write safety policy](docs/mcp-write-safety.md).

### Write safety and recovery

Every write that overwrites a note waits for a successful before snapshot before changing CouchDB. The backup daemon answers at once when the revision being overwritten is already in its last successful backup. `create_note` for a note with no existing content requests no before snapshot. A before snapshot failure or timeout aborts the write. The after snapshot is best-effort: the server does not wait for it, and its failure is only logged. Revision mismatches are refused.

A write that has not finished after 50 seconds, including queueing, returns an error that says either that no changes were made or that it is unknown whether the note was saved. Before retrying a call that timed out, fetch the note and check whether the change is already there. See the [MCP write safety policy](docs/mcp-write-safety.md) for details and recovery guidance.

## Development

The project uses Node.js 26 and pnpm 12.4.1. Clone the repository with its submodules, then install dependencies, build, and run the tests:

```sh
git clone --recurse-submodules https://github.com/fohte/obsidian-livesync-tools.git
cd obsidian-livesync-tools
corepack enable
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

## Contributing

Questions and pull requests are welcome through the repository's GitHub page.

## License

This project is licensed under the MIT License. See [LICENSE](LICENSE).
