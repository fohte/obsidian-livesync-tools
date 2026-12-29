import '#bootstrap'

import type { InitObservabilityOptions } from '@fohte/service-kit/observability'
import { describe, expect, it, vi } from 'vitest'

const { initObservabilityIfConfigured } = vi.hoisted(() => ({
  initObservabilityIfConfigured:
    vi.fn<
      (_env: NodeJS.ProcessEnv, _options: InitObservabilityOptions) => undefined
    >(),
}))

vi.mock('@fohte/service-kit/observability', () => ({
  initObservabilityIfConfigured,
}))

describe('observability bootstrap', () => {
  it('removes request data and breadcrumbs from Sentry events', () => {
    const options = initObservabilityIfConfigured.mock.calls[0]?.[1]
    const integrations = options?.sentryOptions?.integrations
    const beforeBreadcrumb = options?.sentryOptions?.beforeBreadcrumb
    const defaultIntegrations = [
      { name: 'RequestData' },
      { name: 'ContextLines' },
      { name: 'LocalVariablesAsync' },
      { name: 'NodeSystemError' },
      { name: 'ConversationId' },
      { name: 'Context' },
      { name: 'ChildProcess' },
      { name: 'ProcessSession' },
      { name: 'Modules' },
      { name: 'Http' },
    ]

    const output = (): unknown => ({
      integrations:
        typeof integrations === 'function'
          ? integrations(defaultIntegrations)
          : integrations,
      breadcrumb: beforeBreadcrumb?.({ category: 'http' }),
    })

    expect(output()).toStrictEqual({
      integrations: [{ name: 'Http' }],
      breadcrumb: null,
    })
  })
})
