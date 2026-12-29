/* eslint-disable max-lines -- route deep links, scope picker behavior and foreground refresh share one suite */
// The usage route is a universal link (`/organizations/<id>/usage-details?org=`):
// the money numbers belong to the organization the link names, so that
// organization becomes the selection exactly as it does for credit activity.
// A foreign id writes nothing and stays on the boundary's denied state, and a
// route without the param leaves the persisted selection alone.

import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import OrganizationUsageRoute from '@/app/(app)/(tabs)/(3_profile)/organization/usage';
import UsageRoute from '@/app/(app)/usage';
import { clearUsageFilters } from '@/components/usage/usage-filters';
import { OrganizationUsageScreen } from '@/components/usage/organization-usage-screen';
import { PersonalUsageScreen } from '@/components/usage/personal-usage-screen';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';

const route = vi.hoisted(() => ({
  org: undefined as string | string[] | undefined,
}));

const routerPush = vi.hoisted(() => ({ push: vi.fn<(href: string) => void>() }));

const personalOrganizations = vi.hoisted(() => ({
  data: [] as { organizationId: string; organizationName: string }[],
}));

const organizationList = vi.hoisted(() => ({
  entries: [] as {
    organizationId: string;
    organizationName?: string;
    role: string;
    plan?: 'teams' | 'enterprise';
    inheritedChildren?: {
      organizationId: string;
      organizationName: string;
      role: string;
    }[];
  }[],
}));

const boundaries = vi.hoisted(() => ({
  rendered: [] as { title?: string; organizationIdOverride?: string }[],
}));

const account = vi.hoisted(() => ({
  organizationId: 'org-1' as string | null,
  written: [] as (string | null)[],
  setOrganizationId: vi.fn(),
  reset() {
    account.organizationId = 'org-1';
    account.written = [];
    account.setOrganizationId.mockClear();
  },
}));

vi.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ org: route.org }),
  usePathname: () => '/organization/usage',
  useRouter: () => ({
    push: routerPush.push,
    replace: vi.fn(),
    dismissTo: vi.fn(),
    back: vi.fn(),
  }),
  useNavigation: () => ({
    getState: () => ({ routes: [{ key: 'usage', name: 'usage' }], index: 0 }),
    addListener: () => () => undefined,
    reset: vi.fn(),
    isFocused: () => true,
  }),
}));

vi.mock('@/lib/hooks/use-leave-stale-organization-scope', () => ({
  useLeaveStaleOrganizationScope: () => false,
}));

vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: vi.fn(),
}));

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  isMoneyRole: (role?: string) => role === 'owner' || role === 'billing_manager',
  useOrgBoundary: (override?: string) => {
    const organizationId = override ?? account.organizationId;
    const org = organizationList.entries.find(entry => entry.organizationId === organizationId);
    return {
      organizationId,
      contextOrganizationId: account.organizationId,
      role: org?.role,
      org,
      orgs: organizationList.entries,
      isLoading: false,
      isResolving: false,
    };
  },
}));

vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({
    organizationId: account.organizationId,
    isLoaded: true,
    setOrganizationId: account.setOrganizationId,
  }),
}));

vi.mock('@/lib/hooks/use-organizations-list', () => ({
  useOrganizationsList: () => ({ data: personalOrganizations.data }),
}));

vi.mock('@/components/usage/usage-scope-picker', () => ({
  UsageScopePicker: 'UsageScopePicker',
  UsageScopeIndicator: 'UsageScopeIndicator',
}));

vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: (props: { title?: string; organizationIdOverride?: string }) => {
    boundaries.rendered.push(props);
    return null;
  },
}));

vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScreenScrollView' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: () => null }));
vi.mock('@/components/usage/usage-content', () => ({ UsageContent: 'UsageContent' }));
vi.mock('@/components/usage/feature-adoption-section', () => ({
  OrgFeatureAdoptionSection: 'OrgFeatureAdoptionSection',
}));
vi.mock('react-native', () => ({ View: 'View' }));

async function renderRoute() {
  const ui = await renderWithProviders(createElement(OrganizationUsageRoute));
  return ui;
}

beforeEach(() => {
  account.reset();
  vi.mocked(useRouteForegroundRefresh).mockClear();
  routerPush.push.mockReset();
  personalOrganizations.data = [];
  account.setOrganizationId.mockImplementation((next: string | null) => {
    account.written.push(next);
  });
  organizationList.entries = [
    { organizationId: 'org-1', organizationName: 'Acme', role: 'owner' },
    { organizationId: 'org-b', organizationName: 'Beta', role: 'owner' },
    { organizationId: 'org-c', organizationName: 'Gamma', role: 'member' },
  ];
  boundaries.rendered = [];
  route.org = undefined;
});

describe('organization usage route deep-linked organization', () => {
  it('writes the linked member organization as the selection', async () => {
    route.org = 'org-b';

    const ui = await renderRoute();

    expect(account.written).toEqual(['org-b']);
    expect(boundaries.rendered).toHaveLength(0);
    ui.unmount();
  });

  it('takes the first of a repeated org parameter', async () => {
    route.org = ['org-b', 'org-c'];

    const ui = await renderRoute();

    expect(account.written).toEqual(['org-b']);
    ui.unmount();
  });

  it('writes nothing for an organization the viewer is not a member of', async () => {
    route.org = 'org-foreign';

    const ui = await renderRoute();

    expect(account.written).toEqual([]);
    expect(boundaries.rendered).toHaveLength(1);
    expect(boundaries.rendered[0]?.organizationIdOverride).toBe('org-foreign');
    ui.unmount();
  });

  it.each<string | string[] | undefined>([undefined, '', ['', 'org-b']])(
    'leaves the selection alone for %j',
    async org => {
      route.org = org;

      const ui = await renderRoute();

      expect(account.written).toEqual([]);
      ui.unmount();
    }
  );
});

describe('usage routes foreground refresh', () => {
  const PERSONAL_KEYS = [[['usageAnalytics', 'getDashboard']], [['computeBilling', 'charges']]];
  const ORGANIZATION_KEYS = [
    ...PERSONAL_KEYS,
    [['organizations', 'usageDetails', 'getFeatureAdoption']],
  ];

  it('refreshes compute charges in the personal usage route', async () => {
    const ui = await renderWithProviders(createElement(UsageRoute));

    expect(useRouteForegroundRefresh).toHaveBeenCalledWith(PERSONAL_KEYS);
    ui.unmount();
  });

  it('refreshes compute charges and feature adoption in the organization usage route', async () => {
    const ui = await renderRoute();

    expect(useRouteForegroundRefresh).toHaveBeenCalledWith(ORGANIZATION_KEYS);
    ui.unmount();
  });
});

type Rendered = Awaited<ReturnType<typeof renderWithProviders>>['renderer'];

function host(renderer: Rendered, type: string) {
  return renderer.root.find(node => Object.is(node.type, type));
}

function hosts(renderer: Rendered, type: string) {
  return renderer.root.findAll(node => Object.is(node.type, type));
}

function setParentOrganization(role: string, plan: 'teams' | 'enterprise' = 'teams') {
  account.organizationId = 'org-1';
  organizationList.entries = [
    {
      organizationId: 'org-1',
      organizationName: 'Acme',
      role,
      plan,
      inheritedChildren: [
        { organizationId: 'org-child', organizationName: 'Acme Child', role: 'owner' },
      ],
    },
  ];
}

describe('OrganizationUsageScreen scope behavior', () => {
  it('lets an admin switch between self, the page org, a child org and all organizations', async () => {
    setParentOrganization('owner');
    const ui = await renderWithProviders(createElement(OrganizationUsageScreen));

    const initialPicker = host(ui.renderer, 'UsageScopePicker');
    const initialOptions = initialPicker.props.options as { value: string; label: string }[];
    expect(initialPicker.props.value).toBe('org-1');
    expect(initialOptions.map(option => option.value)).toEqual([
      'self',
      'all-orgs',
      'org-1',
      'org-child',
    ]);
    expect(initialOptions.map(option => option.label)).toEqual([
      'My Usage',
      'All Organizations',
      'Acme',
      'Acme Child',
    ]);
    expect(host(ui.renderer, 'UsageContent').props.scope).toEqual({
      kind: 'organization',
      organizationId: 'org-1',
      orgWide: true,
    });
    expect(hosts(ui.renderer, 'UsageScopeIndicator')).toHaveLength(0);

    act(() => {
      (host(ui.renderer, 'UsageScopePicker').props.onChange as (value: string) => void)('self');
    });
    expect(host(ui.renderer, 'UsageContent').props.scope).toEqual({
      kind: 'organization',
      organizationId: 'org-1',
      orgWide: false,
    });
    const indicator = host(ui.renderer, 'UsageScopeIndicator');
    expect(indicator.props.canSwitchToOrganization).toBe(true);
    act(() => {
      (indicator.props.onSwitchToOrganization as () => void)();
    });
    expect(host(ui.renderer, 'UsageContent').props.scope).toEqual({
      kind: 'organization',
      organizationId: 'org-1',
      orgWide: true,
    });

    act(() => {
      (host(ui.renderer, 'UsageScopePicker').props.onChange as (value: string) => void)(
        'org-child'
      );
    });
    expect(host(ui.renderer, 'UsageContent').props.scope).toEqual({
      kind: 'organization',
      organizationId: 'org-child',
      orgWide: true,
    });
    expect(hosts(ui.renderer, 'UsageScopeIndicator')).toHaveLength(0);
    act(() => {
      (
        host(ui.renderer, 'UsageContent').props.onOpenBreakdown as (selection: {
          range: '7d';
          filters: ReturnType<typeof clearUsageFilters>;
        }) => void
      )({ range: '7d', filters: clearUsageFilters() });
    });
    expect(routerPush.push).toHaveBeenCalledTimes(1);
    const childHref = routerPush.push.mock.calls[0]?.[0] ?? '';
    expect(childHref).toContain('&scope=org-child');
    expect(childHref).toContain('&org=org-1');
    expect(childHref).not.toContain('org=org-child');

    act(() => {
      (host(ui.renderer, 'UsageScopePicker').props.onChange as (value: string) => void)('all-orgs');
    });
    expect(host(ui.renderer, 'UsageContent').props.scope).toEqual({
      kind: 'all-organizations',
      organizationIds: ['org-1', 'org-child'],
    });
    expect(hosts(ui.renderer, 'UsageScopeIndicator')).toHaveLength(0);
    ui.unmount();
  });

  it('keeps non-admin members on read-only My Usage without a picker', async () => {
    setParentOrganization('member');
    const ui = await renderWithProviders(createElement(OrganizationUsageScreen));

    expect(hosts(ui.renderer, 'UsageScopePicker')).toHaveLength(0);
    const indicator = host(ui.renderer, 'UsageScopeIndicator');
    expect(indicator.props.canSwitchToOrganization).toBe(false);
    expect(indicator.props.onSwitchToOrganization).toBeUndefined();
    expect(host(ui.renderer, 'UsageContent').props.scope).toEqual({
      kind: 'organization',
      organizationId: 'org-1',
      orgWide: false,
    });
    ui.unmount();
  });

  it('shows feature adoption for enterprise direct scopes and confirms inherited child plans from the backend', async () => {
    setParentOrganization('owner', 'enterprise');
    const ui = await renderWithProviders(createElement(OrganizationUsageScreen));

    const direct = host(ui.renderer, 'OrgFeatureAdoptionSection');
    expect(direct.props.organizationId).toBe('org-1');
    expect(direct.props.hideUntilEnterpriseConfirmed).toBe(false);

    act(() => {
      (host(ui.renderer, 'UsageScopePicker').props.onChange as (value: string) => void)(
        'org-child'
      );
    });
    const child = host(ui.renderer, 'OrgFeatureAdoptionSection');
    expect(child.props.organizationId).toBe('org-child');
    expect(child.props.hideUntilEnterpriseConfirmed).toBe(true);

    act(() => {
      (host(ui.renderer, 'UsageScopePicker').props.onChange as (value: string) => void)('all-orgs');
    });
    expect(hosts(ui.renderer, 'OrgFeatureAdoptionSection')).toHaveLength(0);

    act(() => {
      (host(ui.renderer, 'UsageScopePicker').props.onChange as (value: string) => void)('self');
    });
    expect(host(ui.renderer, 'OrgFeatureAdoptionSection').props.organizationId).toBe('org-1');
    ui.unmount();

    setParentOrganization('owner', 'teams');
    const teams = await renderWithProviders(createElement(OrganizationUsageScreen));
    expect(hosts(teams.renderer, 'OrgFeatureAdoptionSection')).toHaveLength(0);
    teams.unmount();
  });

  it('lets the backend confirm feature adoption for an inherited child of a teams parent', async () => {
    setParentOrganization('owner', 'teams');
    const ui = await renderWithProviders(createElement(OrganizationUsageScreen));

    act(() => {
      (host(ui.renderer, 'UsageScopePicker').props.onChange as (value: string) => void)(
        'org-child'
      );
    });
    const child = host(ui.renderer, 'OrgFeatureAdoptionSection');
    expect(child.props.organizationId).toBe('org-child');
    expect(child.props.hideUntilEnterpriseConfirmed).toBe(true);
    ui.unmount();
  });

  it('does not require inherited children on every listed enterprise organization', async () => {
    account.organizationId = 'org-1';
    organizationList.entries = [
      {
        organizationId: 'org-1',
        organizationName: 'Acme',
        role: 'owner',
        plan: 'enterprise',
        inheritedChildren: [
          { organizationId: 'org-child', organizationName: 'Acme Child', role: 'owner' },
        ],
      },
      { organizationId: 'org-2', organizationName: 'Hydrated', role: 'owner', plan: 'enterprise' },
    ];
    const ui = await renderWithProviders(createElement(OrganizationUsageScreen));

    act(() => {
      (host(ui.renderer, 'UsageScopePicker').props.onChange as (value: string) => void)(
        'org-child'
      );
    });
    expect(host(ui.renderer, 'OrgFeatureAdoptionSection').props.organizationId).toBe('org-child');
    ui.unmount();
  });
});

describe('PersonalUsageScreen scope behavior', () => {
  it('offers personal, memberships and all usage only when memberships exist', async () => {
    personalOrganizations.data = [{ organizationId: 'org-1', organizationName: 'Acme' }];
    const ui = await renderWithProviders(createElement(PersonalUsageScreen));

    const picker = host(ui.renderer, 'UsageScopePicker');
    const pickerOptions = picker.props.options as { value: string; label: string }[];
    expect(picker.props.value).toBe('personal-only');
    expect(pickerOptions.map(option => option.label)).toEqual(['Personal', 'Acme', 'All Usage']);
    expect(host(ui.renderer, 'UsageContent').props.scope).toEqual({ kind: 'personal' });

    act(() => {
      (host(ui.renderer, 'UsageScopePicker').props.onChange as (value: string) => void)('org-1');
    });
    expect(host(ui.renderer, 'UsageContent').props.scope).toEqual({
      kind: 'personal',
      includeOrgs: true,
      organizationId: 'org-1',
    });
    act(() => {
      (
        host(ui.renderer, 'UsageContent').props.onOpenBreakdown as (selection: {
          range: '7d';
          filters: ReturnType<typeof clearUsageFilters>;
        }) => void
      )({ range: '7d', filters: clearUsageFilters() });
    });
    expect(routerPush.push.mock.calls[0]?.[0]).toContain('&scope=org-1');

    act(() => {
      (host(ui.renderer, 'UsageScopePicker').props.onChange as (value: string) => void)(
        'all-usage'
      );
    });
    expect(host(ui.renderer, 'UsageContent').props.scope).toEqual({
      kind: 'personal',
      includeOrgs: true,
    });
    ui.unmount();

    personalOrganizations.data = [];
    const withoutOrganizations = await renderWithProviders(createElement(PersonalUsageScreen));
    expect(hosts(withoutOrganizations.renderer, 'UsageScopePicker')).toHaveLength(0);
    expect(host(withoutOrganizations.renderer, 'UsageContent').props.scope).toEqual({
      kind: 'personal',
    });
    withoutOrganizations.unmount();
  });
});
