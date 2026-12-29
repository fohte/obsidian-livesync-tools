import {
  initObservabilityIfConfigured,
  type ObservabilityHandle,
} from '@fohte/service-kit/observability'
import { Result } from 'neverthrow'

import { SafeLogger } from '#logger'

const initResult = Result.fromThrowable(
  () =>
    initObservabilityIfConfigured(process.env, {
      sentryOptions: {
        integrations: (integrations) =>
          integrations.filter(
            (integration) => integration.name !== 'RequestData',
          ),
        beforeBreadcrumb: () => null,
      },
    }),
  () => undefined,
)()

let observabilityHandle: ObservabilityHandle | undefined
if (initResult.isErr()) {
  new SafeLogger().error('observability_init_failed', {
    kind: 'observability',
  })
} else {
  observabilityHandle = initResult.value
}

export const shutdownObservability = async (): Promise<void> => {
  await observabilityHandle?.shutdown()
}
