# MCP write safety policy

The MCP server currently exposes read-only tools. Any future write support must meet all of these requirements before it can be enabled:

- Write support must not be enabled implicitly, and every write must require human approval.
- Save the note contents immediately before and after each write so the change can be recovered.
- Identify MCP-originated changes through the write path. Do not infer the author from CouchDB change events.
- Abort the write if saving the before state fails.
- Reject an update when the note revision has changed, rather than overwriting a concurrent edit.
