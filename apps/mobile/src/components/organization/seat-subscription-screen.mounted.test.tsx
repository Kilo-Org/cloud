/* eslint-disable max-lines -- one mounted suite covers the boundary, role gate, loading, empty, error, happy, scheduled and RTL states */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { type OrgSeatSubscriptionDetail } from './seat-subscription-model';
import { OrganizationSeatSubscriptionScreen } from './seat-subscription-screen';

const subscriptionQuery = vi.hoisted(() => ({
  isPending: false,
  isError: false,
  isFetching: false,
  data: undefined as unknown,
  refetch: vi.fn(),
}));

const boundary = vi.hoisted(() => ({
  role: 'owner' as string | null,
  isResolving: false,
  hasOrg: true,
  override: undefined as string | undefined,
  reads: [] as { organizationId: string | null; enabled: boolean }[],
}));

const layoutDirection = vi.hoisted(() => ({ isRTL: false }));

const PERIOD_END = 1_767_225_600;

function subscription(
  overrides: Partial<OrgSeatSubscriptionDetail> = {}
): OrgSeatSubscriptionDetail {
  return {
    subscription: {
      status: 'active',
      cancel_at_period_end: false,
      current_period_end: PERIOD_END,
      schedule: null,
      items: {
        data: [
          {
            id: 'si_seats',
            quantity: 5,
            current_period_end: PERIOD_END,
            price: {
              product: 'prod_teams',
              unit_amount: 1800,
              recurring: { interval: 'month' },
            },
          },
          {
            id: 'si_pass',
            quantity: 5,
            current_period_end: PERIOD_END,
            price: {
              product: 'prod_kilo_pass',
              unit_amount: 4900,
              recurring: { interval: 'month' },
            },
          },
        ],
      },
    },
    seatsUsed: 3,
    totalSeats: 5,
    nextSeatCount: null,
    nextSeatCountEffectiveAt: null,
    paidSeatItemId: 'si_seats',
    ...overrides,
  };
}

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  isMoneyRole: (role?: string) =>
    role === 'owner' || role === 'admin' || role === 'billing_manager',
  useOrgBoundary: (organizationIdOverride?: string) => {
    boundary.override = organizationIdOverride;
    const organizationId = organizationIdOverride ?? 'org-1';
    return {
      organizationId,
      role: boundary.role,
      org: boundary.hasOrg ? { id: organizationId, plan: 'enterprise' } : null,
      isResolving: boundary.isResolving,
    };
  },
}));

vi.mock('@/lib/hooks/use-org-billing-queries', () => ({
  useOrgSeatSubscription: (organizationId: string | null, enabled: boolean) => {
    boundary.reads.push({ organizationId, enabled });
    return subscriptionQuery;
  },
}));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ ringTrack: '#e5e7eb', good: '#10b981' }),
}));

vi.mock('@/lib/format', () => ({
  formatDate: (date: Date) => date.toISOString().slice(0, 10),
  formatNumber: (value: number) => `${value}`,
  formatPrefixedMoney: (amount: number) => `$${amount.toFixed(2)}`,
  UNMEASURED_VALUE: '—',
}));

vi.mock('@/lib/utils', () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
  parseTimestamp: (value: string | number) => new Date(value),
}));

vi.mock('react-native', () => ({
  I18nManager: layoutDirection,
  View: 'View',
}));

vi.mock('react-native-svg', () => ({ Rect: 'Rect', default: 'Svg' }));

vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScreenScrollView' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ui/card', async () => {
  const { createElement: h } = await import('react');
  return {
    Card: (props: Record<string, unknown> & { children?: unknown }) =>
      h('Card', props, props.children as never),
  };
});
vi.mock('@/components/ui/section', async () => {
  const { createElement: h } = await import('react');
  return {
    Section: (props: Record<string, unknown> & { children?: unknown }) =>
      h('Section', props, props.children as never),
  };
});
vi.mock('@/components/ui/row-group', async () => {
  const { createElement: h } = await import('react');
  return {
    RowGroup: (props: Record<string, unknown> & { children?: unknown }) =>
      h('RowGroup', props, props.children as never),
  };
});
vi.mock('@/components/ui/kv-row', async () => {
  const { createElement: h } = await import('react');
  return { KvRow: (props: Record<string, unknown>) => h('KvRow', props) };
});
vi.mock('@/components/ui/text', async () => {
  const { createElement: h } = await import('react');
  return {
    Text: (props: Record<string, unknown> & { children?: unknown }) =>
      h('Text', props, props.children as never),
  };
});
vi.mock('@/components/organization/billing-card-skeleton', () => ({
  BillingCardSkeleton: 'BillingCardSkeleton',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/icons', () => ({ CreditCard: 'CreditCard' }));
vi.mock('@/components/empty-state', async () => {
  const { createElement: h } = await import('react');
  return { EmptyState: (props: Record<string, unknown>) => h('EmptyState', props) };
});
vi.mock('@/components/query-error', async () => {
  const { createElement: h } = await import('react');
  return { QueryError: (props: Record<string, unknown>) => h('QueryError', props) };
});
vi.mock('@/components/organization/organization-boundary', async () => {
  const { createElement: h } = await import('react');
  return {
    OrganizationBoundary: (props: Record<string, unknown>) => h('OrganizationBoundary', props),
  };
});
vi.mock('@/components/organization/permission-denied', async () => {
  const { createElement: h } = await import('react');
  return { PermissionDenied: (props: Record<string, unknown>) => h('PermissionDenied', props) };
});

function mount(organizationIdOverride?: string) {
  return renderWithProviders(
    <OrganizationSeatSubscriptionScreen organizationIdOverride={organizationIdOverride} />
  );
}

type Rendered = Awaited<ReturnType<typeof mount>>['renderer'];

function host(renderer: Rendered, type: string) {
  return renderer.root.find(node => Object.is(node.type, type));
}

function hosts(renderer: Rendered, type: string) {
  return renderer.root.findAll(node => Object.is(node.type, type));
}

function kvValue(renderer: Rendered, label: string): unknown {
  return hosts(renderer, 'KvRow').find(node => node.props.label === label)?.props.value;
}

function renderedTexts(renderer: Rendered): string[] {
  return hosts(renderer, 'Text').flatMap(node => {
    const children = node.props.children;
    return typeof children === 'string' ? [children] : [];
  });
}

beforeEach(() => {
  subscriptionQuery.isPending = false;
  subscriptionQuery.isError = false;
  subscriptionQuery.isFetching = false;
  subscriptionQuery.data = undefined;
  subscriptionQuery.refetch.mockReset();
  boundary.role = 'owner';
  boundary.isResolving = false;
  boundary.hasOrg = true;
  boundary.override = undefined;
  boundary.reads.length = 0;
  layoutDirection.isRTL = false;
});

describe('OrganizationSeatSubscriptionScreen boundary and role gate', () => {
  it('shows the organization boundary while resolving and forwards the route override', async () => {
    boundary.isResolving = true;
    const { renderer, unmount } = await mount('org-2');

    const placeholder = host(renderer, 'OrganizationBoundary');
    expect(placeholder.props.title).toBe(i18n.t('organization.billing.seatSubscription.title'));
    expect(placeholder.props.organizationIdOverride).toBe('org-2');
    expect(boundary.reads).toEqual([{ organizationId: 'org-2', enabled: true }]);
    unmount();
  });

  it('denies a non-billing role and keeps the read disabled', async () => {
    boundary.role = 'member';
    const { renderer, unmount } = await mount();

    expect(boundary.reads).toEqual([{ organizationId: 'org-1', enabled: false }]);
    const denied = host(renderer, 'PermissionDenied');
    expect(denied.props.description).toBe(i18n.t('organization.billing.permissionDenied'));
    expect(denied.props.showBack).toBe(false);
    expect(host(renderer, 'ScreenHeader').props.title).toBe(
      i18n.t('organization.billing.seatSubscription.title')
    );
    expect(hosts(renderer, 'DetailScreenScrollView')).toHaveLength(0);
    unmount();
  });
});

describe('OrganizationSeatSubscriptionScreen states', () => {
  it('renders loading skeletons', async () => {
    subscriptionQuery.isPending = true;
    const { renderer, unmount } = await mount();

    expect(hosts(renderer, 'BillingCardSkeleton')).toHaveLength(1);
    expect(hosts(renderer, 'Skeleton')).toHaveLength(2);
    expect(hosts(renderer, 'KvRow')).toHaveLength(0);
    expect(hosts(renderer, 'QueryError')).toHaveLength(0);
    expect(hosts(renderer, 'EmptyState')).toHaveLength(0);
    unmount();
  });

  it('renders the empty state when the organization has no seat subscription', async () => {
    subscriptionQuery.data = subscription({ subscription: null });
    const { renderer, unmount } = await mount();

    const empty = host(renderer, 'EmptyState');
    expect(empty.props.title).toBe(i18n.t('organization.billing.stateNone'));
    expect(empty.props.description).toBe(
      i18n.t('organization.billing.seatSubscription.emptyDescription')
    );
    expect(hosts(renderer, 'QueryError')).toHaveLength(0);
    unmount();
  });

  it('renders a retryable error and refetches the subscription read', async () => {
    subscriptionQuery.isError = true;
    subscriptionQuery.isFetching = true;
    const { renderer, unmount } = await mount();

    const error = host(renderer, 'QueryError');
    expect(error.props.isRetrying).toBe(true);
    await act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(subscriptionQuery.refetch).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('renders the details, filtered seat price, utilization and accessible progress bar', async () => {
    subscriptionQuery.data = subscription();
    const { renderer, unmount } = await mount();

    expect(kvValue(renderer, i18n.t('organization.hub.plan'))).toBe(
      i18n.t('organization.hub.planEnterprise')
    );
    expect(kvValue(renderer, i18n.t('organization.billing.seatSubscription.billingCycle'))).toBe(
      i18n.t('kiloPass.cadenceMonthly')
    );
    const priceRow = hosts(renderer, 'KvRow').find(
      node => node.props.label === i18n.t('organization.billing.seatSubscription.price')
    );
    expect(priceRow?.props.value).toBe('$90.00');
    expect(priceRow?.props.valueDirection).toBe('ltr');
    expect(kvValue(renderer, i18n.t('organization.billing.seatSubscription.nextBilling'))).toBe(
      '2026-01-01'
    );

    const progress = renderer.root.find(node => node.props.accessibilityRole === 'progressbar');
    expect(progress.props.accessibilityRole).toBe('progressbar');
    expect(progress.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 60 });
    const rects = hosts(renderer, 'Rect');
    expect(rects).toHaveLength(2);
    expect(rects[0]?.props.fill).toBe('#e5e7eb');
    expect(rects[1]?.props).toMatchObject({ fill: '#10b981', x: 0, width: 60 });
    expect(renderedTexts(renderer)).toContain('\u20663 / 5\u2069');

    // Strictly read-only: no purchase, checkout, edit, cancel or external links.
    expect(hosts(renderer, 'Button')).toHaveLength(0);
    expect(renderer.root.findAll(node => typeof node.props.onPress === 'function')).toHaveLength(0);
    expect(renderer.root.findAll(node => node.props.accessibilityRole === 'link')).toHaveLength(0);
    unmount();
  });

  it('fills the utilization bar from the right in RTL', async () => {
    layoutDirection.isRTL = true;
    subscriptionQuery.data = subscription();
    const { renderer, unmount } = await mount();

    const rects = hosts(renderer, 'Rect');
    expect(rects[1]?.props).toMatchObject({ fill: '#10b981', x: 40, width: 60 });
    unmount();
  });

  it('renders scheduled seat decrease and billing-cycle change details', async () => {
    subscriptionQuery.data = subscription({
      subscription: {
        status: 'active',
        cancel_at_period_end: false,
        current_period_end: PERIOD_END,
        schedule: 'sub_schedule_1',
        items: {
          data: [
            {
              id: 'si_seats',
              quantity: 5,
              current_period_end: PERIOD_END,
              price: {
                product: 'prod_teams',
                unit_amount: 1800,
                recurring: { interval: 'month' },
              },
            },
          ],
        },
      },
      nextSeatCount: 3,
      nextSeatCountEffectiveAt: '2026-11-01T00:00:00.000Z',
    });
    const { renderer, unmount } = await mount();

    const copy = renderedTexts(renderer);
    expect(copy).toContain(i18n.t('organization.billing.seatSubscription.seatDecreaseScheduled'));
    expect(copy).toContain('Drops to 3 seats on 2026-11-01');
    expect(copy).toContain(
      i18n.t('organization.billing.seatSubscription.scheduledBillingCycleChange')
    );
    expect(copy).toContain(i18n.t('organization.billing.seatSubscription.switchingToAnnual'));
    unmount();
  });
});
