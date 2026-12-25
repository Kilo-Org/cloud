/* eslint-disable max-lines -- one mounted suite pins loading, both error classifications, the add pickers, unbind and search */
import { createElement, Fragment, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import {
  changeSearch,
  findAll,
  findButton,
  findOne,
  mountScreen,
  pressButton,
  pressPressable,
  rerenderScreen,
  testBinding,
  type TestBinding,
} from '@/components/profiles/repo-bindings-screen.test-helpers';
import { act } from '@/test/renderer';
import { waitFor } from '@/test/render-with-providers';

type TestRepoOption = { platform: 'github' | 'gitlab'; fullName: string; private: boolean };
type TestProfile = { id: string; name: string; isDefault: boolean };

/** The props the mocked `QueryError` host element carries; the renderer keeps them untyped. */
type RenderedQueryError = {
  variant?: string;
  title?: string;
  message?: string;
  placement?: string;
  onRetry?: () => void;
};

// The picker row for a private repository carries its privacy in the
// accessible name, so it is matched by that name, never the bare full name.
const PRIVATE_REPO_LABEL = 'acme/api, private repository';

const h = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  connectivity: 'online' as string,
  permission: 'allowed' as 'resolving' | 'allowed' | 'read-only',
  bindingsQuery: {
    bindings: [] as TestBinding[],
    error: undefined as unknown,
    isLoading: true,
    isError: false,
    isRefetching: false,
    refetch: vi.fn(),
  },
  mutations: {
    bind: { mutateAsync: vi.fn(), isPending: false },
    unbind: { mutateAsync: vi.fn(), isPending: false },
  },
  repoOptions: {
    repositories: [] as TestRepoOption[],
    isLoading: false,
    isError: false,
    error: undefined,
    isRefetching: false,
    refetch: vi.fn(),
  },
  profileList: {
    profiles: [] as TestProfile[],
    isLoading: false,
    isError: false,
    error: undefined,
    isRefetching: false,
    refetch: vi.fn(),
  },
  profileListCalls: [] as { organizationId?: string; enabled?: boolean }[],
}));

vi.mock('@shopify/flash-list', () => ({
  FlashList: (props: {
    data?: unknown[];
    keyExtractor?: (item: unknown, index: number) => string;
    renderItem?: (info: { item: unknown; index: number }) => ReactNode;
  }) =>
    createElement(
      'FlashList',
      { ...props, ref: undefined },
      (props.data ?? []).map((item, index) =>
        createElement(
          Fragment,
          { key: props.keyExtractor?.(item, index) ?? index },
          props.renderItem?.({ item, index }) ?? null
        )
      )
    ),
}));
vi.mock('@/lib/hooks/use-repo-bindings', () => ({
  useRepoBindings: () => h.bindingsQuery,
  useRepoBindingMutations: () => h.mutations,
  useRepoOptions: () => h.repoOptions,
}));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn<(href: string) => void>() }) }));
vi.mock('@/lib/hooks/use-can-manage-profiles', () => ({
  useOrganizationProfilePermission: () => h.permission,
}));
vi.mock('@/lib/hooks/use-agent-profiles', () => ({
  useAgentProfileMetadataList: (organizationId?: string, enabled?: boolean) => {
    h.profileListCalls.push({ organizationId, enabled });
    return h.profileList;
  },
}));
vi.mock('sonner-native', () => ({ toast: { success: h.success, error: h.error } }));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => h.connectivity,
}));
vi.mock('expo-haptics', () => ({
  selectionAsync: vi.fn(),
  impactAsync: vi.fn(),
  notificationAsync: vi.fn(),
}));
vi.mock('react-native', () => ({
  Keyboard: { dismiss: () => undefined },
  Platform: { OS: 'ios' },
  View: 'View',
  ScrollView: 'ScrollView',
  Pressable: 'Pressable',
  TextInput: 'TextInput',
  I18nManager: { isRTL: false },
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    mutedForeground: '#000000',
    destructive: '#FF0000',
    primary: '#0000FF',
  }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/agents/session-page-sheet', () => ({
  SessionPageSheet: 'SessionPageSheet',
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: ({ headerRight }: { headerRight?: ReactNode }) =>
    createElement('ScreenHeader', null, headerRight),
}));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: { action?: ReactNode }) => createElement('EmptyState', props, props.action),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({
  Plus: 'Plus',
  Check: 'Check',
  ChevronDown: 'ChevronDown',
  GitBranch: 'GitBranch',
  Lock: 'Lock',
  Search: 'Search',
  SearchX: 'SearchX',
  SlidersHorizontal: 'SlidersHorizontal',
  Trash2: 'Trash2',
  Unlock: 'Unlock',
  X: 'X',
}));

const GITHUB_REPO: TestRepoOption = { platform: 'github', fullName: 'acme/api', private: true };
const GITLAB_REPO: TestRepoOption = { platform: 'gitlab', fullName: 'acme/infra', private: false };
const PROFILE: TestProfile = { id: 'profile-1', name: 'Backend debugging', isDefault: false };
/** The role sentence a member reads in the action's place. */
const ROLE_SENTENCE = 'Only organization owners and admins can change organization profiles.';

describe('RepoBindingsScreen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.connectivity = 'online';
    h.permission = 'allowed';
    Object.assign(h.bindingsQuery, {
      bindings: [],
      error: undefined,
      isLoading: true,
      isError: false,
      isRefetching: false,
    });
    Object.assign(h.mutations.bind, { isPending: false });
    Object.assign(h.mutations.unbind, { isPending: false });
    Object.assign(h.repoOptions, {
      repositories: [GITHUB_REPO, GITLAB_REPO],
      isLoading: false,
      isError: false,
      isRefetching: false,
    });
    Object.assign(h.profileList, {
      profiles: [PROFILE],
      isLoading: false,
      isError: false,
      isRefetching: false,
    });
    h.profileListCalls = [];
  });

  it('stays disabled until Add opens, then scopes the profile query to the context', async () => {
    Object.assign(h.bindingsQuery, { isLoading: false });
    const { renderer, unmount } = await mountScreen('org-1');

    expect(h.profileListCalls.length).toBeGreaterThan(0);
    expect(h.profileListCalls.every(call => call.enabled === false)).toBe(true);
    expect(h.profileListCalls.at(-1)).toEqual({ organizationId: 'org-1', enabled: false });

    pressButton(renderer.root, 'Add default');
    expect(h.profileListCalls.at(-1)).toEqual({ organizationId: 'org-1', enabled: true });

    unmount();
  });

  it('loading: renders skeletons and no binding rows', async () => {
    const { renderer, unmount } = await mountScreen();

    expect(findAll(renderer.root, 'Skeleton').length).toBeGreaterThan(0);
    expect(
      findAll(renderer.root, 'Pressable').some(n =>
        String(n.props.accessibilityLabel).startsWith('Unbind ')
      )
    ).toBe(false);

    unmount();
  });

  it('retryable: a bindings query failure shows QueryError and Retry refetches', async () => {
    Object.assign(h.bindingsQuery, {
      isError: true,
      isLoading: false,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
    });

    const { renderer, unmount } = await mountScreen();

    // The renderer keeps host props untyped; the stub's props are the screen's own.
    const queryError = findOne(renderer.root, 'QueryError').props as RenderedQueryError;
    expect(queryError.title).toBe("Couldn't load profiles");
    expect(queryError.variant).toBe('server');
    act(() => {
      queryError.onRetry?.();
    });
    expect(h.bindingsQuery.refetch).toHaveBeenCalledTimes(1);

    unmount();
  });

  it("retryable on a member's read: the error stays a banner above the manage sentence", async () => {
    h.permission = 'read-only';
    Object.assign(h.bindingsQuery, {
      isError: true,
      isLoading: false,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
    });

    const { renderer, unmount } = await mountScreen();

    const queryError = findOne(renderer.root, 'QueryError').props as RenderedQueryError;
    // The manage slot's sentence sits under the error, so the body keeps the
    // error at its top instead of centring it as the whole surface.
    expect(queryError.placement).toBe('top');
    expect(findAll(renderer.root, 'Text').some(node => node.props.children === ROLE_SENTENCE)).toBe(
      true
    );
    expect(findAll(renderer.root, 'ScrollView')).toHaveLength(1);

    unmount();
  });

  it('forbidden: names the permission state and offers no Retry', async () => {
    Object.assign(h.bindingsQuery, {
      isError: true,
      isLoading: false,
      error: { data: { code: 'FORBIDDEN' } },
    });

    const { renderer, unmount } = await mountScreen();

    const queryError = findOne(renderer.root, 'QueryError').props as RenderedQueryError;
    expect(queryError.variant).toBe('permission');
    expect(queryError.title).toBeUndefined();
    // The permission title already says access was denied, so the added line
    // names who can grant it instead of repeating the title.
    expect(queryError.message).toBe('Ask an organization owner or admin to grant you access.');
    expect(queryError.onRetry).toBeUndefined();
    // A terminal read hides the manage slot, so the error owns the surface: it
    // centres and no tab scroller holds it.
    expect(queryError.placement).toBe('center');
    expect(findAll(renderer.root, 'ScrollView')).toHaveLength(0);

    unmount();
  });

  it('forbidden: the header offers no create control on a terminal read failure', async () => {
    Object.assign(h.bindingsQuery, {
      isError: true,
      isLoading: false,
      error: { data: { code: 'FORBIDDEN' } },
    });

    const { renderer, unmount } = await mountScreen();

    // The screen is not showing this profile's bindings at all, so it must not
    // offer to add one from the header.
    expect(
      findAll(renderer.root, 'Pressable').some(n => n.props.accessibilityLabel === 'Add default')
    ).toBe(false);
    expect(findOne(renderer.root, 'ScreenHeader').props.children).toBeUndefined();

    unmount();
  });

  it('happy: the header offers the create control when the read succeeds', async () => {
    Object.assign(h.bindingsQuery, { isLoading: false });

    const { renderer, unmount } = await mountScreen();

    expect(
      findAll(renderer.root, 'Pressable').some(n => n.props.accessibilityLabel === 'Add default')
    ).toBe(true);
    expect(findOne(renderer.root, 'ScreenHeader').props.children).toBeDefined();

    unmount();
  });

  it('offline: keeps the load-failure title and a Retry that refetches', async () => {
    h.connectivity = 'offline';
    Object.assign(h.bindingsQuery, {
      isError: true,
      isLoading: false,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
    });

    const { renderer, unmount } = await mountScreen();

    const queryError = findOne(renderer.root, 'QueryError').props as RenderedQueryError;
    expect(queryError.variant).toBe('offline');
    expect(queryError.title).toBe("Couldn't load profiles");
    expect(typeof queryError.onRetry).toBe('function');
    act(() => {
      queryError.onRetry?.();
    });
    expect(h.bindingsQuery.refetch).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('empty: shows No defaults configured with the explanation', async () => {
    Object.assign(h.bindingsQuery, { isLoading: false });

    const { renderer, unmount } = await mountScreen();

    const empty = findOne(renderer.root, 'EmptyState');
    expect(empty.props.title).toBe('No defaults configured');
    expect(empty.props.description).toContain('automatically apply a profile');

    unmount();
  });

  it('happy: lists a binding with its repo, badge and profile, and unbinds it', async () => {
    Object.assign(h.bindingsQuery, { bindings: [testBinding()], isLoading: false });
    h.mutations.unbind.mutateAsync.mockResolvedValue({ success: true });

    const { renderer, unmount } = await mountScreen();

    const texts = findAll(renderer.root, 'Text').map(node => node.props.children);
    expect(texts).toContain('acme/api');
    expect(texts).toContain('Backend debugging');
    expect(texts).toContain('GH');

    pressPressable(renderer.root, 'Unbind acme/api');
    await waitFor(() => h.mutations.unbind.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.unbind.mutateAsync.mock.calls[0]?.[0]).toEqual({
      repoFullName: 'acme/api',
      platform: 'github',
    });

    unmount();
  });

  it('non-retryable: Add stays disabled until a repo and a profile are chosen', async () => {
    Object.assign(h.bindingsQuery, { isLoading: false });

    const { renderer, unmount } = await mountScreen();
    pressButton(renderer.root, 'Add default');

    expect(findButton(renderer.root, 'Add default').props.disabled).toBe(true);

    pressPressable(renderer.root, 'Select repository…');
    pressPressable(renderer.root, PRIVATE_REPO_LABEL);
    expect(findButton(renderer.root, 'Add default').props.disabled).toBe(true);

    pressPressable(renderer.root, 'Select profile');
    pressPressable(renderer.root, 'Backend debugging');
    expect(findButton(renderer.root, 'Add default').props.disabled).toBe(false);

    unmount();
  });

  it('presents both Add pickers through the sheet surface', async () => {
    Object.assign(h.bindingsQuery, { isLoading: false });

    const { renderer, unmount } = await mountScreen();
    pressButton(renderer.root, 'Add default');
    expect(findAll(renderer.root, 'SessionPageSheet')).toHaveLength(0);

    pressPressable(renderer.root, 'Select repository…');
    expect(findAll(renderer.root, 'SessionPageSheet')).toHaveLength(1);

    pressPressable(renderer.root, PRIVATE_REPO_LABEL);
    expect(findAll(renderer.root, 'SessionPageSheet')).toHaveLength(0);

    pressPressable(renderer.root, 'Select profile');
    expect(findAll(renderer.root, 'SessionPageSheet')).toHaveLength(1);

    unmount();
  });

  it('happy: picking a repo and a profile binds through bindToRepo', async () => {
    Object.assign(h.bindingsQuery, { isLoading: false });
    h.mutations.bind.mutateAsync.mockResolvedValue({ success: true });

    const { renderer, unmount } = await mountScreen();
    pressButton(renderer.root, 'Add default');
    pressPressable(renderer.root, 'Select repository…');
    pressPressable(renderer.root, 'acme/infra');
    pressPressable(renderer.root, 'Select profile');
    pressPressable(renderer.root, 'Backend debugging');
    pressButton(renderer.root, 'Add default');

    await waitFor(() => h.mutations.bind.mutateAsync.mock.calls.length > 0);
    expect(h.mutations.bind.mutateAsync.mock.calls[0]?.[0]).toEqual({
      profileId: 'profile-1',
      repoFullName: 'acme/infra',
      platform: 'gitlab',
    });

    unmount();
  });

  it('retryable: a bind failure with no usable message toasts the fallback', async () => {
    Object.assign(h.bindingsQuery, { isLoading: false });
    const error = new Error('placeholder');
    error.message = '';
    h.mutations.bind.mutateAsync.mockRejectedValue(error);

    const { renderer, unmount } = await mountScreen();
    pressButton(renderer.root, 'Add default');
    pressPressable(renderer.root, 'Select repository…');
    pressPressable(renderer.root, PRIVATE_REPO_LABEL);
    pressPressable(renderer.root, 'Select profile');
    pressPressable(renderer.root, 'Backend debugging');
    pressButton(renderer.root, 'Add default');

    await waitFor(() => h.error.mock.calls.length > 0);
    expect(h.error).toHaveBeenCalledWith("Couldn't set default profile");

    unmount();
  });

  it('filters the repo picker as the search text changes', async () => {
    Object.assign(h.bindingsQuery, { isLoading: false });

    const { renderer, unmount } = await mountScreen();
    pressButton(renderer.root, 'Add default');
    pressPressable(renderer.root, 'Select repository…');

    expect(
      findAll(renderer.root, 'Pressable').some(
        n => n.props.accessibilityLabel === PRIVATE_REPO_LABEL
      )
    ).toBe(true);
    await changeSearch(renderer.root, 'infra');
    await waitFor(
      () =>
        !findAll(renderer.root, 'Pressable').some(
          n => n.props.accessibilityLabel === PRIVATE_REPO_LABEL
        )
    );
    expect(
      findAll(renderer.root, 'Pressable').some(
        n => n.props.accessibilityLabel === PRIVATE_REPO_LABEL
      )
    ).toBe(false);
    expect(
      findAll(renderer.root, 'Pressable').some(n => n.props.accessibilityLabel === 'acme/infra')
    ).toBe(true);

    unmount();
  });

  it('closes the Add flow when the read turns terminal under it', async () => {
    Object.assign(h.bindingsQuery, { isLoading: false });

    const { renderer, queryClient, unmount } = await mountScreen();
    pressButton(renderer.root, 'Add default');
    pressPressable(renderer.root, 'Select repository…');
    expect(findAll(renderer.root, 'SessionPageSheet')).toHaveLength(1);

    // The same read now answers terminally: the screen shows the access state,
    // so the sheet the removed form opened must close with it.
    Object.assign(h.bindingsQuery, { isError: true, error: { data: { code: 'FORBIDDEN' } } });
    await act(async () => {
      rerenderScreen(renderer, queryClient);
      await Promise.resolve();
    });

    expect(findAll(renderer.root, 'SessionPageSheet')).toHaveLength(0);
    expect(findOne(renderer.root, 'QueryError').props.variant).toBe('permission');

    unmount();
  });

  it('keeps the rows while a refetch is in flight', async () => {
    Object.assign(h.bindingsQuery, { bindings: [testBinding()], isLoading: false });

    const { renderer, queryClient, unmount } = await mountScreen();

    h.bindingsQuery.isRefetching = true;
    await act(async () => {
      rerenderScreen(renderer, queryClient);
      await Promise.resolve();
    });
    expect(findAll(renderer.root, 'Text').map(node => node.props.children)).toContain('acme/api');

    unmount();
  });
});
