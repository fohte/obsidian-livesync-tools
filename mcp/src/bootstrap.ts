<<<<<<< before updating
||||||| last update
// Must run before any instrumented module is imported, otherwise
// @opentelemetry/auto-instrumentations-node cannot patch them — hence
// `import './bootstrap'` as the very first statement of `index.ts`.
// This alone is not enough for built-in modules like `http`, though — the
// `--import @fohte/service-kit/otel-register` flag on the start/dev scripts
// must preload it before this file (or anything else) is imported, or
// `http.Server` is never patched.
=======
// Must run before any instrumented module is imported, otherwise
// @opentelemetry/auto-instrumentations-node cannot patch them — import
// `#bootstrap` first from the Node entrypoint.
// This alone is not enough for built-in modules like `http`, though — the
// `--import @fohte/service-kit/otel-register` flag on the start/dev scripts
// must preload it before this file (or anything else) is imported, or
// `http.Server` is never patched.
>>>>>>> after updating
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
