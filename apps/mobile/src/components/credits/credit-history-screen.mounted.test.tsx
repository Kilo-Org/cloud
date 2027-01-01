/* eslint-disable max-lines -- the mounted screen regression covers bounded deduction history, error, and retry states */
import { InfiniteQueryObserver } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type TestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { i18n } from '@/i18n';
import { type CreditDeduction, type CreditPurchaseEntry } from '@/lib/credits/credit-history';

import { PersonalCreditHistoryScreen } from './credit-history-screen';

// FlashList renders through callbacks, so the mock walks `data` and mounts the
// footer the way the real list does; a host-string mock would drop both.
const flashListMock = vi.hoisted(
  () =>
    (props: {
      data: readonly unknown[];
      renderItem?: (info: { item: unknown; index: number }) => ReactNode;
      ListFooterComponent?: ReactNode;
    }) =>
      createElement(
        'FlashList',
        null,
        ...props.data.map((item, index) =>
          createElement(
            'FlashListRow',
            { key: String(index) },
            props.renderItem ? props.renderItem({ item, index }) : null
          )
        ),
        props.ListFooterComponent
          ? createElement('FlashListFooter', null, props.ListFooterComponent)
          : null
      )
);

const useCreditDeductionHistoryMock = vi.hoisted(() => vi.fn());

const foregroundRefresh = vi.hoisted(() => ({
  calls: [] as {
    keys: readonly (readonly unknown[])[];
    options?: { recoveryScope?: boolean; onRefresh?: () => void | Promise<void> };
  }[],
}));
const creditHistoryForegroundRefreshKeysSentinel = vi.hoisted(() => {
  const deductionKey = [['user', 'getCreditDeductionHistorySentinel']] as const;
  const purchaseKey = [['user', 'getCreditPurchaseHistorySentinel']] as const;
  return { deductionKey, purchaseKey, keys: [deductionKey, purchaseKey] as const };
});
vi.mock('@/lib/credit-history-query-key', () => ({
  CREDIT_HISTORY_FOREGROUND_REFRESH_KEYS: creditHistoryForegroundRefreshKeysSentinel.keys,
}));

vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: (
    keys: readonly (readonly unknown[])[],
    options?: { recoveryScope?: boolean; onRefresh?: () => void | Promise<void> }
  ) => {
    foregroundRefresh.calls.push({ keys, options });
  },
}));

const state = vi.hoisted(() => ({
  purchases: {
    query: {
      status: 'success' as string,
      isError: false,
      isFetchNextPageError: false,
      isFetching: false,
      isFetchingNextPage: false,
      error: null as unknown,
      refetch: vi.fn(),
      fetchNextPage: vi.fn(),
    },
    entries: [] as unknown[],
    hasMore: false,
    isRetentionLimited: false,
  },
  deductions: {
    query: {
      status: 'success' as string,
      isError: false,
      isFetchNextPageError: false,
      isFetching: false,
      isFetchingNextPage: false,
      error: null as unknown,
      refetch: vi.fn(),
      fetchNextPage: vi.fn(),
    },
    deductions: [] as unknown[],
    hasMore: false,
    isRetentionLimited: false,
  },
  grants: {
    data: undefined as unknown,
    isError: false,
    isPending: false,
    isFetching: false,
    error: null as unknown,
    refetch: vi.fn(),
  },
}));

vi.mock('@shopify/flash-list', () => ({ FlashList: flashListMock }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: 'AnimatedView' },
  FadeIn: { duration: () => ({}) },
  FadeOut: { duration: () => ({}) },
}));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/components/ui/icons', () => ({ Receipt: 'Receipt' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/tab-screen', () => ({ useTabBarBottomPadding: () => 0 }));
vi.mock('@/lib/a11y/tap-target', () => ({
  STATE_ACTION_CLASS: 'min-h-[48px]',
  TOUCH_TARGET_OVERHANG_DP: 8,
}));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/components/credits/credit-history-rows', () => ({
  PurchaseHistoryRow: 'PurchaseHistoryRow',
  LedgerHistoryRow: 'LedgerHistoryRow',
  GrantHistoryRow: 'GrantHistoryRow',
}));
vi.mock('@/lib/hooks/use-personal-credits', () => ({
  useCreditPurchaseHistory: () => state.purchases,
  useCreditDeductionHistory: (...args: unknown[]) => {
    useCreditDeductionHistoryMock(...args);
    return state.deductions;
  },
  useCreditGrantHistory: () => state.grants,
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    user: {
      getCreditPurchaseReceipt: {
        mutationOptions: () => ({
          mutationFn: () => Promise.resolve({ url: null }),
        }),
      },
    },
  }),
}));

function deduction(overrides: Partial<CreditDeduction> = {}): CreditDeduction {
  return {
    id: 'deduction-1',
    date: '2026-11-11T10:00:00.000Z',
    description: 'Usage',
    amount_mUsd: -1_000_000,
    kind: 'deduction',
    expiry: null,
    reason: 'usage',
    planName: null,
    purchase: null,
    ...overrides,
  };
}

function purchase(overrides: Partial<CreditPurchaseEntry> = {}): CreditPurchaseEntry {
  return {
    id: 'purchase-1',
    date: '2026-11-12T10:00:00.000Z',
    kind: 'purchase',
    amount_mUsd: 10_000_000,
    expiryDate: '2027-11-12T00:00:00.000Z',
    creditSource: 'stripe',
    ...overrides,
  };
}

function nodesOfType(renderer: TestRenderer.ReactTestRenderer, type: string) {
  return renderer.root.findAll(node => String(node.type) === type);
}

/** Every string the screen paints, so a hidden line is visible to a test. */
function texts(renderer: TestRenderer.ReactTestRenderer): string[] {
  const collected: string[] = [];
  const walk = (instance: TestRenderer.ReactTestInstance): void => {
    for (const child of instance.children) {
      if (typeof child === 'string') {
        collected.push(child);
      } else if (typeof child !== 'number') {
        walk(child);
      }
    }
  };
  walk(renderer.root);
  return collected;
}

beforeEach(() => {
  foregroundRefresh.calls = [];
  state.purchases.query.status = 'success';
  state.purchases.query.isError = false;
  state.purchases.query.isFetchNextPageError = false;
  state.purchases.query.isFetching = false;
  state.purchases.query.isFetchingNextPage = false;
  state.purchases.query.error = null;
  state.purchases.query.refetch.mockClear();
  state.purchases.query.fetchNextPage.mockClear();
  state.purchases.entries = [];
  state.purchases.hasMore = false;
  state.purchases.isRetentionLimited = false;
  useCreditDeductionHistoryMock.mockClear();
  state.deductions.query.status = 'success';
  state.deductions.query.isError = false;
  state.deductions.query.isFetchNextPageError = false;
  state.deductions.query.isFetching = false;
  state.deductions.query.isFetchingNextPage = false;
  state.deductions.query.error = null;
  state.deductions.query.refetch.mockClear();
  state.deductions.query.fetchNextPage.mockClear();
  state.deductions.deductions = [];
  state.deductions.hasMore = false;
  state.deductions.isRetentionLimited = false;
  state.grants.data = undefined;
  state.grants.isError = false;
  state.grants.isPending = false;
  state.grants.isFetching = false;
  state.grants.error = null;
  state.grants.refetch.mockClear();
});

describe('PersonalCreditHistoryScreen', () => {
  it('reads deductions from the bounded deduction-history query and pages them with Load more', async () => {
    state.deductions.deductions = [deduction()];
    state.deductions.hasMore = true;
    const { renderer, unmount } = await renderWithProviders(
      createElement(PersonalCreditHistoryScreen)
    );

    expect(useCreditDeductionHistoryMock).toHaveBeenCalledWith(true);
    expect(nodesOfType(renderer, 'LedgerHistoryRow')).toHaveLength(1);
    const loadMore = nodesOfType(renderer, 'Button').find(
      node => node.props.accessibilityLabel === 'Load more'
    );
    if (!loadMore) {
      throw new Error('the deduction Load more action did not render');
    }
    act(() => {
      (loadMore.props.onPress as () => void)();
    });
    expect(state.deductions.query.fetchNextPage).toHaveBeenCalledTimes(1);
    expect(state.purchases.query.fetchNextPage).not.toHaveBeenCalled();
    unmount();
  });

  it('names the ledger that failed and keeps the loaded purchases under it', async () => {
    state.purchases.entries = [purchase()];
    state.deductions.query.isError = true;
    const { renderer, unmount } = await renderWithProviders(
      createElement(PersonalCreditHistoryScreen)
    );

    // The purchases answered, so their rows stay; the failed ledger says so
    // instead of disappearing from the list without a word.
    expect(nodesOfType(renderer, 'PurchaseHistoryRow')).toHaveLength(1);
    expect(texts(renderer)).toContain("Couldn't load credit activity.");

    const retry = nodesOfType(renderer, 'Button').find(
      node => node.props.accessibilityLabel === 'Retry'
    );
    if (!retry) {
      throw new Error('the ledger retry action did not render');
    }
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(state.deductions.query.refetch).toHaveBeenCalledTimes(1);
    // Only the part that failed is re-read; the loaded purchases stay put.
    expect(state.purchases.query.refetch).not.toHaveBeenCalled();
    unmount();
  });

  it('keeps the whole-screen error when the ledger failed with no purchases at all', async () => {
    state.deductions.query.isError = true;
    const { renderer, unmount } = await renderWithProviders(
      createElement(PersonalCreditHistoryScreen)
    );

    expect(nodesOfType(renderer, 'QueryError')).toHaveLength(1);
    expect(nodesOfType(renderer, 'PurchaseHistoryRow')).toHaveLength(0);
    expect(texts(renderer)).not.toContain("Couldn't load credit activity.");
    unmount();
  });

  it('shows no ledger line while the list is healthy', async () => {
    state.purchases.entries = [purchase()];
    const { renderer, unmount } = await renderWithProviders(
      createElement(PersonalCreditHistoryScreen)
    );

    expect(nodesOfType(renderer, 'PurchaseHistoryRow')).toHaveLength(1);
    expect(texts(renderer)).not.toContain("Couldn't load credit activity.");
    unmount();
  });

  it('keeps the profile tab as the Back destination when there is no history', async () => {
    state.purchases.entries = [purchase()];
    const { renderer, unmount } = await renderWithProviders(
      createElement(PersonalCreditHistoryScreen)
    );

    // A restored route can open with nothing to pop, so the header itself
    // carries the tab root as the destination its Back lands on.
    expect(nodesOfType(renderer, 'ScreenHeader')[0]?.props.backFallback).toBe(
      '/(app)/(tabs)/(3_profile)'
    );
    unmount();
  });

  it('names the retention bound with no Load more at the bound', async () => {
    state.purchases.entries = [purchase()];
    state.purchases.isRetentionLimited = true;
    const { renderer, unmount } = await renderWithProviders(
      createElement(PersonalCreditHistoryScreen)
    );

    // The purchase read stopped at the cache's page bound, so the footer names
    // the bound where "Load more" would otherwise sit.
    expect(texts(renderer)).toContain(i18n.t('credits.history.retentionLimit'));
    expect(
      nodesOfType(renderer, 'Button').some(node => node.props.accessibilityLabel === 'Load more')
    ).toBe(false);
    expect(texts(renderer)).not.toContain('Older credit activity is available.');
    unmount();
  });

  it('keeps the truncated note and Load more below the bound', async () => {
    state.purchases.entries = [purchase()];
    state.purchases.hasMore = true;
    const { renderer, unmount } = await renderWithProviders(
      createElement(PersonalCreditHistoryScreen)
    );

    expect(texts(renderer)).toContain('Older credit activity is available.');
    expect(texts(renderer)).not.toContain(i18n.t('credits.history.retentionLimit'));
    expect(
      nodesOfType(renderer, 'Button').some(node => node.props.accessibilityLabel === 'Load more')
    ).toBe(true);
    unmount();
  });

  it('never renders the two notes together when the impossible flag pairing is forced', async () => {
    // The hooks can never return the bound flag next to `hasMore: true`, so
    // force the pairing from the mock side and hold the footer to one note.
    state.purchases.entries = [purchase()];
    state.purchases.hasMore = true;
    state.purchases.isRetentionLimited = true;
    const { renderer, unmount } = await renderWithProviders(
      createElement(PersonalCreditHistoryScreen)
    );

    expect(texts(renderer)).not.toContain(i18n.t('credits.history.retentionLimit'));
    expect(texts(renderer)).toContain('Older credit activity is available.');
    unmount();
  });

  it('renders a positive grant from the grant history as its own row', async () => {
    state.grants.data = {
      grants: [
        {
          id: 'grant-1',
          date: '2026-11-10T10:00:00.000Z',
          amount_mUsd: 12_500_000,
          kind: 'referral',
        },
      ],
      hasMore: false,
    };
    const { renderer, unmount } = await renderWithProviders(
      createElement(PersonalCreditHistoryScreen)
    );

    const grants = nodesOfType(renderer, 'GrantHistoryRow');
    expect(grants).toHaveLength(1);
    expect(grants[0]?.props.grant).toMatchObject({ id: 'grant-1', amount_mUsd: 12_500_000 });
    // A balance funded only by a grant still lists it, so the empty state
    // cannot swallow the one row the account has.
    expect(nodesOfType(renderer, 'EmptyState')).toHaveLength(0);
    unmount();
  });

  it('names the grants that failed and keeps the loaded purchases under it', async () => {
    state.purchases.entries = [purchase()];
    state.grants.isError = true;
    const { renderer, unmount } = await renderWithProviders(
      createElement(PersonalCreditHistoryScreen)
    );

    // The purchases answered, so their rows stay; the failed grants read says so
    // instead of vanishing from the list without a word.
    expect(nodesOfType(renderer, 'PurchaseHistoryRow')).toHaveLength(1);
    expect(texts(renderer)).toContain(i18n.t('credits.history.activityUnavailable'));

    const retry = nodesOfType(renderer, 'Button').find(
      node => node.props.accessibilityLabel === 'Retry'
    );
    if (!retry) {
      throw new Error('the grants retry action did not render');
    }
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(state.grants.refetch).toHaveBeenCalledTimes(1);
    // Only the part that failed is re-read; the loaded purchases stay put.
    expect(state.purchases.query.refetch).not.toHaveBeenCalled();
    unmount();
  });
});

describe('PersonalCreditHistoryScreen foreground refresh', () => {
  it('reconciles page one of both paged reads without touching sibling user keys', async () => {
    const { queryClient, unmount } = await renderWithProviders(
      createElement(PersonalCreditHistoryScreen)
    );
    const registration = foregroundRefresh.calls.findLast(
      call => call.options?.onRefresh !== undefined
    );
    expect(registration?.keys).toEqual(creditHistoryForegroundRefreshKeysSentinel.keys);
    expect(registration?.options?.recoveryScope).toBe(false);
    const onRefresh = registration?.options?.onRefresh;
    if (!onRefresh) {
      throw new Error('foreground refresh onRefresh handler not registered');
    }

    const siblingKey = [['user', 'getCreditGrantHistory'], { input: {}, type: 'query' }] as const;
    queryClient.setQueryData(siblingKey, { marker: true });

    const probe = (prefix: readonly unknown[]) => {
      const calls: number[] = [];
      const gate: { release?: () => void } = {};
      let hold = false;
      const queryKey = [...prefix, { input: {}, type: 'infinite' }] as const;
      const observer = new InfiniteQueryObserver(queryClient, {
        queryKey,
        // eslint-disable-next-line require-await -- an async query function is required by InfiniteQueryObserver.
        queryFn: async ({ pageParam }: { pageParam: number }) => {
          calls.push(pageParam);
          if (hold) {
            await new Promise<void>(resolve => {
              gate.release = resolve;
            });
          }
          return { entries: [{ id: `p${pageParam}` }], nextCursor: pageParam + 1, hasMore: true };
        },
        initialPageParam: 0,
        getNextPageParam: (_lastPage: unknown, _pages: unknown[], lastPageParam: number) =>
          lastPageParam + 1,
      });
      // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
      const unsubscribe = observer.subscribe(() => {});
      return {
        observer,
        calls,
        gate,
        setHold: (value: boolean) => {
          hold = value;
        },
        unsubscribe,
      };
    };

    const deductions = probe(creditHistoryForegroundRefreshKeysSentinel.deductionKey);
    const purchases = probe(creditHistoryForegroundRefreshKeysSentinel.purchaseKey);
    const prime = async (p: ReturnType<typeof probe>) => {
      await p.observer.refetch();
      await p.observer.fetchNextPage();
      await p.observer.fetchNextPage();
      expect(p.observer.getCurrentResult().data?.pages).toHaveLength(3);
      p.calls.length = 0;
      p.setHold(true);
    };
    await prime(deductions);
    await prime(purchases);

    const refresh = onRefresh();
    await vi.waitFor(() => {
      expect(deductions.gate.release).toBeTypeOf('function');
      expect(purchases.gate.release).toBeTypeOf('function');
    });
    expect(deductions.calls).toEqual([0]);
    expect(purchases.calls).toEqual([0]);
    expect(deductions.observer.getCurrentResult().data?.pages).toHaveLength(3);
    expect(purchases.observer.getCurrentResult().data?.pages).toHaveLength(3);

    deductions.gate.release?.();
    purchases.gate.release?.();
    await refresh;

    expect(deductions.calls).toEqual([0]);
    expect(purchases.calls).toEqual([0]);
    expect(deductions.observer.getCurrentResult().data?.pages).toHaveLength(1);
    expect(purchases.observer.getCurrentResult().data?.pages).toHaveLength(1);
    expect(queryClient.getQueryState(siblingKey)?.isInvalidated).not.toBe(true);

    deductions.unsubscribe();
    purchases.unsubscribe();
    unmount();
  });
});
