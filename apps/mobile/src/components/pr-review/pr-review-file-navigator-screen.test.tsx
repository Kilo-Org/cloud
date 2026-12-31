import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ProviderPrRefModule from '@/lib/pr-review/provider-pr-ref';
import { type ProviderPrRef } from '@/lib/pr-review/provider-pr-ref';

import { PrReviewFileNavigatorScreen } from './pr-review-file-navigator-screen';

const queryState = vi.hoisted(() => ({
  data: null as { headSha: string; counts: { changedFiles: number } } | null,
  isLoading: false,
  isError: false,
  isFetching: false,
  error: null as unknown,
  refetch: vi.fn(),
}));

const routeState = vi.hoisted((): { segments: string[]; params: Record<string, unknown> } => ({
  segments: [],
  params: {},
}));

const lastQueryOptions = vi.hoisted(() => ({
  current: null as { enabled?: boolean } | null,
}));

const scopeState: { ref: ProviderPrRef; isReady: boolean } = vi.hoisted(() => ({
  ref: { platform: 'gitlab', projectPath: 'group/sub/repo', mrIid: 12 },
  isReady: true,
}));

const providerScopeState = vi.hoisted(() => ({
  current: null as { ref: ProviderPrRef; organizationId: string | null } | null,
}));

vi.mock('react-native', () => ({ View: 'View', ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: { enabled?: boolean }) => {
    lastQueryOptions.current = options;
    return queryState;
  },
}));
vi.mock('expo-router', () => ({
  useLocalSearchParams: () => routeState.params,
  useSegments: () => routeState.segments,
  useRouter: () => ({ back: vi.fn() }),
}));
vi.mock('@/lib/trpc', () => ({ useTRPC: () => ({}) }));
vi.mock('@/lib/pr-review/provider-pr-queries', () => ({
  buildPrOverviewQueryOptions: () => ({}),
  useProviderPrQueries: () => ({ ...scopeState, overviewOptions: () => ({}) }),
}));
vi.mock('@/lib/pr-review/provider-pr-ref', async importOriginal => {
  const actual = await importOriginal<typeof ProviderPrRefModule>();
  return { ...actual, useProviderPrScopeOrNull: () => providerScopeState.current };
});
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#888' }),
}));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
// The screen renders the UI spinner while loading; the real one reaches the
// motion policy (expo-battery), which stays unmocked in this pure harness.
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/pr-review/pr-review-reconnect-notice', () => ({
  PrReviewReconnectNotice: 'PrReviewReconnectNotice',
}));
vi.mock('@/components/pr-review/pr-review-unavailable-actions', () => ({
  PrReviewUnavailableActions: 'PrReviewUnavailableActions',
}));
vi.mock('@/components/pr-review/diff/pr-diff-file-navigator', () => ({
  PrDiffFileNavigator: 'PrDiffFileNavigator',
}));

function mountScreen(): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(PrReviewFileNavigatorScreen));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function find(renderer: TestRenderer.ReactTestRenderer, type: string) {
  return renderer.root.find(node => String(node.type) === type);
}

function trpcError(code: string): unknown {
  return Object.assign(new Error(code), { data: { code }, shape: { data: { code } } });
}

describe('PrReviewFileNavigatorScreen states', () => {
  beforeEach(() => {
    queryState.data = null;
    queryState.isLoading = false;
    queryState.isError = false;
    queryState.isFetching = false;
    queryState.error = null;
    queryState.refetch.mockClear();
    scopeState.ref = { platform: 'gitlab', projectPath: 'group/sub/repo', mrIid: 12 };
    scopeState.isReady = true;
    providerScopeState.current = null;
    lastQueryOptions.current = null;
    routeState.segments = ['(app)', 'pr-review', '[platform]', '[...identity]', 'file-navigator'];
    routeState.params = { platform: 'gitlab', identity: ['group', 'sub', 'repo', '12'] };
  });

  it('titles the sheet with the provider ref, not a GitHub triple', () => {
    expect(find(mountScreen(), 'ScreenHeader').props.eyebrow).toBe('group/sub/repo!12');
  });

  it.each([
    {
      segments: ['(app)', 'pr-review', '[owner]', '[repo]', '[number]', 'file-navigator'],
      params: { owner: 'octocat', repo: 'hello', number: '12abc' },
    },
    {
      segments: ['(app)', 'pr-review', '[platform]', '[...identity]', 'file-navigator'],
      params: { platform: 'gitlab', identity: ['group', 'repo', '12abc'] },
    },
  ])('keeps the overview query disabled for a malformed route segment', ({ segments, params }) => {
    routeState.segments = segments;
    routeState.params = params;
    mountScreen();
    expect(lastQueryOptions.current?.enabled).toBe(false);
  });

  it('shows one loading indicator while the first load is in flight', () => {
    queryState.isLoading = true;
    const renderer = mountScreen();
    expect(renderer.root.findAll(node => String(node.type) === 'ActivityIndicator')).toHaveLength(
      1
    );
    expect(renderer.root.findAll(node => String(node.type) === 'QueryError')).toHaveLength(0);
  });

  it('hands the navigator the resolved provider identity on the happy path', () => {
    queryState.data = { headSha: 'abc123', counts: { changedFiles: 4 } };
    const navigator = find(mountScreen(), 'PrDiffFileNavigator');
    expect(navigator.props).toMatchObject({
      owner: 'group/sub',
      repo: 'repo',
      number: 12,
      headSha: 'abc123',
      changedFiles: 4,
    });
  });

  it('offers a retry only for a transient failure', () => {
    queryState.isError = true;
    queryState.error = trpcError('INTERNAL_SERVER_ERROR');
    const error = find(mountScreen(), 'QueryError');
    expect(error.props.variant).toBe('server');
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(queryState.refetch).toHaveBeenCalled();
  });

  it('names the connection when the navigator read never reached the server', () => {
    queryState.isError = true;
    // A code-less, envelope-less rejection: a failed fetch with no network.
    queryState.error = new Error('Network request failed');
    const error = find(mountScreen(), 'QueryError');
    expect(error.props.variant).toBe('offline');
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(queryState.refetch).toHaveBeenCalled();
  });

  it.each([
    ['FORBIDDEN', 'permission'],
    ['NOT_FOUND', 'not-found'],
  ])('renders %s as a terminal state with no retry', (code, variant) => {
    queryState.isError = true;
    queryState.error = trpcError(code);
    const error = find(mountScreen(), 'QueryError');
    expect(error.props.variant).toBe(variant);
    expect(error.props.onRetry).toBeUndefined();
  });

  it('points a broken connection at the reconnect notice instead of a retry', () => {
    queryState.isError = true;
    queryState.error = trpcError('PRECONDITION_FAILED');
    const renderer = mountScreen();
    expect(find(renderer, 'PrReviewReconnectNotice')).toBeDefined();
    expect(renderer.root.findAll(node => String(node.type) === 'QueryError')).toHaveLength(0);
  });

  it('keeps a GitHub not-found terminal with no action', () => {
    queryState.isError = true;
    queryState.error = trpcError('NOT_FOUND');
    const renderer = mountScreen();
    const error = find(renderer, 'QueryError');
    expect(error.props.variant).toBe('not-found');
    expect(error.props.action).toBeUndefined();
  });

  it('offers provider recovery actions for a non-GitHub not-found', () => {
    providerScopeState.current = {
      ref: { platform: 'gitlab', projectPath: 'group/sub/repo', mrIid: 12 },
      organizationId: null,
    };
    queryState.isError = true;
    queryState.error = trpcError('NOT_FOUND');
    queryState.isFetching = true;
    const renderer = mountScreen();
    const error = find(renderer, 'QueryError');
    expect(error.props.variant).toBe('not-found');
    const action = error.props.action as {
      type: unknown;
      props: { onRetry: unknown; isRetrying: unknown };
    };
    expect(String(action.type)).toBe('PrReviewUnavailableActions');
    expect(action.props.isRetrying).toBe(true);
    expect(action.props.onRetry).toEqual(expect.any(Function));
  });
});
