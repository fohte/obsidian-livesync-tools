# MCP write safety

MCP write tools let ChatGPT create and edit Markdown notes while preserving a recoverable GitHub backup and refusing concurrent edits. They are disabled unless `MCP_WRITE_ENABLED=true` and `MCP_SNAPSHOT_URL` is configured with an HTTP or HTTPS URL.

The server does not authenticate callers or enforce human approval. ChatGPT's default confirmation dialog applies to calls routed through ChatGPT; direct MCP callers are not covered by it. Restrict network access or put the server behind an authenticated gateway. Every write still checks the current LiveSync revision, validates the path and secret patterns, and makes sure that the content it overwrites is backed up.

## Startup ID checks

For each enumerated Markdown note, startup compares its document ID with the ID derived from its path and attempts to read the derived ID. A differing ID counts as a mismatch only when that read returns not found. Matching IDs count as matches regardless of the read result. For differing IDs, temporary read failures and reads of another document count as neither. Write tools are disabled when, across all Markdown notes or among notes whose paths contain uppercase letters, at least one note is mismatched and mismatches are at least as common as matches. The server logs `mcp_livesync_settings_mismatch` with the mismatch count in this case. Otherwise, the settings check does not disable write tools, and if any note is mismatched, the server logs `mcp_document_id_mismatch` with the count. An individually mismatched note can still reject writes, while other notes remain writable.

A note whose path cannot be resolved to an ID is skipped during startup and logged as `mcp_index_initial_id_failed`, so the startup index does not contain it.

When `MCP_WRITE_ENABLED=true` but write tools are unavailable, the server logs `mcp_writes_disabled` at error level on startup and every hour. The `reason` is `settings_mismatch` when the LiveSync settings mismatch, or `snapshot_url_missing` when `MCP_SNAPSHOT_URL` is not configured. `settings_mismatch` takes precedence when both apply. The server does not emit this event when `MCP_WRITE_ENABLED` is not `true`.

To restore writing after a settings mismatch, set `LIVESYNC_OBFUSCATE_PASSPHRASE` and `LIVESYNC_FILENAME_CASE_SENSITIVE` to the vault's settings, then restart the container. If `MCP_SNAPSHOT_URL` is missing, configure it with a valid HTTP or HTTPS URL and restart the server.

For an individual mismatch, the startup index retains the enumerated note without a revision: `fetch` omits `rev`, `append_note` and `update_note` reject the note, and `create_note` rejects its indexed path as already existing. A later change may add a revision to the index, but writes can still fail with `note_missing` because the writer reads by the derived ID. The mismatch log does not include note paths, and the MCP server does not repair document IDs. A `fetch` response without `rev` is a candidate for investigation, though temporary read failures can produce the same response. Resolve the inconsistency outside these write tools, then restart the server to rebuild the index.

A note whose startup read fails for another reason, such as HTTP 503, is also retained without a revision: `append_note` and `update_note` reject it until a later change refreshes it, and `create_note` rejects its path. A matching ID that returns not found is also retained without a revision until a later change refreshes or removes it.

## Available operations

- `create_note` creates a missing `.md` note.
- `append_note` appends text to a note at the supplied revision. It inserts one newline first when the existing body does not end with one.
- `update_note` requires the revision returned by `fetch` and accepts either `content` for a full replacement or `edits` for ordered changes.

All write paths must be relative `.md` paths outside the built-in and configured excluded paths. Writes are refused when the existing note or resulting text matches a configured `EXCLUDE_SECRET_PATTERNS` expression. Deletion and renaming are not supported.

An edit defaults to literal exact matching and must match exactly once in the body as modified by earlier edits. Set `regex: true` to use RE2 syntax and `$1`-style replacement groups. Set `replace_all: true` to replace every match; at least one match is required. Empty edit lists, empty search text, invalid patterns, invalid replacement groups, and failed match counts reject the entire update before anything is written. Zero-width match progression follows JavaScript's `String.prototype.replace`, including terminal matches after a non-empty match at the end of the note. The result includes a replacement count for each edit.

## Revision and backup sequence

The server reads the raw note and revision again before each write. A supplied revision that differs from the current revision is rejected. Writes pass through one in-process serial queue, and LiveSync applies an MVCC revision guard to the final write.

Before overwriting a note, the server posts `{ "stage": "before", "path": "...", "rev": "..." }` to `MCP_SNAPSHOT_URL`, where `rev` is the revision being overwritten, and waits for a successful response within the write's [time limit](#time-limit-and-retries). A failure, queue-full response, or timeout aborts the write. After a successful write, the server requests `{ "stage": "after", "path": "..." }` best-effort and returns the result without waiting for it. The next write does not wait for it either. The request is given up after 120 seconds. An after-snapshot failure is logged as `mcp_after_snapshot_failed` and does not appear in the tool result.

The backup daemon answers at once, without running a backup, when its last successful backup holds that revision of that path. Otherwise, including when no backup has succeeded since the daemon started, it runs a backup before answering. `create_note` for a note with no existing content sends no before request, because nothing is overwritten. If a note appears at that path before the put, the write is rejected as a revision conflict.

The before snapshot can take time. If the note changes while the server waits for that snapshot, LiveSync rejects the put as a revision conflict. The server leaves the note and index unchanged, skips the after snapshot, and logs `mcp_write_revision_conflict` at info level. Fetch the note again to get its latest revision, then retry the write.

A before request that runs a backup also commits the external vault edits that are present at that time. If the vault is unchanged since the last successful backup, the run succeeds without a new commit and without checking the repository, because that backup already pushed the current state. Otherwise it reads only the changed notes, unless the [backup daemon has to rewrite the whole vault](../README.md#run-continuously). The after snapshot records the MCP change. Its commit can also contain edits to other notes made since the previous backup. To undo an incorrect write, revert only that note's change in the GitHub backup and apply it to CouchDB through the normal recovery process. The confirmation dialog can be remembered within a ChatGPT conversation; the revision, path, secret, and snapshot checks continue to apply to later writes.

## Time limit and retries

A gateway in front of this server can cut a tool call off before a write finishes, so each write has 50 seconds, including the time it waits in the queue. Any tool-call timeout in front of the server must be longer than that. If a write has not finished by then, the server answers at once and logs `mcp_write_deadline_exceeded`:

- If the write has not started saving (`kind: "before_put"`), it is cancelled and the error says that no changes were made. A pending before request is aborted, the cancelled write never saves the note, and the writes behind it do not wait for it.
- If saving has started (`kind: "after_put"`), the error says that it is unknown whether the note was saved. The save is not interrupted, and the writes behind it wait until it finishes.

A client that disconnects does not stop its write. Before retrying a call that timed out, fetch the note and check whether the change is already there. If it is not, retry with the latest revision. Retrying with the old revision, or creating the same path again, is rejected once the first call has saved the note.

## Backend failure kinds

Backend failure logs classify an error by checking the error and its `cause` chain. The first recognized kind wins; if none is recognized, the first valid HTTP status becomes `http_<status>`. The emitted `kind` is a fixed value and never includes an error message, URL, note path, or revision.

- `aborterror`, `configerror`, `networkerror`, `not_found`, `rangeerror`, `timeout`, `timeouterror`, `typeerror`, and `unauthorized` identify their matching recognized error names. A connection-wait timeout from LiveSync is `timeouterror`.
- `networkerror` also identifies a `FetchError` whose type is `system`, which covers connection failures and interrupted responses.
- `write_rejected` means LiveSync returned `false` for a write. For notes larger than about 2 MB, an intermediate chunk save failure can be caught and returned as `false`, so a network failure during that phase can appear as `write_rejected`. A failure in the final chunk save is thrown and classified normally.
- `http_400` through `http_599` identify a valid HTTP status when no recognized kind appears anywhere in the cause chain.
- `http_500` can represent a non-409 chunk save failure wrapped by LiveSync with status 500. It does not guarantee that CouchDB returned HTTP 500.
- `revision_missing` means the post-write read succeeded but returned no revision. It appears on `mcp_write_revision_read_failed`.
- `error` means the outer value is an `Error` without a recognized kind or valid status. When LiveSync drops the cause while reading note chunks, connection failures and HTTP errors can also appear as `error`. `unknown` means the outer value is not an `Error`.

These kinds appear on backend failure events such as `mcp_write_backend_failed`, `mcp_write_revision_read_failed`, and LiveSync index failure events. They do not change the event name or whether a failure is logged.
