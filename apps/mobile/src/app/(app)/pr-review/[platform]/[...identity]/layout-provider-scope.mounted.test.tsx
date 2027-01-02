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
const captured = vi.hoisted(
  (): {
    scope: ProviderPrScope | null;
    indexProps: { owner: string; repo: string; number: number } | null;
  } => ({ scope: null, indexProps: null })
);
const providerState = vi.hoisted(() => ({
  organizationId: 'org-1' as string | null,
  userId: 'user-1',
  resolvedInstanceUrl: null as string | null,
  calls: [] as { ref: ProviderPrScope['ref']; options: unknown }[],
  captured: [] as { draftEntityKey?: string; userId?: string; mountId: number }[],
  mountCount: 0,
}));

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
    captured.indexProps = props;
    return React.createElement('PrReviewScreen', props);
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
      const InstanceProvider = providerRef.ResolvedGitLabInstanceProvider;
      return (
        <InstanceProvider value={providerState.resolvedInstanceUrl}>
          {React.createElement('ConnectGate', null, children)}
        </InstanceProvider>
      );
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
  useCurrentUserId: () => ({ userId: providerState.userId }),
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: providerState.organizationId }),
}));
vi.mock('@/lib/pr-review/pending-review-provider', () => ({
  resolveProviderPendingReviewDraftKey: (
    ref: ProviderPrScope['ref'],
    options: {
      organizationId?: string | null;
      resolvedInstanceUrl?: string | null;
    } = {}
  ) => {
    providerState.calls.push({ ref, options });
    const organizationId = options.organizationId ?? null;
    const resolvedInstanceUrl = options.resolvedInstanceUrl ?? null;
    if (ref.platform === 'gitlab' && !ref.instanceHint && !resolvedInstanceUrl) {
      return undefined;
    }
    const hint = ref.platform === 'gitlab' ? (ref.instanceHint ?? '') : '';
    const orgKey = organizationId ?? 'personal';
    const instanceKey = resolvedInstanceUrl ?? 'none';
    return `provider-key:${orgKey}:${instanceKey}:${hint}`;
  },
  PendingReviewProvider: ({
    children,
    draftEntityKey,
    userId,
  }: {
    children: React.ReactNode;
    draftEntityKey?: string;
    userId?: string;
  }) => {
    const mountIdRef = React.useRef<number | null>(null);
    if (mountIdRef.current === null) {
      providerState.mountCount += 1;
      mountIdRef.current = providerState.mountCount;
    }
    providerState.captured.push({ draftEntityKey, userId, mountId: mountIdRef.current });
    return React.createElement('PendingReviewProvider', null, children);
  },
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
  captured.indexProps = null;
  providerState.organizationId = 'org-1';
  providerState.userId = 'user-1';
  providerState.resolvedInstanceUrl = null;
  providerState.calls = [];
  providerState.captured = [];
  providerState.mountCount = 0;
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

describe('provider PR-review pending review boundary', () => {
  it('resolves the draft key with the normalized organization and resolved GitLab instance', () => {
    route.query = {};
    providerState.organizationId = ' org-1 ';
    providerState.resolvedInstanceUrl = 'https://gitlab.example.com';
    render();

    expect(providerState.calls.at(-1)?.options).toEqual({
      organizationId: 'org-1',
      resolvedInstanceUrl: 'https://gitlab.example.com',
    });
    expect(providerState.captured.at(-1)?.draftEntityKey).toBe(
      'provider-key:org-1:https://gitlab.example.com:'
    );
  });

  it('keeps a hintless GitLab route memory-only when no instance is resolved', () => {
    route.query = {};
    providerState.resolvedInstanceUrl = null;
    render();

    expect(providerState.captured.at(-1)?.draftEntityKey).toBeUndefined();
  });

  it('updates identity props in place so status and identity changes preserve the Stack', () => {
    route.query = {};
    providerState.resolvedInstanceUrl = 'https://gitlab.example.com';
    const queryClient = new QueryClient();
    const renderer = render(queryClient);
    const initial = providerState.captured.at(-1);
    expect(initial?.mountId).toBe(1);

    const rerender = () => {
      act(() => {
        renderer.update(
          <QueryClientProvider client={queryClient}>
            <ProviderPrReviewLayout />
          </QueryClientProvider>
        );
      });
      return providerState.captured.at(-1);
    };

    providerState.organizationId = 'org-2';
    const organizationChanged = rerender();
    expect(organizationChanged?.draftEntityKey).not.toBe(initial?.draftEntityKey);
    expect(organizationChanged?.mountId).toBe(initial?.mountId);

    // A connection-status refresh can drop the resolved instance back to
    // unresolved; the provider must stay mounted so an open form sheet keeps
    // its non-persisted state while the queue resets in place.
    providerState.resolvedInstanceUrl = null;
    const instanceCleared = rerender();
    expect(instanceCleared?.draftEntityKey).toBeUndefined();
    expect(instanceCleared?.mountId).toBe(initial?.mountId);

    providerState.resolvedInstanceUrl = 'https://gitlab-other.example.com';
    const instanceChanged = rerender();
    expect(instanceChanged?.mountId).toBe(initial?.mountId);

    providerState.userId = 'user-2';
    const userChanged = rerender();
    expect(userChanged?.userId).toBe('user-2');
    expect(userChanged?.mountId).toBe(initial?.mountId);
  });
});

describe('provider PR-review index identity', () => {
  it('renders the identity from the mounted provider scope over stale local params', () => {
    route.local = { platform: 'bitbucket', identity: ['stale', 'repo', '99'] };
    route.query = {};
    const ref = {
      platform: 'gitlab' as const,
      projectPath: 'group/sub/repo',
      mrIid: 12,
      instanceHint: 'https://gitlab.example.com',
    };
    let renderer: TestRenderer.ReactTestRenderer | null = null;
    act(() => {
      renderer = TestRenderer.create(
        <ProviderPrScopeProvider value={{ ref, organizationId: 'org-1' }}>
          <ProviderPrReviewIndexRoute />
        </ProviderPrScopeProvider>
      );
    });
    expect(captured.indexProps).toEqual({ owner: 'group/sub', repo: 'repo', number: 12 });
    act(() => {
      renderer?.unmount();
    });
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
