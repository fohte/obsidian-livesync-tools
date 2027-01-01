import { describe, expect, it } from 'vitest'

import { waitForLivesyncReady } from '#ready'

describe('waitForLivesyncReady', () => {
  it('preserves a non-Error readiness rejection as the wrapped error cause', async () => {
    const cause = { error: 'unauthorized', status: 401 }
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- PouchDB may reject readiness with a plain HTTP response object.
    const ready = Promise.reject(cause)
    const result = await waitForLivesyncReady(
      ready,
      1_000,
      () => new Error('synthetic timeout'),
    ).then(
      () => ({ kind: 'ready' as const }),
      (error: unknown) =>
        error instanceof Error
          ? {
              kind: 'error' as const,
              message: error.message,
              cause: error.cause,
            }
          : { kind: 'unknown' as const, cause: error },
    )

    expect(result).toEqual({
      kind: 'error',
      message: '[object Object]',
      cause,
    })
  })
})
