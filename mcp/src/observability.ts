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

export const createMcpObservabilityOptions = (): InitObservabilityOptions => ({
  sentryOptions: {
    integrations: (integrations) =>
      integrations.filter(
        (integration) =>
          !integrationsAddingUnloggedContext.has(integration.name),
      ),
    beforeBreadcrumb: () => null,
    beforeSend: (event) => {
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
        safeEvent.exception = {
          ...exception,
          values: exception.values.map((value) => {
            const safeValue = { ...value }
            delete safeValue.value
            if (safeValue.stacktrace?.frames !== undefined) {
              safeValue.stacktrace = {
                ...safeValue.stacktrace,
                frames: safeValue.stacktrace.frames.filter(
                  (frame) => frame.lineno !== undefined,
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
