// Shared mounted harness for the PlatformListScreen suites. It owns the hoisted
// mock state, module mocks, mount/query helpers, and per-test reset. The suite
// must import this module before any module that has to resolve against these
// mocks.

import { type ComponentType, createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { vi } from 'vitest';

import { _resetScopeNamesForTests } from '@/lib/code-reviewer-scope-name';
import { PlatformListScreen } from './platform-list-screen';

const refetchMocks = vi.hoisted(() => ({
  list: vi.fn<() => void>(),
  github: vi.fn<() => void>(),
  gitlab: vi.fn<() => void>(),
  bitbucket: vi.fn<() => void>(),
  bitbucketStatus: vi.fn<() => void>(),
}));
const membership = vi.hoisted(() => ({
  organizations: [] as { organizationId: string; organizationName: string }[],
}));
const status = vi.hoisted(() => ({
  error: undefined as unknown,
  data: undefined as { connected: boolean } | undefined,
  isLoading: false,
  isFetching: false,
}));
/** The connected value the Bitbucket readiness read answers; GitHub and GitLab never read it. */
const bitbucketReadiness = vi.hoisted(() => ({ connected: false }));
/** The Bitbucket integration-status read, which only the Bitbucket row reads. */
const bitbucketStatus = vi.hoisted(() => ({
  data: undefined as Record<string, unknown> | undefined,
  isPending: false,
  isError: false,
  error: undefined as unknown,
}));
const router = vi.hoisted(() => ({ push: vi.fn() }));

export const denial = { data: { code: 'UNAUTHORIZED', httpStatus: 401 } };

export { bitbucketReadiness, bitbucketStatus, membership, refetchMocks, router, status };

function statusResult(refetch: () => void) {
  const data = status.data;
  return {
    data:
      data === undefined
        ? undefined
        : {
            connected:
              refetch === refetchMocks.bitbucket ? bitbucketReadiness.connected : data.connected,
          },
    isLoading: status.isLoading,
    isError: status.error !== undefined,
    isFetching: status.isFetching,
    error: status.error,
    refetch,
  };
}

vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  PERSONAL_SCOPE: 'personal',
  useGitHubStatus: () => statusResult(refetchMocks.github),
  useGitLabStatus: () => statusResult(refetchMocks.gitlab),
  useBitbucketReadiness: () => statusResult(refetchMocks.bitbucket),
  useBitbucketIntegrationStatus: (_scope: string, enabled = true) => ({
    // A disabled read (personal scope) keeps `isPending` true with no data and
    // no error — the shape the classifier must not read as loading on this
    // screen either, because the row itself is hidden there.
    isLoading: false,
    isPending: enabled ? bitbucketStatus.isPending : true,
    isError: enabled ? bitbucketStatus.isError : false,
    isFetching: false,
    data: enabled ? bitbucketStatus.data : undefined,
    error: enabled ? bitbucketStatus.error : undefined,
    refetch: refetchMocks.bitbucketStatus,
  }),
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: membership.organizations,
    isFetching: false,
    refetch: refetchMocks.list,
  }),
}));

// The reviewer permission hook now observes the shared memberships read, whose
// owner gates it on the auth token; these suites exercise the platform list.
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ hasSession: true, token: 'token' }),
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: router.push, replace: vi.fn() }),
  useFocusEffect: () => undefined,
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: { list: { queryOptions: () => ({ queryKey: ['organizations', 'list'] }) } },
  }),
}));

vi.mock('@/components/organization/scope-access-denied-screen', () => ({
  ScopeAccessDeniedScreen: (props: {
    title?: string;
    subtitle?: string;
    kind?: string;
    onRetry?: () => void;
    isRetrying?: boolean;
    backFallback?: string;
  }) => createElement('ScopeAccessDeniedScreenMock', props),
}));

vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: { title?: string; subtitle?: string; backFallback?: string }) =>
    createElement('ScreenHeaderMock', {
      title: props.title,
      subtitle: props.subtitle,
      backFallback: props.backFallback,
    }),
}));

vi.mock('@/components/ui/configure-row', () => ({
  ConfigureRow: (props: { title?: string; subtitle?: string; onPress?: () => void }) =>
    createElement('ConfigureRowMock', {
      title: props.title,
      subtitle: props.subtitle,
      onPress: props.onPress,
    }),
}));

vi.mock('@/components/ui/text', () => ({
  Text: (props: { children?: ReactNode }) => createElement('TextMock', null, props.children),
}));

vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/ui/icons', () => ({
  CirclePlus: 'CirclePlus',
  LineChart: 'LineChart',
  GitBranch: 'GitBranch',
  GitMerge: 'GitMerge',
  GitPullRequest: 'GitPullRequest',
  History: 'History',
}));
vi.mock('react-native', () => ({ View: 'View' }));

const Screen = PlatformListScreen as ComponentType<{ scope: string }>;

export function mountScreen(scope = 'org-lost'): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(Screen, { scope }));
  });
  if (!ref.current) {
    throw new Error('platform list did not render');
  }
  return ref.current;
}

export function findByType(root: TestRenderer.ReactTestInstance, type: string) {
  return root.findAll(node => typeof node.type === 'string' && node.type === type);
}

export function resetHarness(): void {
  // The remembered scope names are a module singleton: a name painted by an
  // earlier test would title the next one's scope.
  _resetScopeNamesForTests();
  status.error = undefined;
  status.data = { connected: false };
  status.isLoading = false;
  status.isFetching = false;
  // The default readiness answers "no token integration" and the default
  // status read answers "no integration" the way the server does for an
  // organization with none, so the Bitbucket row reads Not connected.
  bitbucketReadiness.connected = false;
  bitbucketStatus.data = { method: 'workspace_access_token', status: 'not_connected' };
  bitbucketStatus.isPending = false;
  bitbucketStatus.isError = false;
  bitbucketStatus.error = undefined;
  router.push.mockClear();
  membership.organizations = [{ organizationId: 'org-lost', organizationName: 'Drain Labs' }];
  for (const refetch of Object.values(refetchMocks)) {
    refetch.mockReset();
  }
}
