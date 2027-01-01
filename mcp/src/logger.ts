import { captureWithFingerprint } from '@fohte/service-kit/observability'

export const SAFE_LOGGER_TAG = {
  key: 'safe_logger',
  value: 'true',
} as const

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
          [SAFE_LOGGER_TAG.key]: SAFE_LOGGER_TAG.value,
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

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const isHttpStatus = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 400 &&
  value <= 599

const getKind = (value: Record<string, unknown>): string | undefined => {
  const name = value['name']
  if (typeof name === 'string') {
    const normalizedName = name.toLowerCase()
    if (normalizedName !== 'error' && knownErrorKinds.has(normalizedName)) {
      return normalizedName
    }
    if (normalizedName === 'livesyncreadytimeouterror') return 'timeouterror'
    if (normalizedName === 'livesyncwriterejectederror') return 'write_rejected'
    if (normalizedName === 'fetcherror' && value['type'] === 'system') {
      return 'networkerror'
    }
  }
  return undefined
}

export const classifyErrorKind = (cause: unknown): string => {
  const chain: Record<string, unknown>[] = []
  const visited = new Set<object>()
  let current = cause
  while (isObject(current) && !visited.has(current)) {
    visited.add(current)
    chain.push(current)
    current = current['cause']
  }

  for (const value of chain) {
    const kind = getKind(value)
    if (kind !== undefined) return kind
  }
  for (const value of chain) {
    const status = value['status']
    if (isHttpStatus(status)) return `http_${String(status)}`
  }
  return cause instanceof Error ? 'error' : 'unknown'
}
