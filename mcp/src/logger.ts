import { captureWithFingerprint } from '@fohte/service-kit/observability'

export class SafeLogger {
  info(event: string): void {
    console.info(JSON.stringify({ event, level: 'info' }))
  }

  error(
    event: string,
    fields: Readonly<Record<string, number | string>> = {},
  ): void {
    console.error(JSON.stringify({ event, level: 'error', ...fields }))
    const kind = fields['kind'] ?? fields['reason']
    captureWithFingerprint(
      new Error(kind === undefined ? event : `${event}: ${String(kind)}`),
      [event, String(kind ?? 'unknown')],
      {
        level: 'error',
        tags: {
          event,
          safe_logger: 'true',
          ...(kind !== undefined ? { kind } : {}),
        },
        extras: fields,
      },
    )
  }
}

const knownErrorKinds = new Set([
  'aborterror',
  'configerror',
  'error',
  'networkerror',
  'not_found',
  'rangeerror',
  'timeout',
  'timeouterror',
  'typeerror',
  'unauthorized',
])

export const classifyErrorKind = (cause: unknown): string => {
  if (!(cause instanceof Error)) return 'unknown'
  const name = cause.name.toLowerCase()
  return knownErrorKinds.has(name) ? name : 'error'
}
