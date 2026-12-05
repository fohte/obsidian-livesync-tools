# MCP write safety

MCP write tools let ChatGPT create and edit Markdown notes while preserving a recoverable GitHub backup and refusing concurrent edits. They are disabled unless `MCP_WRITE_ENABLED=true` and `MCP_SNAPSHOT_URL` is configured with an HTTP or HTTPS URL.

The server does not authenticate callers or enforce human approval. ChatGPT's default confirmation dialog applies to calls routed through ChatGPT; direct MCP callers are not covered by it. Restrict network access or put the server behind an authenticated gateway. Every write still checks the current LiveSync revision, validates the path and secret patterns, and saves a before snapshot.

## Available operations

- `create_note` creates a missing `.md` note.
- `append_note` appends text to a note at the supplied revision. It inserts one newline first when the existing body does not end with one.
- `update_note` requires the revision returned by `fetch` and accepts either `content` for a full replacement or `edits` for ordered changes.

All write paths must be relative `.md` paths outside the built-in and configured excluded paths. Writes are refused when the existing note or resulting text matches a configured `EXCLUDE_SECRET_PATTERNS` expression. Deletion and renaming are not supported.

An edit defaults to literal exact matching and must match exactly once in the body as modified by earlier edits. Set `regex: true` to use RE2 syntax and `$1`-style replacement groups. Set `replace_all: true` to replace every match; at least one match is required. Empty edit lists, empty search text, invalid patterns, invalid replacement groups, and failed match counts reject the entire update before anything is written. Zero-width match progression follows JavaScript's `String.prototype.replace`, including terminal matches after a non-empty match at the end of the note. The result includes a replacement count for each edit.

## Revision and backup sequence

The server reads the raw note and revision again before each write. A supplied revision that differs from the current revision is rejected. Writes pass through one in-process serial queue, and LiveSync applies an MVCC revision guard to the final write.

Before writing, the server posts `{ "stage": "before", "path": "..." }` to `MCP_SNAPSHOT_URL` and waits up to 120 seconds for a successful response. A failure, queue-full response, or timeout aborts the write. After a successful write, the server requests `{ "stage": "after", "path": "..." }` best-effort. An after-snapshot failure is logged and included in the successful tool result as `afterSnapshot: "failed"`; a successful after snapshot returns `afterSnapshot: "succeeded"`.

The before snapshot commits any external vault edits that were present before the MCP write. The after snapshot records the MCP change. To undo an incorrect write, revert the corresponding change in the GitHub backup and apply that change to CouchDB through the normal recovery process. The confirmation dialog can be remembered within a ChatGPT conversation; the revision, path, secret, and snapshot checks continue to apply to later writes.
