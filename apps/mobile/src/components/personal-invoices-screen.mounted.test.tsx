// Personal invoices header contract: the person's own list titles itself with
// the screen's name and paints no eyebrow, so only the organization scope swaps
// a membership's name into the title. The scope reads are mocked, the same way
// the organization suite drives its states.

import { createElement, type ElementType, type ReactElement } from 'react';
import { InfiniteQueryObserver, type QueryClient, QueryObserver } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance } from '@/test/renderer';
import { createTestQueryClient, renderWithProviders, waitFor } from '@/test/render-with-providers';

import { i18n } from '@/i18n';
import { PersonalInvoicesScreen } from './personal-invoices-screen';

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

const connectivity = vi.hoisted(() => ({ value: 'online' as 'online' | 'offline' | 'unknown' }));

const screenHeaders = vi.hoisted(() => ({
  rendered: [] as {
    title?: string;
    subtitle?: string;
    eyebrow?: string;
    reserveEyebrow?: boolean;
  }[],
}));

const navigation = vi.hoisted(() => ({ push: vi.fn() }));

const invoicesPageKey = vi.hoisted(() => ({
  value: [['user', 'invoicesPage']] as readonly (readonly unknown[])[],
}));

const trpc = vi.hoisted(() => ({
  user: {
    invoicesPage: {
      pathFilter: () => ({ queryKey: invoicesPageKey.value }),
    },
  },
}));

vi.mock('@/lib/trpc', () => ({ useTRPC: () => trpc }));

const emptyStates = vi.hoisted(() => ({
  rendered: [] as {
    title?: string;
    placement?: string;
    action?: unknown;
  }[],
}));

vi.mock('@/lib/hooks/use-personal-credits', () => ({
  usePersonalInvoicesPage: () => ({
    query: pageQuery,
    entries: pageHook.entries,
    hasMore: pageHook.hasMore,
    isRetentionLimited: pageHook.isRetentionLimited,
  }),
}));

const useRouteForegroundRefreshMock = vi.hoisted(() =>
  vi.fn<
    (
      queryKeys: readonly (readonly unknown[])[],
      options?: { onRefresh?: () => void | Promise<void> }
    ) => void
  >()
);

vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: useRouteForegroundRefreshMock,
}));

vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  getCommittedConnectivityStatus: () => connectivity.value,
  useCommittedConnectivityStatus: () => connectivity.value,
  useOfflineBannerState: () => connectivity.value === 'offline',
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
  EmptyState: (props: { title: string; placement?: string; action?: unknown }) => {
    emptyStates.rendered.push(props);
    return createElement('EmptyState', props, `EMPTY_STATE:${props.title}`);
  },
}));

vi.mock('expo-router', () => ({ useRouter: () => ({ push: navigation.push }) }));

vi.mock('@/components/query-error', () => ({
  QueryError: () => null,
}));

vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: {
    title?: string;
    subtitle?: string;
    eyebrow?: string;
    reserveEyebrow?: boolean;
  }) => {
    screenHeaders.rendered.push(props);
    return null;
  },
}));

vi.mock('@/components/ui/button', () => ({
  Button: (props: { children?: unknown }) => props.children ?? null,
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
// this suite drives the header contract, not the gesture's indicator.
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
// The pull's reduced-motion band paints from the motion policy and the palette;
// this suite drives the header contract, not the band.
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
  FlashList: (props: { ListFooterComponent?: ReactElement }) =>
    createElement('FlashList', props, props.ListFooterComponent ?? null),
}));

vi.mock('@/components/tab-screen', () => ({
  useTabBarBottomPadding: () => 0,
}));

const PERSONAL_INVOICES_KEY = [['user', 'invoicesPage']] as const;
const PERSONAL_INVOICES_QUERY_KEY = [
  ...PERSONAL_INVOICES_KEY,
  { input: { period: 'year' }, type: 'query' },
] as const;

const INVOICE = {
  id: 'inv-1',
  number: 'INV-0001',
  description: 'Credits',
  amount_due: 5000,
  created: 1_710_000_000,
  status: 'paid',
  invoice_pdf: null,
};

beforeEach(() => {
  pageQuery.data = null;
  pageHook.entries = [];
  pageHook.hasMore = false;
  pageHook.isRetentionLimited = false;
  connectivity.value = 'online';
  screenHeaders.rendered = [];
  emptyStates.rendered = [];
  navigation.push.mockClear();
  useRouteForegroundRefreshMock.mockClear();
  invoicesPageKey.value = PERSONAL_INVOICES_KEY;
});

type InvoicePage = { entries: readonly unknown[]; nextCursor: string | null; hasMore: boolean };

function pageOf(ids: readonly string[], nextCursor: string | null = null): InvoicePage {
  return { entries: ids.map(id => ({ ...INVOICE, id })), nextCursor, hasMore: nextCursor !== null };
}

function observePersonalInvoices(
  queryClient: QueryClient,
  options: {
    answer: (pageParam: unknown) => Promise<InvoicePage>;
    seed: { pages: InvoicePage[]; pageParams: unknown[] };
  }
): { requests: unknown[]; unsubscribe: () => void } {
  queryClient.setQueryData(PERSONAL_INVOICES_QUERY_KEY, options.seed);
  const requests: unknown[] = [];
  const observer = new InfiniteQueryObserver(queryClient, {
    queryKey: PERSONAL_INVOICES_QUERY_KEY,
    queryFn: ({ pageParam }) => {
      requests.push(pageParam);
      return options.answer(pageParam);
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage: InvoicePage) => lastPage.nextCursor ?? undefined,
    maxPages: 5,
    staleTime: Infinity,
    retry: false,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  return { requests, unsubscribe };
}

function registeredPersonalOnRefresh(): () => void | Promise<void> {
  const options = useRouteForegroundRefreshMock.mock.calls.at(-1)?.[1];
  if (!options?.onRefresh) {
    throw new Error('foreground refresh did not register an onRefresh handler');
  }
  return options.onRefresh;
}

describe('PersonalInvoicesScreen foreground refresh', () => {
  it('registers the personal invoices page key prefix with a page-one reconcile handler', async () => {
    await renderWithProviders(createElement(PersonalInvoicesScreen));

    expect(useRouteForegroundRefreshMock).toHaveBeenCalledTimes(1);
    expect(useRouteForegroundRefreshMock).toHaveBeenCalledWith([PERSONAL_INVOICES_KEY], {
      onRefresh: expect.any(Function),
    });
  });

  it('reconciles only page one of a mounted multi-page read, keeping retained pages in flight', async () => {
    const queryClient = createTestQueryClient();
    const refreshed = Promise.withResolvers<InvoicePage>();
    const observed = observePersonalInvoices(queryClient, {
      seed: {
        pages: [pageOf(['in_1'], 'c2'), pageOf(['in_2'], 'c3'), pageOf(['in_3'])],
        pageParams: ['cursor-oldest', 'c2', 'c3'],
      },
      answer: () => refreshed.promise,
    });
    const view = await renderWithProviders(createElement(PersonalInvoicesScreen), { queryClient });
    const onRefresh = registeredPersonalOnRefresh();
    expect(observed.requests).toEqual([]);

    await act(() => {
      void onRefresh();
    });
    await waitFor(() => observed.requests.length === 1);

    expect(observed.requests).toEqual([undefined]);
    expect(
      queryClient.getQueryData<{ pages: unknown[] }>(PERSONAL_INVOICES_QUERY_KEY)?.pages
    ).toHaveLength(3);

    await act(() => {
      // The server still offers another page: a prefix invalidation would fetch
      // pages two and three, while the reconcile stops at page one.
      refreshed.resolve(pageOf(['in_refreshed'], 'c2'));
    });
    await waitFor(() => queryClient.isFetching() === 0);
    await waitFor(
      () =>
        queryClient.getQueryData<{ pages: unknown[] }>(PERSONAL_INVOICES_QUERY_KEY)?.pages
          .length === 1
    );
    expect(observed.requests).toEqual([undefined]);
    observed.unsubscribe();
    view.unmount();
  });

  it('follows the query-key prefix returned by the typed invoices procedure', async () => {
    const derivedKey = [['user', 'invoicesPageDerived']] as const;
    const derivedQueryKey = [...derivedKey, { input: { period: 'year' }, type: 'query' }];
    invoicesPageKey.value = derivedKey;
    const queryClient = createTestQueryClient();
    const derivedRequests = vi.fn(() => Promise.resolve({ ok: true }));
    const hardcodedRequests = vi.fn(() => Promise.resolve({ ok: true }));
    queryClient.setQueryData(derivedQueryKey, { ok: true });
    queryClient.setQueryData(PERSONAL_INVOICES_QUERY_KEY, { ok: true });
    const derivedObserver = new QueryObserver(queryClient, {
      queryKey: derivedQueryKey,
      queryFn: derivedRequests,
      staleTime: Infinity,
    });
    const hardcodedObserver = new QueryObserver(queryClient, {
      queryKey: PERSONAL_INVOICES_QUERY_KEY,
      queryFn: hardcodedRequests,
      staleTime: Infinity,
    });
    const unsubscribeDerived = derivedObserver.subscribe(() => undefined);
    const unsubscribeHardcoded = hardcodedObserver.subscribe(() => undefined);
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: null, hasMore: false }] };
    pageHook.entries = [INVOICE];

    const { renderer, unmount } = await renderWithProviders(createElement(PersonalInvoicesScreen), {
      queryClient,
    });
    expect(useRouteForegroundRefreshMock).toHaveBeenCalledWith([derivedKey], {
      onRefresh: expect.any(Function),
    });

    await act(async () => {
      await registeredPersonalOnRefresh()();
    });
    expect(derivedRequests).toHaveBeenCalledTimes(1);
    expect(hardcodedRequests).not.toHaveBeenCalled();

    const list = renderer.root.findByType('FlashList' as ElementType);
    const refreshControl = list.props.refreshControl as { props: { onRefresh: () => void } };
    await act(async () => {
      refreshControl.props.onRefresh();
      await Promise.resolve();
    });
    await waitFor(() => derivedRequests.mock.calls.length === 2);
    expect(hardcodedRequests).not.toHaveBeenCalled();

    unsubscribeDerived();
    unsubscribeHardcoded();
    unmount();
  });
});

describe('PersonalInvoicesScreen header', () => {
  it('keeps the screen name as the title and paints no eyebrow', async () => {
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: null, hasMore: false }] };
    pageHook.entries = [INVOICE];

    await renderWithProviders(createElement(PersonalInvoicesScreen));
    expect(screenHeaders.rendered).toHaveLength(1);
    expect(screenHeaders.rendered[0]?.title).toBe(i18n.t('organization.invoices.title'));
    expect(screenHeaders.rendered[0]?.eyebrow).toBeUndefined();
    expect(screenHeaders.rendered[0]?.reserveEyebrow).toBeUndefined();
  });

  it("labels the header with the list's fixed one-year window", async () => {
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: null, hasMore: false }] };
    pageHook.entries = [INVOICE];

    await renderWithProviders(createElement(PersonalInvoicesScreen));

    expect(screenHeaders.rendered).toHaveLength(1);
    expect(screenHeaders.rendered[0]?.subtitle).toBe(i18n.t('invoices.personalPeriod'));
  });

  it("routes the empty state's action to the credit history screen", async () => {
    // No pages: the read settled with zero invoices, so the empty state with
    // its action renders in the centered branch.
    pageQuery.data = { pages: [] };
    pageHook.entries = [];

    await renderWithProviders(createElement(PersonalInvoicesScreen));

    expect(emptyStates.rendered).toHaveLength(1);
    // The action is the screen's own outline Button element: its Text child
    // reads the credit-history screen's name, and its press pushes the route.
    const action = emptyStates.rendered[0]?.action as {
      props?: { onPress?: () => void; children?: { props?: { children?: string } } };
    };
    expect(action).toBeDefined();
    expect(action.props?.children?.props?.children).toBe(i18n.t('common.creditHistory'));

    const onPress = action.props?.onPress;
    expect(onPress).toBeDefined();
    await act(() => {
      onPress?.();
    });
    expect(navigation.push).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/credit-history');
  });
});

/** Every string the screen paints, so a footer note is visible to a test. */
function flattenText(node: ReactTestInstance): string[] {
  const collected: string[] = [];
  const walk = (instance: ReactTestInstance): void => {
    for (const child of instance.children) {
      if (typeof child === 'string') {
        collected.push(child);
      } else if (typeof child !== 'number') {
        walk(child);
      }
    }
  };
  walk(node);
  return collected;
}

describe('PersonalInvoicesScreen retention-limit footer', () => {
  it('names the retention bound with no Load more at the bound', async () => {
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: null, hasMore: false }] };
    pageHook.entries = [INVOICE];
    pageHook.isRetentionLimited = true;

    const { renderer } = await renderWithProviders(createElement(PersonalInvoicesScreen));

    const texts = flattenText(renderer.root);
    // This suite renders the real catalogs, so the assertions read the copy.
    expect(texts).toContain(i18n.t('organization.invoices.retentionLimit'));
    // The bound note replaces the Load more block, so its label never renders.
    expect(texts).not.toContain(i18n.t('common.loadMore'));
  });

  it('keeps the truncated note and Load more below the bound', async () => {
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: 'inv-1', hasMore: true }] };
    pageHook.entries = [INVOICE];
    pageHook.hasMore = true;

    const { renderer } = await renderWithProviders(createElement(PersonalInvoicesScreen));

    const texts = flattenText(renderer.root);
    expect(texts).toContain(i18n.t('organization.invoices.truncated'));
    expect(texts).not.toContain(i18n.t('organization.invoices.retentionLimit'));
    expect(texts).toContain(i18n.t('common.loadMore'));
  });

  it('never renders the two notes together when the impossible flag pairing is forced', async () => {
    // The hooks can never return bound flag and `hasMore` together, so force
    // the pairing from the mock side and hold the footer to one note.
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: 'inv-1', hasMore: true }] };
    pageHook.entries = [INVOICE];
    pageHook.hasMore = true;
    pageHook.isRetentionLimited = true;

    const { renderer } = await renderWithProviders(createElement(PersonalInvoicesScreen));

    const texts = flattenText(renderer.root);
    expect(texts).not.toContain(i18n.t('organization.invoices.retentionLimit'));
    expect(texts).toContain(i18n.t('organization.invoices.truncated'));
    expect(texts).toContain(i18n.t('common.loadMore'));
  });
});
