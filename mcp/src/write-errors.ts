export type NoteWriteErrorCode =
  | 'invalid_path'
  | 'excluded_path'
  | 'note_missing'
  | 'note_exists'
  | 'revision_conflict'
  | 'revision_unavailable'
  | 'secret_pattern'
  | 'nul_character'
  | 'invalid_utf8'
  | 'empty_edits'
  | 'empty_search'
  | 'invalid_regex'
  | 'invalid_replacement'
  | 'no_match'
  | 'match_count'
  | 'before_snapshot_failed'
  | 'after_snapshot_failed'
  | 'write_rejected'
  | 'write_timed_out'
  | 'write_outcome_unknown'
  | 'backend_failed'

export class NoteWriterError extends Error {
  constructor(
    readonly code: NoteWriteErrorCode,
    message: string,
  ) {
    super(message)
  }
}

export const noteWriteError = (
  code: NoteWriteErrorCode,
  message: string,
): Error => new NoteWriterError(code, message)
