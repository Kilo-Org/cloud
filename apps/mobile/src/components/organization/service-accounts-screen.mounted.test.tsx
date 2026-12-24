/* eslint-disable max-lines -- one mounted suite drives every list state and the row actions against one mocked data layer */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { ServiceAccountsScreen } from './service-accounts-screen';

type AccountFixture = {
  id: string;
  organizationId: string;
  kiloUserId: string;
  name: string;
  description: string | null;
  status: 'active' | 'suspended';
  createdByUserId: string | null;
  createdAt: string;
  updatedAt: string;
  dailyLimitUsd: number | null;
  dailyUsageUsd: number;
  monthlyLimitUsd: number | null;
  monthlyUsageUsd: number;
};

const boundary = vi.hoisted(
  (): {
    organizationId: string | null;
    role: string | undefined;
    org: { organizationId: string; organizationName: string } | null;
    isResolving: boolean;
  } => ({
    organizationId: 'org-1',
    role: 'owner',
    org: { organizationId: 'org-1', organizationName: 'Acme' },
    isResolving: false,
  })
);

const routerPush = vi.hoisted(() => vi.fn());
const orgQuery = vi.hoisted(() => ({
  data: undefined as AccountFixture[] | undefined,
  isPending: false,
  isError: false,
  isFetching: false,
  error: null as unknown,
  enabled: [] as boolean[],
  refetch: vi.fn<() => Promise<{ isError: boolean }>>(() => Promise.resolve({ isError: false })),
}));

vi.mock('expo-router', () => ({
  useRouter: () => ({ push: routerPush }),
}));

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => ({
    organizationId: boundary.organizationId,
    role: boundary.role,
    org: boundary.org,
    isResolving: boundary.isResolving,
  }),
}));

vi.mock('@/lib/hooks/use-org-service-accounts-queries', () => ({
  useOrgServiceAccounts: (_organizationId: string | null, enabled: boolean) => {
    orgQuery.enabled.push(enabled);
    return orgQuery;
  },
}));

vi.mock('@/lib/hooks/use-manual-refresh', () => ({
  useManualRefresh: () => [false, vi.fn()],
}));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    foreground: '#000000',
    mutedForeground: '#666666',
  }),
}));

vi.mock('@/lib/format', () => ({
  formatPrefixedMoney: (amount: number) => `$${amount.toFixed(2)}`,
}));

vi.mock('@/components/organization/org-list-error-view', () => ({
  selectOrgListErrorView: (error: { data?: { code?: string } } | null) => ({
    variant: error?.data?.code === 'NOT_FOUND' ? 'not-found' : 'neutral',
    showRetry: error?.data?.code !== 'NOT_FOUND',
  }),
}));

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'android' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  TextInput: 'TextInput',
  View: 'View',
  useColorScheme: () => 'light',
}));

vi.mock('@/components/screen-header', async () => {
  const { createElement: h } = await import('react');
  return {
    ScreenHeader: ({ headerRight, title }: { headerRight?: unknown; title?: string }) =>
      h('ScreenHeader', { title }, headerRight as never),
  };
});
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/organization/permission-denied', () => ({
  PermissionDenied: 'PermissionDenied',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/ui/icons', () => ({
  Bot: 'Bot',
  Plus: 'Plus',
}));
vi.mock('@/components/ui/icon-button', () => ({ IconButton: 'IconButton' }));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-frame', async () => {
  const { createElement: h } = await import('react');
  return {
    RowFrame: (props: Record<string, unknown>) => h('RowFrame', props, props.titleBadge as never),
  };
});
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

const ACCOUNT_ACTIVE: AccountFixture = {
  id: 'sa-1',
  organizationId: 'org-1',
  kiloUserId: 'service_account_ci',
  name: 'CI Eval Runner',
  description: 'Background evals',
  status: 'active',
  createdByUserId: 'user-1',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  dailyLimitUsd: 50,
  dailyUsageUsd: 12.34,
  monthlyLimitUsd: 1000,
  monthlyUsageUsd: 245.67,
};

const ACCOUNT_SUSPENDED: AccountFixture = {
  ...ACCOUNT_ACTIVE,
  id: 'sa-2',
  kiloUserId: 'service_account_batch',
  name: 'Nightly Batch',
  description: null,
  status: 'suspended',
  dailyLimitUsd: null,
  dailyUsageUsd: 0,
  monthlyLimitUsd: 500,
  monthlyUsageUsd: 0,
};

const mounted: ReactTestRenderer[] = [];

async function renderScreen(): Promise<ReactTestRenderer> {
  const view = await renderWithProviders(createElement(ServiceAccountsScreen));
  mounted.push(view.renderer);
  return view.renderer;
}

function byType(renderer: ReactTestRenderer, type: string) {
  return renderer.root.findAll(node => String(node.type) === type);
}

function textChildren(renderer: ReactTestRenderer): string[] {
  return byType(renderer, 'Text')
    .map(node => node.props.children)
    .filter((value): value is string => typeof value === 'string');
}

beforeEach(() => {
  boundary.organizationId = 'org-1';
  boundary.role = 'owner';
  boundary.org = { organizationId: 'org-1', organizationName: 'Acme' };
  boundary.isResolving = false;
  orgQuery.data = undefined;
  orgQuery.isPending = false;
  orgQuery.isError = false;
  orgQuery.isFetching = false;
  orgQuery.error = null;
  orgQuery.enabled.length = 0;
  orgQuery.refetch.mockClear();
  routerPush.mockClear();
});

afterEach(() => {
  for (const renderer of mounted.splice(0)) {
    act(() => {
      renderer.unmount();
    });
  }
});

describe('ServiceAccountsScreen states', () => {
  it('reserves the loaded row geometry with skeletons while pending', async () => {
    orgQuery.isPending = true;
    const renderer = await renderScreen();

    expect(byType(renderer, 'RowSkeleton').length).toBeGreaterThan(0);
    expect(byType(renderer, 'EmptyState')).toEqual([]);
    expect(byType(renderer, 'QueryError')).toEqual([]);
  });

  it('shows the empty state and the create control for an admin', async () => {
    orgQuery.data = [];
    const renderer = await renderScreen();

    const empty = byType(renderer, 'EmptyState')[0];
    expect(empty?.props.title).toBe(i18n.t('organization.serviceAccounts.emptyTitle'));
    expect(empty?.props.action).toBeUndefined();
    expect(byType(renderer, 'IconButton')).toHaveLength(1);
  });

  it('shows the retryable error state and refetches on retry', async () => {
    orgQuery.isError = true;
    orgQuery.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    const renderer = await renderScreen();

    const error = byType(renderer, 'QueryError')[0];
    expect(error?.props.variant).toBe('neutral');
    const retry = error?.props.onRetry as (() => void) | undefined;
    expect(typeof retry).toBe('function');
    act(() => {
      retry?.();
    });
    expect(orgQuery.refetch).toHaveBeenCalledOnce();
  });

  it('offers no retry on a terminal not-found error', async () => {
    orgQuery.isError = true;
    orgQuery.error = { data: { code: 'NOT_FOUND' } };
    const renderer = await renderScreen();

    const error = byType(renderer, 'QueryError')[0];
    expect(error?.props.variant).toBe('not-found');
    expect(error?.props.onRetry).toBeUndefined();
  });

  it('denies non-admin roles without enabling the admin read', async () => {
    boundary.role = 'member';
    const renderer = await renderScreen();

    expect(byType(renderer, 'PermissionDenied')).toHaveLength(1);
    expect(byType(renderer, 'IconButton')).toEqual([]);
    expect(byType(renderer, 'RowFrame')).toEqual([]);
    expect(orgQuery.enabled.at(-1)).toBe(false);
  });

  it('renders the boundary instead of the list while organization context resolves', async () => {
    boundary.isResolving = true;
    boundary.org = null;
    const renderer = await renderScreen();

    expect(byType(renderer, 'OrganizationBoundary')).toHaveLength(1);
    expect(byType(renderer, 'RowFrame')).toEqual([]);
  });
});

describe('ServiceAccountsScreen happy list', () => {
  it('renders status badges, identifiers and bidi-isolated spend figures', async () => {
    orgQuery.data = [ACCOUNT_ACTIVE, ACCOUNT_SUSPENDED];
    const renderer = await renderScreen();

    expect(byType(renderer, 'RowFrame').map(node => node.props.title)).toEqual([
      'CI Eval Runner',
      'Nightly Batch',
    ]);
    const texts = textChildren(renderer);
    expect(texts).toContain(i18n.t('kiloPass.statusActive'));
    expect(texts).toContain(i18n.t('organization.serviceAccounts.statusSuspended'));

    const rows = byType(renderer, 'KvRow');
    const activeDaily = rows.find(
      node =>
        node.props.label === i18n.t('organization.serviceAccounts.dailySpend') &&
        String(node.props.value).includes('$12.34')
    );
    expect(activeDaily?.props.valueDirection).toBeUndefined();
    expect(String(activeDaily?.props.value)).toBe(
      i18n.t('organization.serviceAccounts.spendWithLimit', {
        spent: isolateLtrBidiText('$12.34'),
        limit: isolateLtrBidiText('$50.00'),
      })
    );

    const suspendedDaily = rows.filter(
      node => node.props.label === i18n.t('organization.serviceAccounts.dailySpend')
    )[1];
    expect(String(suspendedDaily?.props.value)).toBe(
      i18n.t('organization.serviceAccounts.spendUnlimited', {
        spent: isolateLtrBidiText('$0.00'),
      })
    );
  });

  it('opens create and edit forms from the header and rows', async () => {
    orgQuery.data = [ACCOUNT_ACTIVE];
    const renderer = await renderScreen();

    const createButton = byType(renderer, 'IconButton')[0];
    if (createButton === undefined) {
      throw new Error('the create button is rendered');
    }
    act(() => {
      (createButton.props.onPress as () => void)();
    });
    expect(routerPush).toHaveBeenCalledWith(
      '/(app)/(tabs)/(3_profile)/organization/service-account-form'
    );

    const accountRow = byType(renderer, 'RowFrame')[0];
    if (accountRow === undefined) {
      throw new Error('the service account row is rendered');
    }
    act(() => {
      (accountRow.props.onPress as () => void)();
    });
    expect(routerPush).toHaveBeenCalledWith({
      pathname: '/(app)/(tabs)/(3_profile)/organization/service-account-form',
      params: { serviceAccountId: 'sa-1' },
    });
  });
});
