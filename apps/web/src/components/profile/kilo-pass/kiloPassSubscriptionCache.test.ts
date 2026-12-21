import { describe, expect, test } from '@jest/globals';
import type { QueryClient } from '@tanstack/react-query';

import { invalidateKiloPassSubscriptionCache } from './kiloPassSubscriptionCache';

function createTrpc() {
  return {
    kiloPass: {
      getState: { queryKey: () => ['state'] },
      getScheduledChange: { queryKey: () => ['scheduledChange'] },
      getBillingHistory: { queryKey: (input: {}) => ['billingHistory', input] },
      getCreditHistory: { queryKey: (input: {}) => ['creditHistory', input] },
    },
  } as unknown as Parameters<typeof invalidateKiloPassSubscriptionCache>[0]['trpc'];
}

describe('invalidateKiloPassSubscriptionCache', () => {
  test('invalidates the canonical subscription, scheduled change, billing, and credit queries', async () => {
    const invalidatedKeys: unknown[] = [];
    const queryClient = {
      invalidateQueries: async (params: { queryKey: unknown }) => {
        invalidatedKeys.push(params.queryKey);
      },
    } as unknown as QueryClient;

    await invalidateKiloPassSubscriptionCache({ queryClient, trpc: createTrpc() });

    expect(invalidatedKeys).toEqual([
      ['state'],
      ['scheduledChange'],
      ['billingHistory', {}],
      ['creditHistory', {}],
    ]);
  });

  test('waits for every invalidation to settle before resolving', async () => {
    let resolveCreditInvalidation: (() => void) | undefined;
    const pendingInvalidations = new Set<Promise<void>>();
    const queryClient = {
      invalidateQueries: (params: { queryKey: unknown }) => {
        const key = params.queryKey as string[];
        const promise =
          key[0] === 'creditHistory'
            ? new Promise<void>(resolve => {
                resolveCreditInvalidation = resolve;
              })
            : Promise.resolve();
        pendingInvalidations.add(promise);
        return promise;
      },
    } as unknown as QueryClient;

    let resolved = false;
    const invalidation = invalidateKiloPassSubscriptionCache({
      queryClient,
      trpc: createTrpc(),
    }).then(() => {
      resolved = true;
    });

    await Promise.resolve();
    expect(pendingInvalidations.size).toBe(4);
    expect(resolved).toBe(false);

    resolveCreditInvalidation?.();
    await invalidation;
    expect(resolved).toBe(true);
  });
});
