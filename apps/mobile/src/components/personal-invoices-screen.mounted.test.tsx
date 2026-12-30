// Personal invoices header contract: the person's own list titles itself with
// the screen's name and paints no eyebrow, so only the organization scope swaps
// a membership's name into the title. The scope reads are mocked, the same way
// the organization suite drives its states.

import { InfiniteQueryObserver } from '@tanstack/react-query';
import { createElement, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { i18n } from '@/i18n';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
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

vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: vi.fn(),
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
  vi.mocked(useRouteForegroundRefresh).mockClear();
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

describe('PersonalInvoicesScreen foreground refresh', () => {
  it('reconciles page one of the personal invoices list on foreground regain', async () => {
    const { queryClient, unmount } = await renderWithProviders(
      createElement(PersonalInvoicesScreen)
    );

    expect(useRouteForegroundRefresh).toHaveBeenCalledTimes(1);
    const [keys, options] = vi.mocked(useRouteForegroundRefresh).mock.calls[0] ?? [];
    expect(keys).toEqual([[['user', 'invoicesPage']]]);
    const onRefresh = options?.onRefresh;
    if (!onRefresh) {
      throw new Error('foreground refresh onRefresh handler not registered');
    }

    const invoicesKey = [
      ['user', 'invoicesPage'],
      { input: { period: 'year' }, type: 'query' },
    ] as const;
    const calls: number[] = [];
    const gate: { release?: () => void } = {};
    let hold = false;
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey: invoicesKey,
      // eslint-disable-next-line require-await -- an async query function is required by InfiniteQueryObserver.
      queryFn: async ({ pageParam }: { pageParam: number }) => {
        calls.push(pageParam);
        if (hold) {
          await new Promise<void>(resolve => {
            gate.release = resolve;
          });
        }
        return { entries: [{ id: `p${pageParam}` }], hasMore: true, nextCursor: pageParam + 1 };
      },
      initialPageParam: 0,
      getNextPageParam: (_lastPage: unknown, _pages: unknown[], lastPageParam: number) =>
        lastPageParam + 1,
    });
    // eslint-disable-next-line no-empty-function -- a real listener is required to activate the observer; the body is intentionally empty.
    const unsubscribe = observer.subscribe(() => {});
    await observer.refetch();
    await observer.fetchNextPage();
    await observer.fetchNextPage();
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);
    calls.length = 0;
    hold = true;

    const refresh = onRefresh();
    await vi.waitFor(() => {
      expect(gate.release).toBeTypeOf('function');
    });
    expect(calls).toEqual([0]);
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);

    gate.release?.();
    await refresh;
    expect(calls).toEqual([0]);
    expect(observer.getCurrentResult().data?.pages).toHaveLength(1);

    unsubscribe();
    unmount();
  });
});
