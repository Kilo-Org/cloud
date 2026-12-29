/* eslint-disable max-lines -- cohesive mounted suite for the analytics screen's states */
// The analytics screen reads one organization's dashboard. A reader who is not
// a member of that organization cannot see it, so the screen must say so on the
// same surface the platform list paints — naming the scope, offering Retry and a
// way back — instead of a generic "could not load". The period control must also
// say which unit its three windows are in.

import { type ComponentType, createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import {
  clearCodeReviewerAnalyticsFilters,
  setCodeReviewerAnalyticsRepository,
} from '@/lib/hooks/use-code-reviewer-analytics-filters';
import CodeReviewerAnalyticsRoute from './analytics';

type Membership = { organizationId: string; organizationName: string };

type Dashboard = {
  summary: {
    trackedReviews: number;
    totalFindings: number;
    highImpactChanges: number;
    estimatedImpactPoints: number;
  };
  repositories: {
    repository: string;
    trackedPrsOrMrs: number;
    criticalFindings: number;
    warningFindings: number;
    suggestionFindings: number;
  }[];
  repositoryOptions: string[];
  settings: { enabled: boolean; platform?: string };
  coverage: {
    enrolledCompletedReviews: number;
    captured: number;
    missing: number;
    invalid: number;
    omitted: number;
  };
};

const queries = vi.hoisted(() => ({
  connectivity: 'online' as 'online' | 'offline' | 'unknown',
  organizations: {
    data: [] as Membership[],
    isFetching: false,
    refetch: vi.fn<() => Promise<void>>(),
  },
  dashboard: {
    data: undefined as unknown,
    isPending: false,
    isError: false,
    isFetching: false,
    isPlaceholderData: false,
    fetchStatus: 'idle' as 'fetching' | 'paused' | 'idle',
    error: undefined as unknown,
    refetch: vi.fn<() => Promise<void>>(),
  },
  dashboardInput: undefined as unknown,
}));

const dashboard: Dashboard = {
  summary: {
    trackedReviews: 12,
    totalFindings: 34,
    highImpactChanges: 5,
    estimatedImpactPoints: 120,
  },
  repositories: [],
  repositoryOptions: [],
  settings: { enabled: true },
  coverage: {
    enrolledCompletedReviews: 13,
    captured: 12,
    missing: 1,
    invalid: 0,
    omitted: 0,
  },
};

const denial = { data: { code: 'UNAUTHORIZED', httpStatus: 401 } };

// The scope-name store is device storage behind a native module; the screen
// only needs the remembered name and the remember call, so the module is faked
// here with a map the tests seed.
const rememberedNames = vi.hoisted(() => new Map<string, string>());

vi.mock('@/lib/code-reviewer-scope-name', () => ({
  hydrateScopeNames: () => Promise.resolve(),
  readScopeName: (scopeId: string) => rememberedNames.get(scopeId),
  rememberScopeName: (scopeId: string, name: string) => {
    rememberedNames.set(scopeId, name);
  },
  subscribeScopeNames: () => () => undefined,
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: { queryKey: readonly unknown[] }) =>
    options.queryKey[0] === 'organizations' ? queries.organizations : queries.dashboard,
}));

// The reviewer permission hook now observes the shared memberships read, whose
// owner gates it on the auth token; this suite exercises the analytics screen.
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ hasSession: true, token: 'token' }),
}));
const SCOPE = vi.hoisted(() => '00000000-0000-4000-8000-000000000001');

vi.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ scope: SCOPE }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: { list: { queryOptions: () => ({ queryKey: ['organizations', 'list'] }) } },
    codeReviews: {
      analytics: {
        getDashboard: {
          queryOptions: (input: unknown) => {
            queries.dashboardInput = input;
            return { queryKey: ['analytics', 'dashboard'] };
          },
        },
      },
    },
  }),
}));

// The screen classifies its read through the shared body-state hook, which
// subscribes to the probe-backed connectivity store. That store loads NetInfo
// and therefore react-native's Flow sources, which this node project cannot
// parse; the committed answer is all the screen needs, so it answers from the
// per-case `queries.connectivity` instead of a constant `online`.
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => queries.connectivity,
}));

vi.mock('@/components/invalid-route-state', () => ({ InvalidRouteState: 'InvalidRouteState' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyStateMock',
  StateAction: 'StateAction',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'SkeletonMock' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));

vi.mock('@/components/query-error', () => ({
  QueryError: (props: { variant?: string; title?: string; onRetry?: () => void }) =>
    createElement('QueryErrorMock', props),
}));

vi.mock('@/components/organization/scope-access-denied-screen', () => ({
  ScopeAccessDeniedScreen: (props: {
    title?: string;
    subtitle?: string;
    kind?: string;
    backFallback?: string;
    onRetry?: () => void;
  }) => createElement('ScopeAccessDeniedScreenMock', props),
}));

vi.mock('@/components/code-reviewer/reviewer-header', () => ({
  ReviewerHeader: (props: { title?: string; subtitle?: string }) =>
    createElement('ReviewerHeaderMock', props),
}));

vi.mock('@/components/ui/segmented-control', () => ({
  SegmentedControl: (props: {
    options: readonly { value: string; label: string }[];
    value: string;
    accessibilityLabel?: string;
    onChange?: (value: string) => void;
  }) => createElement('SegmentedControlMock', props),
}));

vi.mock('@/components/ui/configure-row', () => ({
  ConfigureRow: (props: { title?: string; onPress?: () => void; testID?: string }) =>
    createElement('ConfigureRowMock', props),
}));

vi.mock('@/components/code-reviewer/analytics-repository-picker-sheet', () => ({
  AnalyticsRepositoryPickerSheet: (props: {
    visible: boolean;
    repositoryOptions: readonly string[];
    selected: string | undefined;
    onSelect: (repository: string | undefined) => void;
    onClose: () => void;
  }) => createElement('AnalyticsRepositoryPickerSheetMock', props),
}));

vi.mock('@/components/ui/text', () => ({
  Text: (props: { children?: ReactNode }) => createElement('TextMock', null, props.children),
}));

vi.mock('@/components/ui/icons', () => ({
  FileText: 'FileText',
  GitPullRequest: 'GitPullRequest',
  LineChart: 'LineChart',
}));

vi.mock('react-native', () => ({ View: 'View', useColorScheme: () => 'light' }));
// The route draws the shared skeleton and segmented primitives, whose motion
// and haptic helpers load Expo native modules Node cannot evaluate (`__DEV__`
// comes from the Expo runtime). Both are decoration only on this screen.
vi.mock('@/lib/a11y/motion', () => ({ useMotionPolicy: () => ({ reducedMotion: false }) }));
vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn(),
  notificationAsync: vi.fn(),
  selectionAsync: vi.fn(),
  ImpactFeedbackStyle: { Light: 'Light', Medium: 'Medium', Heavy: 'Heavy' },
  NotificationFeedbackType: { Success: 'Success', Warning: 'Warning', Error: 'Error' },
}));

const Screen = CodeReviewerAnalyticsRoute as ComponentType<Record<string, never>>;

function mountScreen(): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(Screen));
  });
  if (!ref.current) {
    throw new Error('analytics screen did not render');
  }
  return ref.current;
}

function findByType(root: TestRenderer.ReactTestInstance, type: string) {
  return root.findAll(node => typeof node.type === 'string' && node.type === type);
}

function segmentedControl(renderer: TestRenderer.ReactTestRenderer, index: number) {
  const control = findByType(renderer.root, 'SegmentedControlMock')[index];
  if (!control) {
    throw new Error(`segmented control ${index} did not render`);
  }
  return control;
}

function repositoryFilterRow(renderer: TestRenderer.ReactTestRenderer) {
  return findByType(renderer.root, 'ConfigureRowMock').find(
    node => node.props.testID === 'analytics-repository-filter'
  );
}

function repositoryPicker(renderer: TestRenderer.ReactTestRenderer) {
  const picker = findByType(renderer.root, 'AnalyticsRepositoryPickerSheetMock')[0];
  if (!picker) {
    throw new Error('repository picker did not render');
  }
  return picker;
}

beforeEach(() => {
  queries.connectivity = 'online';
  queries.organizations.data = [{ organizationId: SCOPE, organizationName: 'Drain Labs' }];
  queries.organizations.isFetching = false;
  queries.organizations.refetch.mockReset();
  queries.dashboard.data = dashboard;
  queries.dashboard.isPending = false;
  queries.dashboard.isError = false;
  queries.dashboard.isFetching = false;
  queries.dashboard.fetchStatus = 'idle';
  queries.dashboard.error = undefined;
  queries.dashboard.refetch.mockReset();
  queries.dashboard.isPlaceholderData = false;
  queries.dashboardInput = undefined;
  clearCodeReviewerAnalyticsFilters();
  rememberedNames.clear();
});

describe('CodeReviewerAnalytics denied scope', () => {
  it('renders the no-access surface, not a failed read, and names the organization', () => {
    queries.dashboard.data = undefined;
    queries.dashboard.isError = true;
    queries.dashboard.error = denial;
    const renderer = mountScreen();

    const denied = findByType(renderer.root, 'ScopeAccessDeniedScreenMock')[0];
    expect(denied?.props.kind).toBe('denied');
    expect(denied?.props.title).toBe('Analytics');
    // Header parity with the granted state below: the lost membership keeps the
    // same title and subtitle the screen's own header carries, so the denial
    // reads as this screen rather than as the product in general.
    expect(denied?.props.subtitle).toBe('Drain Labs');
    expect(denied?.props.backFallback).toBe('/(app)/(tabs)/(0_home)');
    expect(findByType(renderer.root, 'QueryErrorMock')).toHaveLength(0);
    expect(findByType(renderer.root, 'SegmentedControlMock')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('names the scope from the remembered name once the membership is gone', () => {
    queries.organizations.data = [];
    queries.dashboard.data = undefined;
    queries.dashboard.isError = true;
    queries.dashboard.error = denial;
    rememberedNames.set(SCOPE, 'Drain Labs');
    const renderer = mountScreen();

    const denied = findByType(renderer.root, 'ScopeAccessDeniedScreenMock')[0];
    expect(denied?.props.subtitle).toBe('Drain Labs');

    act(() => {
      renderer.unmount();
    });
  });

  it('falls back to the generic organization title when the membership list no longer names it', () => {
    queries.dashboard.data = undefined;
    queries.dashboard.isError = true;
    queries.dashboard.error = denial;
    queries.organizations.data = [];
    const renderer = mountScreen();

    const denied = findByType(renderer.root, 'ScopeAccessDeniedScreenMock')[0];
    expect(denied?.props.subtitle).toBe('Organization');

    act(() => {
      renderer.unmount();
    });
  });

  it('treats a deleted organization as the not-found surface the platform list shows', () => {
    queries.dashboard.data = undefined;
    queries.dashboard.isError = true;
    queries.dashboard.error = { data: { code: 'NOT_FOUND', httpStatus: 404 } };
    const renderer = mountScreen();

    expect(findByType(renderer.root, 'ScopeAccessDeniedScreenMock')[0]?.props.kind).toBe(
      'not-found'
    );

    act(() => {
      renderer.unmount();
    });
  });

  it('re-reads the membership and the dashboard on Retry', () => {
    queries.dashboard.data = undefined;
    queries.dashboard.isError = true;
    queries.dashboard.error = denial;
    const renderer = mountScreen();
    const denied = findByType(renderer.root, 'ScopeAccessDeniedScreenMock')[0];
    if (!denied) {
      throw new Error('the no-access surface did not render');
    }

    act(() => {
      (denied.props.onRetry as () => void)();
    });

    expect(queries.organizations.refetch).toHaveBeenCalledTimes(1);
    expect(queries.dashboard.refetch).toHaveBeenCalledTimes(1);

    act(() => {
      renderer.unmount();
    });
  });
});

describe('CodeReviewerAnalytics retryable failure', () => {
  it('keeps the dashboard error state with a Retry for a server failure', () => {
    queries.dashboard.data = undefined;
    queries.dashboard.isError = true;
    queries.dashboard.error = { data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 } };
    const renderer = mountScreen();

    const error = findByType(renderer.root, 'QueryErrorMock')[0];
    expect(error?.props.title).toBe('Could not load analytics');
    expect(typeof error?.props.onRetry).toBe('function');
    expect(findByType(renderer.root, 'ScopeAccessDeniedScreenMock')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('withholds Retry from a dashboard error that cannot recover', () => {
    queries.dashboard.data = undefined;
    queries.dashboard.isError = true;
    // A code the shared terminal list carries, so retrying cannot recover it.
    queries.dashboard.error = { data: { code: 'UNPROCESSABLE_CONTENT', httpStatus: 422 } };
    const renderer = mountScreen();

    expect(findByType(renderer.root, 'QueryErrorMock')[0]?.props.onRetry).toBeUndefined();

    act(() => {
      renderer.unmount();
    });
  });
});

describe('CodeReviewerAnalytics first read offline states', () => {
  it('renders the retryable offline state instead of the skeleton when the first read is paused offline', () => {
    // A confirmed offline pause never reaches react-query's error branch
    // (`isPending` stays true), so a body switch keyed on `isError` alone kept
    // the skeleton forever instead of offering Retry (finding).
    queries.dashboard.data = undefined;
    queries.dashboard.isPending = true;
    queries.dashboard.fetchStatus = 'paused';
    queries.connectivity = 'offline';
    const renderer = mountScreen();

    const errors = findByType(renderer.root, 'QueryErrorMock');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.props.variant).toBe('offline');
    expect(errors[0]?.props.title).toBe('Failed to load');
    expect(typeof errors[0]?.props.onRetry).toBe('function');
    expect(findByType(renderer.root, 'SkeletonMock')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the skeleton while a first read is paused with connectivity unsettled', () => {
    // The pause is real but not yet attributed to offline, so the read stays
    // inside the classifier's loading state and the screen keeps its skeleton.
    queries.dashboard.data = undefined;
    queries.dashboard.isPending = true;
    queries.dashboard.fetchStatus = 'paused';
    queries.connectivity = 'unknown';
    const renderer = mountScreen();

    expect(findByType(renderer.root, 'QueryErrorMock')).toHaveLength(0);
    expect(findByType(renderer.root, 'SkeletonMock')).not.toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('shows the skeleton while the first read is in flight', () => {
    queries.dashboard.data = undefined;
    queries.dashboard.isPending = true;
    queries.dashboard.isFetching = true;
    queries.dashboard.fetchStatus = 'fetching';
    const renderer = mountScreen();

    expect(findByType(renderer.root, 'QueryErrorMock')).toHaveLength(0);
    expect(findByType(renderer.root, 'SkeletonMock')).not.toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });
});

describe('CodeReviewerAnalytics stale cache', () => {
  it('keeps the metrics and offers Retry on the offline notice when the refresh pauses', () => {
    queries.dashboard.fetchStatus = 'paused';
    const renderer = mountScreen();

    const notices = findByType(renderer.root, 'QueryErrorMock');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.props.placement).toBe('top');
    expect(notices[0]?.props.variant).toBe('offline');
    const retry = notices[0]?.props.onRetry as (() => void) | undefined;
    expect(typeof retry).toBe('function');
    retry?.();
    expect(queries.dashboard.refetch).toHaveBeenCalledTimes(1);

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the paused notice mounted while its Retry runs', () => {
    queries.dashboard.fetchStatus = 'paused';
    queries.dashboard.isFetching = true;
    const renderer = mountScreen();

    const notices = findByType(renderer.root, 'QueryErrorMock');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.props.variant).toBe('offline');
    expect(notices[0]?.props.isRetrying).toBe(true);

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the metrics and offers Retry when the refresh fails retryably', () => {
    queries.dashboard.isError = true;
    queries.dashboard.error = { data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 } };
    const renderer = mountScreen();

    const notices = findByType(renderer.root, 'QueryErrorMock');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.props.placement).toBe('top');
    expect(typeof notices[0]?.props.onRetry).toBe('function');

    act(() => {
      renderer.unmount();
    });
  });

  it('withholds Retry from a stale notice whose failure cannot recover', () => {
    queries.dashboard.isError = true;
    queries.dashboard.error = { data: { code: 'UNPROCESSABLE_CONTENT', httpStatus: 422 } };
    const renderer = mountScreen();

    const notices = findByType(renderer.root, 'QueryErrorMock');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.props.placement).toBe('top');
    expect(notices[0]?.props.onRetry).toBeUndefined();

    act(() => {
      renderer.unmount();
    });
  });
});

describe('CodeReviewerAnalytics period labels', () => {
  it('labels each period segment with its day unit and selects the 30-day window', () => {
    const renderer = mountScreen();
    const periods = segmentedControl(renderer, 1);

    expect(periods.props.options).toEqual([
      { value: '7', label: '7 days' },
      { value: '30', label: '30 days' },
      { value: '90', label: '90 days' },
    ]);
    expect(periods.props.value).toBe('30');
    expect(periods.props.accessibilityLabel).toBe('Time range');

    act(() => {
      renderer.unmount();
    });
  });

  it('switches the dashboard to the picked window', () => {
    const renderer = mountScreen();
    const periods = segmentedControl(renderer, 1);

    act(() => {
      (periods.props.onChange as (value: string) => void)('90');
    });

    expect(segmentedControl(renderer, 1).props.value).toBe('90');

    act(() => {
      renderer.unmount();
    });
  });
});

describe('CodeReviewerAnalytics empty state', () => {
  it('renders a disabled EmptyState naming the platform when analytics is off', () => {
    queries.dashboard.data = { ...dashboard, settings: { enabled: false, platform: 'github' } };
    const offRenderer = mountScreen();

    const offEmpty = findByType(offRenderer.root, 'EmptyStateMock')[0];
    expect(offEmpty?.props.title).toBe('Analytics is off for GitHub');
    expect(offEmpty?.props.description).toBe(
      'Organization billing roles can turn analytics on in the settings on the web to record completed reviews.'
    );
    // Only the platform and range pickers' two section labels render as text
    // beside the state.
    expect(findByType(offRenderer.root, 'TextMock')).toHaveLength(2);
    expect(findByType(offRenderer.root, 'ConfigureRowMock')).toHaveLength(0);

    act(() => {
      offRenderer.unmount();
    });

    // Analytics is enabled per platform, so the state names the platform whose
    // setting it renders: the same organization with GitLab off reads as GitLab
    // being off, not the whole organization.
    queries.dashboard.data = { ...dashboard, settings: { enabled: false, platform: 'gitlab' } };
    const offGitLabRenderer = mountScreen();

    const offGitLabEmpty = findByType(offGitLabRenderer.root, 'EmptyStateMock')[0];
    expect(offGitLabEmpty?.props.title).toBe('Analytics is off for GitLab');

    act(() => {
      offGitLabRenderer.unmount();
    });
  });

  it('keeps the metric cards and the generic empty state when analytics is on', () => {
    queries.dashboard.data = dashboard;
    const onRenderer = mountScreen();

    expect(findByType(onRenderer.root, 'EmptyStateMock')[0]?.props.description).toBe(
      'Analytics records completed reviews while it is enabled for the organization.'
    );

    act(() => {
      onRenderer.unmount();
    });
  });

  it('explains what tracked reviews counts and names the uncounted amount beside the cards', () => {
    queries.dashboard.data = dashboard;
    const onRenderer = mountScreen();

    const captions = findByType(onRenderer.root, 'TextMock')
      .map(node => node.props.children)
      .filter(child => typeof child === 'string');
    expect(captions).toContain(
      'Completed reviews that finished in this period with analytics turned on. Running and failed reviews are never counted.'
    );
    expect(captions).toContain('Not counted: 1 of 13 finished reviews without a captured result.');

    act(() => {
      onRenderer.unmount();
    });

    // Every completed review captured, so the caption says what tracked
    // counts and nothing implies a problem.
    queries.dashboard.data = {
      ...dashboard,
      coverage: {
        ...dashboard.coverage,
        captured: dashboard.coverage.enrolledCompletedReviews,
        missing: 0,
      },
    };
    const completeRenderer = mountScreen();

    const completeCaptions = findByType(completeRenderer.root, 'TextMock')
      .map(node => node.props.children)
      .filter(child => typeof child === 'string');
    expect(completeCaptions).toContain(
      'Completed reviews that finished in this period with analytics turned on. Running and failed reviews are never counted.'
    );
    expect(completeCaptions).toContain(
      'Not counted: 0 of 13 finished reviews without a captured result.'
    );

    act(() => {
      completeRenderer.unmount();
    });
  });
});

describe('CodeReviewerAnalytics header', () => {
  it('titles the screen with its own name and names the organization on the subtitle', () => {
    const renderer = mountScreen();
    const header = findByType(renderer.root, 'ReviewerHeaderMock')[0];

    expect(header?.props.title).toBe('Analytics');
    expect(header?.props.subtitle).toBe('Drain Labs');
    // The screen remembers the name the membership read delivered, which is
    // what titles the denial once that membership is lost.
    expect(rememberedNames.get(SCOPE)).toBe('Drain Labs');

    act(() => {
      renderer.unmount();
    });
  });
});

describe('CodeReviewerAnalytics repository filter', () => {
  it('hides the filter row and omits the repository input when there are no options', () => {
    const renderer = mountScreen();

    expect(repositoryFilterRow(renderer)).toBeUndefined();
    expect(repositoryPicker(renderer).props).toMatchObject({
      visible: false,
      repositoryOptions: [],
      selected: undefined,
    });
    expect(queries.dashboardInput).toEqual({
      organizationId: SCOPE,
      platform: 'github',
      periodDays: 30,
    });

    act(() => {
      renderer.unmount();
    });
  });

  it('opens the picker, forwards the selection, keeps it on period changes, and clears it on platform changes', () => {
    queries.dashboard.data = { ...dashboard, repositoryOptions: ['acme/web', 'acme/api'] };
    const renderer = mountScreen();
    const row = repositoryFilterRow(renderer);
    expect(row?.props.title).toBe('All repositories');

    if (!row) {
      throw new Error('expected the repository filter row');
    }
    act(() => {
      (row.props.onPress as () => void)();
    });
    expect(repositoryPicker(renderer).props.visible).toBe(true);
    expect(repositoryPicker(renderer).props.repositoryOptions).toEqual(['acme/web', 'acme/api']);

    act(() => {
      const picker = repositoryPicker(renderer);
      (picker.props.onSelect as (repository: string | undefined) => void)('acme/web');
      (picker.props.onClose as () => void)();
    });
    expect(repositoryPicker(renderer).props.visible).toBe(false);
    expect(repositoryFilterRow(renderer)?.props.title).toBe('acme/web');
    expect(queries.dashboardInput).toEqual({
      organizationId: SCOPE,
      platform: 'github',
      periodDays: 30,
      repository: 'acme/web',
    });

    act(() => {
      (segmentedControl(renderer, 1).props.onChange as (value: string) => void)('90');
    });
    expect(queries.dashboardInput).toEqual({
      organizationId: SCOPE,
      platform: 'github',
      periodDays: 90,
      repository: 'acme/web',
    });

    act(() => {
      (segmentedControl(renderer, 0).props.onChange as (value: string) => void)('gitlab');
    });
    expect(queries.dashboardInput).toEqual({
      organizationId: SCOPE,
      platform: 'gitlab',
      periodDays: 90,
    });
    expect(queries.dashboardInput).not.toHaveProperty('repository');
    expect(repositoryPicker(renderer).props.selected).toBeUndefined();
    expect(repositoryFilterRow(renderer)?.props.title).toBe('All repositories');

    act(() => {
      renderer.unmount();
    });
  });

  it('resets a stale selection when a non-placeholder response no longer lists the repository', () => {
    setCodeReviewerAnalyticsRepository(SCOPE, 'acme/gone');
    queries.dashboard.data = { ...dashboard, repositoryOptions: ['acme/web'] };
    queries.dashboard.isPlaceholderData = false;
    const renderer = mountScreen();

    expect(repositoryPicker(renderer).props.selected).toBeUndefined();
    expect(repositoryFilterRow(renderer)?.props.title).toBe('All repositories');
    expect(queries.dashboardInput).toEqual({
      organizationId: SCOPE,
      platform: 'github',
      periodDays: 30,
    });

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the selection while placeholder data still lists another repository', () => {
    setCodeReviewerAnalyticsRepository(SCOPE, 'acme/gone');
    queries.dashboard.data = { ...dashboard, repositoryOptions: ['acme/web'] };
    queries.dashboard.isPlaceholderData = true;
    const renderer = mountScreen();

    expect(repositoryPicker(renderer).props.selected).toBe('acme/gone');
    expect(repositoryFilterRow(renderer)?.props.title).toBe('acme/gone');
    expect(queries.dashboardInput).toEqual({
      organizationId: SCOPE,
      platform: 'github',
      periodDays: 30,
      repository: 'acme/gone',
    });

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps an active selection visible during loading and failure', () => {
    setCodeReviewerAnalyticsRepository(SCOPE, 'acme/web');
    queries.dashboard.data = undefined;
    queries.dashboard.isPending = true;
    queries.dashboard.isFetching = true;
    queries.dashboard.fetchStatus = 'fetching';
    const loadingRenderer = mountScreen();

    expect(repositoryFilterRow(loadingRenderer)?.props.title).toBe('acme/web');
    expect(repositoryPicker(loadingRenderer).props.selected).toBe('acme/web');
    act(() => {
      loadingRenderer.unmount();
    });

    queries.dashboard.data = undefined;
    queries.dashboard.isPending = false;
    queries.dashboard.isFetching = false;
    queries.dashboard.fetchStatus = 'idle';
    queries.dashboard.isError = true;
    queries.dashboard.error = { data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 } };
    const errorRenderer = mountScreen();

    expect(repositoryFilterRow(errorRenderer)?.props.title).toBe('acme/web');
    expect(repositoryPicker(errorRenderer).props.selected).toBe('acme/web');
    act(() => {
      errorRenderer.unmount();
    });
  });

  it('hides the filter row when analytics is off even with repository options', () => {
    queries.dashboard.data = {
      ...dashboard,
      settings: { enabled: false, platform: 'github' },
      repositoryOptions: ['acme/web'],
    };
    const renderer = mountScreen();

    expect(repositoryFilterRow(renderer)).toBeUndefined();

    act(() => {
      renderer.unmount();
    });
  });
});
