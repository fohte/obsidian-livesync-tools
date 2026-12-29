import {
  type InitObservabilityOptions,
  redactEvent,
} from '@fohte/service-kit/observability'

const integrationsWithoutUnloggedContext = new Set([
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
          !integrationsWithoutUnloggedContext.has(integration.name),
      ),
    beforeBreadcrumb: () => null,
    beforeSend: (event) => {
      if (event.tags?.['safe_logger'] === 'true') return redactEvent(event)

      const safeEvent = { ...event }
      delete safeEvent.message
      delete safeEvent.logentry
      const exception = event.exception
      if (exception?.values !== undefined) {
        safeEvent.exception = {
          ...exception,
          values: exception.values.map((value) => {
            const safeValue = { ...value }
            delete safeValue.value
            return safeValue
          }),
        }
      }
      return redactEvent(safeEvent)
    },
  },
})
