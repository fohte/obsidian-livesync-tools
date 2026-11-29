# obsidian-livesync-tools

Tools for working with vaults synchronized through Self-hosted LiveSync. This monorepo contains `livesync` for reading and filtering vault data and `backup` for backing up vaults to Git and applying Git changes to CouchDB. An `mcp` package is in progress.

This project is not affiliated with or endorsed by Obsidian or the Self-hosted LiveSync project.

## Backup

The backup command reads a vault from CouchDB, applies path exclusions and secret masking, then commits the resulting files to a Git repository. The `daemon` command watches CouchDB changes and periodically creates backups. The `apply` command reads commits from a local Git checkout and applies their file changes to CouchDB.

The prebuilt container image is `ghcr.io/fohte/obsidian-livesync-backup` and is published with the `latest` tag.

### Requirements

- A CouchDB database used by Self-hosted LiveSync, with credentials and the vault's E2E passphrase.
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
