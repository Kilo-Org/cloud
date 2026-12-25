/* eslint-disable max-lines -- the open, reopen, disabled, failed-refresh, and reconnect contracts share one mounted harness. */
import { createElement } from 'react';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type KiloPassBillingHistory,
  type KiloPassCreditHistory,
  useKiloPassBillingHistory,
  useKiloPassCreditHistory,
} from '@/lib/hooks/use-kilo-pass-history';
import { act, TestRenderer } from '@/test/renderer';
import { waitFor } from '@/test/render-with-providers';

type Ledger = 'billing' | 'credit';

type Page = {
  entries: { id: string }[];
  hasMore: boolean;
  cursor: string | null;
};

type PageHandler = (pageParam: string | undefined) => Promise<Page>;

const state = vi.hoisted(() => {
  const requests: Record<Ledger, (string | undefined)[]> = {
    billing: [],
    credit: [],
  };
  const handlers: Record<Ledger, PageHandler> = {
    billing: (_pageParam: string | undefined) =>
      Promise.resolve({
        entries: [],
        hasMore: false,
        cursor: null,
      }),
    credit: (_pageParam: string | undefined) =>
      Promise.resolve({
        entries: [],
        hasMore: false,
        cursor: null,
      }),
  };
  return { requests, handlers };
});

vi.mock('@/lib/trpc', () => {
  const ledger = (name: Ledger, path: string) => {
    const queryKeyOf = (input: unknown) => ['kiloPass', path, { type: 'infinite', input }];
    return {
      pathFilter: () => ({ queryKey: ['kiloPass', path] }),
      infiniteQueryKey: queryKeyOf,
      infiniteQueryOptions: (input: unknown, options: Record<string, unknown>) => ({
        queryKey: queryKeyOf(input),
        initialPageParam: undefined,
        queryFn: ({ pageParam }: { pageParam: string | undefined }) => {
          state.requests[name].push(pageParam);
          return state.handlers[name](pageParam);
        },
        ...options,
      }),
    };
  };
  const kiloPass = {
    getBillingHistory: ledger('billing', 'getBillingHistory'),
    getCreditHistory: ledger('credit', 'getCreditHistory'),
  };
  const trpcProxy = { kiloPass };
  return { useTRPC: () => trpcProxy };
});

type ProbeValues = {
  billing: KiloPassBillingHistory;
  credit: KiloPassCreditHistory;
};

const probeRef: { current: ProbeValues | null } = { current: null };

function currentProbe(): ProbeValues {
  if (probeRef.current === null) {
    throw new Error('probe is not mounted');
  }
  return probeRef.current;
}

function hasEntries(expectedEntries: number): boolean {
  const probe = probeRef.current;
  if (probe === null) {
    return false;
  }
  return (
    probe.billing.entries.length === expectedEntries &&
    probe.credit.entries.length === expectedEntries
  );
}

function hasFailedLoad(): boolean {
  const probe = probeRef.current;
  if (probe === null) {
    return false;
  }
  return probe.billing.query.isError && probe.credit.query.isError;
}

function requireRenderer(
  value: TestRenderer.ReactTestRenderer | undefined
): TestRenderer.ReactTestRenderer {
  if (value === undefined) {
    throw new Error('renderer is not mounted');
  }
  return value;
}

function Probe({ enabled }: { enabled: boolean }) {
  const billing = useKiloPassBillingHistory(enabled);
  const credit = useKiloPassCreditHistory(enabled);
  // A consumer's error state reads these, so the observer must track them to
  // re-render the probe when a failed load settles.
  void billing.query.isError;
  void credit.query.isError;
  probeRef.current = { billing, credit };
  return null;
}

function createClient(staleTime = Infinity): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime } },
  });
}

function tree(client: QueryClient, enabled = true) {
  return createElement(QueryClientProvider, { client }, createElement(Probe, { enabled }));
}

function entryIds(history: { entries: readonly unknown[] }): string[] {
  return history.entries.map(entry => (entry as { id: string }).id);
}

function pageHandler(ledger: Ledger): PageHandler {
  return pageParam => {
    const pageNumber = pageParam === undefined ? 1 : Number(pageParam.replace('cursor-', ''));
    return Promise.resolve({
      entries: [{ id: `${ledger}-${pageNumber}` }],
      hasMore: true,
      cursor: `cursor-${pageNumber + 1}`,
    });
  };
}

function installPages() {
  state.handlers.billing = pageHandler('billing');
  state.handlers.credit = pageHandler('credit');
}

function resetRequests() {
  state.requests.billing.length = 0;
  state.requests.credit.length = 0;
}

function mount(client: QueryClient, enabled = true): PromiseLike<TestRenderer.ReactTestRenderer> {
  return act(() => TestRenderer.create(tree(client, enabled)));
}

async function loadNextPage(expectedEntries: number) {
  const probe = probeRef.current;
  if (probe === null) {
    throw new Error('probe is not mounted');
  }
  await act(async () => {
    await (probe.billing.query.fetchNextPage as unknown as () => Promise<unknown>)();
    await (probe.credit.query.fetchNextPage as unknown as () => Promise<unknown>)();
  });
  await waitFor(() => hasEntries(expectedEntries));
}

async function flush() {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

describe('Kilo Pass ledger reopen and reconnect refreshes', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

  beforeEach(() => {
    onlineManager.setOnline(true);
    probeRef.current = null;
    resetRequests();
    installPages();
  });

  afterEach(async () => {
    if (renderer !== undefined) {
      await act(() => {
        renderer?.unmount();
      });
      renderer = undefined;
    }
    onlineManager.setOnline(true);
    probeRef.current = null;
  });

  it('cold opens both ledgers with one page-one request each', async () => {
    const client = createClient();
    renderer = await mount(client);

    await waitFor(() => hasEntries(1));

    expect(state.requests).toEqual({ billing: [undefined], credit: [undefined] });
    expect(entryIds(currentProbe().billing)).toEqual(['billing-1']);
    expect(entryIds(currentProbe().credit)).toEqual(['credit-1']);
    expect(currentProbe().billing.hasMore).toBe(true);
    expect(currentProbe().credit.hasMore).toBe(true);
  });

  it('reopens over fresh retained pages without any request', async () => {
    const client = createClient();
    renderer = await mount(client);
    await waitFor(() => hasEntries(1));
    await loadNextPage(2);

    await act(() => {
      requireRenderer(renderer).unmount();
    });
    renderer = undefined;
    resetRequests();

    renderer = await mount(client);
    await waitFor(() => probeRef.current !== null);
    await flush();

    expect(state.requests).toEqual({ billing: [], credit: [] });
    expect(entryIds(currentProbe().billing)).toEqual(['billing-1', 'billing-2']);
    expect(entryIds(currentProbe().credit)).toEqual(['credit-1', 'credit-2']);
    expect(currentProbe().billing.hasMore).toBe(true);
  });

  it('reconciles only page one on a stale reopen over multiple retained pages', async () => {
    const client = createClient(0);
    renderer = await mount(client);
    await waitFor(() => hasEntries(1));
    await loadNextPage(2);
    await loadNextPage(3);

    await act(() => {
      requireRenderer(renderer).unmount();
    });
    renderer = undefined;
    resetRequests();

    let release: (() => void) | undefined = undefined;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const holdFirstPage = (ledger: Ledger): PageHandler => {
      const answer = pageHandler(ledger);
      return async pageParam => {
        if (pageParam === undefined) {
          await gate;
        }
        return answer(pageParam);
      };
    };
    state.handlers.billing = holdFirstPage('billing');
    state.handlers.credit = holdFirstPage('credit');

    renderer = await mount(client);
    await waitFor(
      () =>
        release !== undefined &&
        state.requests.billing.length === 1 &&
        state.requests.credit.length === 1
    );

    // The retained rows stay on screen while page one is in flight.
    expect(entryIds(currentProbe().billing)).toEqual(['billing-1', 'billing-2', 'billing-3']);
    expect(entryIds(currentProbe().credit)).toEqual(['credit-1', 'credit-2', 'credit-3']);

    await act(async () => {
      release?.();
      await gate;
    });
    await waitFor(() => hasEntries(1));

    expect(state.requests).toEqual({ billing: [undefined], credit: [undefined] });
    expect(entryIds(currentProbe().billing)).toEqual(['billing-1']);
    expect(entryIds(currentProbe().credit)).toEqual(['credit-1']);
  });

  it('keeps retained rows when a stale reopen page-one refresh fails', async () => {
    const client = createClient();
    renderer = await mount(client);
    await waitFor(() => hasEntries(1));
    await loadNextPage(2);
    await loadNextPage(3);

    await act(() => {
      requireRenderer(renderer).unmount();
    });
    renderer = undefined;
    await client.invalidateQueries({ queryKey: ['kiloPass'], refetchType: 'none' });
    resetRequests();

    state.handlers.billing = () => Promise.reject(new Error('billing refresh failed'));
    state.handlers.credit = () => Promise.reject(new Error('credit refresh failed'));

    renderer = await mount(client);
    await waitFor(
      () =>
        state.requests.billing.length === 1 &&
        state.requests.credit.length === 1 &&
        client
          .getQueryCache()
          .getAll()
          .every(query => query.state.fetchStatus === 'idle')
    );

    expect(state.requests).toEqual({ billing: [undefined], credit: [undefined] });
    expect(entryIds(currentProbe().billing)).toEqual(['billing-1', 'billing-2', 'billing-3']);
    expect(entryIds(currentProbe().credit)).toEqual(['credit-1', 'credit-2', 'credit-3']);
    expect(currentProbe().billing.hasMore).toBe(true);
  });

  it('does not fetch while disabled, then reconciles page one when enabled', async () => {
    const client = createClient();
    renderer = await mount(client);
    await waitFor(() => hasEntries(1));
    await loadNextPage(2);

    await act(() => {
      requireRenderer(renderer).unmount();
    });
    renderer = undefined;
    await client.invalidateQueries({ queryKey: ['kiloPass'], refetchType: 'none' });
    resetRequests();

    renderer = await mount(client, false);
    await waitFor(() => probeRef.current !== null);
    await flush();

    expect(state.requests).toEqual({ billing: [], credit: [] });
    expect(entryIds(currentProbe().billing)).toEqual(['billing-1', 'billing-2']);
    expect(entryIds(currentProbe().credit)).toEqual(['credit-1', 'credit-2']);

    await act(() => {
      requireRenderer(renderer).update(tree(client, true));
    });
    await waitFor(() => hasEntries(1));

    expect(state.requests).toEqual({ billing: [undefined], credit: [undefined] });
    expect(entryIds(currentProbe().billing)).toEqual(['billing-1']);
    expect(entryIds(currentProbe().credit)).toEqual(['credit-1']);
  });

  it('reconciles page one on reconnect over stale retained pages', async () => {
    const client = createClient();
    renderer = await mount(client);
    await waitFor(() => hasEntries(1));
    await loadNextPage(2);
    await loadNextPage(3);

    resetRequests();
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['kiloPass'], refetchType: 'none' });
    });
    expect(state.requests).toEqual({ billing: [], credit: [] });

    await act(() => {
      onlineManager.setOnline(false);
    });
    await act(() => {
      onlineManager.setOnline(true);
    });
    await waitFor(() => hasEntries(1));

    expect(state.requests).toEqual({ billing: [undefined], credit: [undefined] });
    expect(entryIds(currentProbe().billing)).toEqual(['billing-1']);
    expect(entryIds(currentProbe().credit)).toEqual(['credit-1']);
  });

  it('retries a failed cold first-page load on reconnect', async () => {
    const attempts = { billing: 0, credit: 0 };
    const failFirst = (ledger: Ledger): PageHandler => {
      const answer = pageHandler(ledger);
      return pageParam => {
        attempts[ledger] += 1;
        if (attempts[ledger] === 1) {
          return Promise.reject(new Error('offline'));
        }
        return answer(pageParam);
      };
    };
    state.handlers.billing = failFirst('billing');
    state.handlers.credit = failFirst('credit');

    onlineManager.setOnline(false);
    const client = createClient();
    renderer = await mount(client);
    await waitFor(
      () =>
        state.requests.billing.length === 1 && state.requests.credit.length === 1 && hasFailedLoad()
    );

    await act(() => {
      onlineManager.setOnline(true);
    });
    await waitFor(() => hasEntries(1));

    expect(state.requests).toEqual({
      billing: [undefined, undefined],
      credit: [undefined, undefined],
    });
    expect(entryIds(currentProbe().billing)).toEqual(['billing-1']);
    expect(entryIds(currentProbe().credit)).toEqual(['credit-1']);
  });
});
