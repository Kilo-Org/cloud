import type * as OrganizationsModule from '@kilocode/app-shared/organizations';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import OrganizationGroupFormRoute from '@/app/(app)/(tabs)/(3_profile)/organization/group-form';
import { OrganizationGroupFormScreen } from '@/components/organization/group-form-screen';
import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';

const GROUP_FORM_PATH = '/(app)/(tabs)/(3_profile)/organization/group-form';

type RouteParams = Record<string, string | string[] | undefined>;

type BoundaryState = {
  organizationId: string | null;
  role: string;
  org: { plan: string } | null;
  isResolving: boolean;
};

type GroupQueryState = {
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  error?: unknown;
  data?: { group: { id: string } };
  refetch: () => void;
};

const params = vi.hoisted((): { current: RouteParams } => ({ current: {} }));
const repair = vi.hoisted((): { current: unknown } => ({ current: undefined }));
const canManage = vi.hoisted((): { current: boolean } => ({ current: true }));
const boundary = vi.hoisted((): { current: BoundaryState } => ({
  current: {
    organizationId: 'org-1',
    role: 'owner',
    org: { plan: 'enterprise' },
    isResolving: false,
  },
}));
const query = vi.hoisted(
  (): { calls: [string | null, string | null, boolean][]; current: GroupQueryState } => ({
    calls: [],
    current: {
      isPending: false,
      isError: false,
      isFetching: false,
      data: { group: { id: 'group-1' } },
      refetch: vi.fn<() => void>(),
    },
  })
);
const errorView = vi.hoisted((): { current: { variant: string; showRetry: boolean } } => ({
  current: { variant: 'generic', showRetry: false },
}));
const memberSearch = vi.hoisted((): { calls: [string | null, string, boolean][] } => ({
  calls: [],
}));

vi.mock('expo-router', () => ({
  useLocalSearchParams: () => params.current,
}));

vi.mock('@kilocode/app-shared/organizations', async importOriginal => {
  const actual = await importOriginal<typeof OrganizationsModule>();
  return {
    ...actual,
    canManageOrganization: () => canManage.current,
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('react-native', () => ({
  View: 'View',
}));

vi.mock('@/components/ui/icons', () => ({
  Lock: 'Lock',
}));

vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
}));

vi.mock('@/components/organization/group-form', () => ({
  GroupForm: 'GroupForm',
}));

vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));

vi.mock('@/components/organization/permission-denied', () => ({
  PermissionDenied: 'PermissionDenied',
}));

vi.mock('@/components/organization/org-list-error-view', () => ({
  selectOrgListErrorView: () => errorView.current,
}));

vi.mock('@/components/query-error', () => ({
  QueryError: 'QueryError',
}));

vi.mock('@/components/screen-header', () => ({
  ScreenHeader: 'ScreenHeader',
}));

vi.mock('@/components/ui/skeleton', () => ({
  Skeleton: 'Skeleton',
}));

vi.mock('@/lib/hooks/use-org-groups-queries', () => ({
  useOrgGroup: (organizationId: string | null, groupId: string | null, enabled: boolean) => {
    query.calls.push([organizationId, groupId, enabled]);
    return query.current;
  },
  useOrgGroupMemberSearch: (input: {
    organizationId: string | null;
    query: string;
    enabled: boolean;
  }) => {
    memberSearch.calls.push([input.organizationId, input.query, input.enabled]);
    return { data: undefined, isPending: false, isError: false };
  },
}));

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  isMoneyRole: () => false,
  useOrgBoundary: () => boundary.current,
}));

vi.mock('@/lib/hooks/use-repair-organization-route-stack', () => ({
  useRepairOrganizationRouteStack: ({ self }: { self: unknown }) => {
    repair.current = self;
  },
}));

vi.mock('@/lib/hooks/use-leave-stale-organization-scope', () => ({
  useLeaveStaleOrganizationScope: () => false,
}));

function findByType(root: ReactTestInstance, type: string): ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && (node.type as string) === type);
}

function propOf(instance: ReactTestInstance | undefined, key: string): unknown {
  if (instance === undefined) {
    return undefined;
  }
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- renderer props are an index signature */
  return instance.props[key];
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

function mountRoute(): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(OrganizationGroupFormRoute));
  });
  if (ref.current === undefined) {
    throw new Error('route did not render');
  }
  return ref.current;
}

function mountScreen(groupId: string | null): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(OrganizationGroupFormScreen, { groupId }));
  });
  if (ref.current === undefined) {
    throw new Error('screen did not render');
  }
  return ref.current;
}

function unmount(renderer: TestRenderer.ReactTestRenderer): void {
  act(() => {
    renderer.unmount();
  });
}

beforeEach(() => {
  params.current = {};
  repair.current = undefined;
  canManage.current = true;
  boundary.current = {
    organizationId: 'org-1',
    role: 'owner',
    org: { plan: 'enterprise' },
    isResolving: false,
  };
  query.calls = [];
  query.current = {
    isPending: false,
    isError: false,
    isFetching: false,
    data: { group: { id: 'group-1' } },
    refetch: vi.fn<() => void>(),
  };
  errorView.current = { variant: 'generic', showRetry: false };
  memberSearch.calls = [];
});

describe('OrganizationGroupFormRoute groupId normalization', () => {
  const invalidGroupIds: [string, string | string[] | undefined][] = [
    ['missing', undefined],
    ['empty', ''],
    ['repeated', ['group-1', 'group-2']],
    ['single-element repeated', ['group-1']],
  ];

  it.each(invalidGroupIds)(
    'normalizes a %s groupId to the create form and a repair href without a query',
    (_label, rawGroupId) => {
      params.current = { groupId: rawGroupId };
      const renderer = mountRoute();

      expect(repair.current).toBe(GROUP_FORM_PATH);
      expect(query.calls).toEqual([['org-1', null, true]]);
      const groupForm = findByType(renderer.root, 'GroupForm');
      expect(groupForm).toHaveLength(1);
      expect(propOf(groupForm[0], 'group')).toBeUndefined();

      unmount(renderer);
    }
  );

  it('passes a valid groupId unchanged to the query and encodes it once in the repair href', () => {
    const groupId = 'group 1/2';
    params.current = { groupId };
    query.current.data = { group: { id: groupId } };
    const renderer = mountRoute();

    expect(repair.current).toBe(`${GROUP_FORM_PATH}?groupId=${encodeURIComponent(groupId)}`);
    expect(query.calls).toEqual([['org-1', groupId, true]]);
    const groupForm = findByType(renderer.root, 'GroupForm');
    expect(groupForm).toHaveLength(1);
    expect(propOf(groupForm[0], 'group')).toEqual({ id: groupId });

    unmount(renderer);
  });

  it('keeps the edit loading state for a valid groupId', () => {
    params.current = { groupId: 'group-1' };
    query.current = {
      isPending: true,
      isError: false,
      isFetching: true,
      data: undefined,
      refetch: vi.fn<() => void>(),
    };
    const renderer = mountRoute();

    expect(findByType(renderer.root, 'Skeleton').length).toBeGreaterThan(0);
    expect(findByType(renderer.root, 'GroupForm')).toHaveLength(0);
    expect(memberSearch.calls).toEqual([['org-1', '', true]]);

    unmount(renderer);
  });

  it('keeps the not-found state even when stale seeded data exists', () => {
    params.current = { groupId: 'missing-group' };
    query.current = {
      isPending: false,
      isError: true,
      isFetching: false,
      error: new Error('not found'),
      data: { group: { id: 'missing-group' } },
      refetch: vi.fn<() => void>(),
    };
    errorView.current = { variant: 'not-found', showRetry: false };
    const renderer = mountRoute();

    const queryError = findByType(renderer.root, 'QueryError');
    expect(queryError).toHaveLength(1);
    expect(propOf(queryError[0], 'variant')).toBe('not-found');
    expect(findByType(renderer.root, 'GroupForm')).toHaveLength(0);
    expect(memberSearch.calls).toEqual([['org-1', '', false]]);

    unmount(renderer);
  });

  it('keeps the form mounted on a transient background refetch error with data present', () => {
    params.current = { groupId: 'group-1' };
    query.current = {
      isPending: false,
      isError: true,
      isFetching: false,
      error: new Error('network failed'),
      data: { group: { id: 'group-1' } },
      refetch: vi.fn<() => void>(),
    };
    const renderer = mountRoute();

    const groupForm = findByType(renderer.root, 'GroupForm');
    expect(groupForm).toHaveLength(1);
    expect(propOf(groupForm[0], 'group')).toEqual({ id: 'group-1' });
    expect(findByType(renderer.root, 'QueryError')).toHaveLength(0);
    expect(memberSearch.calls).toEqual([['org-1', '', false]]);

    unmount(renderer);
  });

  it('keeps the not-found state when the group query reports not found', () => {
    params.current = { groupId: 'missing-group' };
    query.current = {
      isPending: false,
      isError: true,
      isFetching: false,
      error: new Error('not found'),
      refetch: vi.fn<() => void>(),
    };
    errorView.current = { variant: 'not-found', showRetry: false };
    const renderer = mountRoute();

    const queryError = findByType(renderer.root, 'QueryError');
    expect(queryError).toHaveLength(1);
    expect(propOf(queryError[0], 'variant')).toBe('not-found');
    expect(findByType(renderer.root, 'GroupForm')).toHaveLength(0);

    unmount(renderer);
  });
});

describe('OrganizationGroupFormScreen groupId prop', () => {
  it('uses the provided groupId even when the raw route param is malformed', () => {
    params.current = { groupId: ['malformed', 'array'] };
    const renderer = mountScreen('group-1');

    expect(query.calls).toEqual([['org-1', 'group-1', true]]);
    const groupForm = findByType(renderer.root, 'GroupForm');
    expect(groupForm).toHaveLength(1);
    expect(propOf(groupForm[0], 'group')).toEqual({ id: 'group-1' });

    unmount(renderer);
  });

  it('opens the create form when groupId is null despite a valid raw param', () => {
    params.current = { groupId: 'group-1' };
    const renderer = mountScreen(null);

    expect(query.calls).toEqual([['org-1', null, true]]);
    expect(memberSearch.calls).toEqual([['org-1', '', false]]);
    const groupForm = findByType(renderer.root, 'GroupForm');
    expect(groupForm).toHaveLength(1);
    expect(propOf(groupForm[0], 'group')).toBeUndefined();

    unmount(renderer);
  });

  it('does not prefetch members when the group query is already settled', () => {
    const renderer = mountScreen('group-1');

    expect(memberSearch.calls).toEqual([['org-1', '', false]]);
    expect(findByType(renderer.root, 'GroupForm')).toHaveLength(1);

    unmount(renderer);
  });

  it('keeps the enterprise refusal for a lower plan', () => {
    boundary.current.org = { plan: 'pro' };
    const renderer = mountScreen('group-1');

    expect(findByType(renderer.root, 'EmptyState')).toHaveLength(1);
    expect(query.calls).toEqual([['org-1', 'group-1', false]]);
    expect(memberSearch.calls).toEqual([['org-1', '', false]]);

    unmount(renderer);
  });

  it('keeps the permission refusal for a member who cannot manage groups', () => {
    canManage.current = false;
    const renderer = mountScreen('group-1');

    expect(findByType(renderer.root, 'PermissionDenied')).toHaveLength(1);
    expect(query.calls).toEqual([['org-1', 'group-1', false]]);
    expect(memberSearch.calls).toEqual([['org-1', '', false]]);

    unmount(renderer);
  });

  it('does not prefetch members when the group read fails', () => {
    query.current = {
      isPending: false,
      isError: true,
      isFetching: false,
      error: new Error('failed'),
      data: undefined,
      refetch: vi.fn<() => void>(),
    };
    const renderer = mountScreen('group-1');

    expect(findByType(renderer.root, 'QueryError')).toHaveLength(1);
    expect(memberSearch.calls).toEqual([['org-1', '', false]]);

    unmount(renderer);
  });
});
