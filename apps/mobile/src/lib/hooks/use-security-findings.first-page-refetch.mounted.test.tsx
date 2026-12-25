import { InfiniteQueryObserver } from '@tanstack/react-query';
import { createElement, useEffect } from 'react';
import { act, type TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestQueryClient, renderWithProviders } from '@/test/render-with-providers';
import {
  type ListFindingsFilters,
  useSecurityFindingsFirstPageRefetch,
} from './use-security-findings';

const trpcStub = vi.hoisted(() => ({
  securityAgent: {
    listFindings: { queryKey: () => ['securityAgent', 'listFindings'] },
  },
  organizations: {
    securityAgent: {
      listFindings: { queryKey: () => ['organizations', 'securityAgent', 'listFindings'] },
    },
  },
}));

vi.mock('expo-crypto', () => ({ randomUUID: () => 'not-used' }));
vi.mock('@/lib/hooks/use-security-agent-commands', () => ({
  trackSecurityAgentCommand: vi.fn(),
}));
vi.mock('@/lib/refusal-toast', () => ({ announceTrialRefusal: vi.fn() }));
vi.mock('@/lib/trial-refusal', () => ({
  useBillingAction: () => undefined,
  useCanManageBilling: () => false,
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => trpcStub,
  trpcClient: {},
}));

type Page = { findings: { id: string }[] };
const page = (id: string): Page => ({ findings: [{ id }] });

let mounted: TestRenderer.ReactTestRenderer | undefined = undefined;
const observers: { destroy: () => void }[] = [];

beforeEach(() => {
  mounted = undefined;
  observers.length = 0;
});

afterEach(() => {
  for (const observer of observers) {
    observer.destroy();
  }
  mounted?.unmount();
  mounted = undefined;
});

function Probe({
  filters,
  onReady,
}: {
  filters: ListFindingsFilters;
  onReady: (refetch: () => Promise<void>) => void;
}) {
  const refetch = useSecurityFindingsFirstPageRefetch('personal', filters);
  useEffect(() => {
    onReady(refetch);
  }, [onReady, refetch]);
  return null;
}

describe('useSecurityFindingsFirstPageRefetch', () => {
  it('reconciles only the exact filter key and preserves narrower variants', async () => {
    const queryClient = createTestQueryClient();
    const broadFilters: ListFindingsFilters = {
      sortBy: 'severity_desc',
      limit: 50,
      offset: 0,
      status: 'open',
    };
    const narrowFilters: ListFindingsFilters = { ...broadFilters, severity: 'high' };
    const baseKey = ['securityAgent', 'listFindings'];
    const broadKey = [...baseKey, broadFilters];
    const narrowKey = [...baseKey, narrowFilters];
    const calls = {
      broad: [] as number[],
      narrow: [] as number[],
    };
    const makeObserver = (queryKey: readonly unknown[], target: number[]) => {
      const observer = new InfiniteQueryObserver(queryClient, {
        queryKey,
        // eslint-disable-next-line require-await -- the recipe pins an async queryFn; the body needs no await.
        queryFn: async ({ pageParam }: { pageParam: number }): Promise<Page> => {
          target.push(pageParam);
          return page(`p${pageParam}`);
        },
        initialPageParam: 0,
        getNextPageParam: (_lastPage: Page, _pages: Page[], lastPageParam: number) =>
          lastPageParam + 1,
      });
      observers.push(observer);
      return observer;
    };
    const broad = makeObserver(broadKey, calls.broad);
    const narrow = makeObserver(narrowKey, calls.narrow);
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribeBroad = broad.subscribe(() => {});
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribeNarrow = narrow.subscribe(() => {});

    await broad.refetch();
    await narrow.refetch();
    await broad.fetchNextPage();
    await narrow.fetchNextPage();
    expect(broad.getCurrentResult().data?.pages).toHaveLength(2);
    expect(narrow.getCurrentResult().data?.pages).toHaveLength(2);
    calls.broad.length = 0;
    calls.narrow.length = 0;

    const ready: { current?: () => Promise<void> } = {};
    const onReady = (refetch: () => Promise<void>) => {
      ready.current = refetch;
    };
    const rendered = await renderWithProviders(
      createElement(Probe, { filters: broadFilters, onReady }),
      { queryClient }
    );
    mounted = rendered.renderer;

    await act(async () => {
      await ready.current?.();
    });

    expect(calls.broad).toEqual([0]);
    expect(broad.getCurrentResult().data?.pages).toHaveLength(1);
    expect(calls.narrow).toEqual([]);
    expect(queryClient.getQueryState(narrowKey)?.isInvalidated).toBe(false);
    expect(narrow.getCurrentResult().data?.pages).toHaveLength(2);

    unsubscribeBroad();
    unsubscribeNarrow();
  });
});
