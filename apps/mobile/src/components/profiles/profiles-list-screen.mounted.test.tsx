import { QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { act } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { ProfilesListScreen } from '@/components/profiles/profiles-list-screen';
import {
  findAll,
  findOne,
  profile,
  type ProfileSummary,
  rowTitles,
  textChildren,
} from '@/components/profiles/profiles-list-screen.test-helpers';
import { renderWithProviders } from '@/test/render-with-providers';

// ── Hoisted mocks ──────────────────────────────────────────────────────────

type ListResult = {
  orgProfiles: ProfileSummary[];
  personalProfiles: ProfileSummary[];
  effectiveDefaultId: string | null;
  isLoading: boolean;
  isError: boolean;
  error?: unknown;
  isRefetching: boolean;
  refetch: () => void;
};

const refetchFn = vi.hoisted(() => vi.fn());
const routerPush = vi.hoisted(() => vi.fn());
const connectivityState = vi.hoisted(() => ({ value: 'online' as string }));
const organizationState = vi.hoisted(() => ({
  organizationId: 'org-1' as string | null,
  isLoaded: true,
}));
const listCalls = vi.hoisted(
  () => [] as { organizationId?: string; options?: { enabled?: boolean } }[]
);
const listState = vi.hoisted<ListResult>(() => ({
  orgProfiles: [],
  personalProfiles: [],
  effectiveDefaultId: null,
  isLoading: true,
  isError: false,
  isRefetching: false,
  refetch: () => {
    refetchFn();
  },
}));

vi.mock('@/lib/hooks/use-agent-profiles', () => ({
  useAgentProfileList: (organizationId?: string, options?: { enabled?: boolean }) => {
    listCalls.push({ organizationId, options });
    return listState;
  },
}));

vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  getCommittedConnectivityStatus: () => connectivityState.value,
  useCommittedConnectivityStatus: () => connectivityState.value,
}));

vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({
    organizationId: organizationState.organizationId,
    isLoaded: organizationState.isLoaded,
  }),
}));

vi.mock('expo-router', () => {
  const router = { push: routerPush };
  return { useRouter: () => router };
});

vi.mock('@/lib/profile-agent-navigation', () => ({
  getNewProfilePath: (stack: 'app' | 'profileTab') =>
    stack === 'app' ? '/app-stack/profiles/new' : '/(app)/(tabs)/(3_profile)/profiles/new',
  getProfileOverviewPath: (
    profileId: string,
    options: { organizationId?: string; stack?: string } = {}
  ) =>
    `${options.stack === 'app' ? '/app-stack' : ''}/profiles/${profileId}${
      options.organizationId ? `?org=${options.organizationId}` : ''
    }`,
  getRepoBindingsPath: (options: { organizationId?: string; stack?: string } = {}) =>
    `${options.stack === 'app' ? '/app-stack' : '/(app)/(tabs)/(3_profile)/profiles'}/repo-bindings${
      options.organizationId ? `?organizationId=${options.organizationId}` : ''
    }`,
}));

vi.mock('react-native', () => ({
  View: 'View',
}));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    primary: '#4F5A10',
    primaryForeground: '#FFFFFF',
    mutedForeground: '#6F6A61',
  }),
}));

vi.mock('@/components/screen-header', () => ({
  ScreenHeader: ({ headerRight }: { headerRight?: ReactNode }) => headerRight ?? null,
}));
vi.mock('@shopify/flash-list', async () => {
  const { createElement: create } = await import('react');
  const visibleRows = 8;
  return {
    FlashList: (props: {
      data?: readonly unknown[];
      renderItem?: (info: { item: unknown; index: number }) => ReactNode;
      keyExtractor?: (item: unknown, index: number) => string;
      ListHeaderComponent?: ReactNode;
      ListFooterComponent?: ReactNode;
    }) => {
      const data = props.data ?? [];
      const rows = data
        .slice(0, visibleRows)
        .map((item, index) =>
          create(
            'FlashListRow',
            { key: props.keyExtractor ? props.keyExtractor(item, index) : String(index) },
            props.renderItem ? props.renderItem({ item, index }) : null
          )
        );
      return create(
        'FlashList',
        props,
        props.ListHeaderComponent ?? null,
        ...rows,
        props.ListFooterComponent ?? null
      );
    },
  };
});
vi.mock('@/components/tab-screen', () => ({
  TAB_SCREEN_TRAILING_GAP: 16,
  TabScreenScrollView: 'ScrollView',
  useTabScreenFrame: () => ({ frameStyle: {}, measureFrame: () => undefined }),
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icon-button', () => ({ IconButton: 'IconButton' }));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text', EYEBROW_LATIN_DISPLAY: 'uppercase' }));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
vi.mock('@/components/ui/icons', () => ({
  Building2: 'Building2',
  GitBranch: 'GitBranch',
  Plus: 'Plus',
  SlidersHorizontal: 'SlidersHorizontal',
  Star: 'Star',
  User: 'User',
}));

// ── Helpers ────────────────────────────────────────────────────────────────

async function mount(stack: 'app' | 'profileTab' = 'profileTab') {
  const result = await renderWithProviders(createElement(ProfilesListScreen, { stack }));
  return result;
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('ProfilesListScreen', () => {
  beforeEach(() => {
    refetchFn.mockReset();
    routerPush.mockReset();
    organizationState.organizationId = 'org-1';
    organizationState.isLoaded = true;
    listCalls.length = 0;
    connectivityState.value = 'online';
    Object.assign(listState, {
      orgProfiles: [],
      personalProfiles: [],
      effectiveDefaultId: null,
      isLoading: false,
      isError: false,
      error: undefined,
      isRefetching: false,
    });
  });

  it('loading: renders content-shaped skeleton rows and no profile rows', async () => {
    listState.isLoading = true;

    const { renderer, unmount } = await mount();

    // 3 placeholder rows x (icon tile + title bar + subtitle bar).
    expect(findAll(renderer.root, 'Skeleton')).toHaveLength(9);
    expect(findAll(renderer.root, 'ConfigureRow')).toHaveLength(0);

    unmount();
  });

  it('keeps the list query disabled while organization state is settling', async () => {
    organizationState.isLoaded = false;

    const { renderer, unmount } = await mount();

    expect(listCalls).toEqual([{ organizationId: 'org-1', options: { enabled: false } }]);
    expect(findAll(renderer.root, 'Skeleton')).toHaveLength(9);
    expect(findAll(renderer.root, 'ConfigureRow')).toHaveLength(0);

    unmount();
  });

  it('keeps refresh and retry inert while organization state is settling', async () => {
    organizationState.isLoaded = false;
    listState.isError = true;

    const { renderer, unmount } = await mount();

    expect(listCalls).toEqual([{ organizationId: 'org-1', options: { enabled: false } }]);

    const scroll = findOne(renderer.root, 'ScrollView');
    const refreshControl = scroll.props.refreshControl as { props: { onRefresh: () => void } };
    act(() => {
      refreshControl.props.onRefresh();
    });
    const queryError = findOne(renderer.root, 'QueryError');
    const onRetry = (queryError.props as { onRetry?: () => void }).onRetry;
    expect(onRetry).toBeTypeOf('function');
    act(() => {
      onRetry?.();
    });
    expect(refetchFn).not.toHaveBeenCalled();

    unmount();
  });

  it('enables the list query with the settled organization once organization state loads', async () => {
    const { unmount } = await mount();

    expect(listCalls).toEqual([{ organizationId: 'org-1', options: { enabled: true } }]);

    unmount();
  });

  it('error: renders QueryError and Retry refetches', async () => {
    listState.isError = true;

    const { renderer, unmount } = await mount();

    const queryError = findOne(renderer.root, 'QueryError');
    expect(queryError.props.title).toBe("Couldn't load profiles");
    expect(queryError.props.variant).toBe('server');
    act(() => {
      (queryError.props as { onRetry: () => void }).onRetry();
    });
    expect(refetchFn).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('a lost organization access renders the permission state without a retry', async () => {
    listState.isError = true;
    listState.error = { data: { code: 'UNAUTHORIZED' } };

    const { renderer, unmount } = await mount();

    const queryError = findOne(renderer.root, 'QueryError');
    expect(queryError.props.variant).toBe('permission');
    // The variant's own copy names the cause; the load-failure title would not.
    expect(queryError.props.title).toBeUndefined();
    expect(queryError.props.onRetry).toBeUndefined();

    unmount();
  });

  it('a deleted organization renders the not-found state without a retry', async () => {
    listState.isError = true;
    listState.error = { data: { code: 'NOT_FOUND' } };

    const { renderer, unmount } = await mount();

    const queryError = findOne(renderer.root, 'QueryError');
    expect(queryError.props.variant).toBe('not-found');
    expect(queryError.props.onRetry).toBeUndefined();

    unmount();
  });

  it('empty: renders EmptyState with the create CTA', async () => {
    organizationState.organizationId = null;

    const { renderer, unmount } = await mount();

    const emptyState = findOne(renderer.root, 'EmptyState');
    expect(emptyState.props.title).toBe('No profiles yet');
    // The repo-defaults entry needs a profile to bind, so it stays out of the
    // empty state the brief leaves unchanged.
    expect(findAll(renderer.root, 'ConfigureRow')).toHaveLength(0);

    const action = emptyState.props.action as { props: { onPress: () => void } };
    act(() => {
      action.props.onPress();
    });
    expect(routerPush).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/profiles/new');

    unmount();
  });

  it('happy: renders org then personal rows, marks the effective default, and opens a profile', async () => {
    listState.orgProfiles = [
      profile({ id: 'org-1-profile', name: 'Org profile', varCount: 1, ownerType: 'organization' }),
    ];
    listState.personalProfiles = [
      profile({
        id: 'personal-1',
        name: 'Personal profile',
        commandCount: 9,
        mcpServerCount: 2,
        isDefault: true,
      }),
    ];
    listState.effectiveDefaultId = 'personal-1';

    const { renderer, unmount } = await mount();

    // The rows sit under the screen's own title, which the header renders, so
    // the body does not repeat it as a section heading.
    expect(textChildren(renderer.root)).not.toContain('Profiles');
    expect(textChildren(renderer.root)).toContain('Organization');
    expect(textChildren(renderer.root)).toContain('Personal');
    expect(rowTitles(renderer.root)).toEqual([
      'Org profile',
      'Personal profile',
      'Default profiles',
    ]);

    const personalRow = findAll(renderer.root, 'ConfigureRow').find(
      row => row.props.title === 'Personal profile'
    );
    if (!personalRow) {
      throw new Error('personal row missing');
    }
    expect(personalRow.props.subtitle).toBe('2 MCP · 9 setup cmds');
    // The row's own name carries what the visual row shows plus what
    // activating it does: the count summary, the default mark and the hint.
    expect(personalRow.props.accessibilityLabel).toBe(
      'Personal profile, 2 MCP · 9 setup cmds, Default profile, Opens the profile'
    );
    const star = personalRow.props.titleBadge as { type: string; props: object };
    expect(star.type).toBe('Star');
    // The mark is beside the name inside the row, so it is not a control of its
    // own and the row keeps its chevron.
    expect(star.props).not.toHaveProperty('accessibilityLabel');
    expect(personalRow.props.trailing).toBeUndefined();

    const orgRow = findAll(renderer.root, 'ConfigureRow').find(
      row => row.props.title === 'Org profile'
    );
    if (!orgRow) {
      throw new Error('org row missing');
    }
    expect(orgRow.props.subtitle).toBe('1 var');
    expect(orgRow.props.accessibilityLabel).toBe('Org profile, 1 var, Opens the profile');
    // The row's leading icon names its owner.
    expect(orgRow.props.icon).toBe('Building2');
    expect(personalRow.props.icon).toBe('User');
    // Only the resolved effective default gets the filled star.
    expect(orgRow.props.trailing).toBeUndefined();
    act(() => {
      (orgRow.props as { onPress: () => void }).onPress();
    });
    // An org-owned profile carries its organization id into the editor.
    expect(routerPush).toHaveBeenCalledWith('/profiles/org-1-profile?org=org-1');

    act(() => {
      (personalRow.props as { onPress: () => void }).onPress();
    });
    // A personal profile keeps no owner context, even from an org list.
    expect(routerPush).toHaveBeenCalledWith('/profiles/personal-1');

    const createButton = findAll(renderer.root, 'IconButton').find(
      button => button.props.accessibilityLabel === 'New profile'
    );
    if (!createButton) {
      throw new Error('header create action was not rendered');
    }
    act(() => {
      (createButton.props as { onPress: () => void }).onPress();
    });
    expect(routerPush).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/profiles/new');

    unmount();
  });

  it('personal context: renders no owner heading', async () => {
    organizationState.organizationId = null;
    listState.personalProfiles = [profile({ id: 'personal-1', name: 'Personal profile' })];

    const { renderer, unmount } = await mount();

    expect(rowTitles(renderer.root)).toEqual(['Personal profile', 'Default profiles']);
    // No owner groups means no owner heading, and the rows repeat no heading
    // above them; only the settings group names itself.
    expect(textChildren(renderer.root)).toEqual(['Repositories']);
    // The loaded list is one flat FlashList: the profile row, the trailing
    // Repositories heading, and the repo-defaults entry.
    const list = findOne(renderer.root, 'FlashList');
    expect((list.props.data as { kind: string }[]).map(item => item.kind)).toEqual([
      'profile',
      'repo-heading',
      'repo-defaults',
    ]);
    expect(findAll(renderer.root, 'ScrollView')).toHaveLength(0);
    // `agentProfiles.list` does not tag owner, so every row is personal.
    expect(findOne(renderer.root, 'ConfigureRow').props.icon).toBe('User');
    expect(listCalls).toEqual([{ organizationId: undefined, options: { enabled: true } }]);

    unmount();
  });

  it('virtualizes a large loaded list while keeping every profile in the flat data', async () => {
    organizationState.organizationId = null;
    listState.personalProfiles = Array.from({ length: 40 }, (_, index) =>
      profile({ id: `personal-${index}`, name: `Personal ${index}` })
    );

    const { renderer, unmount } = await mount();

    const list = findOne(renderer.root, 'FlashList');
    const data = list.props.data as { kind: string }[];
    // 40 profiles + Repositories heading + repo-defaults entry.
    expect(data).toHaveLength(42);
    expect(data.filter(item => item.kind === 'profile')).toHaveLength(40);
    // The list renders only the visible window, not one row per profile.
    expect(findAll(renderer.root, 'ConfigureRow')).toHaveLength(8);
    expect(findAll(renderer.root, 'ScrollView')).toHaveLength(0);

    unmount();
  });

  it('keeps list items and callbacks stable across unrelated re-renders and updates on data change', async () => {
    organizationState.organizationId = null;
    listState.personalProfiles = [
      profile({ id: 'personal-1', name: 'Personal profile', varCount: 2 }),
    ];

    const { renderer, queryClient, unmount } = await mount();
    const first = findOne(renderer.root, 'FlashList');
    const firstData = first.props.data;
    const firstRenderItem = first.props.renderItem;
    const firstKeyExtractor = first.props.keyExtractor;
    const firstGetItemType = first.props.getItemType;

    // An unrelated refresh-state update re-renders the screen but not the list
    // model: the item array and FlashList callbacks keep their identities.
    listState.isRefetching = true;
    act(() => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(ProfilesListScreen, { stack: 'profileTab' })
        )
      );
    });
    const second = findOne(renderer.root, 'FlashList');
    expect(second.props.data).toBe(firstData);
    expect(second.props.renderItem).toBe(firstRenderItem);
    expect(second.props.keyExtractor).toBe(firstKeyExtractor);
    expect(second.props.getItemType).toBe(firstGetItemType);

    // A default change is a real dependency change: the items are rebuilt with
    // the updated default flag.
    listState.personalProfiles = [
      profile({ id: 'personal-1', name: 'Personal profile', varCount: 2, isDefault: true }),
    ];
    act(() => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(ProfilesListScreen, { stack: 'profileTab' })
        )
      );
    });
    const third = findOne(renderer.root, 'FlashList');
    expect(third.props.data).not.toBe(firstData);
    const defaultItem = (third.props.data as { kind: string; isDefault?: boolean }[]).find(
      item => item.kind === 'profile'
    );
    expect(defaultItem?.isDefault).toBe(true);

    unmount();
  });

  it('offline refetch failure keeps the cached rows and names connectivity', async () => {
    listState.personalProfiles = [profile({ id: 'personal-1', name: 'Personal profile' })];
    listState.isError = true;
    connectivityState.value = 'offline';

    const { renderer, unmount } = await mount();

    expect(findOne(renderer.root, 'QueryError').props.variant).toBe('offline');
    // The cached rows stay usable under the banner.
    expect(rowTitles(renderer.root)).toEqual(['Personal profile', 'Default profiles']);

    unmount();
  });

  it('error without cached rows renders no rows, and connectivity unknown keeps server variant', async () => {
    listState.isError = true;
    connectivityState.value = 'unknown';

    const { renderer, unmount } = await mount();

    expect(findOne(renderer.root, 'QueryError').props.variant).toBe('server');
    expect(findAll(renderer.root, 'ConfigureRow')).toHaveLength(0);

    unmount();
  });

  it('opens the profile it is mounted in the root stack for, not the Profile tab one', async () => {
    listState.personalProfiles = [profile({ id: 'personal-1', name: 'Personal profile' })];

    const { renderer, unmount } = await mount('app');

    const row = findAll(renderer.root, 'ConfigureRow').find(
      candidate => candidate.props.title === 'Personal profile'
    );
    if (!row) {
      throw new Error('profile row missing');
    }
    act(() => {
      (row.props as { onPress: () => void }).onPress();
    });
    expect(routerPush).toHaveBeenCalledWith('/app-stack/profiles/personal-1');

    unmount();
  });
});
