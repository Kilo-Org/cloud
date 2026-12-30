// Shared mounted-test harness for the Bitbucket reviewer overview suites. The
// hoisted state stores and module doubles live here so both suites import the
// same mocks before the overview component graph loads.

import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { vi } from 'vitest';

import { BitbucketOverview } from './bitbucket-overview';

const state = vi.hoisted(() => ({
  config: {
    isLoading: false,
    isError: false,
    isFetching: false,
    fetchStatus: 'idle' as string,
    data: null as unknown,
    refetch: vi.fn(),
  },
  readiness: {
    connected: true,
    ready: true as boolean | undefined,
    integrationId: 'bitbucket-1' as string | null,
    workspaceSlug: 'ws' as string | undefined,
    fetchStatus: 'idle' as string,
  },
  // The integration-status read the OAuth verdict comes from. undefined data =
  // the read is off (no request configured); `null` is not expressible on this
  // union, so the off state starts as missing.
  status: {
    data: undefined as Record<string, unknown> | undefined,
    isPending: false,
    isError: false,
    error: undefined as unknown,
    refetch: vi.fn(),
  },
  connectivity: { known: true },
  queryError: {
    variants: [] as (string | undefined)[],
    retries: [] as (() => void)[],
  },
  skeletonRenders: { count: 0 },
  motion: { reducedMotion: false },
  orgBoundaryCalls: [] as (string | undefined)[],
  orgBoundary: { resolved: true, resolving: false },
  computeNoticeCalls: [] as {
    organizationId?: string;
    repositoryType?: string;
    allocation?: string | null;
    enabled?: boolean;
  }[],
  computeNotice: { isLoading: false, state: null as unknown, onRetry: vi.fn() },
  save: { isPending: false, mutate: vi.fn() },
  computeSectionCalls: [] as {
    scope?: string;
    repositoryType?: string;
    savedAllocation?: string | null;
    canEdit?: boolean;
    isSaving?: boolean;
    onSelect?: (allocation: string | null) => void;
  }[],
}));

export const config = state.config;
export const readiness = state.readiness;
export const status = state.status;
export const queryError = state.queryError;
export const skeletonRenders = state.skeletonRenders;
export const motion = state.motion;
export const orgBoundaryCalls = state.orgBoundaryCalls;
export const orgBoundary = state.orgBoundary;
export const computeNoticeCalls = state.computeNoticeCalls;
export const computeNotice = state.computeNotice;
export const save = state.save;
export const computeSectionCalls = state.computeSectionCalls;

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  useColorScheme: () => 'light',
  View: 'View',
  Switch: 'Switch',
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  FadeIn: { duration: (ms: number) => ({ fadeIn: ms }) },
  FadeOut: { duration: vi.fn() },
  LinearTransition: {},
}));
vi.mock('@/lib/a11y/motion', () => ({
  useMotionPolicy: () => ({
    reducedMotion: state.motion.reducedMotion,
    scrollAnimated: !state.motion.reducedMotion,
  }),
  selectReducedMotionEntrance: <T>(reducedMotion: boolean, entrance: T) =>
    reducedMotion ? undefined : entrance,
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useFocusEffect: () => undefined,
}));
// The overview's rows and cards draw shared icons, whose Lucide modules ship
// untranspiled types the Node test transform cannot parse. The screen is
// asserted through host elements, so any icon answer is enough.
vi.mock('@/components/ui/icons', () => {
  const icons: Record<string, string> = {};
  return new Proxy(icons, {
    get: (_target, name) => (typeof name === 'string' ? name : undefined),
    has: () => true,
  });
});
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));
vi.mock('@/components/agents/model-selector', () => ({ openModelPicker: vi.fn() }));
vi.mock('@/components/code-reviewer/bitbucket-setup-recovery', () => ({
  BitbucketSetupRecovery: () => null,
}));
vi.mock('@/components/code-reviewer/code-review-compute-notice', () => ({
  useCodeReviewComputeNotice: (props: {
    organizationId?: string;
    repositoryType?: string;
    allocation?: string | null;
    enabled?: boolean;
  }) => {
    state.computeNoticeCalls.push(props);
    return state.computeNotice;
  },
  CodeReviewComputeNoticeCard: 'CodeReviewComputeNoticeCard',
}));
vi.mock('@/components/code-reviewer/platform-overview-rows', () => ({
  buildOverviewRows: () => [],
  resolveRowOnPress: () => undefined,
}));
vi.mock('@/components/centered-state', () => ({
  CenteredState: (props: { children?: unknown }) => props.children,
}));
vi.mock('@/components/query-error', () => ({
  QueryError: (props: { variant?: string; onRetry?: () => void }) => {
    state.queryError.variants.push(props.variant);
    if (props.onRetry) {
      state.queryError.retries.push(props.onRetry);
    }
    return null;
  },
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: () => null }));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: (props: { children?: unknown }) => props.children,
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/code-reviewer/bitbucket-oauth-management', async () => {
  const { createElement: h } = await import('react');
  return {
    BitbucketOAuthSheet: (props: Record<string, unknown>) => h('BitbucketOAuthSheet', props),
    isBitbucketOAuthAttentionStatus: (
      integrationStatus: { method?: string; status?: string } | undefined
    ): boolean =>
      integrationStatus?.method === 'oauth' &&
      (integrationStatus.status === 'workspace_selection_required' ||
        integrationStatus.status === 'reconnect_required'),
  };
});
vi.mock('@/components/code-reviewer/compute-allocation-section', async () => {
  const { createElement: h } = await import('react');
  return {
    ComputeAllocationSection: (props: Record<string, unknown>) => {
      state.computeSectionCalls.push(props as (typeof state.computeSectionCalls)[number]);
      return h('ComputeAllocationSection', props);
    },
  };
});
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: () => null }));
vi.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => {
    state.skeletonRenders.count += 1;
    return null;
  },
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'https://app.example.test' }));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: vi.fn() }));

vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  classifyProviderState: () => ({
    status: state.readiness.connected ? 'connected' : 'disconnected',
  }),
  useBitbucketReadiness: () => ({
    isLoading: false,
    isError: false,
    isFetching: false,
    isPending: false,
    fetchStatus: state.readiness.fetchStatus,
    data: {
      connected: state.readiness.connected,
      ready: state.readiness.ready,
      integrationId: state.readiness.integrationId,
      workspace: { slug: state.readiness.workspaceSlug },
      missingRequiredScopes: [],
      repositoryCache: {
        status: state.readiness.ready ? 'available' : 'uninitialized',
        repositories: [],
        syncedAt: null,
      },
      canManage: true,
      canTriggerManualReview: false,
    },
    refetch: vi.fn(),
  }),
  useSaveReviewConfig: () => state.save,
}));
vi.mock('@/lib/hooks/use-bitbucket', () => ({
  useBitbucketIntegrationStatus: () => ({
    isLoading: false,
    isPending: state.status.isPending,
    isError: state.status.isError,
    isFetching: false,
    data: state.status.data,
    error: state.status.error,
    refetch: state.status.refetch,
  }),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => (state.connectivity.known ? 'offline' : 'unknown'),
}));
vi.mock('@/lib/hooks/use-reviewer-models', () => ({
  useReviewerModels: () => ({ models: [], isLoading: false }),
}));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: (organizationIdOverride?: string) => {
    state.orgBoundaryCalls.push(organizationIdOverride);
    return {
      org: state.orgBoundary.resolved
        ? { organizationId: 'org_1', organizationName: 'Acme Robotics', role: 'owner' }
        : undefined,
      isResolving: state.orgBoundary.resolving,
    };
  },
}));

export function makeConfig(over: Record<string, unknown> = {}) {
  return {
    isEnabled: true,
    reviewStyle: 'balanced',
    focusAreas: [],
    customInstructions: null,
    modelSlug: 'model',
    thinkingEffort: null,
    gateThreshold: 'off',
    repositorySelectionMode: 'all',
    selectedRepositoryIds: [],
    repositoryModelOverrides: [],
    disableReviewMd: false,
    actionRequired: null,
    ...over,
  };
}

const mountedRenderers: TestRenderer.ReactTestRenderer[] = [];

export async function renderScreen(overrides: { canEdit?: boolean } = {}) {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  // The screen takes live query results; the harness supplies only the fields
  // its body reads, cast once at this boundary.
  const props = {
    scope: 'org_1',
    config,
    toggle: { isPending: false, mutate: vi.fn() },
    canEdit: overrides.canEdit ?? true,
    permissionLoading: false,
  } as unknown as Parameters<typeof BitbucketOverview>[0];
  await act(async () => {
    ref.current = TestRenderer.create(createElement(BitbucketOverview, props));
    await Promise.resolve();
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  mountedRenderers.push(ref.current);
  return ref.current;
}

export function unmountMountedRenderers() {
  for (const renderer of mountedRenderers.splice(0)) {
    act(() => {
      renderer.unmount();
    });
  }
}

export function resetHarness() {
  config.isLoading = false;
  config.isError = false;
  config.isFetching = false;
  config.fetchStatus = 'idle';
  config.data = null;
  config.refetch.mockReset();
  readiness.connected = true;
  readiness.ready = true;
  readiness.integrationId = 'bitbucket-1';
  readiness.workspaceSlug = 'ws';
  readiness.fetchStatus = 'idle';
  // Default the status read to the token-connection shape its own suite
  // concerns; the OAuth cases replace this object.
  status.data = { method: 'workspace_access_token', status: 'connected' };
  status.isPending = false;
  status.isError = false;
  status.error = undefined;
  status.refetch.mockReset();
  orgBoundaryCalls.length = 0;
  orgBoundary.resolved = true;
  orgBoundary.resolving = false;
  state.computeNoticeCalls.length = 0;
  state.computeNotice.isLoading = false;
  state.computeNotice.state = null;
  state.computeNotice.onRetry.mockReset();
  state.connectivity.known = true;
  queryError.variants = [];
  queryError.retries = [];
  skeletonRenders.count = 0;
  motion.reducedMotion = false;
  state.save.isPending = false;
  state.save.mutate.mockReset();
  state.computeSectionCalls.length = 0;
}
