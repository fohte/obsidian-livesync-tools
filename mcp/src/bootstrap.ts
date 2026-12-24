import { initObservabilityIfConfigured } from '@fohte/service-kit/observability'
import { Result } from 'neverthrow'

import { SafeLogger } from '#logger'

const initResult = Result.fromThrowable(
  () => initObservabilityIfConfigured(process.env),
  () => undefined,
)()

if (initResult.isErr()) {
  new SafeLogger().error('observability_init_failed', {
    kind: 'observability',
  })
}
