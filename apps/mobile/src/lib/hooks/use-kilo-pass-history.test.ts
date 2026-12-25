import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  type KiloPassBillingHistory,
  type KiloPassCreditHistory,
  useKiloPassBillingHistory,
  useKiloPassCreditHistory,
} from './use-kilo-pass-history';

type Ledger = 'billing' | 'credit';

type LedgerRequest = {
  ledger: Ledger;
  pageParam: unknown;
};

type LedgerConfig = {
  infiniteQueryKey: () => readonly unknown[];
  infiniteQueryOptions: (
    input: unknown,
    options: Record<string, unknown>
  ) => Record<string, unknown>;
};

const state = vi.hoisted(() => {
  const requests: LedgerRequest[] = [];
  const holdPageOne = new Set<Ledger>();
  const heldPageOne = new Map<Ledger, () => void>();
  const failColdPageOne = new Set<Ledger>();

  function createLedger(ledger: Ledger): LedgerConfig {
    const key = ['kiloPass', ledger === 'billing' ? 'getBillingHistory' : 'getCreditHistory'];
    return {
      infiniteQueryKey: () => key,
      infiniteQueryOptions: (_input, options) => ({
        ...options,
        queryKey: key,
        initialPageParam: null,
        queryFn: async ({ pageParam }: { pageParam: unknown }) => {
          requests.push({ ledger, pageParam });
          if (pageParam === null && failColdPageOne.has(ledger)) {
            throw new Error(`${ledger} cold load failed`);
          }
          if (pageParam === null && holdPageOne.has(ledger)) {
            await new Promise<void>(resolve => {
              heldPageOne.set(ledger, resolve);
            });
          }
          return {
            entries: [{ ledger, pageParam }],
            cursor: `next-${String(pageParam)}`,
            hasMore: true,
          };
        },
      }),
    };
  }

  const mockTrpc = {
    kiloPass: {
      getBillingHistory: createLedger('billing'),
      getCreditHistory: createLedger('credit'),
    },
  };

  return { requests, holdPageOne, heldPageOne, failColdPageOne, mockTrpc };
});

vi.mock('@/lib/trpc', () => ({ useTRPC: () => state.mockTrpc }));

type Probe = {
  billing?: KiloPassBillingHistory;
  credit?: KiloPassCreditHistory;
};

function HookHarness({ enabled, probe }: { enabled: boolean; probe: Probe }) {
  probe.billing = useKiloPassBillingHistory(enabled);
  probe.credit = useKiloPassCreditHistory(enabled);
  return null;
}

function createQueryClient(staleTime: number) {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime } },
  });
}

function mount(
  queryClient: QueryClient,
  probe: Probe,
  enabled = true
): TestRenderer.ReactTestRenderer {
  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
  act(() => {
    renderer = TestRenderer.create(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(HookHarness, { enabled, probe })
      )
    );
  });
  // act() is synchronous; renderer is assigned inside the callback.
  return renderer as unknown as TestRenderer.ReactTestRenderer;
}

async function waitFor(check: () => void) {
  await act(async () => {
    await vi.waitFor(check);
  });
}

async function settle(queryClient: QueryClient) {
  await waitFor(() => {
    expect(queryClient.isFetching()).toBe(0);
  });
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

function releaseHeldPageOne() {
  for (const release of state.heldPageOne.values()) {
    release();
  }
  state.heldPageOne.clear();
}

async function loadNextPage(probe: Probe, page: number): Promise<void> {
  if (page > 5) {
    return;
  }
  act(() => {
    probe.billing?.query.fetchNextPage();
    probe.credit?.query.fetchNextPage();
  });
  await waitFor(() => {
    expect(probe.billing?.entries).toHaveLength(page);
    expect(probe.credit?.entries).toHaveLength(page);
  });
  await loadNextPage(probe, page + 1);
}

async function loadFivePages(probe: Probe) {
  await waitFor(() => {
    expect(probe.billing?.entries).toHaveLength(1);
    expect(probe.credit?.entries).toHaveLength(1);
  });
  await loadNextPage(probe, 2);
}

afterEach(() => {
  onlineManager.setOnline(true);
  state.requests.length = 0;
  state.holdPageOne.clear();
  state.failColdPageOne.clear();
  releaseHeldPageOne();
  vi.restoreAllMocks();
});

describe('use-kilo-pass-history', () => {
  it('reconciles only page one per ledger on a stale reopen', async () => {
    const queryClient = createQueryClient(0);
    const probe: Probe = {};
    const first = mount(queryClient, probe);
    await loadFivePages(probe);
    act(() => {
      first.unmount();
    });

    state.requests.length = 0;
    state.holdPageOne.add('billing');
    state.holdPageOne.add('credit');
    const reopened = mount(queryClient, probe);

    await waitFor(() => {
      expect(state.heldPageOne.size).toBe(2);
    });
    // Both ledgers asked for page one, and the retained rows stayed on screen
    // while that refresh was still in flight.
    expect(state.requests).toHaveLength(2);
    expect(state.requests.map(request => request.pageParam)).toEqual([null, null]);
    expect(probe.billing?.entries).toHaveLength(5);
    expect(probe.credit?.entries).toHaveLength(5);

    act(() => {
      releaseHeldPageOne();
    });
    await waitFor(() => {
      expect(probe.billing?.entries).toHaveLength(1);
      expect(probe.credit?.entries).toHaveLength(1);
    });
    await settle(queryClient);
    // No retained page was requested after page one.
    expect(state.requests).toHaveLength(2);
    expect(state.requests.map(request => request.ledger).sort()).toEqual(['billing', 'credit']);
    expect(state.requests.map(request => request.pageParam)).toEqual([null, null]);
    act(() => {
      reopened.unmount();
    });
  });

  it('performs no fetches on a reopen with fresh cached pages', async () => {
    const queryClient = createQueryClient(Number.POSITIVE_INFINITY);
    const probe: Probe = {};
    const first = mount(queryClient, probe);
    await loadFivePages(probe);
    act(() => {
      first.unmount();
    });

    state.requests.length = 0;
    const reopened = mount(queryClient, probe);
    await act(async () => {
      await Promise.resolve();
    });
    expect(state.requests).toHaveLength(0);
    expect(probe.billing?.entries).toHaveLength(5);
    expect(probe.credit?.entries).toHaveLength(5);
    act(() => {
      reopened.unmount();
    });
  });

  it('performs a single initial fetch per ledger on a cold open', async () => {
    const queryClient = createQueryClient(0);
    const probe: Probe = {};
    const renderer = mount(queryClient, probe);

    await waitFor(() => {
      expect(probe.billing?.entries).toHaveLength(1);
      expect(probe.credit?.entries).toHaveLength(1);
    });
    await settle(queryClient);
    expect(state.requests).toHaveLength(2);
    expect(state.requests.map(request => request.ledger).sort()).toEqual(['billing', 'credit']);
    expect(state.requests.map(request => request.pageParam)).toEqual([null, null]);
    act(() => {
      renderer.unmount();
    });
  });

  it('performs no fetches while disabled, even with stale cached pages', async () => {
    const queryClient = createQueryClient(0);
    const probe: Probe = {};
    const first = mount(queryClient, probe);
    await loadFivePages(probe);
    act(() => {
      first.unmount();
    });

    state.requests.length = 0;
    const disabled = mount(queryClient, probe, false);
    await act(async () => {
      await Promise.resolve();
    });
    expect(state.requests).toHaveLength(0);
    act(() => {
      disabled.unmount();
    });
  });

  it('retries page one for each ledger when a cold load failed and the app reconnects', async () => {
    const queryClient = createQueryClient(0);
    const probe: Probe = {};
    state.failColdPageOne.add('billing');
    state.failColdPageOne.add('credit');
    onlineManager.setOnline(false);
    const renderer = mount(queryClient, probe);

    await waitFor(() => {
      expect(probe.billing?.query.isError).toBe(true);
      expect(probe.credit?.query.isError).toBe(true);
    });
    expect(state.requests).toHaveLength(2);
    expect(probe.billing?.entries).toEqual([]);
    expect(probe.credit?.entries).toEqual([]);

    state.failColdPageOne.clear();
    state.requests.length = 0;
    act(() => {
      onlineManager.setOnline(true);
    });
    await waitFor(() => {
      expect(probe.billing?.entries).toHaveLength(1);
      expect(probe.credit?.entries).toHaveLength(1);
    });
    await settle(queryClient);
    expect(state.requests).toHaveLength(2);
    expect(state.requests.map(request => request.ledger).sort()).toEqual(['billing', 'credit']);
    expect(state.requests.map(request => request.pageParam)).toEqual([null, null]);
    act(() => {
      renderer.unmount();
    });
  });

  it('reconciles only page one per ledger on a stale reconnect', async () => {
    const queryClient = createQueryClient(0);
    const probe: Probe = {};
    const renderer = mount(queryClient, probe);
    await loadFivePages(probe);

    state.requests.length = 0;
    onlineManager.setOnline(false);
    act(() => {
      onlineManager.setOnline(true);
    });
    await waitFor(() => {
      expect(state.requests).toHaveLength(2);
      expect(state.requests.map(request => request.pageParam)).toEqual([null, null]);
    });
    await waitFor(() => {
      expect(probe.billing?.entries).toHaveLength(1);
      expect(probe.credit?.entries).toHaveLength(1);
    });
    await settle(queryClient);
    expect(state.requests).toHaveLength(2);
    expect(state.requests.map(request => request.ledger).sort()).toEqual(['billing', 'credit']);
    expect(state.requests.map(request => request.pageParam)).toEqual([null, null]);
    act(() => {
      renderer.unmount();
    });
  });
});
