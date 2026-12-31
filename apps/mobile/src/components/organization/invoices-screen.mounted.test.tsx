/* eslint-disable max-lines -- cohesive mounted suite for the invoices screen state contract */

// Invoices screen state contract: loading skeleton, first-page error
// (retryable vs. permanent NOT_FOUND/FORBIDDEN/UNAUTHORIZED no-retry), the empty
// state, the `hasMore` footer (truncated string + Load more, busy while a page is
// loading), and the later-page failure footer (rows kept + Retry). The query layer
// is mocked so each state is driven directly through the screen JSX.

// eslint-disable-next-line import/no-nodejs-modules -- vitest-only theme-token guard, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';

import { createElement, Fragment, type ReactElement } from 'react';
import { InfiniteQueryObserver, type QueryClient } from '@tanstack/react-query';
import { act } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestQueryClient, renderWithProviders, waitFor } from '@/test/render-with-providers';

import { i18n } from '@/i18n';
import { OrganizationInvoicesScreen } from './invoices-screen';

const pageQuery = vi.hoisted(() => ({
  isPending: false,
  isError: false,
  isFetchNextPageError: false,
  isFetching: false,
  isFetchingNextPage: false,
  data: null as unknown,
  error: null as unknown,
  refetch: vi.fn(),
  fetchNextPage: vi.fn(),
}));

const pageHook = vi.hoisted(() => ({
  entries: [] as unknown[],
  hasMore: false,
  isRetentionLimited: false,
}));

const queryErrors = vi.hoisted(() => ({
  errors: [] as { variant?: string; onRetry?: () => void }[],
}));

const connectivity = vi.hoisted(() => ({ value: 'online' as 'online' | 'offline' | 'unknown' }));

// The organization the boundary resolves to, and whether its membership read is
// still running. The header contract is driven through both, and through a
// settled state where the selection resolves to nothing.
const boundaryState = vi.hoisted(() => ({
  isResolving: false,
  organizationName: 'Acme Corp',
  organizationId: 'org-1' as string | null,
  hasOrg: true,
}));

const invoicesQueryKeySentinel = vi.hoisted(
  () => [['organizations', 'invoicesPageSentinel']] as const
);
vi.mock('@/lib/organization/invoices-query-key', () => ({
  ORGANIZATION_INVOICES_QUERY_KEY: invoicesQueryKeySentinel,
}));

const useRouteForegroundRefreshMock = vi.hoisted(() =>
  vi.fn<
    (
      queryKeys: readonly (readonly unknown[])[],
      options?: { onRefresh?: () => void | Promise<void> }
    ) => void
  >()
);

// Props each header boundary was rendered with: the boundary's own header and
// the shared list header, which the resolved screen paints.
const boundaryProps = vi.hoisted(() => ({
  rendered: [] as { title?: string; reserveSubtitle?: boolean }[],
}));

const screenHeaders = vi.hoisted(() => ({
  rendered: [] as {
    title?: string;
    subtitle?: string;
    eyebrow?: string;
  }[],
}));

vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  getCommittedConnectivityStatus: () => connectivity.value,
  useCommittedConnectivityStatus: () => connectivity.value,
  useOfflineBannerState: () => connectivity.value === 'offline',
}));

const buttons = vi.hoisted(() => ({
  rendered: [] as {
    children?: unknown;
    onPress?: () => void;
    accessibilityLabel?: string;
    loading?: boolean;
  }[],
}));

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => ({
    organizationId: boundaryState.organizationId,
    role: 'owner',
    org: boundaryState.hasOrg
      ? {
          organizationId: 'org-1',
          role: 'owner',
          organizationName: boundaryState.organizationName,
        }
      : undefined,
    isResolving: boundaryState.isResolving,
  }),
  useOrgInvoicesPage: () => ({
    query: pageQuery,
    entries: pageHook.entries,
    hasMore: pageHook.hasMore,
    isRetentionLimited: pageHook.isRetentionLimited,
  }),
}));

vi.mock('@/components/tab-screen', () => ({
  useTabBarBottomPadding: () => 0,
}));

vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: useRouteForegroundRefreshMock,
}));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: 'gray' }),
}));

vi.mock('@/lib/invoice-download', () => ({
  selectInvoiceRowState: () => 'no-affordance',
  getInvoiceDownloadErrorMessage: String,
  shareInvoicePdf: vi.fn(),
}));

vi.mock('sonner-native', () => ({
  toast: { error: vi.fn() },
}));

vi.mock('@/lib/format', () => ({
  formatDate: String,
  formatPrefixedMoney: (amount: number) => `$${amount}`,
}));

vi.mock('@/lib/utils', () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
  firstNonEmpty: (...args: (string | null | undefined)[]) =>
    args.find(value => value != null && value !== '') ?? '',
  lookup: (dictionary: Readonly<Record<string, unknown>>, key: string) =>
    Object.hasOwn(dictionary, key) ? dictionary[key] : undefined,
}));

vi.mock('@/components/empty-state', () => ({
  StateAction: 'StateAction',
  EmptyState: (props: { title: string; placement?: string }) =>
    createElement('EmptyState', props, `EMPTY_STATE:${props.title}`),
}));

vi.mock('@/components/query-error', () => ({
  QueryError: (props: { variant?: string; onRetry?: () => void }) => {
    queryErrors.errors.push(props);
    return null;
  },
}));

vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: (props: { title?: string; reserveSubtitle?: boolean }) => {
    boundaryProps.rendered.push(props);
    return null;
  },
}));

vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: { title?: string; subtitle?: string; eyebrow?: string }) => {
    screenHeaders.rendered.push(props);
    return null;
  },
}));

vi.mock('@/components/ui/button', () => ({
  Button: (props: {
    children?: unknown;
    onPress?: () => void;
    accessibilityLabel?: string;
    loading?: boolean;
  }) => {
    buttons.rendered.push(props);
    return props.children;
  },
}));

vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));

vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

vi.mock('@/components/ui/icons', () => ({ Download: 'Download', FileText: 'FileText' }));

vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  FadeIn: { duration: () => ({}) },
  FadeOut: { duration: () => ({}) },
}));

vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
// The pull control reaches the reduced-motion policy, which loads expo-battery;
// the list's states are what this suite drives, not the gesture's indicator.
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
// The pull's reduced-motion band paints from the motion policy and the palette;
// this suite drives the list's states, not the band.
vi.mock('@/components/ui/refresh-progress', () => ({ RefreshProgress: 'RefreshProgress' }));
// The pull's hook reads the motion policy; the real module needs reanimated's
// `useReducedMotion`, which this suite's partial reanimated stub does not carry.
vi.mock('@/lib/a11y/motion', () => ({
  useMotionPolicy: () => ({ reducedMotion: false, scrollAnimated: true }),
}));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Pressable: 'Pressable',
  View: 'View',
}));

vi.mock('@shopify/flash-list', () => ({
  FlashList: (props: {
    data?: unknown[];
    renderItem?: (info: { item: unknown; index: number }) => ReactElement;
    ListEmptyComponent?: ReactElement;
    ListFooterComponent?: ReactElement | null;
  }) => {
    const data = props.data ?? [];
    if (data.length === 0) {
      return createElement('FlashList', null, props.ListEmptyComponent, props.ListFooterComponent);
    }
    return createElement(
      'FlashList',
      null,
      data.map((item, index) =>
        createElement(Fragment, { key: index }, props.renderItem?.({ item, index }))
      ),
      props.ListFooterComponent ?? null
    );
  },
}));

const INVOICE = {
  id: 'inv-1',
  number: 'INV-0001',
  description: 'Seats for June',
  amount_due: 5000,
  created: 1_710_000_000,
  status: 'paid',
  invoice_pdf: null,
};

const ORG_INVOICES_KEY = invoicesQueryKeySentinel;
const ORG_INVOICES_QUERY_KEY = [
  ...ORG_INVOICES_KEY,
  { input: { organizationId: 'org-1', period: 'year' }, type: 'query' },
] as const;

type InvoicePage = { entries: readonly unknown[]; nextCursor: string | null; hasMore: boolean };

function pageOf(ids: readonly string[], nextCursor: string | null = null): InvoicePage {
  return { entries: ids.map(id => ({ ...INVOICE, id })), nextCursor, hasMore: nextCursor !== null };
}

function observeInfiniteQuery(
  queryClient: QueryClient,
  options: {
    answer: (pageParam: unknown) => Promise<InvoicePage>;
    enabled?: boolean;
    queryKey?: readonly unknown[];
    seed?: { pages: InvoicePage[]; pageParams: unknown[] };
  }
): { requests: unknown[]; unsubscribe: () => void } {
  const queryKey = options.queryKey ?? ORG_INVOICES_QUERY_KEY;
  if (options.seed) {
    queryClient.setQueryData(queryKey, options.seed);
  }
  const requests: unknown[] = [];
  const observer = new InfiniteQueryObserver(queryClient, {
    queryKey,
    queryFn: ({ pageParam }) => {
      requests.push(pageParam);
      return options.answer(pageParam);
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage: InvoicePage) => lastPage.nextCursor ?? undefined,
    maxPages: 5,
    enabled: options.enabled ?? true,
    staleTime: Infinity,
    retry: false,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  return { requests, unsubscribe };
}

async function markStale(
  queryClient: QueryClient,
  queryKey: readonly unknown[] = ORG_INVOICES_QUERY_KEY
): Promise<void> {
  await queryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
}

function registeredOnRefresh(): () => void | Promise<void> {
  const options = useRouteForegroundRefreshMock.mock.calls.at(-1)?.[1];
  if (!options?.onRefresh) {
    throw new Error('foreground refresh did not register an onRefresh handler');
  }
  return options.onRefresh;
}

function collectText(node: unknown): string[] {
  if (node == null) {
    return [];
  }
  if (typeof node === 'string') {
    return [node];
  }
  if (Array.isArray(node)) {
    return node.flatMap(item => collectText(item));
  }
  if (typeof node === 'object' && 'children' in node) {
    return collectText((node as { children?: unknown }).children);
  }
  return [];
}

async function renderScreen(): Promise<string[]> {
  const { renderer } = await renderWithProviders(createElement(OrganizationInvoicesScreen));
  return collectText(renderer.toJSON());
}

beforeEach(() => {
  pageQuery.isPending = false;
  pageQuery.isError = false;
  pageQuery.isFetchNextPageError = false;
  pageQuery.isFetching = false;
  pageQuery.isFetchingNextPage = false;
  pageQuery.data = null;
  pageQuery.error = null;
  pageQuery.refetch.mockClear();
  pageQuery.fetchNextPage.mockClear();
  pageHook.entries = [];
  pageHook.hasMore = false;
  pageHook.isRetentionLimited = false;
  queryErrors.errors = [];
  buttons.rendered = [];
  boundaryState.isResolving = false;
  boundaryState.organizationName = 'Acme Corp';
  boundaryState.organizationId = 'org-1';
  boundaryState.hasOrg = true;
  boundaryProps.rendered = [];
  screenHeaders.rendered = [];
  useRouteForegroundRefreshMock.mockClear();
});

describe('OrganizationInvoicesScreen foreground refresh', () => {
  it('registers the organization invoices page key prefix with a page-one reconcile handler', async () => {
    await renderScreen();

    expect(useRouteForegroundRefreshMock).toHaveBeenCalledTimes(1);
    expect(useRouteForegroundRefreshMock).toHaveBeenCalledWith([ORG_INVOICES_KEY], {
      onRefresh: expect.any(Function),
    });
  });

  it('does not invalidate sibling organization queries when its keys are invalidated', async () => {
    const { queryClient, unmount } = await renderWithProviders(
      createElement(OrganizationInvoicesScreen)
    );
    const refreshKeys = useRouteForegroundRefreshMock.mock.calls[0]?.[0];
    if (!refreshKeys) {
      throw new Error('foreground refresh keys not registered');
    }

    const trpcQueryKey = (path: string[]) => [path, { input: {}, type: 'query' }] as const;
    const invoicesKey = ORG_INVOICES_QUERY_KEY;
    const siblingKeys = [
      trpcQueryKey(['organizations', 'list']),
      trpcQueryKey(['organizations', 'withMembers']),
      trpcQueryKey(['organizations', 'usageStats']),
      trpcQueryKey(['organizations', 'kiloPass', 'summary']),
      trpcQueryKey(['organizations', 'creditTransactionsPage']),
      trpcQueryKey(['organizations', 'seats']),
      trpcQueryKey(['organizations', 'seatSubscription']),
      trpcQueryKey(['organizations', 'autoTopUpConfig']),
    ];
    queryClient.setQueryData(invoicesKey, { pages: [], pageParams: [] });
    for (const key of siblingKeys) {
      queryClient.setQueryData(key, { marker: key[0].join('.') });
    }

    await Promise.all(refreshKeys.map(queryKey => queryClient.invalidateQueries({ queryKey })));

    expect(queryClient.getQueryState(invoicesKey)?.isInvalidated).toBe(true);
    for (const key of siblingKeys) {
      expect(queryClient.getQueryState(key)?.isInvalidated, key[0].join('.')).not.toBe(true);
    }
    unmount();
  });

  it('reconciles only page one of a mounted multi-page read and leaves siblings untouched', async () => {
    const queryClient = createTestQueryClient();
    const siblingKey = [['organizations', 'list'], { input: {}, type: 'query' }] as const;
    queryClient.setQueryData(siblingKey, [{ organizationId: 'org-1' }]);
    const refreshed = Promise.withResolvers<InvoicePage>();
    const observed = observeInfiniteQuery(queryClient, {
      seed: {
        pages: [pageOf(['in_1'], 'c2'), pageOf(['in_2'], 'c3'), pageOf(['in_3'])],
        pageParams: ['cursor-oldest', 'c2', 'c3'],
      },
      answer: () => refreshed.promise,
    });
    const view = await renderWithProviders(createElement(OrganizationInvoicesScreen), {
      queryClient,
    });
    const onRefresh = registeredOnRefresh();
    expect(observed.requests).toEqual([]);
    await act(async () => {
      await markStale(queryClient);
    });

    await act(() => {
      void onRefresh();
    });
    await waitFor(() => observed.requests.length === 1);

    expect(observed.requests).toEqual([undefined]);
    expect(
      queryClient.getQueryData<{ pages: unknown[] }>(ORG_INVOICES_QUERY_KEY)?.pages
    ).toHaveLength(3);

    await act(() => {
      // The server still offers another page: a prefix invalidation would fetch
      // pages two and three, while the reconcile stops at page one.
      refreshed.resolve(pageOf(['in_refreshed'], 'c2'));
    });
    await waitFor(() => queryClient.isFetching() === 0);
    await waitFor(
      () =>
        queryClient.getQueryData<{ pages: unknown[] }>(ORG_INVOICES_QUERY_KEY)?.pages.length === 1
    );
    expect(observed.requests).toEqual([undefined]);
    expect(queryClient.getQueryState(siblingKey)?.isInvalidated).not.toBe(true);
    observed.unsubscribe();
    view.unmount();
  });

  it('keeps the retained pages when a foreground page-one reconcile fails', async () => {
    const queryClient = createTestQueryClient();
    const observed = observeInfiniteQuery(queryClient, {
      seed: {
        pages: [pageOf(['in_1'], 'c2'), pageOf(['in_2'], 'c3'), pageOf(['in_3'])],
        pageParams: [undefined, 'c2', 'c3'],
      },
      answer: () => Promise.reject(new Error('read failed')),
    });
    const view = await renderWithProviders(createElement(OrganizationInvoicesScreen), {
      queryClient,
    });
    const onRefresh = registeredOnRefresh();
    await act(async () => {
      await markStale(queryClient);
    });

    await act(async () => {
      await onRefresh();
    });

    expect(observed.requests).toEqual([undefined]);
    expect(
      queryClient.getQueryData<{ pages: unknown[] }>(ORG_INVOICES_QUERY_KEY)?.pages
    ).toHaveLength(3);
    observed.unsubscribe();
    view.unmount();
  });

  it('leaves a fresh cached invoice query untouched on foreground refresh', async () => {
    const queryClient = createTestQueryClient();
    const observed = observeInfiniteQuery(queryClient, {
      seed: {
        pages: [pageOf(['in_1'], 'c2')],
        pageParams: [undefined],
      },
      answer: () => Promise.reject(new Error('fresh query refetched')),
    });
    const view = await renderWithProviders(createElement(OrganizationInvoicesScreen), {
      queryClient,
    });
    const onRefresh = registeredOnRefresh();
    expect(observed.requests).toEqual([]);

    await act(async () => {
      await onRefresh();
      await onRefresh();
    });

    expect(observed.requests).toEqual([]);
    expect(queryClient.getQueryState(ORG_INVOICES_QUERY_KEY)?.isInvalidated).not.toBe(true);
    observed.unsubscribe();
    view.unmount();
  });

  it('reconciles a stale sibling without touching a fresh mounted invoice entry', async () => {
    const queryClient = createTestQueryClient();
    const siblingKey = [
      ...ORG_INVOICES_KEY,
      { input: { organizationId: 'org-2', period: 'year' }, type: 'query' },
    ] as const;
    const fresh = observeInfiniteQuery(queryClient, {
      seed: {
        pages: [pageOf(['in_1'], 'c2')],
        pageParams: [undefined],
      },
      answer: () => Promise.reject(new Error('fresh query refetched')),
    });
    const staleSibling = observeInfiniteQuery(queryClient, {
      queryKey: siblingKey,
      seed: {
        pages: [pageOf(['in_2'], 'c2')],
        pageParams: [undefined],
      },
      answer: () => Promise.resolve(pageOf(['in_2_refreshed'])),
    });
    const view = await renderWithProviders(createElement(OrganizationInvoicesScreen), {
      queryClient,
    });
    const onRefresh = registeredOnRefresh();
    await act(async () => {
      await markStale(queryClient, siblingKey);
    });
    expect(staleSibling.requests).toEqual([]);

    await act(async () => {
      await onRefresh();
    });

    expect(fresh.requests).toEqual([]);
    expect(queryClient.getQueryState(ORG_INVOICES_QUERY_KEY)?.isInvalidated).not.toBe(true);
    expect(staleSibling.requests).toEqual([undefined]);
    fresh.unsubscribe();
    staleSibling.unsubscribe();
    view.unmount();
  });

  it('drops an unmounted multi-page invoice entry instead of leaving it to fan out on mount', async () => {
    const queryClient = createTestQueryClient();
    const unmounted = observeInfiniteQuery(queryClient, {
      seed: {
        pages: [pageOf(['in_1'], 'c2'), pageOf(['in_2'], 'c3'), pageOf(['in_3'])],
        pageParams: [undefined, 'c2', 'c3'],
      },
      answer: () => Promise.reject(new Error('unmounted entry refetched every retained page')),
    });
    unmounted.unsubscribe();
    const view = await renderWithProviders(createElement(OrganizationInvoicesScreen), {
      queryClient,
    });
    const onRefresh = registeredOnRefresh();

    await act(async () => {
      await onRefresh();
    });

    expect(unmounted.requests).toEqual([]);
    expect(queryClient.getQueryData(ORG_INVOICES_QUERY_KEY)).toBeUndefined();
    view.unmount();
  });

  it('skips a disabled invoice query while the organization boundary is resolving', async () => {
    boundaryState.isResolving = true;
    const queryClient = createTestQueryClient();
    const observed = observeInfiniteQuery(queryClient, {
      seed: {
        pages: [pageOf(['in_1'], 'c2'), pageOf(['in_2'])],
        pageParams: [undefined, 'c2'],
      },
      enabled: false,
      answer: () => Promise.resolve(pageOf(['in_refreshed'])),
    });
    const view = await renderWithProviders(createElement(OrganizationInvoicesScreen), {
      queryClient,
    });

    expect(useRouteForegroundRefreshMock).toHaveBeenCalledTimes(1);
    expect(boundaryProps.rendered).toHaveLength(1);
    const onRefresh = registeredOnRefresh();
    await act(async () => {
      await markStale(queryClient);
    });
    await act(async () => {
      await onRefresh();
    });

    expect(observed.requests).toEqual([]);
    expect(
      queryClient.getQueryData<{ pages: unknown[] }>(ORG_INVOICES_QUERY_KEY)?.pages
    ).toHaveLength(2);
    observed.unsubscribe();
    view.unmount();
  });
});

describe('OrganizationInvoicesScreen status badges', () => {
  it('gives a neutral status a band the row card does not already paint', async () => {
    pageHook.entries = [{ ...INVOICE, id: 'inv-draft', status: 'draft' }];

    const { renderer } = await renderWithProviders(createElement(OrganizationInvoicesScreen));

    const pills = renderer.root.findAll(
      node =>
        typeof node.props.className === 'string' && node.props.className.includes('rounded-full')
    );
    expect(pills).toHaveLength(1);
    const pill = pills[0];
    if (!pill) {
      throw new Error('status badge not found');
    }

    // The theme's --muted equals the row card's --secondary, so a bg-muted
    // badge paints no band at all on a row and the word reads as loose text.
    const css = readFileSync(new URL('../../global.css', import.meta.url), 'utf8');
    const token = (name: string) => new RegExp(`--${name}:\\s*([^;]+);`).exec(css)?.[1];
    expect(token('muted')).toBe(token('secondary'));
    expect(pill.props.className).not.toMatch(/(?:^|\s)bg-muted(?:\s|$)/);
    expect(pill.props.className).toContain('bg-neutral-200');
  });
});

describe('OrganizationInvoicesScreen loading', () => {
  it('renders the loading skeleton while the first page is pending', async () => {
    pageQuery.isPending = true;

    const texts = await renderScreen();

    expect(texts).not.toContain('No invoices');
    expect(queryErrors.errors).toHaveLength(0);
  });
});

describe('OrganizationInvoicesScreen first-page errors', () => {
  it('renders a retryable neutral error with Retry on a server failure', async () => {
    pageQuery.data = { pages: [] };
    pageQuery.isError = true;
    pageQuery.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };

    await renderScreen();

    expect(queryErrors.errors).toHaveLength(1);
    expect(queryErrors.errors[0]?.variant).toBe('neutral');
    expect(typeof queryErrors.errors[0]?.onRetry).toBe('function');
  });

  it('renders a permanent not-found state with no Retry on NOT_FOUND', async () => {
    pageQuery.data = { pages: [] };
    pageQuery.isError = true;
    pageQuery.error = { data: { code: 'NOT_FOUND' } };

    await renderScreen();

    expect(queryErrors.errors).toHaveLength(1);
    expect(queryErrors.errors[0]?.variant).toBe('not-found');
    expect(queryErrors.errors[0]?.onRetry).toBeUndefined();
  });

  it.each(['FORBIDDEN', 'UNAUTHORIZED'] as const)(
    'renders a permanent permission state with no Retry on %s',
    async code => {
      pageQuery.data = { pages: [] };
      pageQuery.isError = true;
      pageQuery.error = { data: { code } };

      await renderScreen();

      expect(queryErrors.errors).toHaveLength(1);
      expect(queryErrors.errors[0]?.variant).toBe('permission');
      expect(queryErrors.errors[0]?.onRetry).toBeUndefined();
    }
  );
});

describe('OrganizationInvoicesScreen empty', () => {
  it('renders the empty state when the first page has no entries', async () => {
    pageQuery.data = { pages: [{ entries: [], nextCursor: null, hasMore: false }] };

    const { renderer, unmount } = await renderWithProviders(
      createElement(OrganizationInvoicesScreen)
    );

    expect(collectText(renderer.toJSON())).toContain('EMPTY_STATE:No invoices');
    expect(renderer.root.findAll(node => String(node.type) === 'FlashList')).toHaveLength(0);
    expect(
      (
        renderer.root.find(node => String(node.type) === 'EmptyState').props as {
          placement?: string;
        }
      ).placement
    ).not.toBe('top');
    expect(queryErrors.errors).toHaveLength(0);
    unmount();
  });
});

describe('OrganizationInvoicesScreen pagination', () => {
  it('renders the loaded rows through the FlashList mock', async () => {
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: 'inv-1', hasMore: true }] };
    pageHook.entries = [INVOICE];
    pageHook.hasMore = true;

    const { renderer } = await renderWithProviders(createElement(OrganizationInvoicesScreen));

    const lists = renderer.root.findAll(node => String(node.type) === 'FlashList');
    expect(lists).toHaveLength(1);
    expect(collectText(renderer.toJSON())).toContain('INV-0001');
  });

  it('keeps pagination available when a loaded page has no visible entries', async () => {
    pageQuery.data = { pages: [{ entries: [], nextCursor: 'next', hasMore: true }] };
    pageHook.hasMore = true;
    const texts = await renderScreen();
    expect(texts).toContain('EMPTY_STATE:No invoices');
    expect(buttons.rendered.some(button => button.accessibilityLabel === 'Load more')).toBe(true);
  });

  it('renders the truncated footer with Load more when hasMore is true', async () => {
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: 'inv-1', hasMore: true }] };
    pageHook.entries = [INVOICE];
    pageHook.hasMore = true;

    const texts = await renderScreen();

    expect(texts).toContain('INV-0001');
    expect(texts).toContain('Older invoices are available.');

    const loadMore = buttons.rendered.find(button => button.accessibilityLabel === 'Load more');
    expect(loadMore).toBeDefined();
    expect(loadMore?.loading).toBe(false);

    act(() => {
      loadMore?.onPress?.();
    });
    expect(pageQuery.fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('marks Load more busy while the next page is loading', async () => {
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: 'inv-1', hasMore: true }] };
    pageQuery.isFetchingNextPage = true;
    pageHook.entries = [INVOICE];
    pageHook.hasMore = true;

    await renderScreen();

    const loadMore = buttons.rendered.find(button => button.accessibilityLabel === 'Load more');
    expect(loadMore?.loading).toBe(true);
  });

  it('keeps rows and shows a Retry footer when a later page fails', async () => {
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: 'inv-1', hasMore: true }] };
    pageQuery.isFetchNextPageError = true;
    pageQuery.isError = true;
    pageQuery.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    pageHook.entries = [INVOICE];
    pageHook.hasMore = true;

    const texts = await renderScreen();

    expect(texts).toContain('INV-0001');
    expect(texts).toContain("Couldn't load more");
    expect(texts).not.toContain('Older invoices are available.');

    const retry = buttons.rendered.find(button => button.accessibilityLabel === 'Retry');
    expect(retry).toBeDefined();

    act(() => {
      retry?.onPress?.();
    });
    expect(pageQuery.fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('marks Retry busy while the next page is loading after a later-page failure', async () => {
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: 'inv-1', hasMore: true }] };
    pageQuery.isFetchNextPageError = true;
    pageQuery.isError = true;
    pageQuery.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    pageQuery.isFetchingNextPage = true;
    pageHook.entries = [INVOICE];
    pageHook.hasMore = true;

    await renderScreen();

    const retry = buttons.rendered.find(button => button.accessibilityLabel === 'Retry');
    expect(retry).toBeDefined();
    expect(retry?.loading).toBe(true);
  });

  it('restores the 12px gap between the last row and the pagination footer', async () => {
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: 'inv-1', hasMore: true }] };
    pageHook.entries = [INVOICE];
    pageHook.hasMore = true;

    const { renderer } = await renderWithProviders(createElement(OrganizationInvoicesScreen));

    // FlashList's item separator only spans rows, so the footer carries the
    // 12px the old content-container `gap-3` placed between it and the last row.
    expect(renderer.root.findAll(node => node.props.className === 'pt-3')).toHaveLength(1);
  });

  it('keeps Load more when a background refetch fails after pages loaded', async () => {
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: 'inv-1', hasMore: true }] };
    pageQuery.isError = true;
    pageQuery.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    pageHook.entries = [INVOICE];
    pageHook.hasMore = true;

    const texts = await renderScreen();

    expect(texts).toContain('INV-0001');
    expect(texts).toContain('Older invoices are available.');
    expect(texts).not.toContain("Couldn't load more");
    expect(buttons.rendered.some(button => button.accessibilityLabel === 'Load more')).toBe(true);
  });
});

describe('OrganizationInvoicesScreen header', () => {
  it('titles the loaded header with the screen name and names the organization under it', async () => {
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: null, hasMore: false }] };
    pageHook.entries = [INVOICE];

    await renderScreen();

    // The one two-line header the personal list uses too: the title is the
    // screen's name and the subtitle names the scope.
    expect(screenHeaders.rendered).toHaveLength(1);
    expect(screenHeaders.rendered[0]?.title).toBe(i18n.t('organization.invoices.title'));
    expect(screenHeaders.rendered[0]?.subtitle).toBe('Acme Corp');
    expect(screenHeaders.rendered[0]?.eyebrow).toBeUndefined();
  });

  it('reserves the subtitle line on the boundary so the header keeps its height before the name arrives', async () => {
    boundaryState.isResolving = true;

    await renderScreen();

    // The list header is not painted yet: the boundary owns the header while the
    // membership read resolves, and it reserves the subtitle line for the name
    // the resolved screen fills in.
    expect(screenHeaders.rendered).toHaveLength(0);
    expect(boundaryProps.rendered).toHaveLength(1);
    expect(boundaryProps.rendered[0]?.title).toBe(i18n.t('organization.invoices.title'));
    expect(boundaryProps.rendered[0]?.reserveSubtitle).toBe(true);
    expect(boundaryProps.rendered[0]).not.toHaveProperty('subtitle');
  });

  it('does not reserve the subtitle line on a settled boundary state that never fills it', async () => {
    boundaryState.isResolving = false;
    boundaryState.organizationId = null;
    boundaryState.hasOrg = false;

    await renderScreen();

    // The boundary owns the header here too, but no resolved header will ever
    // paint a subtitle into the reserved line, so the state keeps its own
    // height instead of being permanently one line taller.
    expect(screenHeaders.rendered).toHaveLength(0);
    expect(boundaryProps.rendered).toHaveLength(1);
    expect(boundaryProps.rendered[0]?.title).toBe(i18n.t('organization.invoices.title'));
    expect(boundaryProps.rendered[0]?.reserveSubtitle).not.toBe(true);
  });
});

describe('OrganizationInvoicesScreen retention-limit footer', () => {
  it('names the retention bound with no Load more at the bound', async () => {
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: null, hasMore: false }] };
    pageHook.entries = [INVOICE];
    pageHook.isRetentionLimited = true;

    const texts = await renderScreen();

    expect(texts).toContain('INV-0001');
    expect(texts).toContain(i18n.t('organization.invoices.retentionLimit'));
    expect(texts).not.toContain('Older invoices are available.');
    expect(buttons.rendered.some(button => button.accessibilityLabel === 'Load more')).toBe(false);
  });

  it('keeps the truncated note and Load more below the bound', async () => {
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: 'inv-1', hasMore: true }] };
    pageHook.entries = [INVOICE];
    pageHook.hasMore = true;

    const texts = await renderScreen();

    expect(texts).toContain('Older invoices are available.');
    expect(texts).not.toContain(i18n.t('organization.invoices.retentionLimit'));
    expect(buttons.rendered.some(button => button.accessibilityLabel === 'Load more')).toBe(true);
  });

  it('never renders the two notes together when the impossible flag pairing is forced', async () => {
    // The hooks can never return the bound flag next to `hasMore: true`, so
    // force the pairing from the mock side and hold the footer to one note.
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: 'inv-1', hasMore: true }] };
    pageHook.entries = [INVOICE];
    pageHook.hasMore = true;
    pageHook.isRetentionLimited = true;

    const texts = await renderScreen();

    expect(texts).not.toContain(i18n.t('organization.invoices.retentionLimit'));
    expect(texts).toContain('Older invoices are available.');
  });
});
