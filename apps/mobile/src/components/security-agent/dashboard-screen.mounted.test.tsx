/* eslint-disable max-lines -- the sync-control, dismiss-card, and reconcile-card suites share one mock harness in this file */

// Dashboard sync-control terminal-state contract: a non-retryable sync outcome
// (missing-configuration rejection, persistence failure) ends the intent — the
// hook rotates the operation key, so the header "Sync now" control must disable
// and the inline copy must explain the state. The hook maps every failure onto
// catalog copy before it reaches the screen, so the banner renders the mapped
// message; these cases feed the real mapper's output.
// Retryable failures keep the control enabled so the user can retry under the
// same hoisted key.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as OrganizationsModule from '@kilocode/app-shared/organizations';
import type * as SecurityAgentModule from '@kilocode/app-shared/security-agent';
import { i18n } from '@/i18n';
import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@/lib/server-error-copy';
import { billingHrefFor } from '@/lib/trial-refusal';
import { TRIAL_ENDED_BILLING_COPY_KEY, TRIAL_ENDED_COPY_KEY } from '@/lib/trial-refusal-copy';
import {
  mapSecuritySyncOperationError,
  SECURITY_AMBIGUOUS_MESSAGE,
  SECURITY_LEDGER_PERSISTENCE_FAILED_MESSAGE,
  SECURITY_SERVICE_UNAVAILABLE_MESSAGE,
} from '@/lib/security-agent-ledger';
import { buildLocalizedMetrics, DashboardLoadingView, DashboardScreen } from './dashboard-screen';

// The security mutation hooks hoist an operation key through
// `@/lib/operation-key`, whose expo-crypto root import loads a native binding
// this node project does not have.
vi.mock('expo-crypto', () => ({ randomUUID: () => '00000000-0000-4000-8000-000000000000' }));

const PERSISTENCE_FAILED_MESSAGE = vi.hoisted(
  () => 'We could not record this action. Please try again later.'
);
const IN_PROGRESS_COPY = vi.hoisted(
  () => 'A security sync is already in progress. Please try again.'
);
const CONFIGURATION_ERROR_MESSAGE = vi.hoisted(() => 'Security service is not configured');
const CONFIGURATION_COPY = vi.hoisted(
  () => 'Security service is not configured. Resubmitting cannot succeed until this is fixed.'
);
const RECONCILE_COPY = vi.hoisted(
  () => 'A sync may not have completed. Retry to reconcile it, or discard.'
);

// The two sentences the trial refusal has, one per reader, and the step the
// billing one offers.
const TRIAL_MEMBER_COPY = i18n.t(TRIAL_ENDED_COPY_KEY);
const TRIAL_BILLING_COPY = i18n.t(TRIAL_ENDED_BILLING_COPY_KEY);
const BILLING_ACTION_LABEL = i18n.t('organization.hub.manageBilling');

const triggerSync = vi.hoisted(() => ({
  mutate: vi.fn(),
  reset: vi.fn(),
  isPending: false,
  isError: false,
  error: null as Error | null,
}));
// The server's own view of a running sync for this scope, plus the timestamp
// of its last read (the dashboard tells a fresh, empty answer from a cached one
// by comparing it to when it started watching).
const syncActivity = vi.hoisted(() => ({
  syncRunning: false,
  updatedAt: 0,
  readFailedAt: 0,
}));
const config = vi.hoisted(
  (): { data: { slaEnabled: boolean; repositorySelectionMode?: string } } => ({
    data: { slaEnabled: true },
  })
);
const dashboardStats = vi.hoisted(() => ({
  isLoading: false,
  isPending: false,
  isError: false,
  dataUpdatedAt: 0,
  data: undefined as Record<string, unknown> | undefined,
  refetch: vi.fn(),
}));
const lastSync = vi.hoisted(() => ({
  data: undefined as { lastSyncTime?: string | null } | undefined,
  isError: false,
  isPending: false,
  dataUpdatedAt: 0,
  refetch: vi.fn(),
}));
const repositories = vi.hoisted(() => ({
  isLoading: false,
  isError: false,
  data: [] as unknown[],
  refetch: vi.fn(),
}));
// The repositories the shipped scope helper keeps for the current mode. A case
// narrows this to model a grant that no longer holds the chosen repository.
const inScopeRepos = vi.hoisted(() => ({ repos: [] as { fullName: string }[] }));
const capability = vi.hoisted(() => ({
  canManage: false,
  status: 'allowed' as 'loading' | 'error' | 'denied' | 'allowed',
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
}));
const settingsRecovery = vi.hoisted(() => ({
  retry: vi.fn(),
  isRetrying: false,
}));
const recoveryStatus = vi.hoisted(() => ({
  renders: [] as { message?: string; isRetrying: boolean; onRetry: () => void }[],
}));
const dismissFailures = vi.hoisted(() => ({
  failures: [] as {
    findingId: string;
    lastError: string;
    lastErrorKey: string | null;
    retryable: boolean | null;
  }[],
  clear: vi.fn(),
  refresh: vi.fn(),
}));
const outbox = vi.hoisted(() => ({
  needsReconcile: [] as {
    operationKey: string;
    fingerprint: string;
    scope: string;
    input: unknown;
  }[],
  remove: vi.fn(),
  refresh: vi.fn(),
}));
const sharedMetrics = vi.hoisted(() => ({
  build: vi.fn(),
}));
// The themed base the dashboard spreads into every sheet, and the sheet call
// captured by the repository-filter test.
const themedSheetOptions = vi.hoisted(() => ({
  autoFocus: true,
  useModal: true,
  containerStyle: { backgroundColor: '#17171A', paddingBottom: 34 },
  textStyle: { color: '#F2F0EB' },
  titleTextStyle: { color: '#8A8680' },
  messageTextStyle: { color: '#8A8680' },
  destructiveColor: '#F28B7A',
}));
const sheet = vi.hoisted(() => ({ show: vi.fn() }));

// Captures the useFocusEffect callback so a test can simulate a focus event.
const focusEffect = vi.hoisted(() => ({
  effect: undefined as (() => void) | undefined,
  mountCalls: 0,
}));
// Mirrors expo-router's own useFocusEffect: a focused mount runs the effect
// during mount, while an unfocused mount waits for a later focus regain.
const focusLifecycle = vi.hoisted(() => ({ isFocused: true }));
// The account the dashboard's hooks resolve; a case can switch it in place.
const currentUser = vi.hoisted(() => ({ userId: 'user-1' as string | undefined }));

// The dashboard navigates to the repository settings from a precondition row.
const router = vi.hoisted(() => ({ push: vi.fn() }));

// The GitHub handoff the dashboard renders for a connection precondition. The
// real hook opens a browser; the suite owns only what the row does with it.
const manageAccess = vi.hoisted(() => ({
  handlePress: vi.fn(),
  pending: false,
  onReturn: undefined as ((opened: boolean) => void) | undefined,
}));

// Captures the refresh control element the dashboard passes to the scroll view.
const tabScreen = vi.hoisted(() => ({
  refreshControl: undefined as unknown,
}));

// Captures the retry-card props the dashboard renders per failure.
const retryCards = vi.hoisted(() => ({
  cards: [] as {
    lastError: string;
    retryable: boolean;
    action?: { label: string; onPress: () => void };
    onRetry?: () => void;
    onDiscard?: () => void;
  }[],
}));

// Captures the dashboard-sections props, so a test can assert the stats payload
// a failure leaves on screen.
const sectionsProps = vi.hoisted(() => ({
  props: [] as {
    data?: unknown;
    slaEnabled?: boolean;
    nothingRecorded?: boolean;
    emptyGrant?: boolean;
    emptyGrantAction?: { label: string; pending: boolean; handlePress: () => void } | null;
  }[],
}));

// Captures the sections placeholder's props, so a test can assert the loading
// state stands in for the cards the same owner renders.
const sectionsSkeletonProps = vi.hoisted(() => ({
  props: [] as { slaEnabled?: boolean; nothingRecorded?: boolean }[],
}));

vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  RefreshControl: 'RefreshControl',
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  Platform: { OS: 'android' },
}));
vi.mock('@/lib/haptics', () => ({ selectionHaptic: () => undefined }));
vi.mock('@/components/ui/icons', () => ({
  FolderGit2: 'FolderGit2',
  RefreshCw: 'RefreshCw',
  Settings: 'Settings',
  ShieldAlert: 'ShieldAlert',
}));
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalChevronRight: 'DirectionalChevronRight',
}));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return {
    useRouter: () => router,
    useFocusEffect: (effect: () => void) => {
      focusEffect.effect = effect;
      useEffect(() => {
        // The dashboard body calls this hook last; other hooks it uses (the
        // single-push guard) also read it, so only the captured callback is the
        // dashboard's mount focus.
        if (!focusLifecycle.isFocused || effect !== focusEffect.effect) {
          return;
        }
        focusEffect.mountCalls += 1;
        effect();
      }, [effect]);
    },
  };
});
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: currentUser.userId }),
}));
// The refusal hooks read the reader's role through the organization query
// chain; this harness has no organization provider and the chain pulls the Expo
// runtime it cannot load, so the boundary is stubbed and the real money-role
// rule decides from the role a case sets.
const trialRole = vi.hoisted(() => ({ role: undefined as string | undefined }));
vi.mock('@/lib/hooks/use-organization-queries', async () => {
  const { canManageOrganizationBilling } = await vi.importActual<typeof OrganizationsModule>(
    '@kilocode/app-shared/organizations'
  );
  return {
    isMoneyRole: canManageOrganizationBilling,
    useOrgBoundary: () => ({ role: trialRole.role }),
  };
});
vi.mock('@/lib/hooks/use-manage-repository-access', () => ({
  useManageRepositoryAccess: (
    _scope: string,
    _platform: string,
    handlers?: { onReturn?: (opened: boolean) => void }
  ) => {
    manageAccess.onReturn = handlers?.onReturn;
    return { handlePress: manageAccess.handlePress, pending: manageAccess.pending };
  },
}));
vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: vi.fn(),
}));
vi.mock('@expo/react-native-action-sheet', () => ({
  useActionSheet: () => ({ showActionSheetWithOptions: sheet.show }),
}));
vi.mock('sonner-native', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000', mutedForeground: '#666', primary: '#000' }),
}));
vi.mock('@/lib/hooks/use-themed-action-sheet', () => ({
  useThemedActionSheetOptions: () => themedSheetOptions,
}));
vi.mock('@/lib/hooks/use-security-agent', () => ({
  useSecurityAgentCapability: () => capability,
  useSecurityAgentConfig: () => config,
  useSecurityAgentDashboardStats: () => dashboardStats,
  useSecurityAgentLastSyncTime: () => lastSync,
  useSecurityAgentRepositories: () => repositories,
  useTriggerSecuritySync: () => triggerSync,
  useRetrySecurityAgentSettings: () => settingsRecovery,
}));
vi.mock('@/lib/hooks/use-security-agent-sync-running', () => ({
  useSecurityAgentSyncRunning: () => syncActivity,
}));
vi.mock('@/lib/hooks/use-security-dismiss-draft', () => ({
  useSecurityDismissFailures: () => dismissFailures,
  securityDismissFailureCopy: (draft: { lastError: string }) => draft.lastError,
}));
vi.mock('@/lib/persist/use-mutation-outbox', () => ({
  useMutationOutbox: () => outbox,
}));
vi.mock('@/components/security-agent/settings-recovery-status', () => ({
  SettingsRecoveryStatus: (props: {
    message?: string;
    isRetrying: boolean;
    onRetry: () => void;
  }) => {
    recoveryStatus.renders.push(props);
    return null;
  },
}));
vi.mock('@/components/security-agent/security-command-retry-card', () => ({
  SecurityCommandRetryCard: (props: {
    lastError: string;
    retryable: boolean;
    action?: { label: string; onPress: () => void };
    onRetry?: () => void;
    onDiscard?: () => void;
  }) => {
    retryCards.cards.push(props);
    return null;
  },
}));
vi.mock('@kilocode/app-shared/security-agent', async importOriginal => {
  const actual = await importOriginal<typeof SecurityAgentModule>();
  return {
    ...actual,
    buildSecurityDashboardMetrics: sharedMetrics.build,
    getAnalysisIncompleteCount: (analysis: {
      triageComplete: number;
      analyzing: number;
      notAnalyzed: number;
      failed: number;
    }) => analysis.triageComplete + analysis.analyzing + analysis.notAnalyzed + analysis.failed,
    getSecurityRepositoriesInScope: () => inScopeRepos.repos,
    isPersonalSecurityScope: (scope: string) => scope === 'personal',
  };
});
vi.mock('@/lib/security-agent', () => ({
  getSecurityAgentPath: (scope: string, section: string) => `/security/${scope}/${section}`,
}));
vi.mock('@/lib/utils', () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
  parseTimestamp: (value: string) => value,
  timeAgo: () => 'recently',
}));
// The header the dashboard paints: its title names the product, the subtitle
// the scope. Captured per render so a test can assert what a reader reads.
const headers = vi.hoisted(() => ({
  props: [] as {
    title?: string;
    subtitle?: string;
    headerRight?: unknown;
    headerRightWidth?: number;
  }[],
}));
// The shared membership list the scope title resolves from. The title never
// fetches it, so the mock only needs the cache key it reads.
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: { title?: string; subtitle?: string }) => {
    headers.props.push(props);
    return null;
  },
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      list: {
        queryOptions: () => ({ queryKey: ['organizations', 'list'] }),
      },
    },
  }),
}));
// The scope title reads the shared memberships hook, which reads the auth
// token; mock it so this suite does not load the real auth module.
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ hasSession: true, token: 'token' }),
}));
vi.mock('@/components/query-error', () => ({ QueryError: () => null }));
vi.mock('@/components/security-agent/audit-report-button', () => ({
  AuditReportButton: () => null,
}));
vi.mock('@/components/security-agent/dashboard-sections', () => ({
  DashboardSections: (props: {
    data?: unknown;
    slaEnabled?: boolean;
    nothingRecorded?: boolean;
    emptyGrant?: boolean;
    emptyGrantAction?: { label: string; pending: boolean; handlePress: () => void } | null;
  }) => {
    sectionsProps.props.push(props);
    return null;
  },
  DashboardSectionsSkeleton: (props: { slaEnabled?: boolean; nothingRecorded?: boolean }) => {
    sectionsSkeletonProps.props.push(props);
    return null;
  },
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/spinning-icon', () => ({ SpinningIcon: () => null }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: (props: { children?: unknown; refreshControl?: unknown }) => {
    tabScreen.refreshControl = props.refreshControl;
    return props.children;
  },
}));

type R = TestRenderer.ReactTestRenderer;
type I = TestRenderer.ReactTestInstance;

function renderScreen(scope = 'personal', memberships?: unknown[]): R {
  const ref: { current: R | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(dashboardTree(scope, memberships));
  });
  const r = ref.current;
  if (!r) {
    throw new Error('renderer was not created');
  }
  return r;
}

/** A bare element inside the provider stack `DashboardScreen`'s hooks need. */
function renderElement(element: ReactElement): R {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const ref: { current: R | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(QueryClientProvider, { client: queryClient }, element)
    );
  });
  const r = ref.current;
  if (!r) {
    throw new Error('renderer was not created');
  }
  return r;
}

/** The dashboard inside the provider stack it needs, for a first render or an update. */
function dashboardTree(scope = 'personal', memberships?: unknown[]): ReactElement {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  if (memberships) {
    // The app-wide membership list the scope title reads, already cached.
    queryClient.setQueryData(['organizations', 'list'], memberships);
  }
  return createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(DashboardScreen, { scope })
  );
}
function syncButtons(root: I): I[] {
  const syncNow = i18n.t('securityAgent.dashboard.syncNow');
  return root.findAll(
    n =>
      typeof n.type === 'string' &&
      (n.type as string) === 'Pressable' &&
      n.props.accessibilityLabel === syncNow
  );
}

function findSyncButton(root: I): I {
  const label = i18n.t('securityAgent.dashboard.syncNow');
  const n = syncButtons(root)[0];
  if (!n) {
    throw new Error(`expected 1 ${label} button, got 0`);
  }
  return n;
}

function findFilterControl(root: I): I {
  const filter = root.findAll(
    n =>
      typeof n.type === 'string' &&
      (n.type as string) === 'Pressable' &&
      n.props.accessibilityLabel === 'Filter by repository'
  )[0];
  if (!filter) {
    throw new Error('filter control not found');
  }
  return filter;
}

function syncDisabledStates(root: I): boolean[] {
  return syncButtons(root).map(n => n.props.disabled as boolean);
}

function syncDisabled(root: I): boolean {
  return findSyncButton(root).props.disabled === true;
}

function syncBusy(root: I): boolean {
  const state = findSyncButton(root).props.accessibilityState as unknown;
  return typeof state === 'object' && state !== null && 'busy' in state && state.busy === true;
}

// The one Button the dashboard renders on its own: the retry beside a failed
// sync's copy. Every other failure renders through the shared retry card.
function syncRetries(root: I): I[] {
  return root.findAll(n => typeof n.type === 'string' && (n.type as string) === 'Button');
}

// The one Button the dashboard renders on its own: the retry or the fix action
// beside a failed sync's copy. Every other failure renders through the shared
// retry card.
function syncFailureActions(root: I): I[] {
  return root.findAll(n => typeof n.type === 'string' && (n.type as string) === 'Button');
}

function pressSyncRetry(root: I): void {
  const retry = syncFailureActions(root)[0];
  if (!retry) {
    throw new Error('no sync retry control rendered');
  }
  act(() => {
    (retry.props.onPress as () => void)();
  });
}

function renderedTexts(root: I): string[] {
  return root
    .findAll(
      n =>
        typeof n.type === 'string' &&
        (n.type as string) === 'Text' &&
        typeof n.props.children === 'string'
    )
    .map(n => n.props.children as string);
}

/**
 * A manual-sync rejection from the real server contract: `PRECONDITION_FAILED`
 * carrying the stable `upstreamCode` the mobile ledger maps onto catalog copy.
 * The literals are the wire values both sides share.
 */
function preconditionError(upstreamCode: string): Error {
  return mapSecuritySyncOperationError(
    Object.assign(new Error('server sentence the device cannot translate'), {
      data: { code: 'PRECONDITION_FAILED', upstreamCode },
    })
  );
}

/** The lapsed-trial refusal as the organization gate sends it. */
function trialRefusalError(): Error {
  return Object.assign(new Error(ORGANIZATION_TRIAL_EXPIRED_MESSAGE), {
    data: { code: 'FORBIDDEN' },
  });
}

/** The billing step a refusal renders under the sentence that names it. */
function billingSteps(root: I): I[] {
  return root.findAll(
    n =>
      typeof n.type === 'string' &&
      (n.type as string) === 'Pressable' &&
      n.props.accessibilityLabel === BILLING_ACTION_LABEL
  );
}

function dashboardMetric(id: string) {
  return { id, label: '', value: '', detail: '', tone: 'neutral' as const };
}

/**
 * A `securityAgent.getDashboardStats` payload at the shape the server returns,
 * so a case overrides only the part it reads. The finding counts start empty —
 * a scope that has recorded nothing — and a case that records findings sets
 * `status` (every finding in scope, whatever its status) with the `analysis`
 * and `severity` counts its tiles read.
 */
function statsFixture(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    analysis: {
      total: 0,
      analyzed: 0,
      exploitable: 0,
      notExploitable: 0,
      triageComplete: 0,
      safeToDismiss: 0,
      needsReview: 0,
      analyzing: 0,
      notAnalyzed: 0,
      failed: 0,
    },
    severity: { critical: 0, high: 0, medium: 0, low: 0 },
    status: { open: 0, fixed: 0, ignored: 0 },
    sla: {
      overall: { total: 0, withinSla: 0, overdue: 0 },
      bySeverity: {
        critical: { total: 0, withinSla: 0, overdue: 0 },
        high: { total: 0, withinSla: 0, overdue: 0 },
        medium: { total: 0, withinSla: 0, overdue: 0 },
        low: { total: 0, withinSla: 0, overdue: 0 },
      },
      dueSoon: { total: 0, exploitable: 0 },
      untrackedCount: 0,
    },
    repoHealth: [] as unknown[],
    ...overrides,
  };
}

describe('DashboardScreen names the scope it acts on', () => {
  // The dashboard is the enabled landing of one scope. An admin in several
  // organizations reads whose agent — and whose GitHub app — this one is.
  it('names the organization the dashboard belongs to', () => {
    headers.props = [];
    renderScreen('org_123', [
      { organizationId: 'org_123', organizationName: 'Drain Labs', role: 'owner' },
    ]);
    const header = headers.props.at(-1);
    expect(header?.title).toBe('Security Agent');
    expect(header?.subtitle).toBe('Drain Labs');
  });

  it('names the personal scope', () => {
    headers.props = [];
    renderScreen('personal');
    const header = headers.props.at(-1);
    expect(header?.title).toBe('Security Agent');
    expect(header?.subtitle).toBe('Personal');
  });

  it('keeps the header line while the membership list loads', () => {
    headers.props = [];
    renderScreen('org_123');
    const header = headers.props.at(-1);
    expect(header?.title).toBe('Security Agent');
    expect(header?.subtitle).toBe('Organization');
  });
});

describe('DashboardScreen before the first sync', () => {
  beforeEach(() => {
    dashboardStats.isPending = false;
    dashboardStats.isError = false;
    // The dashboard stats always carry repository health; the field decides
    // whether the repository card can show its own empty state.
    dashboardStats.data = statsFixture();
    lastSync.isPending = false;
    sectionsProps.props = [];
    sharedMetrics.build.mockReturnValue([]);
  });

  // The stored absence of a sync is what paints "Not yet synced" under the
  // filter. The sections must read that same fact — together with the scope's
  // own finding rows, because a partly failed or repo-scoped run records
  // findings without ever advancing the sync time — or an organization that
  // never measured anything reports an all-clear it never measured.
  it('tells the sections nothing has been recorded yet', () => {
    lastSync.data = { lastSyncTime: null };
    renderScreen('org_123');
    expect(sectionsProps.props.at(-1)?.nothingRecorded).toBe(true);
  });

  // A run that stopped part way wrote findings and never stamped the sync
  // status, so the tiles carry their measured counts and their detail lines.
  it('keeps a scope with recorded findings measured without a completed sync', () => {
    const data = statsFixture({
      analysis: {
        total: 2,
        analyzed: 0,
        exploitable: 0,
        notExploitable: 0,
        triageComplete: 0,
        safeToDismiss: 0,
        needsReview: 0,
        analyzing: 0,
        notAnalyzed: 2,
        failed: 0,
      },
      severity: { critical: 1, high: 1, medium: 0, low: 0 },
      status: { open: 2, fixed: 0, ignored: 0 },
    });
    dashboardStats.data = data;
    lastSync.data = { lastSyncTime: null };
    sharedMetrics.build.mockReturnValue([dashboardMetric('openFindings')]);
    const root = renderScreen('org_123');
    // The tiles' own read of the same facts: the screen handed the helper
    // `false`, so the counts and the detail line are the measured ones rather
    // than the dash a `true` read paints over the same data. Each read is
    // snapshotted to strings first, because the mocked builder hands back one
    // shared metric object that every call would overwrite.
    const measuredMetric = buildLocalizedMetrics(data, true, false)[0];
    const measuredValue = measuredMetric?.value;
    const measuredDetail = measuredMetric?.detail;
    const unmeasuredDetail = buildLocalizedMetrics(data, true, true)[0]?.detail;

    expect(sectionsProps.props.at(-1)?.nothingRecorded).toBe(false);
    expect(measuredDetail).not.toBe('');
    expect(measuredDetail).not.toBe(unmeasuredDetail);
    expect(renderedTexts(root.root)).toContain(measuredValue);
    expect(renderedTexts(root.root)).toContain(measuredDetail);
  });

  // The dismissed finding is still a recorded result: the scope ran and
  // measured it, so its figures are numbers rather than dashes.
  it('counts a dismissed finding as a recorded result', () => {
    dashboardStats.data = statsFixture({ status: { open: 0, fixed: 0, ignored: 1 } });
    lastSync.data = { lastSyncTime: null };
    renderScreen('org_123');
    expect(sectionsProps.props.at(-1)?.nothingRecorded).toBe(false);
  });

  it('leaves a synced scope measured', () => {
    dashboardStats.data = statsFixture({ status: { open: 1, fixed: 0, ignored: 0 } });
    lastSync.data = { lastSyncTime: '2026-10-30T12:00:00.000Z' };
    renderScreen('org_123');
    expect(sectionsProps.props.at(-1)?.nothingRecorded).toBe(false);
  });
});

describe('DashboardScreen sync control terminal states', () => {
  beforeEach(() => {
    triggerSync.mutate.mockClear();
    triggerSync.reset.mockClear();
    triggerSync.isPending = false;
    triggerSync.isError = false;
    triggerSync.error = null;
    syncActivity.syncRunning = false;
    syncActivity.updatedAt = 0;
    syncActivity.readFailedAt = 0;
    dashboardStats.refetch.mockClear();
    lastSync.refetch.mockClear();
    router.push.mockClear();
    manageAccess.handlePress.mockClear();
    manageAccess.pending = false;
    manageAccess.onReturn = undefined;
    config.data = { slaEnabled: true };
    dashboardStats.isLoading = false;
    dashboardStats.isPending = false;
    dashboardStats.isError = false;
    dashboardStats.data = statsFixture();
    lastSync.data = undefined;
    lastSync.isError = false;
    repositories.isLoading = false;
    repositories.isError = false;
    repositories.data = [];
    repositories.refetch.mockClear();
    capability.canManage = false;
    capability.status = 'allowed';
    dismissFailures.failures = [];
    dismissFailures.clear.mockClear();
    dismissFailures.refresh.mockClear();
    outbox.needsReconcile = [];
    outbox.remove.mockClear();
    outbox.refresh.mockClear();
    retryCards.cards = [];
    focusEffect.effect = undefined;
    focusEffect.mountCalls = 0;
    focusLifecycle.isFocused = true;
    currentUser.userId = 'user-1';
    sharedMetrics.build.mockReturnValue([]);
  });

  it('keeps the sync control enabled in the happy state', () => {
    const root = renderScreen();

    expect(syncButtons(root.root)).toHaveLength(1);
    expect(syncDisabled(root.root)).toBe(false);
  });

  it('presents an in-progress conflict as a running sync instead of a retryable failure', () => {
    const root = renderScreen();
    const syncNow = findSyncButton(root.root);
    act(() => {
      (syncNow.props.onPress as () => void)();
    });
    const options = triggerSync.mutate.mock.calls.at(-1)?.[1] as {
      onError: (error: unknown) => void;
    };
    act(() => {
      triggerSync.isError = true;
      triggerSync.error = mapSecuritySyncOperationError(new Error('operation_in_progress'));
      options.onError(triggerSync.error);
      root.update(dashboardTree());
    });

    // The ledger refused a duplicate of a submit that is still in flight, so
    // the sync is running: the control reports progress and stays disabled, and
    // the conflict sentence with its colliding Retry is gone.
    expect(syncDisabled(root.root)).toBe(true);
    expect(syncBusy(root.root)).toBe(true);
    expect(renderedTexts(root.root)).not.toContain(IN_PROGRESS_COPY);
    expect(renderedTexts(root.root)).toContain(i18n.t('securityAgent.dashboard.syncing'));
    expect(syncRetries(root.root)).toHaveLength(0);

    // The run it handed over to becomes visible, then finishes: the controls
    // return, and the conflict copy still never appears.
    act(() => {
      syncActivity.syncRunning = true;
      syncActivity.updatedAt = Date.now() + 1000;
      root.update(dashboardTree());
    });
    expect(syncDisabled(root.root)).toBe(true);

    act(() => {
      syncActivity.syncRunning = false;
      syncActivity.updatedAt = Date.now() + 2000;
      root.update(dashboardTree());
    });
    expect(syncDisabled(root.root)).toBe(false);
    expect(renderedTexts(root.root)).not.toContain(IN_PROGRESS_COPY);
    expect(syncRetries(root.root)).toHaveLength(0);
  });

  it('gives the controls back when a refused duplicate never shows its run', () => {
    vi.useFakeTimers();
    try {
      const root = renderScreen();
      const syncNow = findSyncButton(root.root);
      act(() => {
        (syncNow.props.onPress as () => void)();
      });
      const options = triggerSync.mutate.mock.calls.at(-1)?.[1] as {
        onError: (error: unknown) => void;
      };
      act(() => {
        triggerSync.isError = true;
        triggerSync.error = mapSecuritySyncOperationError(new Error('operation_in_progress'));
        options.onError(triggerSync.error);
        root.update(dashboardTree());
      });
      expect(syncDisabled(root.root)).toBe(true);

      // One poll later the server still lists no sync: a submit the screen can
      // never see must not hold the control, so the watch expires.
      act(() => {
        syncActivity.updatedAt = Date.now() + 3000;
        root.update(dashboardTree());
      });
      expect(syncDisabled(root.root)).toBe(true);

      act(() => {
        vi.advanceTimersByTime(30_000);
        root.update(dashboardTree());
      });
      expect(syncDisabled(root.root)).toBe(false);
      expect(renderedTexts(root.root)).not.toContain(IN_PROGRESS_COPY);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives the controls back when the sync status cannot be read at all', () => {
    const root = renderScreen();
    const syncNow = findSyncButton(root.root);
    act(() => {
      (syncNow.props.onPress as () => void)();
    });
    const options = triggerSync.mutate.mock.calls.at(-1)?.[1] as { onSuccess: () => void };
    act(() => {
      options.onSuccess();
      root.update(dashboardTree());
    });
    expect(syncDisabled(root.root)).toBe(true);

    // Every poll after the accept fails: a run the screen cannot observe must
    // not hold the control for good.
    act(() => {
      syncActivity.readFailedAt = Date.now() + 3000;
      root.update(dashboardTree());
    });

    expect(syncDisabled(root.root)).toBe(false);
  });

  it('gives the controls back when an accepted submit never shows a run', () => {
    vi.useFakeTimers();
    try {
      const root = renderScreen();
      const syncNow = findSyncButton(root.root);
      act(() => {
        (syncNow.props.onPress as () => void)();
      });
      const options = triggerSync.mutate.mock.calls.at(-1)?.[1] as { onSuccess: () => void };
      act(() => {
        options.onSuccess();
        root.update(dashboardTree());
      });
      expect(syncDisabled(root.root)).toBe(true);

      act(() => {
        vi.advanceTimersByTime(60_000);
        root.update(dashboardTree());
      });

      expect(syncDisabled(root.root)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the run in progress while the server still reports the sync, then refreshes both dashboard reads', () => {
    syncActivity.syncRunning = true;
    syncActivity.updatedAt = Date.now();
    const root = renderScreen();

    expect(syncDisabled(root.root)).toBe(true);
    expect(syncBusy(root.root)).toBe(true);
    expect(renderedTexts(root.root)).toContain(i18n.t('securityAgent.dashboard.syncing'));

    act(() => {
      syncActivity.syncRunning = false;
      syncActivity.updatedAt = Date.now() + 10;
      root.update(dashboardTree());
    });

    // The sync finished: the controls come back and "Last synced" plus the
    // repository sync state are refreshed without leaving the screen.
    expect(syncDisabled(root.root)).toBe(false);
    expect(renderedTexts(root.root)).not.toContain(i18n.t('securityAgent.dashboard.syncing'));
    expect(dashboardStats.refetch).toHaveBeenCalledTimes(1);
    expect(lastSync.refetch).toHaveBeenCalledTimes(1);
  });

  it('treats an accepted submit as running until a read taken after it reports no sync', () => {
    const root = renderScreen();
    const syncNow = findSyncButton(root.root);

    act(() => {
      (syncNow.props.onPress as () => void)();
    });
    const options = triggerSync.mutate.mock.calls.at(-1)?.[1] as { onSuccess: () => void };
    act(() => {
      options.onSuccess();
      root.update(dashboardTree());
    });

    // The 202 accepts the command, so the run is still going: a cached empty
    // answer that predates the submit cannot end the progress state.
    expect(syncDisabled(root.root)).toBe(true);

    act(() => {
      syncActivity.updatedAt = Date.now() + 1000;
      root.update(dashboardTree());
    });

    expect(syncDisabled(root.root)).toBe(false);
  });
  it('renders the translated ambiguous copy under ja and keeps the control retryable', async () => {
    await i18n.changeLanguage('ja');
    try {
      triggerSync.isError = true;
      triggerSync.error = mapSecuritySyncOperationError(new Error(SECURITY_AMBIGUOUS_MESSAGE));
      const root = renderScreen();

      expect(syncDisabled(root.root)).toBe(false);
      expect(renderedTexts(root.root)).toContain(i18n.t('securityAgent.mutations.ambiguous'));
      expect(renderedTexts(root.root)).not.toContain(SECURITY_AMBIGUOUS_MESSAGE);
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('disables the sync control and shows configuration-specific copy after a missing-configuration error', () => {
    triggerSync.isError = true;
    triggerSync.error = mapSecuritySyncOperationError(new Error(CONFIGURATION_ERROR_MESSAGE));
    const root = renderScreen();

    expect(syncDisabled(root.root)).toBe(true);
    expect(renderedTexts(root.root)).toContain(CONFIGURATION_COPY);
    // The raw server message is replaced by the state-specific copy.
    expect(renderedTexts(root.root)).not.toContain(CONFIGURATION_ERROR_MESSAGE);
  });

  it('disables the sync control and shows the error copy after another non-retryable error', () => {
    triggerSync.isError = true;
    triggerSync.error = mapSecuritySyncOperationError(new Error(PERSISTENCE_FAILED_MESSAGE));
    const root = renderScreen();

    expect(syncDisabled(root.root)).toBe(true);
    expect(renderedTexts(root.root)).toContain(PERSISTENCE_FAILED_MESSAGE);
  });

  it('disables the sync control while a sync is pending', () => {
    triggerSync.isPending = true;
    const root = renderScreen();

    expect(syncDisabled(root.root)).toBe(true);
  });

  it('offers a retry beside a retryable failure and resubmits the current intent', () => {
    triggerSync.isError = true;
    triggerSync.error = mapSecuritySyncOperationError(
      new Error(SECURITY_SERVICE_UNAVAILABLE_MESSAGE)
    );
    const root = renderScreen();

    expect(syncFailureActions(root.root)).toHaveLength(1);
    expect(syncFailureActions(root.root)[0]?.props.loading).toBe(false);

    pressSyncRetry(root.root);

    expect(triggerSync.mutate).toHaveBeenCalledWith(
      { repoFullName: undefined },
      expect.objectContaining({ onSuccess: expect.any(Function) })
    );
  });

  it('retries the intent that failed, not the filter selected since', () => {
    outbox.needsReconcile = [
      {
        operationKey: 'kilo-repo-key',
        fingerprint: 'sync:kilo/repo',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      },
    ];
    triggerSync.isError = true;
    triggerSync.error = mapSecuritySyncOperationError(
      new Error(SECURITY_SERVICE_UNAVAILABLE_MESSAGE)
    );
    const root = renderScreen();

    act(() => {
      retryCards.cards.find(card => card.lastError === RECONCILE_COPY)?.onRetry?.();
    });
    pressSyncRetry(root.root);

    // The card's retry stored the reconcile intent; the inline retry replays it
    // rather than the (unset) repository filter the screen shows now.
    expect(triggerSync.mutate).toHaveBeenLastCalledWith(
      { repoFullName: 'kilo/repo', operationKey: 'kilo-repo-key' },
      expect.objectContaining({ onSuccess: expect.any(Function) })
    );
  });

  it('hides a reconcile row while a sync is in flight, and brings it back after', () => {
    outbox.needsReconcile = [
      {
        operationKey: 'kilo-repo-key',
        fingerprint: 'sync:kilo/repo',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      },
    ];
    const root = renderScreen();
    expect(retryCards.cards.map(card => card.lastError)).toContain(RECONCILE_COPY);

    // A run is under way, so the row's "may not have completed" copy and its
    // same-key retry would contradict the progress state and collide with it.
    retryCards.cards = [];
    act(() => {
      syncActivity.syncRunning = true;
      syncActivity.updatedAt = Date.now();
      root.update(dashboardTree());
    });
    expect(retryCards.cards.map(card => card.lastError)).not.toContain(RECONCILE_COPY);

    // The run ended: an unfinished row is still the reader's to reconcile.
    retryCards.cards = [];
    act(() => {
      syncActivity.syncRunning = false;
      syncActivity.updatedAt = Date.now() + 1000;
      root.update(dashboardTree());
    });
    expect(retryCards.cards.map(card => card.lastError)).toContain(RECONCILE_COPY);
  });

  it('keeps the failure and reports progress on the retry while it runs', () => {
    triggerSync.isError = true;
    triggerSync.error = mapSecuritySyncOperationError(
      new Error(SECURITY_SERVICE_UNAVAILABLE_MESSAGE)
    );
    const root = renderScreen();
    pressSyncRetry(root.root);
    // A new attempt clears the mutation's error before it settles.
    act(() => {
      triggerSync.isError = false;
      triggerSync.isPending = true;
      triggerSync.error = null;
      root.update(dashboardTree());
    });

    expect(syncFailureActions(root.root)).toHaveLength(1);
    expect(syncFailureActions(root.root)[0]?.props.loading).toBe(true);
    expect(renderedTexts(root.root)).toContain(
      i18n.t('securityAgent.mutations.serviceUnavailable')
    );
    // The pressed control keeps its own spinner visible, and the sentence it is
    // retrying steps back so it does not read as a fresh failure.
    expect(syncFailureActions(root.root)[0]?.props.className).toContain('opacity-100');
    const message = root.root.findAll(
      n =>
        typeof n.type === 'string' &&
        (n.type as string) === 'Text' &&
        n.props.children === i18n.t('securityAgent.mutations.serviceUnavailable')
    )[0];
    expect(message?.props.className).toContain('text-warn');
  });

  it('drops the failure row once a retry succeeds', () => {
    triggerSync.isError = true;
    triggerSync.error = mapSecuritySyncOperationError(
      new Error(SECURITY_SERVICE_UNAVAILABLE_MESSAGE)
    );
    const root = renderScreen();
    pressSyncRetry(root.root);
    const options = triggerSync.mutate.mock.calls.at(-1)?.[1] as { onSuccess: () => void };
    act(() => {
      triggerSync.isError = false;
      triggerSync.isPending = false;
      triggerSync.error = null;
      options.onSuccess();
      root.update(dashboardTree());
    });

    expect(syncFailureActions(root.root)).toHaveLength(0);
    expect(renderedTexts(root.root)).not.toContain(
      i18n.t('securityAgent.mutations.serviceUnavailable')
    );
  });

  it('offers no retry for a terminal failure', () => {
    triggerSync.isError = true;
    triggerSync.error = mapSecuritySyncOperationError(new Error(CONFIGURATION_ERROR_MESSAGE));
    const root = renderScreen();

    expect(syncFailureActions(root.root)).toHaveLength(0);
  });

  it('names a rejection with no repository in scope and opens the repository picker', () => {
    triggerSync.isError = true;
    triggerSync.error = preconditionError('security_sync_no_repositories');
    const root = renderScreen();

    expect(syncDisabledStates(root.root)).toEqual([true]);
    expect(renderedTexts(root.root)).toContain(
      i18n.t('securityAgent.mutations.syncNoRepositories')
    );
    expect(renderedTexts(root.root)).not.toContain(i18n.t('securityAgent.mutations.actionBlocked'));
    expect(renderedTexts(root.root)).toContain(
      i18n.t('securityAgent.dashboard.manageRepositories')
    );

    pressSyncRetry(root.root);

    expect(router.push).toHaveBeenCalledWith('/security/personal/settings/repositories');
    expect(manageAccess.handlePress).not.toHaveBeenCalled();
  });

  // A member cannot change repository policy: the repositories screen disables
  // every mode row for them. The rejection must name who can connect
  // repositories instead of telling them to choose, and offer nothing to press.
  it('names who can connect repositories for a reader who cannot change them', () => {
    capability.status = 'denied';
    triggerSync.isError = true;
    triggerSync.error = preconditionError('security_sync_no_repositories');
    const root = renderScreen('org_123');

    expect(renderedTexts(root.root)).toContain(
      i18n.t('securityAgent.mutations.syncNoRepositoriesNoManage')
    );
    expect(renderedTexts(root.root)).not.toContain(
      i18n.t('securityAgent.mutations.syncNoRepositories')
    );
    expect(renderedTexts(root.root)).not.toContain(
      i18n.t('securityAgent.dashboard.manageRepositories')
    );
    expect(syncFailureActions(root.root)).toHaveLength(0);
    expect(router.push).not.toHaveBeenCalled();
  });

  // The SLA card's repositories link is the dashboard's other route into the
  // same screen, so a reader who cannot change the policy loses it too.
  it('leaves the SLA card repository link off for a reader who cannot change them', () => {
    capability.status = 'denied';
    const root = renderScreen('org_123');

    expect(renderedTexts(root.root)).not.toContain(
      i18n.t('securityAgent.dashboard.manageRepositories')
    );
  });

  // The role read decides the sentence. Before it settles the manager copy
  // stays, because telling a real manager they cannot manage would be wrong.
  it('keeps the manager sentence while the role read is unresolved', () => {
    capability.status = 'loading';
    triggerSync.isError = true;
    triggerSync.error = preconditionError('security_sync_no_repositories');
    const root = renderScreen('org_123');

    expect(renderedTexts(root.root)).toContain(
      i18n.t('securityAgent.mutations.syncNoRepositories')
    );
    expect(renderedTexts(root.root)).toContain(
      i18n.t('securityAgent.dashboard.manageRepositories')
    );
  });

  it('names a repository outside the integration and hands the reader to the GitHub App page', () => {
    triggerSync.isError = true;
    triggerSync.error = mapSecuritySyncOperationError(
      Object.assign(new Error('Repository not found in your GitHub integration'), {
        data: { code: 'FORBIDDEN', upstreamCode: 'security_github_repository_not_found' },
      })
    );
    const root = renderScreen();

    expect(syncDisabledStates(root.root)).toEqual([true]);
    expect(renderedTexts(root.root)).toContain(
      i18n.t('securityAgent.commandFailure.repositoryUnavailable')
    );
    expect(renderedTexts(root.root)).not.toContain(i18n.t('securityAgent.mutations.actionBlocked'));
    expect(renderedTexts(root.root)).toContain(i18n.t('securityAgent.repositories.manageAccess'));

    pressSyncRetry(root.root);

    expect(manageAccess.handlePress).toHaveBeenCalledTimes(1);
    expect(router.push).not.toHaveBeenCalled();
  });

  it('names a broken GitHub connection and hands the reader to the GitHub App page', () => {
    triggerSync.isError = true;
    triggerSync.error = preconditionError('security_sync_missing_permission');
    const root = renderScreen();

    expect(renderedTexts(root.root)).toContain(
      i18n.t('securityAgent.mutations.syncMissingPermission')
    );
    expect(renderedTexts(root.root)).toContain(i18n.t('securityAgent.repositories.manageAccess'));

    pressSyncRetry(root.root);

    expect(manageAccess.handlePress).toHaveBeenCalledTimes(1);
    expect(router.push).not.toHaveBeenCalled();
  });

  it('lets the sync control work again when the dashboard regains focus after a rejection', () => {
    triggerSync.isError = true;
    triggerSync.error = preconditionError('security_sync_no_repositories');
    const root = renderScreen();
    expect(syncDisabledStates(root.root)).toEqual([true]);

    // Returning from the settings screen: a changed repository selection is a
    // new intent, so the rejection that described the old one no longer holds.
    act(() => {
      focusEffect.effect?.();
    });
    expect(triggerSync.reset).toHaveBeenCalledTimes(1);

    act(() => {
      triggerSync.isError = false;
      triggerSync.error = null;
      root.update(dashboardTree('personal'));
    });

    expect(syncDisabledStates(root.root)).toEqual([false]);
    expect(renderedTexts(root.root)).not.toContain(
      i18n.t('securityAgent.mutations.syncNoRepositories')
    );
  });

  it('lets the sync control work again when the GitHub handoff returns', () => {
    triggerSync.isError = true;
    triggerSync.error = preconditionError('security_sync_integration_inactive');
    const root = renderScreen();
    expect(syncDisabledStates(root.root)).toEqual([true]);

    act(() => {
      manageAccess.onReturn?.(true);
    });
    expect(triggerSync.reset).toHaveBeenCalledTimes(1);

    act(() => {
      triggerSync.isError = false;
      triggerSync.error = null;
      root.update(dashboardTree('personal'));
    });

    expect(syncDisabledStates(root.root)).toEqual([false]);
  });

  it('keeps the precondition copy when the GitHub handoff never opened a page', () => {
    triggerSync.isError = true;
    triggerSync.error = preconditionError('security_sync_integration_inactive');
    const root = renderScreen();

    act(() => {
      manageAccess.onReturn?.(false);
    });

    expect(triggerSync.reset).not.toHaveBeenCalled();
    expect(syncDisabledStates(root.root)).toEqual([true]);
    expect(renderedTexts(root.root)).toContain(
      i18n.t('securityAgent.mutations.syncIntegrationInactive')
    );
  });

  it('keeps the controls down on focus for a terminal failure that is not a precondition', () => {
    triggerSync.isError = true;
    triggerSync.error = mapSecuritySyncOperationError(new Error(CONFIGURATION_ERROR_MESSAGE));
    const root = renderScreen();

    act(() => {
      focusEffect.effect?.();
    });

    expect(triggerSync.reset).not.toHaveBeenCalled();
    expect(syncDisabledStates(root.root)).toEqual([true]);
  });

  it('clears a precondition rejection when the scope changes in place', () => {
    triggerSync.isError = true;
    triggerSync.error = preconditionError('security_sync_no_repositories');
    const root = renderScreen();
    expect(syncDisabledStates(root.root)).toEqual([true]);
    expect(triggerSync.reset).not.toHaveBeenCalled();

    act(() => {
      root.update(dashboardTree('org_123'));
    });
    expect(triggerSync.reset).toHaveBeenCalledTimes(1);

    act(() => {
      triggerSync.isError = false;
      triggerSync.error = null;
      root.update(dashboardTree('org_123'));
    });

    expect(syncDisabledStates(root.root)).toEqual([false]);
  });

  it('clears a precondition rejection when the account changes in place', () => {
    triggerSync.isError = true;
    triggerSync.error = preconditionError('security_sync_no_repositories');
    const root = renderScreen();
    expect(syncDisabledStates(root.root)).toEqual([true]);
    expect(triggerSync.reset).not.toHaveBeenCalled();

    act(() => {
      currentUser.userId = 'user-2';
      root.update(dashboardTree('personal'));
    });
    expect(triggerSync.reset).toHaveBeenCalledTimes(1);
  });

  it('keeps the last risk breakdown on screen while a sync failure is shown', () => {
    const stats = statsFixture();
    stats.sla.overall = { total: 3, withinSla: 2, overdue: 1 };
    dashboardStats.data = stats;
    triggerSync.isError = true;
    triggerSync.error = mapSecuritySyncOperationError(
      new Error(SECURITY_SERVICE_UNAVAILABLE_MESSAGE)
    );
    renderScreen();

    expect(sectionsProps.props.at(-1)?.data).toBe(stats);
  });

  it('submits the sync through the header control with the current repo filter', () => {
    const root = renderScreen();
    const syncNow = findSyncButton(root.root);

    act(() => {
      (syncNow.props.onPress as () => void)();
    });

    expect(triggerSync.mutate).toHaveBeenCalledWith(
      { repoFullName: undefined },
      expect.objectContaining({ onSuccess: expect.any(Function) })
    );
  });
});

describe('DashboardScreen repository card with an empty grant', () => {
  beforeEach(() => {
    capability.status = 'allowed';
    capability.canManage = false;
    repositories.isLoading = false;
    repositories.isError = false;
    repositories.data = [];
    lastSync.isPending = false;
    lastSync.data = undefined;
    config.data = { slaEnabled: true, repositorySelectionMode: 'all' };
    dashboardStats.isPending = false;
    // The dashboard stats always carry repository health; the field decides
    // whether the repository card can show its own empty state.
    dashboardStats.data = statsFixture();
    sharedMetrics.build.mockReturnValue([]);
    sectionsProps.props = [];
    router.push.mockClear();
    manageAccess.handlePress.mockClear();
    manageAccess.pending = false;
  });

  // A grant that holds nothing leaves the repository card with no data and no
  // way to fix it from here. A manager's step is the repository settings, where
  // the policy and the picker both live.
  it('hands an empty grant its step to the repository settings', () => {
    renderScreen('org_123');
    const props = sectionsProps.props.at(-1);

    expect(props?.emptyGrant).toBe(true);
    expect(props?.emptyGrantAction?.label).toBe(
      i18n.t('securityAgent.dashboard.manageRepositories')
    );

    act(() => {
      props?.emptyGrantAction?.handlePress();
    });

    expect(router.push).toHaveBeenCalledWith('/security/org_123/settings/repositories');
    expect(manageAccess.handlePress).not.toHaveBeenCalled();
  });

  // A member cannot change repository policy, so the settings screen would only
  // tell them so. Their step is the GitHub App page, where the grant itself is
  // widened — the same control the repositories screen offers them in this state.
  it('hands a reader who cannot change the policy to the GitHub App page', () => {
    capability.status = 'denied';
    const root = renderScreen('org_123');
    const props = sectionsProps.props.at(-1);

    expect(props?.emptyGrantAction?.label).toBe(i18n.t('securityAgent.repositories.manageAccess'));
    expect(renderedTexts(root.root)).not.toContain(
      i18n.t('securityAgent.dashboard.manageRepositories')
    );

    act(() => {
      props?.emptyGrantAction?.handlePress();
    });

    expect(manageAccess.handlePress).toHaveBeenCalledTimes(1);
    expect(router.push).not.toHaveBeenCalled();
  });

  // A grant that holds repositories has no grant to fix: nothing is pending but
  // the first sync, so the card keeps its own pending copy and no step.
  it('leaves a grant that holds repositories without a step', () => {
    repositories.data = [{ fullName: 'kilo/repo' }];
    renderScreen('org_123');
    const props = sectionsProps.props.at(-1);

    expect(props?.emptyGrant).toBe(false);
    expect(props?.emptyGrantAction).toBeNull();
  });

  // An unsettled role read keeps the manager path, as the sync rejection does:
  // telling a real manager they cannot manage would be wrong.
  it('keeps the manager step while the role read has not settled', () => {
    capability.status = 'loading';
    renderScreen('org_123');

    expect(sectionsProps.props.at(-1)?.emptyGrantAction?.label).toBe(
      i18n.t('securityAgent.dashboard.manageRepositories')
    );
  });

  // The repository card below carries the step out of the empty grant, so the
  // SLA card's link to the same screen would offer one destination twice: the
  // screen's own rule against repeating an affordance sends it back.
  it('leaves the same destination to the repository card on an empty grant', () => {
    const root = renderScreen('org_123');

    expect(renderedTexts(root.root)).not.toContain(
      i18n.t('securityAgent.dashboard.manageRepositories')
    );
  });

  it('keeps the SLA card link while the grant holds repositories', () => {
    repositories.data = [{ fullName: 'kilo/repo' }];
    const root = renderScreen('org_123');

    expect(renderedTexts(root.root)).toContain(
      i18n.t('securityAgent.dashboard.manageRepositories')
    );
  });

  // The repository card renders only once the sync-status read settles, so
  // taking this link away before then would leave a screen with an empty grant
  // and nothing to press.
  it('keeps the SLA card link until the card that carries the step can render', () => {
    lastSync.isPending = true;
    lastSync.data = undefined;
    dashboardStats.isPending = false;
    dashboardStats.data = statsFixture();
    const root = renderScreen('org_123');

    expect(renderedTexts(root.root)).toContain(
      i18n.t('securityAgent.dashboard.manageRepositories')
    );
  });

  // A grant narrowed after a sync leaves the card listing the findings already
  // stored, where it shows no step. The link is the shortcut a manager keeps.
  it('keeps the SLA card link when stored findings outlive the emptied grant', () => {
    dashboardStats.data = statsFixture({ repoHealth: [{ repoFullName: 'kilo/repo' }] });
    const root = renderScreen('org_123');

    expect(renderedTexts(root.root)).toContain(
      i18n.t('securityAgent.dashboard.manageRepositories')
    );
  });
});

describe('DashboardScreen capability recovery', () => {
  beforeEach(() => {
    capability.status = 'allowed';
    settingsRecovery.isRetrying = false;
    settingsRecovery.retry.mockClear();
    recoveryStatus.renders = [];
  });

  it('surfaces a failed role read with Retry instead of only dropping the controls', () => {
    // The entry renders this dashboard from the cached config without waiting for
    // the role read, so a manager whose read failed must be told why the audit
    // action is missing rather than reading it as lost access.
    capability.status = 'error';
    renderScreen();

    expect(recoveryStatus.renders).toHaveLength(1);
    expect(recoveryStatus.renders[0]?.message).toBe(
      i18n.t('securityAgent.settingsOverview.couldNotLoadPermissions')
    );
    act(() => recoveryStatus.renders[0]?.onRetry());
    expect(settingsRecovery.retry).toHaveBeenCalledTimes(1);
  });

  it('stays silent once the role read resolves', () => {
    renderScreen();
    expect(recoveryStatus.renders).toHaveLength(0);
  });
});

describe('DashboardScreen repository filter sheet', () => {
  beforeEach(() => {
    repositories.isLoading = false;
    repositories.isError = false;
    repositories.data = [];
    repositories.refetch.mockReset();
    repositories.refetch.mockResolvedValue({ isError: false });
    // handleRefresh destructures { isError } from every refetch result.
    dashboardStats.refetch.mockReset();
    dashboardStats.refetch.mockResolvedValue({ isError: false });
    lastSync.refetch.mockReset();
    lastSync.refetch.mockResolvedValue({ isError: false });
    config.data = { slaEnabled: true };
    inScopeRepos.repos = [];
    sheet.show.mockClear();
    retryCards.cards = [];
  });

  it('opens the themed sheet with the repository options from the filter control', () => {
    const root = renderScreen();
    const filter = findFilterControl(root.root);

    act(() => {
      (filter.props.onPress as () => void)();
    });

    expect(sheet.show).toHaveBeenCalledTimes(1);
    expect(sheet.show).toHaveBeenCalledWith(
      {
        ...themedSheetOptions,
        options: ['All repositories', 'Cancel'],
        cancelButtonIndex: 1,
      },
      expect.any(Function)
    );
  });

  it('disables the filter control while repositories are loading', () => {
    repositories.isLoading = true;
    const root = renderScreen();
    const filter = findFilterControl(root.root);

    expect(filter.props.disabled).toBe(true);
  });

  // The settings overview names a settled empty grant "No repositories", and
  // this row labels the same scope one tap away: claiming every repository here
  // would contradict the row above it and send the reader looking for scans
  // that cannot run.
  it('names a settled empty grant instead of claiming every repository', () => {
    config.data = { slaEnabled: true, repositorySelectionMode: 'all' };
    const root = renderScreen('org_123');
    const filter = findFilterControl(root.root);

    expect(renderedTexts(root.root)).toContain(i18n.t('securityAgent.repositories.noRepositories'));
    expect(renderedTexts(root.root)).not.toContain(i18n.t('common.allRepositories'));
    // Nothing in scope leaves no filter to open: its only option would be the
    // scope it cannot offer.
    expect(filter.props.disabled).toBe(true);
  });

  it('keeps the every-repository label while the grant read has not settled', () => {
    config.data = { slaEnabled: true, repositorySelectionMode: 'all' };
    repositories.isLoading = true;
    const root = renderScreen('org_123');

    expect(renderedTexts(root.root)).toContain(i18n.t('common.allRepositories'));
  });

  it('keeps the every-repository label while the grant holds repositories', () => {
    config.data = { slaEnabled: true, repositorySelectionMode: 'all' };
    repositories.data = [{ fullName: 'kilo/repo' }];
    const root = renderScreen('org_123');

    expect(renderedTexts(root.root)).toContain(i18n.t('common.allRepositories'));
    expect(findFilterControl(root.root).props.disabled).toBe(false);
  });

  // A filter applied while the repository was in scope outlives the grant that
  // allowed it. The row would name a repository this dashboard can no longer
  // show, and the sheet that clears the filter is the control the empty scope
  // closes, so the filter has to drop by itself.
  it('drops a filter whose repository left the settled scope', () => {
    config.data = { slaEnabled: true, repositorySelectionMode: 'all' };
    repositories.data = [{ fullName: 'kilo/repo' }];
    inScopeRepos.repos = [{ fullName: 'kilo/repo' }];
    const root = renderScreen('org_123');

    act(() => {
      (findFilterControl(root.root).props.onPress as () => void)();
    });
    const chooseRepository = sheet.show.mock.calls.at(-1)?.[1] as (index?: number) => void;
    act(() => {
      chooseRepository(1);
    });
    expect(renderedTexts(root.root)).toContain('kilo/repo');

    // The grant narrows out of band: the settled answer no longer holds it.
    repositories.data = [];
    inScopeRepos.repos = [];
    act(() => {
      root.update(dashboardTree('org_123'));
    });

    expect(renderedTexts(root.root)).not.toContain('kilo/repo');
    expect(renderedTexts(root.root)).toContain(i18n.t('securityAgent.repositories.noRepositories'));
    expect(findFilterControl(root.root).props.disabled).toBe(true);
  });

  it('renders a retryable card for a failed repositories fetch and retries on tap', () => {
    repositories.isError = true;
    const root = renderScreen();
    const filter = findFilterControl(root.root);

    expect(filter.props.disabled).toBe(true);
    expect(retryCards.cards).toHaveLength(1);
    expect(retryCards.cards[0]?.retryable).toBe(true);
    expect(retryCards.cards[0]?.lastError).toBe('Could not load repositories');

    act(() => {
      retryCards.cards[0]?.onRetry?.();
    });

    expect(repositories.refetch).toHaveBeenCalledTimes(1);
  });

  it('re-enables the filter control and drops the card once the refetch succeeds', () => {
    repositories.isError = true;
    renderScreen();
    expect(retryCards.cards).toHaveLength(1);

    repositories.isError = false;
    repositories.data = [{ fullName: 'kilo/repo' }];
    retryCards.cards = [];
    const root = renderScreen();
    const filter = findFilterControl(root.root);

    expect(filter.props.disabled).toBe(false);
    expect(retryCards.cards).toHaveLength(0);
  });

  it('retries the repositories query on pull-to-refresh', async () => {
    renderScreen();
    const refreshControl = tabScreen.refreshControl as ReactElement<{ onRefresh: () => void }>;

    await act(async () => {
      refreshControl.props.onRefresh();
      await Promise.resolve();
    });

    expect(repositories.refetch).toHaveBeenCalledTimes(1);
  });
});

describe('buildLocalizedMetrics', () => {
  it('localizes every metric branch and its structured values', async () => {
    await i18n.changeLanguage('de');
    const data: Parameters<typeof buildLocalizedMetrics>[0] = {
      analysis: {
        total: 1234,
        exploitable: 2,
        needsReview: 3,
        triageComplete: 1,
        analyzing: 1,
        notAnalyzed: 1,
        failed: 1,
      },
      severity: { critical: 2, high: 3, medium: 1, low: 0 },
      sla: {
        overall: { total: 10, withinSla: 7, overdue: 5 },
        bySeverity: {
          critical: { overdue: 1 },
          high: { overdue: 2 },
          medium: { overdue: 1 },
          low: { overdue: 1 },
        },
        dueSoon: { total: 4, exploitable: 2 },
        untrackedCount: 5,
      },
    };

    sharedMetrics.build.mockReturnValueOnce(
      ['openFindings', 'exploitable', 'needsReview', 'analysisIncomplete'].map(id =>
        dashboardMetric(id)
      )
    );
    const analysisMetrics = buildLocalizedMetrics(data, false);
    sharedMetrics.build.mockReturnValueOnce(
      ['slaCompliance', 'deadlinePassed', 'dueSoon', 'noDeadline'].map(id => dashboardMetric(id))
    );
    const slaMetrics = buildLocalizedMetrics(data, true);

    expect([...analysisMetrics, ...slaMetrics].map(item => item.id)).toEqual([
      'openFindings',
      'exploitable',
      'needsReview',
      'analysisIncomplete',
      'slaCompliance',
      'deadlinePassed',
      'dueSoon',
      'noDeadline',
    ]);
    expect(analysisMetrics[0]?.value).toBe('1.234');
    // The open-findings and overdue tiles both break the medium and low counts
    // into one bucket, so every part of the tile's number is named.
    expect(analysisMetrics[0]?.detail).toBe('2 kritisch, 3 hoch, 1 mittel und niedrig');
    expect(slaMetrics[1]?.detail).toBe('1 kritisch, 2 hoch, 2 mittel und niedrig');
    expect(slaMetrics[0]?.value).toMatch(/^70[\s\u00A0\u202F]*%$/);
    expect(analysisMetrics.every(item => item.label.length > 0 && item.detail.length > 0)).toBe(
      true
    );
    expect(slaMetrics.every(item => item.label.length > 0 && item.detail.length > 0)).toBe(true);
    await i18n.changeLanguage('en');
  });

  it('keeps the numeric slot a dash while no deadline is tracked', () => {
    const data: Parameters<typeof buildLocalizedMetrics>[0] = {
      analysis: {
        total: 0,
        exploitable: 0,
        needsReview: 0,
        triageComplete: 0,
        analyzing: 0,
        notAnalyzed: 0,
        failed: 0,
      },
      severity: { critical: 0, high: 0, medium: 0, low: 0 },
      sla: {
        overall: { total: 0, withinSla: 0, overdue: 0 },
        bySeverity: {
          critical: { overdue: 0 },
          high: { overdue: 0 },
          medium: { overdue: 0 },
          low: { overdue: 0 },
        },
        dueSoon: { total: 0, exploitable: 0 },
        untrackedCount: 0,
      },
    };

    sharedMetrics.build.mockReturnValueOnce(['slaCompliance'].map(id => dashboardMetric(id)));
    const [compliance] = buildLocalizedMetrics(data, true);

    expect(compliance?.value).toBe('—');
    expect(compliance?.detail).toBe(i18n.t('securityAgent.dashboardMetrics.noDeadlineData'));
  });

  it('reports no measurement instead of a clean result while nothing is recorded', () => {
    const data: Parameters<typeof buildLocalizedMetrics>[0] = {
      analysis: {
        total: 0,
        exploitable: 0,
        needsReview: 0,
        triageComplete: 0,
        analyzing: 0,
        notAnalyzed: 0,
        failed: 0,
      },
      severity: { critical: 0, high: 0, medium: 0, low: 0 },
      sla: {
        overall: { total: 0, withinSla: 0, overdue: 0 },
        bySeverity: {
          critical: { overdue: 0 },
          high: { overdue: 0 },
          medium: { overdue: 0 },
          low: { overdue: 0 },
        },
        dueSoon: { total: 0, exploitable: 0 },
        untrackedCount: 0,
      },
    };

    sharedMetrics.build.mockReturnValueOnce(
      ['openFindings', 'slaCompliance', 'noDeadline'].map(id => dashboardMetric(id))
    );
    const metrics = buildLocalizedMetrics(data, true, true);

    // Zero counts and the line that read the zeros as a clean report both
    // became a dash; the filter row above the tiles names the absent sync once,
    // so a tile keeps no detail line to repeat it.
    expect(metrics.map(metric => metric.value)).toEqual(['—', '—', '—']);
    expect(metrics.map(metric => metric.detail)).toEqual(['', '', '']);
    expect(metrics.every(metric => metric.tone === 'neutral')).toBe(true);
  });

  it('omits the medium & low bucket while no medium or low finding is counted', () => {
    const data: Parameters<typeof buildLocalizedMetrics>[0] = {
      analysis: {
        total: 4,
        exploitable: 0,
        needsReview: 0,
        triageComplete: 0,
        analyzing: 0,
        notAnalyzed: 0,
        failed: 0,
      },
      severity: { critical: 2, high: 3, medium: 0, low: 0 },
      sla: {
        overall: { total: 10, withinSla: 7, overdue: 3 },
        bySeverity: {
          critical: { overdue: 1 },
          high: { overdue: 2 },
          medium: { overdue: 0 },
          low: { overdue: 0 },
        },
        dueSoon: { total: 0, exploitable: 0 },
        untrackedCount: 0,
      },
    };

    sharedMetrics.build.mockReturnValueOnce(
      ['openFindings', 'exploitable', 'needsReview', 'analysisIncomplete'].map(id =>
        dashboardMetric(id)
      )
    );
    const analysisMetrics = buildLocalizedMetrics(data, false);
    sharedMetrics.build.mockReturnValueOnce(
      ['slaCompliance', 'deadlinePassed', 'dueSoon', 'noDeadline'].map(id => dashboardMetric(id))
    );
    const slaMetrics = buildLocalizedMetrics(data, true);

    expect(analysisMetrics[0]?.detail).toBe('2 critical, 3 high');
    expect(slaMetrics[1]?.detail).toBe('1 critical, 2 high');
  });

  it('shows the placeholder dash for an unmeasured SLA compliance', () => {
    const data: Parameters<typeof buildLocalizedMetrics>[0] = {
      analysis: {
        total: 3,
        exploitable: 1,
        needsReview: 1,
        triageComplete: 1,
        analyzing: 0,
        notAnalyzed: 0,
        failed: 0,
      },
      severity: { critical: 1, high: 1, medium: 0, low: 0 },
      sla: {
        overall: { total: 0, withinSla: 0, overdue: 0 },
        bySeverity: {
          critical: { overdue: 0 },
          high: { overdue: 0 },
          medium: { overdue: 0 },
          low: { overdue: 0 },
        },
        dueSoon: { total: 0, exploitable: 0 },
        untrackedCount: 3,
      },
    };

    sharedMetrics.build.mockReturnValueOnce([dashboardMetric('slaCompliance')]);
    const [compliance] = buildLocalizedMetrics(data, true);

    // The value slot carries a placeholder a reader can scan past, never a
    // sentence set in the numeric style; the detail line says what is missing.
    expect(compliance?.value).toBe('—');
    expect(compliance?.detail).toBe(i18n.t('securityAgent.dashboardMetrics.noDeadlineData'));
  });

  it('agrees a pt-BR breakdown with each of its three numbers', async () => {
    await i18n.changeLanguage('pt-BR');
    const data: Parameters<typeof buildLocalizedMetrics>[0] = {
      analysis: {
        total: 2,
        exploitable: 0,
        needsReview: 0,
        triageComplete: 0,
        analyzing: 0,
        notAnalyzed: 0,
        failed: 0,
      },
      severity: { critical: 1, high: 0, medium: 1, low: 0 },
      sla: {
        overall: { total: 2, withinSla: 0, overdue: 2 },
        bySeverity: {
          critical: { overdue: 1 },
          high: { overdue: 0 },
          medium: { overdue: 1 },
          low: { overdue: 0 },
        },
        dueSoon: { total: 0, exploitable: 0 },
        untrackedCount: 0,
      },
    };

    sharedMetrics.build.mockReturnValueOnce(
      ['openFindings', 'exploitable', 'needsReview', 'analysisIncomplete'].map(id =>
        dashboardMetric(id)
      )
    );
    const analysisMetrics = buildLocalizedMetrics(data, false);
    sharedMetrics.build.mockReturnValueOnce(
      ['slaCompliance', 'deadlinePassed', 'dueSoon', 'noDeadline'].map(id => dashboardMetric(id))
    );
    const slaMetrics = buildLocalizedMetrics(data, true);

    expect(analysisMetrics[0]?.detail).toBe('1 crítico, 0 de nível alto, 1 média/baixa');
    expect(slaMetrics[1]?.detail).toBe('1 crítico, 0 de nível alto, 1 média/baixa');
    await i18n.changeLanguage('en');
  });
});

describe('DashboardScreen dismiss failure card states', () => {
  beforeEach(() => {
    dismissFailures.failures = [];
    dismissFailures.clear.mockClear();
    dismissFailures.refresh.mockClear();
    outbox.needsReconcile = [];
    outbox.remove.mockClear();
    outbox.refresh.mockClear();
    retryCards.cards = [];
    focusEffect.effect = undefined;
    focusEffect.mountCalls = 0;
    focusLifecycle.isFocused = true;
  });

  it('renders no retry card when there are no failed dismissals (empty)', () => {
    dismissFailures.failures = [];
    renderScreen();

    expect(retryCards.cards).toHaveLength(0);
  });

  it('renders a retry card with the error and Retry for a retryable failure', () => {
    dismissFailures.failures = [
      { findingId: 'f1', lastError: 'Network error', lastErrorKey: null, retryable: true },
    ];
    renderScreen();

    expect(retryCards.cards).toHaveLength(1);
    expect(retryCards.cards[0]?.lastError).toBe('Network error');
    expect(retryCards.cards[0]?.retryable).toBe(true);
  });

  it('renders a retry card with the error and no Retry for a non-retryable failure', () => {
    dismissFailures.failures = [
      {
        findingId: 'f1',
        lastError: 'Security service is not configured',
        lastErrorKey: null,
        retryable: false,
      },
    ];
    renderScreen();

    expect(retryCards.cards).toHaveLength(1);
    expect(retryCards.cards[0]?.lastError).toBe('Security service is not configured');
    expect(retryCards.cards[0]?.retryable).toBe(false);
  });

  it.each([
    ['marker with retryable false', SECURITY_LEDGER_PERSISTENCE_FAILED_MESSAGE, false],
    ['legacy null retryable', 'Network error', null],
  ] as const)('matches the sheet retry rule for a %s failure', (_label, lastError, retryable) => {
    dismissFailures.failures = [{ findingId: 'f1', lastError, lastErrorKey: null, retryable }];
    renderScreen();

    expect(retryCards.cards[0]?.retryable).toBe(true);
  });

  it('drops the card after accept by clearing the failure', () => {
    dismissFailures.failures = [
      { findingId: 'f1', lastError: 'boom', lastErrorKey: null, retryable: true },
    ];
    renderScreen();
    expect(retryCards.cards).toHaveLength(1);

    act(() => {
      retryCards.cards[0]?.onDiscard?.();
    });

    expect(dismissFailures.clear).toHaveBeenCalledWith('f1');
  });

  it('skips the redundant dismissals and outbox refresh on initial focus', () => {
    renderScreen();

    // The focused mount ran the focus effect; only the mount flag kept it
    // from duplicating the hooks' own mount reads.
    expect(focusEffect.mountCalls).toBe(1);
    expect(dismissFailures.refresh).not.toHaveBeenCalled();
    expect(outbox.refresh).not.toHaveBeenCalled();
  });

  it('refreshes on the first focus regain when the dashboard mounted unfocused', () => {
    focusLifecycle.isFocused = false;
    renderScreen();

    expect(dismissFailures.refresh).not.toHaveBeenCalled();
    expect(outbox.refresh).not.toHaveBeenCalled();

    // Deep-linked beneath another route: the screen mounted unfocused, so its
    // first focus callback is a real regain, not the mount focus.
    act(() => {
      focusEffect.effect?.();
    });

    expect(dismissFailures.refresh).toHaveBeenCalledTimes(1);
    expect(outbox.refresh).toHaveBeenCalledTimes(1);
  });

  it('re-reads the failed dismissals on focus regain', () => {
    renderScreen();

    // Returning from the dismiss sheet or settings.
    act(() => {
      focusEffect.effect?.();
    });

    expect(dismissFailures.refresh).toHaveBeenCalledTimes(1);
  });

  it('keeps the focus callback stable across scope changes without refreshing', () => {
    const root = renderScreen();
    const initialEffect = focusEffect.effect;

    act(() => {
      root.update(dashboardTree('org_123'));
    });

    expect(focusEffect.effect).toBe(initialEffect);
    expect(dismissFailures.refresh).not.toHaveBeenCalled();
    expect(outbox.refresh).not.toHaveBeenCalled();

    act(() => {
      focusEffect.effect?.();
    });

    expect(dismissFailures.refresh).toHaveBeenCalledTimes(1);
    expect(outbox.refresh).toHaveBeenCalledTimes(1);
  });
});

describe('DashboardScreen reconcile card states', () => {
  beforeEach(() => {
    dismissFailures.failures = [];
    dismissFailures.clear.mockClear();
    dismissFailures.refresh.mockClear();
    outbox.needsReconcile = [];
    outbox.remove.mockClear();
    outbox.refresh.mockClear();
    retryCards.cards = [];
    focusEffect.effect = undefined;
    focusEffect.mountCalls = 0;
    focusLifecycle.isFocused = true;
    triggerSync.mutate.mockClear();
  });

  it('renders no card when there are no reconcile rows (empty)', () => {
    outbox.needsReconcile = [];
    renderScreen();

    expect(retryCards.cards).toHaveLength(0);
  });

  it('renders a retryable card for a reconcile-first row and does not auto-POST', () => {
    outbox.needsReconcile = [
      {
        operationKey: 'op-1',
        fingerprint: 'fp-1',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      },
    ];
    renderScreen();

    expect(retryCards.cards).toHaveLength(1);
    expect(retryCards.cards[0]?.lastError).toBe(RECONCILE_COPY);
    expect(retryCards.cards[0]?.retryable).toBe(true);
    // A reconcile-first row is never auto-replayed: no POST on render.
    expect(triggerSync.mutate).not.toHaveBeenCalled();
  });

  it('renders no card for a reconcile row from another scope', () => {
    outbox.needsReconcile = [
      {
        operationKey: 'op-1',
        fingerprint: 'fp-1',
        scope: 'other-org',
        input: { repoFullName: 'kilo/repo' },
      },
    ];
    renderScreen();

    expect(retryCards.cards).toHaveLength(0);
  });

  it('re-POSTs with the stored operationKey on retry', () => {
    outbox.needsReconcile = [
      {
        operationKey: 'op-1',
        fingerprint: 'fp-1',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      },
    ];
    renderScreen();

    act(() => {
      retryCards.cards[0]?.onRetry?.();
    });

    expect(triggerSync.mutate).toHaveBeenCalledWith(
      { repoFullName: 'kilo/repo', operationKey: 'op-1' },
      expect.objectContaining({
        onSuccess: expect.any(Function),
        onSettled: expect.any(Function),
      })
    );
  });

  it.each([
    ['null input', null],
    ['primitive input', 'not-an-object'],
    ['array input', []],
    ['non-string repoFullName', { repoFullName: 42 }],
  ])('retries malformed persisted outbox input (%s) without throwing', (_label, input) => {
    outbox.needsReconcile = [
      {
        operationKey: 'op-1',
        fingerprint: 'fp-1',
        scope: 'personal',
        input,
      },
    ];
    renderScreen();

    expect(() => {
      act(() => {
        retryCards.cards[0]?.onRetry?.();
      });
    }).not.toThrow();

    expect(triggerSync.mutate).toHaveBeenCalledWith(
      { repoFullName: undefined, operationKey: 'op-1' },
      expect.objectContaining({
        onSuccess: expect.any(Function),
        onSettled: expect.any(Function),
      })
    );
  });

  it('removes the outbox row on discard', () => {
    outbox.needsReconcile = [
      {
        operationKey: 'op-1',
        fingerprint: 'fp-1',
        scope: 'personal',
        input: { repoFullName: 'kilo/repo' },
      },
    ];
    renderScreen();

    act(() => {
      retryCards.cards[0]?.onDiscard?.();
    });

    expect(outbox.remove).toHaveBeenCalledWith('fp-1');
  });

  it('re-reads the outbox on focus regain', () => {
    renderScreen();

    // Returning from the dismiss sheet or settings.
    act(() => {
      focusEffect.effect?.();
    });

    expect(outbox.refresh).toHaveBeenCalledTimes(1);
  });
});

describe('DashboardScreen pending stats', () => {
  // This scope has recorded findings, so its tiles carry their measured shape.
  const resolvedData = statsFixture({
    analysis: {
      total: 3,
      analyzed: 0,
      exploitable: 0,
      notExploitable: 0,
      triageComplete: 0,
      safeToDismiss: 0,
      needsReview: 1,
      analyzing: 0,
      notAnalyzed: 0,
      failed: 0,
    },
    severity: { critical: 1, high: 1, medium: 0, low: 0 },
    status: { open: 3, fixed: 0, ignored: 0 },
  });

  // A scope that has measured nothing: no finding row at all, so its tiles
  // carry the unmeasured shape even once the stats read has answered.
  const unrecordedData = statsFixture();

  // Each case decides for itself whether the sync-status read has settled.
  beforeEach(() => {
    lastSync.isPending = false;
    lastSync.data = undefined;
    config.data = { slaEnabled: true };
    sectionsProps.props = [];
    sectionsSkeletonProps.props = [];
  });

  /**
   * The line boxes the loading state paints. The placeholder holds the measured
   * shape — three per metric tile — until the stats read says otherwise, so a
   * loading frame carries twelve.
   */
  function skeletonBars(root: I): I[] {
    return root.findAll(n => typeof n.type === 'string' && (n.type as string) === 'Skeleton');
  }

  /** Every view carrying the metric card's frame, placeholder or loaded. */
  function tileFrames(root: I): string[] {
    return root
      .findAll(
        n =>
          typeof n.type === 'string' &&
          (n.type as string) === 'View' &&
          String(n.props.className ?? '').includes('basis-2/5')
      )
      .map(n => String(n.props.className));
  }

  it('paints the metric skeleton while a paused stats read is still pending', () => {
    // A NetInfo-paused read is pending without fetching, so `isLoading` is
    // false. The body must still show its loading state instead of an empty
    // metrics row.
    dashboardStats.isPending = true;
    dashboardStats.isLoading = false;
    dashboardStats.data = undefined;
    sharedMetrics.build.mockReturnValue([dashboardMetric('openFindings')]);

    const root = renderScreen();

    expect(tileFrames(root.root)).toHaveLength(4);
    expect(skeletonBars(root.root)).toHaveLength(12);
    expect(renderedTexts(root.root)).not.toContain(
      i18n.t('securityAgent.dashboardMetrics.openFindings')
    );
  });

  it('draws the pending tiles in the frame the loaded cards use', () => {
    // The placeholder's height comes from the card's own frame and three line
    // boxes; a hand-sized bar is what made the tiles taller than the cards they
    // replaced.
    dashboardStats.isPending = true;
    dashboardStats.data = undefined;
    sharedMetrics.build.mockReturnValue([dashboardMetric('openFindings')]);
    const pending = tileFrames(renderScreen().root);

    dashboardStats.isPending = false;
    dashboardStats.data = resolvedData;
    sharedMetrics.build.mockReturnValue(
      ['openFindings', 'exploitable', 'needsReview', 'analysisIncomplete'].map(id =>
        Object.assign(dashboardMetric(id), { label: id })
      )
    );
    const loaded = tileFrames(renderScreen().root);

    expect(loaded).toHaveLength(4);
    expect(new Set(pending)).toEqual(new Set(loaded));
  });

  it('replaces the skeleton with the metric once the read resolves', () => {
    dashboardStats.isPending = false;
    dashboardStats.isLoading = false;
    dashboardStats.data = resolvedData;
    sharedMetrics.build.mockReturnValue([dashboardMetric('openFindings')]);

    const root = renderScreen();

    expect(skeletonBars(root.root)).toHaveLength(0);
    expect(renderedTexts(root.root)).toContain(
      i18n.t('securityAgent.dashboardMetrics.openFindings')
    );
  });

  // `nothingRecorded` decides whether a tile carries a detail line, so a tile
  // drawn before that read settles would shrink by a line the moment it
  // resolves and move everything below it. The tiles wait for the read instead,
  // and the section cards wait with them: they render below the tiles only once
  // both reads settle, so their placeholders hold that space until then.
  it('keeps the tiles in the skeleton state while the sync-status read is pending', () => {
    dashboardStats.isPending = false;
    dashboardStats.data = resolvedData;
    lastSync.isPending = true;
    lastSync.data = undefined;
    sharedMetrics.build.mockReturnValue([dashboardMetric('openFindings')]);

    const root = renderScreen();

    expect(skeletonBars(root.root)).toHaveLength(12);
    expect(renderedTexts(root.root)).not.toContain(
      i18n.t('securityAgent.dashboardMetrics.openFindings')
    );
    expect(sectionsSkeletonProps.props).toEqual([{ slaEnabled: true, nothingRecorded: false }]);
    expect(sectionsProps.props).toHaveLength(0);
  });

  it('holds the measured shape until the stats answer, then lands on it without moving', () => {
    // A missing sync time and no stats yet is not a scope that recorded
    // nothing: the finding rows that would prove either way are exactly what
    // the pending read holds. Painting the unrecorded shape here — two-line
    // tiles and the Manage repositories link box — shrank the page by a line
    // per tile plus a row, and the answer moved everything below it down. The
    // placeholder keeps the measured shape, which is the one three of the four
    // tiles carry, until the read proves otherwise.
    dashboardStats.isPending = true;
    dashboardStats.data = undefined;
    lastSync.isPending = false;
    lastSync.data = { lastSyncTime: null };
    sharedMetrics.build.mockReturnValue([dashboardMetric('openFindings')]);

    const root = renderScreen();
    const pendingBars = skeletonBars(root.root);

    expect(tileFrames(root.root)).toHaveLength(4);
    // Four three-line tiles and no link box after them.
    expect(pendingBars).toHaveLength(12);
    expect(pendingBars.some(bar => String(bar.props.className).includes('min-h-[28px]'))).toBe(
      false
    );
    expect(renderedTexts(root.root)).not.toContain(
      i18n.t('securityAgent.dashboard.manageRepositories')
    );
    expect(sectionsSkeletonProps.props.at(-1)).toEqual({
      slaEnabled: true,
      nothingRecorded: false,
    });

    // The scope recorded one open finding, so the answer agrees with the shape
    // the placeholder held: the same tiles, now with their detail lines.
    act(() => {
      dashboardStats.isPending = false;
      dashboardStats.data = statsFixture({ status: { open: 1, fixed: 0, ignored: 0 } });
      sharedMetrics.build.mockReturnValue(
        ['openFindings', 'exploitable', 'needsReview', 'analysisIncomplete'].map(id =>
          Object.assign(dashboardMetric(id), { label: id })
        )
      );
      root.update(dashboardTree());
    });

    expect(skeletonBars(root.root)).toHaveLength(0);
    const loadedTiles = root.root.findAll(
      n =>
        typeof n.type === 'string' &&
        (n.type as string) === 'View' &&
        String(n.props.className ?? '').includes('basis-2/5')
    );
    expect(loadedTiles).toHaveLength(4);
    const loadedDetails = loadedTiles.flatMap(tile =>
      tile.findAll(
        n =>
          typeof n.type === 'string' &&
          (n.type as string) === 'Text' &&
          n.props.variant === 'caption' &&
          typeof n.props.children === 'string' &&
          (n.props.children as string).length > 0
      )
    );
    expect(loadedDetails).toHaveLength(4);
    expect(sectionsProps.props.at(-1)?.nothingRecorded).toBe(false);
    // The pending frame pushed the one placeholder; the loaded frame adds no
    // second one, so the cards replace it rather than stack under it.
    expect(sectionsSkeletonProps.props).toHaveLength(1);
  });

  it('keeps the link out of the placeholder while SLA tracking is off', () => {
    // The link is the empty state's way to the repositories, and a scope
    // without SLA tracking has no deadline column to explain: the loaded
    // screen does not draw it either. The placeholder holds the measured shape
    // before the stats answer, so it draws no link box to drop here either.
    config.data = { slaEnabled: false };
    dashboardStats.isPending = true;
    dashboardStats.data = undefined;
    lastSync.isPending = false;
    lastSync.data = { lastSyncTime: null };
    sharedMetrics.build.mockReturnValue([dashboardMetric('openFindings')]);

    const root = renderScreen();
    const bars = skeletonBars(root.root);

    expect(bars).toHaveLength(12);
    expect(bars.some(bar => String(bar.props.className).includes('min-h-[28px]'))).toBe(false);
    expect(renderedTexts(root.root)).not.toContain(
      i18n.t('securityAgent.dashboard.manageRepositories')
    );
  });

  it('loads an unrecorded scope without a detail line on its tiles', () => {
    dashboardStats.isPending = false;
    dashboardStats.data = unrecordedData;
    lastSync.isPending = false;
    lastSync.data = { lastSyncTime: null };
    sharedMetrics.build.mockReturnValue(
      ['openFindings', 'exploitable', 'needsReview', 'analysisIncomplete'].map(id =>
        Object.assign(dashboardMetric(id), { label: id })
      )
    );

    const root = renderScreen();

    expect(skeletonBars(root.root)).toHaveLength(0);
    expect(tileFrames(root.root)).toHaveLength(4);
    expect(sectionsProps.props.at(-1)?.nothingRecorded).toBe(true);
  });

  it('renders the sections only after the sync-status read settles', () => {
    dashboardStats.isPending = false;
    dashboardStats.data = resolvedData;
    lastSync.isPending = true;
    lastSync.data = undefined;

    renderScreen();

    expect(sectionsProps.props).toHaveLength(0);
  });

  it('drops the sections placeholder once the sections render', () => {
    dashboardStats.isPending = false;
    dashboardStats.data = resolvedData;
    lastSync.isPending = false;
    lastSync.data = { lastSyncTime: '2026-10-01T00:00:00.000Z' };

    const root = renderScreen();

    expect(sectionsProps.props).toHaveLength(1);
    expect(sectionsSkeletonProps.props).toHaveLength(0);
    expect(skeletonBars(root.root)).toHaveLength(0);
  });
});

describe('DashboardLoadingView frame', () => {
  // The entry paints this frame while its config read answers, so it has to be
  // the dashboard's own layout: a placeholder that drops the header actions and
  // the filter row moves the whole screen when the dashboard replaces it.
  it('keeps the header actions, the filter row and one skeleton per metric card', () => {
    capability.canManage = false;
    headers.props = [];

    const root = renderElement(createElement(DashboardLoadingView, { scope: 'personal' }));
    const header = headers.props.at(-1);
    if (!header) {
      throw new Error('the loading frame rendered no header');
    }
    const actions = (
      header.headerRight as ReactElement<{
        children: (ReactElement<{ accessibilityLabel?: string }> | null)[];
      }>
    ).props.children;
    const labels = actions
      .map(action => (action ? action.props.accessibilityLabel : undefined))
      .filter((label): label is string => label !== undefined);

    expect(header.title).toBe(i18n.t('common.securityAgent'));
    expect(labels).toEqual([i18n.t('common.findings'), i18n.t('securityAgent.dashboard.settings')]);
    expect(renderedTexts(root.root)).toContain(i18n.t('common.allRepositories'));
    expect(findSyncButton(root.root).props.disabled).toBe(true);
    const skeletons = root.root.findAll(
      n => typeof n.type === 'string' && (n.type as string) === 'Skeleton'
    );
    // Four tile slots on the loaded card's own frame, each with the card's three
    // line boxes (label, value, detail), plus the status line's placeholder,
    // which keeps that line's height until the read lands.
    expect(
      root.root.findAll(
        n => typeof n.type === 'string' && String(n.props.className).includes('basis-2/5')
      )
    ).toHaveLength(4);
    expect(skeletons).toHaveLength(13);
  });

  // The frame used to end at the metric tiles, so the empty lower half read as
  // a half-rendered screen and every card below pushed the page down when it
  // arrived. The sections' own placeholders, at the shape the dashboard paints
  // them, hold that height until the reads answer.
  it('holds the sections below the tiles with the dashboard’s own placeholders', () => {
    sectionsSkeletonProps.props = [];

    renderElement(createElement(DashboardLoadingView, { scope: 'personal' }));

    expect(sectionsSkeletonProps.props).toEqual([{ slaEnabled: true, nothingRecorded: false }]);
  });
});

describe('DashboardScreen trial refusal (reader role)', () => {
  const ORG_SCOPE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  beforeEach(() => {
    triggerSync.mutate.mockClear();
    triggerSync.reset.mockClear();
    triggerSync.isPending = false;
    triggerSync.isError = false;
    triggerSync.error = null;
    syncActivity.syncRunning = false;
    syncActivity.updatedAt = 0;
    syncActivity.readFailedAt = 0;
    router.push.mockClear();
    manageAccess.onReturn = undefined;
    config.data = { slaEnabled: true };
    dashboardStats.isPending = false;
    dashboardStats.isError = false;
    dashboardStats.data = statsFixture();
    lastSync.data = undefined;
    lastSync.isError = false;
    repositories.isLoading = false;
    repositories.isError = false;
    repositories.data = [];
    capability.canManage = false;
    capability.status = 'allowed';
    dismissFailures.failures = [];
    dismissFailures.clear.mockClear();
    dismissFailures.refresh.mockClear();
    outbox.needsReconcile = [];
    outbox.remove.mockClear();
    outbox.refresh.mockClear();
    retryCards.cards = [];
    focusEffect.effect = undefined;
    sharedMetrics.build.mockReturnValue([]);
    trialRole.role = undefined;
  });

  it('gives a billing role the trial sentence and the step that opens billing', () => {
    trialRole.role = 'owner';
    triggerSync.isError = true;
    triggerSync.error = mapSecuritySyncOperationError(trialRefusalError(), true);

    const root = renderScreen(ORG_SCOPE);

    expect(renderedTexts(root.root)).toContain(TRIAL_BILLING_COPY);
    expect(renderedTexts(root.root)).not.toContain(TRIAL_MEMBER_COPY);
    const [step] = billingSteps(root.root);
    if (!step) {
      throw new Error('the refusal rendered no billing step');
    }
    act(() => {
      (step.props.onPress as () => void)();
    });
    expect(router.push).toHaveBeenCalledWith(billingHrefFor(ORG_SCOPE));
  });

  it('keeps every other role on the owner-naming sentence, with no step', () => {
    trialRole.role = 'member';
    triggerSync.isError = true;
    triggerSync.error = mapSecuritySyncOperationError(trialRefusalError());

    const root = renderScreen(ORG_SCOPE);

    expect(renderedTexts(root.root)).toContain(TRIAL_MEMBER_COPY);
    expect(renderedTexts(root.root)).not.toContain(TRIAL_BILLING_COPY);
    expect(billingSteps(root.root)).toHaveLength(0);
    // A trial refusal is still terminal: the fix is the plan, not a resubmit.
    expect(syncDisabled(root.root)).toBe(true);
  });

  it('keeps a retryable failure on its ink, its retry and no billing step', () => {
    trialRole.role = 'owner';
    triggerSync.isError = true;
    triggerSync.error = mapSecuritySyncOperationError(
      new Error(SECURITY_SERVICE_UNAVAILABLE_MESSAGE)
    );

    const root = renderScreen(ORG_SCOPE);

    expect(billingSteps(root.root)).toHaveLength(0);
    expect(syncFailureActions(root.root)).toHaveLength(1);
    expect(syncDisabled(root.root)).toBe(false);
  });

  it('adds the billing step to a stored trial refusal, and only for a billing role', () => {
    trialRole.role = 'owner';
    dismissFailures.failures = [
      {
        findingId: 'f1',
        lastError: TRIAL_BILLING_COPY,
        lastErrorKey: TRIAL_ENDED_BILLING_COPY_KEY,
        retryable: false,
      },
    ];

    renderScreen(ORG_SCOPE);

    expect(retryCards.cards[0]?.lastError).toBe(TRIAL_BILLING_COPY);
    expect(retryCards.cards[0]?.action?.label).toBe(BILLING_ACTION_LABEL);
  });

  it('leaves a stored trial refusal without a step for a member', () => {
    trialRole.role = 'member';
    dismissFailures.failures = [
      {
        findingId: 'f1',
        lastError: TRIAL_MEMBER_COPY,
        lastErrorKey: TRIAL_ENDED_COPY_KEY,
        retryable: false,
      },
    ];

    renderScreen(ORG_SCOPE);

    expect(retryCards.cards[0]?.action).toBeUndefined();
  });

  it('leaves a stored failure that is not the trial refusal without a step', () => {
    trialRole.role = 'owner';
    dismissFailures.failures = [
      {
        findingId: 'f1',
        lastError: PERSISTENCE_FAILED_MESSAGE,
        lastErrorKey: 'securityAgent.mutations.actionBlocked',
        retryable: false,
      },
    ];

    renderScreen(ORG_SCOPE);

    expect(retryCards.cards[0]?.action).toBeUndefined();
  });
});

// The warning a failed pull raises describes the reads that failed. A later
// success of one of them must not retire it while the other is still stale —
// that is the unrelated-success clear the old latched boolean could not avoid.
describe('DashboardScreen pull-to-refresh failure retirement', () => {
  const REFRESH_FAILED_COPY = i18n.t('securityAgent.dashboard.refreshFailed');

  async function pull(root: R): Promise<void> {
    const refreshControl = tabScreen.refreshControl as ReactElement<{ onRefresh: () => void }>;
    await act(async () => {
      refreshControl.props.onRefresh();
      await Promise.resolve();
    });
    root.update(dashboardTree());
  }

  beforeEach(() => {
    dashboardStats.dataUpdatedAt = 0;
    lastSync.dataUpdatedAt = 0;
    dashboardStats.isError = false;
    lastSync.isError = false;
    dashboardStats.isLoading = false;
    dashboardStats.isPending = false;
    dashboardStats.data = statsFixture();
    sharedMetrics.build.mockReturnValue([]);
    lastSync.data = { lastSyncTime: '2026-10-30T12:00:00.000Z' };
    repositories.isLoading = false;
    repositories.isError = false;
    repositories.data = [];
    dashboardStats.refetch.mockReset();
    lastSync.refetch.mockReset();
    repositories.refetch.mockReset();
    repositories.refetch.mockResolvedValue({ isError: false, dataUpdatedAt: 0 });
  });

  it('keeps a sync-only failure through a stats-only success and retires it when the sync read advances', async () => {
    dashboardStats.refetch.mockResolvedValue({ isError: false, dataUpdatedAt: 1 });
    lastSync.refetch.mockResolvedValue({ isError: true, dataUpdatedAt: 7 });
    const root = renderScreen();

    await pull(root);
    expect(renderedTexts(root.root)).toContain(REFRESH_FAILED_COPY);

    // A foreground refresh advanced only the stats read.
    dashboardStats.dataUpdatedAt = 1;
    act(() => {
      root.update(dashboardTree());
    });
    expect(renderedTexts(root.root)).toContain(REFRESH_FAILED_COPY);

    // The read that actually failed succeeded.
    lastSync.dataUpdatedAt = 8;
    act(() => {
      root.update(dashboardTree());
    });
    expect(renderedTexts(root.root)).not.toContain(REFRESH_FAILED_COPY);
  });

  it('keeps a stats-only failure through a sync-only success and retires it when the stats read advances', async () => {
    dashboardStats.refetch.mockResolvedValue({ isError: true, dataUpdatedAt: 5 });
    lastSync.refetch.mockResolvedValue({ isError: false, dataUpdatedAt: 9 });
    const root = renderScreen();

    await pull(root);
    expect(renderedTexts(root.root)).toContain(REFRESH_FAILED_COPY);

    lastSync.dataUpdatedAt = 9;
    act(() => {
      root.update(dashboardTree());
    });
    expect(renderedTexts(root.root)).toContain(REFRESH_FAILED_COPY);

    dashboardStats.dataUpdatedAt = 6;
    act(() => {
      root.update(dashboardTree());
    });
    expect(renderedTexts(root.root)).not.toContain(REFRESH_FAILED_COPY);
  });

  it('retires a failure that is published after its own read already recovered', async () => {
    // The third read stays in flight while the stats read recovers, so the
    // warning is published only after the recovery has moved the timestamp the
    // effect already saw.
    const repositoriesRead = Promise.withResolvers<{ isError: boolean; dataUpdatedAt: number }>();
    dashboardStats.refetch.mockResolvedValue({ isError: true, dataUpdatedAt: 5 });
    lastSync.refetch.mockResolvedValue({ isError: false, dataUpdatedAt: 9 });
    repositories.refetch.mockReturnValue(repositoriesRead.promise);
    const root = renderScreen();

    await pull(root);
    expect(renderedTexts(root.root)).not.toContain(REFRESH_FAILED_COPY);

    dashboardStats.dataUpdatedAt = 6;
    act(() => {
      root.update(dashboardTree());
    });

    await act(async () => {
      repositoriesRead.resolve({ isError: false, dataUpdatedAt: 0 });
      await Promise.resolve();
    });

    expect(renderedTexts(root.root)).not.toContain(REFRESH_FAILED_COPY);
  });

  it('requires both failed reads to advance when both failed', async () => {
    dashboardStats.refetch.mockResolvedValue({ isError: true, dataUpdatedAt: 5 });
    lastSync.refetch.mockResolvedValue({ isError: true, dataUpdatedAt: 7 });
    const root = renderScreen();

    await pull(root);
    expect(renderedTexts(root.root)).toContain(REFRESH_FAILED_COPY);

    dashboardStats.dataUpdatedAt = 6;
    act(() => {
      root.update(dashboardTree());
    });
    expect(renderedTexts(root.root)).toContain(REFRESH_FAILED_COPY);

    lastSync.dataUpdatedAt = 8;
    act(() => {
      root.update(dashboardTree());
    });
    expect(renderedTexts(root.root)).not.toContain(REFRESH_FAILED_COPY);
  });
});
