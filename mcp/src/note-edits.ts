import { err, ok, type Result as NeverthrowResult, Result } from 'neverthrow'
import { RE2, type RE2ExecArray } from 're2-wasm'

import { noteWriteError } from '#write-errors'

export interface NoteEdit {
  readonly old_text: string
  readonly new_text: string
  readonly regex?: boolean
  readonly replace_all?: boolean
}

const countExactMatches = (content: string, oldText: string): number => {
  if (oldText.length === 0) return content.length + 1
  let count = 0
  let offset = 0
  while (offset <= content.length - oldText.length) {
    const match = content.indexOf(oldText, offset)
    if (match < 0) break
    count += 1
    offset = match + oldText.length
  }
  return count
}

const expandReplacement = (
  replacement: string,
  match: RE2ExecArray,
): NeverthrowResult<string, Error> => {
  let expanded = ''
  for (let index = 0; index < replacement.length; index += 1) {
    const current = replacement[index] ?? ''
    if (current !== '$') {
      expanded += current
      continue
    }

    const next = replacement[index + 1]
    if (next === '$') {
      expanded += '$'
      index += 1
      continue
    }
    if (next === '<') {
      return err(
        noteWriteError('invalid_replacement', 'invalid replacement string'),
      )
    }
    if (next === undefined || !/[0-9]/u.test(next)) {
      expanded += '$'
      continue
    }

    let end = index + 1
    while (
      end + 1 < replacement.length &&
      /[0-9]/u.test(replacement[end + 1] ?? '')
    ) {
      end += 1
    }
    const group = Number(replacement.slice(index + 1, end + 1))
    if (group === 0 || group >= match.length) {
      return err(
        noteWriteError('invalid_replacement', 'invalid replacement string'),
      )
    }
    expanded += match[group] ?? ''
    index = end
  }
  return ok(expanded)
}

const applyRegexEdit = (
  content: string,
  edit: NoteEdit,
  regex: RE2,
): NeverthrowResult<
  { readonly content: string; readonly count: number },
  Error
> => {
  let count = 0
  let offset = 0
  let sourceCodePointOffset = 0
  let sourceUtf16Offset = 0
  let result = ''
  const utf16OffsetAt = (codePointIndex: number): number => {
    while (sourceCodePointOffset < codePointIndex) {
      const codePoint = content.codePointAt(sourceUtf16Offset)
      sourceUtf16Offset += codePoint !== undefined && codePoint > 0xffff ? 2 : 1
      sourceCodePointOffset += 1
    }
    return sourceUtf16Offset
  }
  let match = regex.exec(content)
  while (match !== null) {
    const matchedText = match[0] ?? ''
    if (edit.replace_all !== true && count > 0) {
      return err(noteWriteError('match_count', 'edit must match exactly once'))
    }
    let matchedCodePointLength = 0
    for (let matchOffset = 0; matchOffset < matchedText.length;) {
      const codePoint = matchedText.codePointAt(matchOffset)
      matchOffset += codePoint !== undefined && codePoint > 0xffff ? 2 : 1
      matchedCodePointLength += 1
    }
    const endCodePoint = match.index + matchedCodePointLength
    const start = utf16OffsetAt(match.index)
    const end = utf16OffsetAt(endCodePoint)
    const expanded = expandReplacement(edit.new_text, match)
    if (expanded.isErr()) return err(expanded.error)
    result += content.slice(offset, start) + expanded.value
    offset = end
    count += 1

    if (matchedText.length === 0) {
      regex.lastIndex = match.index + 1
      if (start === content.length) break
    } else {
      regex.lastIndex = endCodePoint
      if (end === content.length) break
    }
    match = regex.exec(content)
  }

  if (count === 0 || (edit.replace_all !== true && count !== 1)) {
    return err(
      noteWriteError(
        edit.replace_all === true ? 'no_match' : 'match_count',
        edit.replace_all === true
          ? 'edit did not match any text'
          : 'edit must match exactly once',
      ),
    )
  }
  return ok({ content: result + content.slice(offset), count })
}

export const applyEdits = (
  input: string,
  edits: readonly NoteEdit[],
): NeverthrowResult<
  { readonly content: string; readonly replacements: readonly number[] },
  Error
> => {
  if (edits.length === 0) {
    return err(noteWriteError('empty_edits', 'edits must not be empty'))
  }
  let content = input
  const replacements: number[] = []
  for (const edit of edits) {
    if (edit.old_text.length === 0) {
      return err(noteWriteError('empty_search', 'old_text must not be empty'))
    }
    if (edit.regex === true) {
      const regexResult = Result.fromThrowable(
        () => new RE2(edit.old_text, 'gu'),
        () => noteWriteError('invalid_regex', 'invalid regular expression'),
      )()
      if (regexResult.isErr())
        return err(
          noteWriteError('invalid_regex', 'invalid regular expression'),
        )
      const regex = regexResult.value
      regex.lastIndex = 0
      const edited = applyRegexEdit(content, edit, regex)
      if (edited.isErr()) return err(edited.error)
      content = edited.value.content
      replacements.push(edited.value.count)
      continue
    }

    const count = countExactMatches(content, edit.old_text)
    if (count === 0 || (edit.replace_all !== true && count !== 1)) {
      return err(
        noteWriteError(
          edit.replace_all === true ? 'no_match' : 'match_count',
          edit.replace_all === true
            ? 'edit did not match any text'
            : 'edit must match exactly once',
        ),
      )
    }
    content =
      edit.replace_all === true
        ? content.replaceAll(edit.old_text, () => edit.new_text)
        : content.replace(edit.old_text, () => edit.new_text)
    replacements.push(count)
  }
  return ok({ content, replacements })
}
