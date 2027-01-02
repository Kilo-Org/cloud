import { createElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OrganizationGroupsScreen } from '@/components/organization/groups-screen';
import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';

const seed = vi.hoisted(() => ({ calls: [] as unknown[] }));
const router = vi.hoisted(() => ({ push: vi.fn() }));
const cache = vi.hoisted(() => ({
  isStale: false,
  isInvalidated: false,
  dataUpdatedAt: 4242,
}));
const state = vi.hoisted(() => {
  const group = {
    id: 'group-1',
    organization_id: 'org-1',
    name: 'Engineering',
    description: null,
    policies: [],
    created_by_kilo_user_id: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    memberIds: [],
  };
  const groupsQuery = {
    data: { access: 'manager' as const, groups: [group], canEdit: true },
    isPending: false,
    isError: false,
    isFetching: false,
    isStale: false,
    dataUpdatedAt: 4242,
    error: undefined as unknown,
    refetch: vi.fn<() => void>(),
  };
  return { group, groupsQuery };
});

const queryClient = {
  getQueryCache: () => ({
    find: () => ({
      state: { isInvalidated: cache.isInvalidated, dataUpdatedAt: cache.dataUpdatedAt },
      isStale: () => cache.isStale,
    }),
  }),
};

vi.mock('@kilocode/app-shared/organizations', () => ({
  canManageOrganization: () => true,
  isOrganizationGroupsEnabled: () => true,
}));

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => queryClient,
}));

vi.mock('expo-router', () => ({
  useRouter: () => router,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

vi.mock('react-native', () => ({ View: 'View' }));

vi.mock('@/components/ui/icons', () => ({ Plus: 'Plus', Users: 'Users' }));

vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: { title?: string; children?: ReactNode }) =>
    createElement('EmptyState', null, props.title, props.children),
  StateAction: (props: { label: string }) => createElement('StateAction', null, props.label),
}));

vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));

vi.mock('@/components/organization/org-list-error-view', () => ({
  selectOrgListErrorView: () => ({ variant: 'generic', showRetry: false }),
}));

vi.mock('@/components/organization/org-record-row', () => ({
  OrgRecordRow: (props: { onPress?: () => void }) =>
    createElement('OrgRecordRow', { onPress: props.onPress }),
}));

vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icon-button', () => ({
  IconButton: (props: { children?: ReactNode }) =>
    createElement('IconButton', null, props.children),
}));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({
  Text: (props: { children?: ReactNode }) => createElement('Text', null, props.children),
}));

vi.mock('@/lib/format', () => ({ formatNumber: String }));

vi.mock('@/lib/hooks/use-org-groups-queries', () => ({
  seedOrgGroupFromList: (...args: unknown[]) => {
    seed.calls.push(args);
  },
  useOrgGroups: () => state.groupsQuery,
}));

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => ({
    organizationId: 'org-1',
    role: 'owner',
    org: { plan: 'enterprise' },
    isResolving: false,
  }),
}));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000' }),
}));

vi.mock('@/lib/layout', () => ({ SCREEN_BODY_CLASS: 'body' }));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      groups: {
        list: {
          queryKey: (input: unknown) => ['organizations.groups.list', input],
        },
      },
    },
  }),
}));

function mount(): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(OrganizationGroupsScreen));
  });
  if (ref.current === undefined) {
    throw new Error('screen did not render');
  }
  return ref.current;
}

function findRows(root: ReactTestInstance): ReactTestInstance[] {
  return root.findAll(
    node => typeof node.type === 'string' && (node.type as string) === 'OrgRecordRow'
  );
}

function pressRow(row: ReactTestInstance): void {
  const onPress = (row.props as { onPress?: () => void }).onPress;
  if (onPress === undefined) {
    throw new Error('row has no press handler');
  }
  act(() => {
    onPress();
  });
}

beforeEach(() => {
  seed.calls = [];
  router.push.mockReset();
  cache.isStale = false;
  cache.isInvalidated = false;
  cache.dataUpdatedAt = 4242;
  state.groupsQuery.data = { access: 'manager', groups: [state.group], canEdit: true };
});

describe('OrganizationGroupsScreen list seeding', () => {
  it('seeds the edit cache from a fresh list snapshot at press time', () => {
    const renderer = mount();
    const [row] = findRows(renderer.root);
    if (row === undefined) {
      throw new Error('expected a group row');
    }

    pressRow(row);

    expect(seed.calls).toEqual([
      [
        queryClient,
        expect.objectContaining({
          organizations: expect.objectContaining({ groups: expect.anything() }),
        }),
        { organizationId: 'org-1', group: state.group, updatedAt: 4242 },
      ],
    ]);
    expect(router.push).toHaveBeenCalledWith({
      pathname: '/(app)/(tabs)/(3_profile)/organization/group-form',
      params: { groupId: 'group-1' },
    });
    act(() => {
      renderer.unmount();
    });
  });

  it('does not seed when the list snapshot becomes stale after render', () => {
    const renderer = mount();
    const [row] = findRows(renderer.root);
    if (row === undefined) {
      throw new Error('expected a group row');
    }

    cache.isStale = true;
    pressRow(row);

    expect(seed.calls).toEqual([]);
    expect(router.push).toHaveBeenCalledWith({
      pathname: '/(app)/(tabs)/(3_profile)/organization/group-form',
      params: { groupId: 'group-1' },
    });
    act(() => {
      renderer.unmount();
    });
  });

  it('does not seed from an invalidated list snapshot', () => {
    const renderer = mount();
    const [row] = findRows(renderer.root);
    if (row === undefined) {
      throw new Error('expected a group row');
    }
    cache.isInvalidated = true;

    pressRow(row);

    expect(seed.calls).toEqual([]);
    act(() => {
      renderer.unmount();
    });
  });
});
