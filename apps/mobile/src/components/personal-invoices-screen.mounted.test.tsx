// Personal invoices header contract: the person's own list titles itself with
// the screen's name and paints no eyebrow, so only the organization scope swaps
// a membership's name into the title. The scope reads are mocked, the same way
// the organization suite drives its states.

import { createElement, type ElementType, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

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

const appShellHandoff = vi.hoisted(() => ({ open: vi.fn() }));

const emptyStates = vi.hoisted(() => ({
  rendered: [] as {
    title?: string;
    placement?: string;
    inset?: string;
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

vi.mock('@/lib/app-shell-handoff', () => ({
  openAppShellHandoff: appShellHandoff.open,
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
}));

vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: { title: string; placement?: string; inset?: string; action?: unknown }) => {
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

vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));

vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));

vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));

vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));

vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

vi.mock('@/components/ui/icons', () => ({
  Download: 'Download',
  FileText: 'FileText',
  Mail: 'Mail',
}));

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
  ScrollView: 'ScrollView',
  View: 'View',
}));

vi.mock('@shopify/flash-list', () => ({
  FlashList: (props: { ListHeaderComponent?: ReactNode; ListFooterComponent?: ReactNode }) =>
    createElement(
      'FlashList',
      props,
      props.ListHeaderComponent ?? null,
      props.ListFooterComponent ?? null
    ),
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
  pageQuery.isPending = false;
  pageQuery.isError = false;
  pageQuery.isFetching = false;
  pageQuery.isFetchNextPageError = false;
  pageQuery.isFetchingNextPage = false;
  pageQuery.error = null;
  pageQuery.data = null;
  pageHook.entries = [];
  pageHook.hasMore = false;
  pageHook.isRetentionLimited = false;
  connectivity.value = 'online';
  screenHeaders.rendered = [];
  emptyStates.rendered = [];
  navigation.push.mockClear();
  appShellHandoff.open.mockClear();
});

function findBillingEmailRow(renderer: { root: ReactTestInstance }) {
  const rows = renderer.root.findAllByType('ConfigureRow' as ElementType);
  const row = rows.find(instance => instance.props.title === i18n.t('invoices.billingEmail'));
  if (!row) {
    throw new Error('Billing email ConfigureRow not found');
  }
  return row;
}

describe('PersonalInvoicesScreen billing email row', () => {
  it('shows the billing email row above the loaded invoice list and hands off to the shell page', async () => {
    pageQuery.data = { pages: [{ entries: [INVOICE], nextCursor: null, hasMore: false }] };
    pageHook.entries = [INVOICE];

    const { renderer } = await renderWithProviders(createElement(PersonalInvoicesScreen));

    const row = findBillingEmailRow(renderer);
    expect(row.props.subtitle).toBe(i18n.t('invoices.billingEmailSubtitle'));
    expect(row.props.icon).toBe('Mail');
    expect(renderer.root.findAllByType('RowGroup' as ElementType)).toHaveLength(1);

    await act(() => {
      (row.props.onPress as () => void)();
    });
    expect(appShellHandoff.open).toHaveBeenCalledWith({ page: 'billing-email' });
    expect(navigation.push).not.toHaveBeenCalled();
  });

  it('keeps the billing email row above the top-placed empty state inside a pull scroller', async () => {
    pageQuery.data = { pages: [] };
    pageHook.entries = [];

    const { renderer } = await renderWithProviders(createElement(PersonalInvoicesScreen));

    expect(findBillingEmailRow(renderer)).toBeDefined();
    expect(emptyStates.rendered).toHaveLength(1);
    expect(emptyStates.rendered[0]?.placement).toBe('top');
    expect(emptyStates.rendered[0]?.inset).toBe('gutter');
    expect(renderer.root.findAllByType('ScrollView' as ElementType)).toHaveLength(1);
  });

  it('keeps the billing email row visible while the invoice read is loading', async () => {
    pageQuery.isPending = true;
    pageQuery.data = undefined;

    const { renderer } = await renderWithProviders(createElement(PersonalInvoicesScreen));

    expect(findBillingEmailRow(renderer)).toBeDefined();
    expect(renderer.root.findAllByType('RowSkeleton' as ElementType)).toHaveLength(3);
    expect(emptyStates.rendered).toHaveLength(0);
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
    // No pages: the read settled with zero invoices, so the top-placed empty
    // state with its action renders under the header row.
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
