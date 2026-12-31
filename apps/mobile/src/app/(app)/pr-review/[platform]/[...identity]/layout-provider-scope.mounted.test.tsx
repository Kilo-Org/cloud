/* eslint-disable max-lines -- the layout scope and overview identity share the provider route harness. */
import {
  QueryClient,
  QueryClientProvider,
  type QueryKey,
  QueryObserver,
} from '@tanstack/react-query';
import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';
import { getRouteRecoveryScope } from '@/lib/navigation/route-recovery-scope';
import { type ProviderPrScope, ProviderPrScopeProvider } from '@/lib/pr-review/provider-pr-ref';
import ProviderPrReviewLayout from './_layout';
import ProviderPrReviewIndexRoute from './index';

type RouteParams = Record<string, unknown>;

// The route params expo-router hands this layout: local params carry only the
// layout's own path segments, while the GitLab `?instance=` query param arrives
// through the global params. A layout that reads the query from its local
// params silently drops the pasted self-managed host.
const route = vi.hoisted((): { local: RouteParams; query: RouteParams } => ({
  local: { platform: 'gitlab', identity: ['group', 'repo', '3'] },
  query: { instance: 'https://gitlab.example.com' },
}));
const captured = vi.hoisted((): { scope: ProviderPrScope | null } => ({ scope: null }));
const overview = vi.hoisted(
  (): { props: { owner: string; repo: string; number: number } | null } => ({ props: null })
);

const appState = vi.hoisted(() => {
  const listeners = new Set<(state: string) => void>();
  return {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    },
    emit: (state: string) => {
      for (const listener of listeners) {
        listener(state);
      }
    },
    clear: () => {
      listeners.clear();
    },
  };
});
const navigation = vi.hoisted(() => ({
  isFocused: () => true,
  getParent: () => undefined,
}));

vi.mock('expo-router', () => ({
  Redirect: 'Redirect',
  Stack: Object.assign(
    ({ children }: { children?: React.ReactNode }) => React.createElement('Stack', null, children),
    { Screen: 'StackScreen' }
  ),
  useLocalSearchParams: () => route.local,
  useGlobalSearchParams: () => route.query,
  useNavigation: () => navigation,
  useFocusEffect: () => undefined,
}));
vi.mock('@/components/app-screen-layout', () => ({
  appScreenLayout: ({ children }: { children: React.ReactNode }) =>
    React.createElement('ScreenLayout', null, children),
}));
vi.mock('@/components/invalid-route-state', () => ({ InvalidRouteState: 'InvalidRouteState' }));
vi.mock('@/components/pr-review/pr-review-screen', () => ({
  PrReviewScreen: (props: { owner: string; repo: string; number: number }) => {
    overview.props = props;
    return null;
  },
}));
vi.mock('@/components/pr-review/pr-review-connect-gate', async () => {
  // A mock factory is hoisted above the static imports, so the module under
  // test is loaded here instead of at module scope.
  const providerRef = await import('@/lib/pr-review/provider-pr-ref');
  return {
    // Renders under the layout's scope provider, so this is the scope the gate
    // itself reads.
    PrReviewConnectGate: ({ children }: { children: React.ReactNode }) => {
      captured.scope = providerRef.useProviderPrScopeOrNull();
      return React.createElement('ConnectGate', null, children);
    },
  };
});
vi.mock('@/components/use-feedback-prompt', () => ({
  FeedbackPromptProvider: ({ children }: { children: React.ReactNode }) =>
    React.createElement('FeedbackPromptProvider', null, children),
}));
vi.mock('@/lib/form-sheet', () => ({
  useFormSheetScreenOptions: () => ({ sheetAllowedDetents: [0.5, 0.94] }),
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'user-1' }),
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: 'org-1' }),
}));
vi.mock('@/lib/pr-review/pending-review-provider', () => ({
  providerPendingReviewDraftKey: () => 'owner/repo#3',
  PendingReviewProvider: ({ children }: { children: React.ReactNode }) =>
    React.createElement('PendingReviewProvider', null, children),
}));
vi.mock('react-native', () => ({
  AppState: { addEventListener: appState.addEventListener },
  Platform: { OS: 'android' },
  View: 'View',
}));

function render(queryClient = new QueryClient()): TestRenderer.ReactTestRenderer {
  const rendered: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
  act(() => {
    rendered.current = TestRenderer.create(
      <QueryClientProvider client={queryClient}>
        <ProviderPrReviewLayout />
      </QueryClientProvider>
    );
  });
  if (!rendered.current) {
    throw new Error('layout did not render');
  }
  return rendered.current;
}

function mount(): ProviderPrScope {
  render();
  const scope = captured.scope;
  if (!scope) {
    throw new Error('layout did not publish a scope');
  }
  return scope;
}

/** The detents the layout registers for one sheet route. */
function detentsOf(renderer: TestRenderer.ReactTestRenderer, name: string): unknown {
  const options: unknown = renderer.root.findByProps({ name }).props.options;
  return options && typeof options === 'object' && 'sheetAllowedDetents' in options
    ? options.sheetAllowedDetents
    : undefined;
}

beforeEach(() => {
  route.local = { platform: 'gitlab', identity: ['group', 'repo', '3'] };
  route.query = { instance: 'https://gitlab.example.com' };
  appState.clear();
  captured.scope = null;
  overview.props = null;
});

describe('provider PR-review layout scope', () => {
  it('publishes the pasted self-managed host from the route query', () => {
    const scope = mount();
    expect(scope.ref.platform).toBe('gitlab');
    expect(scope.ref).toMatchObject({ projectPath: 'group/repo', mrIid: 3 });
    expect(scope.ref.platform === 'gitlab' && scope.ref.instanceHint).toBe(
      'https://gitlab.example.com'
    );
  });

  it('drops a query value that is not an http(s) URL', () => {
    route.query = { instance: 'gitlab.example.com' };
    const scope = mount();
    expect(scope.ref.platform === 'gitlab' && scope.ref.instanceHint).toBeUndefined();
  });
});

describe('provider PR-review overview identity', () => {
  it('renders the overview identity from the published scope rather than local route params', () => {
    route.local = {
      platform: 'gitlab',
      identity: ['spoofed', 'project', '99'],
      instance: 'https://wrong.example.com',
    };
    const scope: ProviderPrScope = {
      ref: {
        platform: 'gitlab',
        projectPath: 'group/sub/repo',
        mrIid: 12,
        instanceHint: 'https://gitlab.example.com',
      },
      organizationId: 'org-1',
    };
    act(() => {
      TestRenderer.create(
        <ProviderPrScopeProvider value={scope}>
          <ProviderPrReviewIndexRoute />
        </ProviderPrScopeProvider>
      );
    });
    expect(overview.props).toEqual({ owner: 'group/sub', repo: 'repo', number: 12 });
  });

  it('renders InvalidRouteState when the provider overview has no scope', () => {
    const rendered: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
    act(() => {
      rendered.current = TestRenderer.create(<ProviderPrReviewIndexRoute />);
    });
    expect(rendered.current?.root.findAllByType('InvalidRouteState')).toHaveLength(1);
  });
});

describe('provider PR-review sheet detents', () => {
  it('registers only the full detent for the merge sheet on Android', () => {
    // Android lays the sheet out at its largest detent, so a half position
    // would leave the Merge button below the visible edge, out of reach.
    const renderer = render();
    expect(detentsOf(renderer, 'merge')).toEqual([0.94]);
    expect(detentsOf(renderer, 'review-submit')).toEqual([0.5, 0.94]);
  });
});

describe('provider PR-review foreground refresh', () => {
  it('refreshes single-page reads on foreground without invalidating retained diff pages and context', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const procedures = {
      getPullRequest: 'query',
      listChecks: 'query',
      getMergeState: 'query',
      listFiles: 'infinite',
      listDiscussions: 'infinite',
      getFileLines: 'query',
      listInbox: 'infinite',
    } as const;
    const queryKeys: Record<keyof typeof procedures, QueryKey> = {
      getPullRequest: [
        ['providerReview', 'getPullRequest'],
        {
          input: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 3 },
          type: 'query',
        },
      ],
      listChecks: [
        ['providerReview', 'listChecks'],
        {
          input: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 3 },
          type: 'query',
        },
      ],
      getMergeState: [
        ['providerReview', 'getMergeState'],
        {
          input: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 3 },
          type: 'query',
        },
      ],
      listFiles: [
        ['providerReview', 'listFiles'],
        {
          input: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 3 },
          type: 'infinite',
        },
      ],
      listDiscussions: [
        ['providerReview', 'listDiscussions'],
        {
          input: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 3 },
          type: 'infinite',
        },
      ],
      getFileLines: [
        ['providerReview', 'getFileLines'],
        {
          input: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 3 },
          type: 'query',
        },
      ],
      listInbox: [
        ['providerReview', 'listInbox'],
        {
          input: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 3 },
          type: 'infinite',
        },
      ],
    };
    const fetchers: Record<string, ReturnType<typeof vi.fn>> = {};
    const unsubscribes: (() => void)[] = [];
    for (const [procedure, queryKey] of Object.entries(queryKeys)) {
      const fetcher = vi.fn().mockResolvedValue('fresh');
      fetchers[procedure] = fetcher;
      queryClient.setQueryData(queryKey, 'cached', { updatedAt: Date.now() });
      const observer = new QueryObserver(queryClient, {
        queryKey,
        queryFn: fetcher,
        staleTime: Infinity,
      });
      unsubscribes.push(observer.subscribe(() => undefined));
    }
    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    try {
      renderer = render(queryClient);
      expect(getRouteRecoveryScope(navigation)).toEqual([[['providerReview']]]);
      await act(async () => {
        appState.emit('active');
        await new Promise(resolve => {
          setTimeout(resolve, 0);
        });
      });

      expect(fetchers.getPullRequest).toHaveBeenCalledTimes(1);
      expect(fetchers.listChecks).toHaveBeenCalledTimes(1);
      expect(fetchers.getMergeState).toHaveBeenCalledTimes(1);

      for (const procedure of [
        'listFiles',
        'listDiscussions',
        'getFileLines',
        'listInbox',
      ] as const) {
        expect(fetchers[procedure]).not.toHaveBeenCalled();
        expect(queryClient.getQueryState(queryKeys[procedure])?.isInvalidated).not.toBe(true);
        expect(queryClient.getQueryState(queryKeys[procedure])?.data).toBe('cached');
      }
    } finally {
      act(() => {
        renderer?.unmount();
      });
      for (const unsubscribe of unsubscribes) {
        unsubscribe();
      }
      queryClient.clear();
    }
  });
});
