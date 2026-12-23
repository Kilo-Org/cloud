import { describe, expect, test } from '@jest/globals';
import type { QueryClient } from '@tanstack/react-query';

import { invalidateKiloPassSubscriptionCache } from './kiloPassSubscriptionCache';

function createTrpc() {
  return {
    kiloPass: {
      getState: { queryKey: () => ['state'] },
      getScheduledChange: { queryKey: () => ['scheduledChange'] },
      getReferralRewardSummary: { queryKey: () => ['referralRewardSummary'] },
      getBillingHistory: { queryKey: (input: {}) => ['billingHistory', input] },
      getCreditHistory: { queryKey: (input: {}) => ['creditHistory', input] },
    },
  } as unknown as Parameters<typeof invalidateKiloPassSubscriptionCache>[0]['trpc'];
}

describe('invalidateKiloPassSubscriptionCache', () => {
  test('invalidates only subscription state, schedule, and referral summary by default', async () => {
    const invalidatedKeys: unknown[] = [];
    const queryClient = {
      invalidateQueries: async (params: { queryKey: unknown }) => {
        invalidatedKeys.push(params.queryKey);
      },
    } as unknown as QueryClient;

    await invalidateKiloPassSubscriptionCache({ queryClient, trpc: createTrpc() });

    expect(invalidatedKeys).toEqual([['state'], ['scheduledChange'], ['referralRewardSummary']]);
  });

  test('invalidates only billing history when history is billing', async () => {
    const invalidatedKeys: unknown[] = [];
    const queryClient = {
      invalidateQueries: async (params: { queryKey: unknown }) => {
        invalidatedKeys.push(params.queryKey);
      },
    } as unknown as QueryClient;

    await invalidateKiloPassSubscriptionCache({
      queryClient,
      trpc: createTrpc(),
      history: 'billing',
    });

    expect(invalidatedKeys).toEqual([
      ['state'],
      ['scheduledChange'],
      ['referralRewardSummary'],
      ['billingHistory', {}],
    ]);
  });

  test('invalidates billing and credit history when history is all', async () => {
    const invalidatedKeys: unknown[] = [];
    const queryClient = {
      invalidateQueries: async (params: { queryKey: unknown }) => {
        invalidatedKeys.push(params.queryKey);
      },
    } as unknown as QueryClient;

    await invalidateKiloPassSubscriptionCache({
      queryClient,
      trpc: createTrpc(),
      history: 'all',
    });

    expect(invalidatedKeys).toEqual([
      ['state'],
      ['scheduledChange'],
      ['referralRewardSummary'],
      ['billingHistory', {}],
      ['creditHistory', {}],
    ]);
  });

  test('waits for every default state invalidation to settle before resolving', async () => {
    let resolveReferralInvalidation: (() => void) | undefined;
    const pendingInvalidations = new Set<Promise<void>>();
    const queryClient = {
      invalidateQueries: (params: { queryKey: unknown }) => {
        const key = params.queryKey as string[];
        const promise =
          key[0] === 'referralRewardSummary'
            ? new Promise<void>(resolve => {
                resolveReferralInvalidation = resolve;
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
    expect(pendingInvalidations.size).toBe(3);
    expect(resolved).toBe(false);

    resolveReferralInvalidation?.();
    await invalidation;
    expect(resolved).toBe(true);
  });

  test('waits for every all-history invalidation to settle before resolving', async () => {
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
      history: 'all',
    }).then(() => {
      resolved = true;
    });

    await Promise.resolve();
    expect(pendingInvalidations.size).toBe(5);
    expect(resolved).toBe(false);

    resolveCreditInvalidation?.();
    await invalidation;
    expect(resolved).toBe(true);
  });
});
