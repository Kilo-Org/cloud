/* eslint-disable max-lines -- one mounted suite covers the route states, add/remove behavior and read-only editor */

import { type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { ReviewerRouteParamsProvider } from '@/lib/hooks/use-reviewer-route-params';
import { act } from '@/test/renderer';
import {
  renderWithProviders,
  type RenderWithProvidersResult,
  waitFor,
} from '@/test/render-with-providers';

import GuidelineSourcesRoute from './guideline-sources';

type ShellConfig = {
  reviewGuidelineSourceRepositories?: string[];
};

type ReviewerPermissionState = { status: 'loading' } | { status: 'ready'; canEdit: boolean };

const state = vi.hoisted(() => {
  const permission: ReviewerPermissionState = { status: 'ready', canEdit: true };
  return {
    config: null as ShellConfig | null,
    isError: false,
    isFetching: false,
    fetchStatus: 'idle' as 'idle' | 'fetching' | 'paused',
    refetch: vi.fn(),
    cache: null as ShellConfig | null,
    mutate: vi.fn(),
    inputClearCalls: 0,
    permission,
  };
});

vi.mock('expo-router', () => ({
  useLocalSearchParams: () => ({}),
}));
vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
}));
vi.mock('@/components/invalid-route-state', () => ({ InvalidRouteState: 'InvalidRouteState' }));
vi.mock('@/components/code-reviewer/reviewer-header', () => ({ ReviewerHeader: 'ReviewerHeader' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/form-field-label', () => ({ FormFieldLabel: 'FormFieldLabel' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/icons', () => ({ FolderGit2: 'FolderGit2', X: 'X' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#000000' }),
}));
vi.mock('@/lib/a11y/tap-target', () => ({
  COMPACT_CONTROL_BOX_CLASS: 'h-[32px] w-[32px] items-center justify-center',
  COMPACT_CONTROL_HIT_SLOP_DP: 8,
  TOUCH_TARGET_CLASS: 'min-h-[44px]',
}));

vi.mock('@/components/ui/row-frame', async () => {
  const { createElement: h } = await import('react');
  return {
    RowFrame: (props: { title?: string; trailing?: { node?: ReactNode } }) =>
      h('RowFrame', { title: props.title }, props.trailing?.node ?? null),
  };
});

vi.mock('@/components/ui/input', async () => {
  const { createElement: h, forwardRef, useImperativeHandle } = await import('react');
  return {
    Input: forwardRef<{ clear: () => void }, Record<string, unknown>>(
      function InputStub(props, ref) {
        useImperativeHandle(
          ref,
          () => ({
            clear: () => {
              state.inputClearCalls += 1;
            },
          }),
          []
        );
        return h('Input', props);
      }
    ),
  };
});

vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: (props: { children?: ReactNode }) => props.children ?? null,
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => 'online',
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  useReviewConfig: () => ({
    data: state.config,
    isError: state.isError,
    isFetching: state.isFetching,
    fetchStatus: state.fetchStatus,
    refetch: state.refetch,
  }),
  useReviewConfigCacheReader: () => () => state.cache,
  useSaveReviewConfig: () => ({ mutate: state.mutate }),
  useReviewerPermission: () => state.permission,
}));

type Mounted = RenderWithProvidersResult;

type RouteParams =
  | { kind: 'personal'; platform: 'github' | 'gitlab' }
  | { kind: 'org'; organizationId: string; platform: 'github' | 'gitlab' | 'bitbucket' };

const DEFAULT_ROUTE_PARAMS: RouteParams = { kind: 'personal', platform: 'github' };

function mount(params: RouteParams = DEFAULT_ROUTE_PARAMS): Promise<Mounted> {
  return renderWithProviders(
    <ReviewerRouteParamsProvider params={params}>
      <GuidelineSourcesRoute />
    </ReviewerRouteParamsProvider>
  );
}

function nodes(renderer: Mounted['renderer'], type: string) {
  return renderer.root.findAll(node => String(node.type) === type);
}

function input(renderer: Mounted['renderer']) {
  const found = nodes(renderer, 'Input')[0];
  if (!found) {
    throw new Error('Input not rendered');
  }
  return found;
}

function addButton(renderer: Mounted['renderer']) {
  const found = nodes(renderer, 'Button')[0];
  if (!found) {
    throw new Error('Add button not rendered');
  }
  return found;
}

function statusMessage(renderer: Mounted['renderer']) {
  return nodes(renderer, 'AccessibleStatus')[0]?.props.message ?? null;
}

function removeControl(renderer: Mounted['renderer'], repository: string) {
  const found = nodes(renderer, 'Pressable').find(
    node =>
      node.props.accessibilityLabel ===
      i18n.t('codeReviewer.guidelineSources.remove', { repository })
  );
  if (!found) {
    throw new Error(`remove control for ${repository} not rendered`);
  }
  return found;
}

beforeEach(() => {
  state.config = null;
  state.isError = false;
  state.isFetching = false;
  state.fetchStatus = 'idle';
  state.refetch = vi.fn();
  state.cache = null;
  state.mutate = vi.fn();
  state.inputClearCalls = 0;
  state.permission = { status: 'ready', canEdit: true };
});

describe('GuidelineSourcesRoute config states', () => {
  it('rejects non-GitHub platforms with the invalid route state', async () => {
    const gitlab = await mount({ kind: 'personal', platform: 'gitlab' });
    expect(nodes(gitlab.renderer, 'InvalidRouteState')).toHaveLength(1);
    expect(nodes(gitlab.renderer, 'Input')).toHaveLength(0);
    gitlab.unmount();

    const bitbucket = await mount({
      kind: 'org',
      organizationId: '00000000-0000-4000-8000-000000000001',
      platform: 'bitbucket',
    });
    expect(nodes(bitbucket.renderer, 'InvalidRouteState')).toHaveLength(1);
    expect(nodes(bitbucket.renderer, 'Input')).toHaveLength(0);
    bitbucket.unmount();
  });

  it('paints the layout-matching skeleton while the config read is in flight', async () => {
    state.fetchStatus = 'fetching';
    const { renderer, unmount } = await mount();

    await waitFor(() => nodes(renderer, 'Skeleton').length > 0);
    expect(nodes(renderer, 'Input')).toHaveLength(0);
    expect(nodes(renderer, 'EmptyState')).toHaveLength(0);
    unmount();
  });

  it('shows the retryable error and retries the read', async () => {
    state.isError = true;
    const { renderer, unmount } = await mount();

    const error = nodes(renderer, 'QueryError')[0];
    expect(error?.props.variant).toBe('server');
    act(() => {
      (error?.props.onRetry as (() => void) | undefined)?.();
    });
    expect(state.refetch).toHaveBeenCalledTimes(1);
    expect(nodes(renderer, 'Input')).toHaveLength(0);
    unmount();
  });

  it('shows the empty state without a repetitive description when no sources are allowed', async () => {
    state.config = { reviewGuidelineSourceRepositories: [] };
    const { renderer, unmount } = await mount();

    const empty = nodes(renderer, 'EmptyState')[0];
    expect(empty?.props.title).toBe(i18n.t('codeReviewer.guidelineSources.emptyTitle'));
    expect(empty?.props.description).toBeUndefined();
    expect(nodes(renderer, 'RowFrame')).toHaveLength(0);
    expect(nodes(renderer, 'Input')).toHaveLength(1);
    unmount();
  });

  it('shows the helper copy about imports, same-account ownership, app access and the empty list', async () => {
    state.config = { reviewGuidelineSourceRepositories: [] };
    const { renderer, unmount } = await mount();

    const hint = i18n.t('codeReviewer.guidelineSources.hint');
    expect(nodes(renderer, 'Text').some(node => node.props.children === hint)).toBe(true);
    expect(hint).toContain('REVIEW.md');
    expect(hint).toContain('extends');
    expect(hint).toContain('same GitHub account');
    expect(hint).toContain('GitHub App installation');
    expect(hint).toContain('empty list blocks all imports');
    unmount();
  });

  it('lists allowed repositories in rows with remove controls', async () => {
    state.config = { reviewGuidelineSourceRepositories: ['acme/guidelines', 'acme/policies'] };
    state.cache = { reviewGuidelineSourceRepositories: ['acme/guidelines', 'acme/policies'] };
    const { renderer, unmount } = await mount();

    await waitFor(() => nodes(renderer, 'RowFrame').length === 2);
    expect(nodes(renderer, 'RowFrame').map(row => row.props.title)).toEqual([
      'acme/guidelines',
      'acme/policies',
    ]);
    expect(nodes(renderer, 'EmptyState')).toHaveLength(0);
    unmount();
  });
});

describe('GuidelineSourcesRoute add and remove', () => {
  it('adds the trimmed repository through the config patch and clears the field', async () => {
    state.config = { reviewGuidelineSourceRepositories: ['acme/guidelines'] };
    state.cache = { reviewGuidelineSourceRepositories: ['acme/guidelines'] };
    const { renderer, unmount } = await mount();

    act(() => {
      (input(renderer).props.onChangeText as (value: string) => void)('  acme/policies  ');
    });
    expect(addButton(renderer).props.disabled).toBe(false);
    act(() => {
      (addButton(renderer).props.onPress as () => void)();
    });

    expect(state.mutate).toHaveBeenCalledWith({
      reviewGuidelineSourceRepositories: ['acme/guidelines', 'acme/policies'],
    });
    expect(state.inputClearCalls).toBe(1);
    expect(addButton(renderer).props.disabled).toBe(true);
    expect(statusMessage(renderer)).toBeNull();
    unmount();
  });

  it('builds consecutive adds from the latest cached list', async () => {
    state.config = { reviewGuidelineSourceRepositories: ['acme/guidelines'] };
    state.cache = { reviewGuidelineSourceRepositories: ['acme/guidelines'] };
    const { renderer, unmount } = await mount();

    act(() => {
      (input(renderer).props.onChangeText as (value: string) => void)('acme/policies');
    });
    act(() => {
      (addButton(renderer).props.onPress as () => void)();
    });
    expect(state.mutate).toHaveBeenLastCalledWith({
      reviewGuidelineSourceRepositories: ['acme/guidelines', 'acme/policies'],
    });

    state.cache = {
      reviewGuidelineSourceRepositories: ['acme/guidelines', 'acme/policies'],
    };
    act(() => {
      (input(renderer).props.onChangeText as (value: string) => void)('acme/security');
    });
    act(() => {
      (addButton(renderer).props.onPress as () => void)();
    });
    expect(state.mutate).toHaveBeenLastCalledWith({
      reviewGuidelineSourceRepositories: ['acme/guidelines', 'acme/policies', 'acme/security'],
    });
    unmount();
  });

  it('removes a repository through the config patch from the latest cached list', async () => {
    state.config = { reviewGuidelineSourceRepositories: ['acme/guidelines', 'acme/policies'] };
    state.cache = { reviewGuidelineSourceRepositories: ['acme/guidelines', 'acme/policies'] };
    const { renderer, unmount } = await mount();

    await waitFor(() => nodes(renderer, 'RowFrame').length === 2);
    act(() => {
      (removeControl(renderer, 'acme/guidelines').props.onPress as () => void)();
    });

    expect(state.mutate).toHaveBeenCalledWith({
      reviewGuidelineSourceRepositories: ['acme/policies'],
    });
    unmount();
  });

  it('rejects a URL instead of an owner/repo name, keeps the text and shows the inline error', async () => {
    state.config = { reviewGuidelineSourceRepositories: [] };
    state.cache = { reviewGuidelineSourceRepositories: [] };
    const { renderer, unmount } = await mount();

    act(() => {
      (input(renderer).props.onChangeText as (value: string) => void)(
        'https://github.com/acme/guidelines'
      );
    });
    act(() => {
      (addButton(renderer).props.onPress as () => void)();
    });

    expect(state.mutate).not.toHaveBeenCalled();
    expect(state.inputClearCalls).toBe(0);
    expect(statusMessage(renderer)).toBe(i18n.t('codeReviewer.guidelineSources.invalid'));
    unmount();
  });

  it('rejects an owner/repo entry longer than 140 characters', async () => {
    state.config = { reviewGuidelineSourceRepositories: [] };
    state.cache = { reviewGuidelineSourceRepositories: [] };
    const { renderer, unmount } = await mount();

    act(() => {
      (input(renderer).props.onChangeText as (value: string) => void)(
        `${'a'.repeat(78)}/${'b'.repeat(62)}`
      );
    });
    act(() => {
      (addButton(renderer).props.onPress as () => void)();
    });

    expect(state.mutate).not.toHaveBeenCalled();
    expect(state.inputClearCalls).toBe(0);
    expect(statusMessage(renderer)).toBe(i18n.t('codeReviewer.guidelineSources.invalid'));
    unmount();
  });

  it('treats a duplicate as a silent clear without saving', async () => {
    state.config = { reviewGuidelineSourceRepositories: ['acme/guidelines'] };
    state.cache = { reviewGuidelineSourceRepositories: ['acme/guidelines'] };
    const { renderer, unmount } = await mount();

    act(() => {
      (input(renderer).props.onChangeText as (value: string) => void)(' acme/guidelines ');
    });
    act(() => {
      (addButton(renderer).props.onPress as () => void)();
    });

    expect(state.mutate).not.toHaveBeenCalled();
    expect(state.inputClearCalls).toBe(1);
    expect(statusMessage(renderer)).toBeNull();
    unmount();
  });

  it('shows the limit error without saving once 100 repositories are allowed', async () => {
    const atCap = Array.from({ length: 100 }, (_, index) => `acme/repo${index}`);
    state.config = { reviewGuidelineSourceRepositories: atCap };
    state.cache = { reviewGuidelineSourceRepositories: atCap };
    const { renderer, unmount } = await mount();

    act(() => {
      (input(renderer).props.onChangeText as (value: string) => void)('acme/another');
    });
    act(() => {
      (addButton(renderer).props.onPress as () => void)();
    });

    expect(state.mutate).not.toHaveBeenCalled();
    expect(state.inputClearCalls).toBe(0);
    expect(statusMessage(renderer)).toBe(
      i18n.t('codeReviewer.guidelineSources.limit', { max: 100 })
    );
    unmount();
  });

  it('hides editing controls and shows the permission note in a read-only scope', async () => {
    state.permission = { status: 'ready', canEdit: false };
    state.config = { reviewGuidelineSourceRepositories: ['acme/guidelines'] };
    state.cache = { reviewGuidelineSourceRepositories: ['acme/guidelines'] };
    const { renderer, unmount } = await mount();

    await waitFor(() => nodes(renderer, 'RowFrame').length === 1);
    expect(nodes(renderer, 'Input')).toHaveLength(0);
    expect(nodes(renderer, 'Button')).toHaveLength(0);
    expect(nodes(renderer, 'Pressable')).toHaveLength(0);
    expect(
      nodes(renderer, 'Text').some(
        node => node.props.children === i18n.t('securityAgent.sla.permissionNote')
      )
    ).toBe(true);
    unmount();
  });
});
