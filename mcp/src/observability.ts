import {
  type InitObservabilityOptions,
  redactEvent,
} from '@fohte/service-kit/observability'

import { SAFE_LOGGER_TAG } from '#logger'

const integrationsAddingUnloggedContext = new Set([
  'RequestData',
  'ContextLines',
  'LocalVariablesAsync',
  'NodeSystemError',
  'ConversationId',
  'Context',
  'ChildProcess',
  'ProcessSession',
  'Modules',
])

const getExceptionMessages = (value: unknown): string[] => {
  const messages: string[] = []
  const visited = new Set<Error>()
  let current = value
  while (current instanceof Error && !visited.has(current)) {
    visited.add(current)
    messages.push(current.message)
    current = current.cause
  }
  return messages
}

const getMessageFrameParts = (exception: unknown): string[] =>
  getExceptionMessages(exception)
    .flatMap((message) => message.split(/\r?\n/))
    .filter(
      (line) =>
        /^\s*at\s/.test(line) || /:\d+(?::\d+)?(?:\))?$/.test(line.trim()),
    )
    .map((line) =>
      line
        .trim()
        .replace(/^at\s+/, '')
        .replace(/\s+\([^()]*:\d+(?::\d+)?\)$/, '')
        .replace(/:\d+(?::\d+)?$/, '')
        .trim(),
    )
    .filter((part) => part.length > 0)

const frameContainsMessagePart = (
  frame: { readonly filename?: string; readonly function?: string },
  messageFrameParts: readonly string[],
): boolean =>
  messageFrameParts.some(
    (part) =>
      frame.filename?.includes(part) === true ||
      frame.function?.includes(part) === true,
  )

export const createMcpObservabilityOptions = (): InitObservabilityOptions => ({
  sentryOptions: {
    integrations: (integrations) =>
      integrations.filter(
        (integration) =>
          !integrationsAddingUnloggedContext.has(integration.name),
      ),
    beforeBreadcrumb: () => null,
    beforeSend: (event, hint) => {
      if (event.tags?.[SAFE_LOGGER_TAG.key] === SAFE_LOGGER_TAG.value) {
        return redactEvent(event)
      }

      const safeEvent = { ...event }
      delete safeEvent.message
      delete safeEvent.logentry
      delete safeEvent.extra
      if (event.extra?.['unhandledPromiseRejection'] === true) {
        safeEvent.extra = { unhandledPromiseRejection: true }
      }
      const exception = event.exception
      if (exception?.values !== undefined) {
        const messageFrameParts = getMessageFrameParts(hint.originalException)
        safeEvent.exception = {
          ...exception,
          values: exception.values.map((value) => {
            const safeValue = { ...value }
            delete safeValue.value
            if (safeValue.stacktrace?.frames !== undefined) {
              safeValue.stacktrace = {
                ...safeValue.stacktrace,
                frames: safeValue.stacktrace.frames.filter(
                  (frame) =>
                    frame.lineno !== undefined &&
                    !frameContainsMessagePart(frame, messageFrameParts),
                ),
              }
            }
            return safeValue
          }),
        }
      }
      return redactEvent(safeEvent)
    },
  },
})
