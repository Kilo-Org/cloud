import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { createTestQueryClient, renderWithProviders } from '@/test/render-with-providers';

import { useStoreCreditPurchaseCatalog } from './use-store-credit-purchase-catalog';

vi.mock('@/lib/trpc', () => {
  const pathFilter = (key: string) => () => ({ queryKey: [key] });
  return {
    useTRPC: () => ({
      credits: {
        getMobileStoreProducts: {
          queryOptions: () => ({
            queryKey: ['mobile-credit-products'],
            queryFn: () => Promise.resolve(null),
          }),
        },
      },
      user: {
        getContextBalance: { pathFilter: pathFilter('context-balance') },
        getCreditBlocks: { pathFilter: pathFilter('credit-blocks') },
        getCreditSummary: { pathFilter: pathFilter('credit-summary') },
      },
    }),
  };
});

type HookResult = ReturnType<typeof useStoreCreditPurchaseCatalog>;

async function mountHook(queryClient = createTestQueryClient()) {
  let current: HookResult | null = null;
  function Harness() {
    current = useStoreCreditPurchaseCatalog();
    return null;
  }
  const { unmount } = await renderWithProviders(createElement(Harness), { queryClient });
  return {
    unmount,
    api: () => {
      if (current === null) {
        throw new Error('hook has not rendered yet');
      }
      return current;
    },
  };
}

function deferred() {
  let complete: () => void = () => undefined;
  const promise = new Promise<void>(resolve => {
    complete = resolve;
  });
  return {
    promise,
    resolve: () => {
      complete();
    },
  };
}

describe('useStoreCreditPurchaseCatalog invalidateAfterCompletion', () => {
  it('dispatches all three invalidations and resolves after a rejection', async () => {
    const queryClient = createTestQueryClient();
    const slow = deferred();
    const invalidateQueries = vi
      .spyOn(queryClient, 'invalidateQueries')
      .mockImplementationOnce(() => Promise.reject(new Error('refetch failed')))
      .mockImplementationOnce(() => slow.promise)
      .mockResolvedValue(undefined);
    const { api, unmount } = await mountHook(queryClient);
    try {
      let settled = false;
      const completion = (async () => {
        await api().invalidateAfterCompletion();
        settled = true;
      })();

      await Promise.resolve();
      expect(invalidateQueries).toHaveBeenCalledTimes(3);
      expect(invalidateQueries.mock.calls.map(call => call[0])).toEqual([
        { queryKey: ['context-balance'] },
        { queryKey: ['credit-blocks'] },
        { queryKey: ['credit-summary'] },
      ]);
      // Still waiting on the slower invalidation to settle.
      expect(settled).toBe(false);

      slow.resolve();
      await completion;
      expect(settled).toBe(true);
    } finally {
      unmount();
    }
  });

  it('dispatches the remaining invalidations when one throws synchronously', async () => {
    const queryClient = createTestQueryClient();
    const invalidateQueries = vi
      .spyOn(queryClient, 'invalidateQueries')
      .mockImplementationOnce(() => {
        throw new Error('sync failure');
      })
      .mockResolvedValue(undefined);
    const { api, unmount } = await mountHook(queryClient);
    try {
      await expect(api().invalidateAfterCompletion()).resolves.toBeUndefined();
      expect(invalidateQueries).toHaveBeenCalledTimes(3);
    } finally {
      unmount();
    }
  });
});
