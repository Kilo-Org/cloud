/* eslint-disable max-lines -- the CTA terminal-state and draft-on-type suites share one screen harness. */

// Dismiss-screen terminal-state contract: a persistence failure (the ledger
// could not record the outcome, so a same-key retry guarantee does not hold)
// and a missing-configuration rejection are non-retryable — the form must show
// its state-specific copy and disable the dismissal CTA. Retryable failures
// (in-progress, ambiguous, transport) keep the CTA so the user can retry
// under the same hoisted key.

import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as OrganizationsModule from '@kilocode/app-shared/organizations';

import { ScrollView } from 'react-native';
import { i18n } from '@/i18n';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { resetLeaveSettle } from '@/lib/navigation/leave-settle';
import { type SecurityFinding } from '@/lib/security-agent';
import { mapSecurityDismissOperationError } from '@/lib/security-agent-ledger';
import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@/lib/server-error-copy';
import { TRIAL_ENDED_BILLING_COPY_KEY, TRIAL_ENDED_COPY_KEY } from '@/lib/trial-refusal-copy';
import { SettingsRecoveryStatus } from './settings-recovery-status';
import { DismissFindingScreen } from './dismiss-finding-screen';
import { MAX_DISMISS_COMMENT_LENGTH } from './dismissal-reasons';

// The security mutation hooks hoist an operation key through
// `@/lib/operation-key`, whose expo-crypto root import loads a native binding
// this node project does not have.
vi.mock('expo-crypto', () => ({ randomUUID: () => '00000000-0000-4000-8000-000000000000' }));

const PERSISTENCE_FAILED_MESSAGE = vi.hoisted(
  () => 'We could not record this action. Please try again later.'
);
const IN_PROGRESS_COPY = vi.hoisted(
  () => 'This dismissal is already in progress. Please try again.'
);
const CONFIGURATION_ERROR_MESSAGE = vi.hoisted(() => 'Security service is not configured');
const CONFIGURATION_COPY = vi.hoisted(
  () => 'Security service is not configured. Resubmitting cannot succeed until this is fixed.'
);
const SERVICE_UNAVAILABLE_MESSAGE = vi.hoisted(() => 'Security service is unavailable');
const SERVICE_UNAVAILABLE_COPY = vi.hoisted(
  () => 'The security service is unavailable. Try again.'
);

// The two sentences the trial refusal has, one per reader, and the step the
// billing one offers.
const TRIAL_MEMBER_COPY = i18n.t(TRIAL_ENDED_COPY_KEY);
const TRIAL_BILLING_COPY = i18n.t(TRIAL_ENDED_BILLING_COPY_KEY);
const BILLING_ACTION_LABEL = i18n.t('organization.hub.manageBilling');

/** The lapsed-trial refusal as the organization gate sends it. */
function trialRefusal(): Error {
  return Object.assign(new Error(ORGANIZATION_TRIAL_EXPIRED_MESSAGE), {
    data: { code: 'FORBIDDEN' },
  });
}

const routerBack = vi.hoisted(() => vi.fn());
const nav = vi.hoisted(() => ({ focused: true }));
type MockedFinding = Pick<
  SecurityFinding,
  'status' | 'title' | 'repo_full_name' | 'package_name' | 'package_ecosystem'
> & { analysis?: SecurityFinding['analysis'] };
const dismiss = vi.hoisted(() => ({
  mutate: vi.fn(),
  isPending: false,
  isError: false,
  error: null as Error | null,
}));
const capability = vi.hoisted(() => ({
  canManage: true,
  status: 'allowed' as 'allowed' | 'denied' | 'error' | 'loading',
  isLoading: false,
  isFetching: false,
  isError: false,
  isPending: false,
  fetchStatus: 'idle' as 'fetching' | 'paused' | 'idle',
  refetch: vi.fn(),
}));
const finding = vi.hoisted(() => ({
  isLoading: false,
  isFetching: false,
  isError: false,
  isPending: false,
  fetchStatus: 'idle' as 'fetching' | 'paused' | 'idle',
  error: null as unknown,
  data: undefined as MockedFinding | undefined,
  refetch: vi.fn(),
}));
const findingRetry = vi.hoisted(() => ({
  retry: vi.fn(),
  isRetrying: false,
}));
const pillGroup = vi.hoisted(() => ({
  onChange: (() => undefined) as (value: string) => void,
}));
const dismissDraft = vi.hoisted(() => ({
  draft: null as unknown,
  hydrated: true,
  persist: vi.fn(),
  save: vi.fn(),
  clear: vi.fn(),
}));
const currentUser = vi.hoisted(() => ({
  userId: 'user-1' as string | undefined,
  isLoading: false,
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => currentUser,
}));
// The sheet's commit is its header's Done control, so the harness records the
// header props the screen passes instead of looking for an inline button.
const sheetHeader = vi.hoisted((): { props: Record<string, unknown> } => ({ props: {} }));
const sideInsets = vi.hoisted(() => ({ left: 0, right: 0 }));
const keyboard = vi.hoisted(() => ({ height: 0 }));

vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('react-native', () => ({
  View: 'View',
  ScrollView: 'ScrollView',
  TextInput: 'TextInput',
  ActivityIndicator: 'ActivityIndicator',
  // The refusal step is a Pressable, and the shared status reads the platform
  // for its live region.
  Pressable: 'Pressable',
  Platform: { OS: 'android' },
  I18nManager: { isRTL: false },
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: sideInsets.left, right: sideInsets.right }),
}));
vi.mock('react-native-keyboard-controller', () => ({
  useKeyboardState: (select: (state: { height: number }) => number) =>
    select({ height: keyboard.height }),
}));
vi.mock('@/lib/tab-bar-clearance', () => ({ useEffectiveTabBarHeight: () => 0 }));
vi.mock('@/lib/haptics', () => ({ selectionHaptic: () => undefined }));
vi.mock('@/components/ui/icons', () => ({ ShieldOff: 'ShieldOff' }));
vi.mock('expo-router', () => {
  const router = { back: routerBack };
  const navigation = {
    isFocused: () => nav.focused,
    addListener: () => () => undefined,
    getState: () => ({ index: 1, routes: [{ key: 'below' }, { key: 'this' }] }),
    getParent: () => undefined,
  };
  return { useRouter: () => router, useNavigation: () => navigation };
});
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
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useMutedDisabledInk: () => '#fff',
  useThemeColors: () => ({ mutedForeground: '#000', primaryForeground: '#fff' }),
}));
vi.mock('@/lib/hooks/use-security-agent', () => ({
  useSecurityAgentCapability: () => capability,
}));
const connectivity = vi.hoisted(() => ({
  committed: 'online' as 'online' | 'offline' | 'unknown',
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => connectivity.committed,
}));
vi.mock('@/lib/hooks/use-security-findings', () => ({
  useSecurityFinding: () => finding,
  useRetrySecurityFinding: () => findingRetry,
  useDismissSecurityFinding: () => dismiss,
}));
vi.mock('@/lib/hooks/use-security-dismiss-draft', () => ({
  useSecurityDismissDraft: () => dismissDraft,
  securityDismissFailureCopy: (draft: { lastError: string }) => draft.lastError,
}));
vi.mock('@/components/sheet-header', () => ({
  SheetHeader: (props: Record<string, unknown>) => {
    sheetHeader.props = props;
    return null;
  },
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({
  QueryError: (_props: {
    variant?: string;
    message?: string;
    onRetry?: () => void;
    isRetrying?: boolean;
    placement?: string;
  }) => 'QueryError',
}));
vi.mock('@/components/security-agent/settings-recovery-status', () => ({
  SettingsRecoveryStatus: 'SettingsRecoveryStatus',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: () => null }));
vi.mock('@/components/security-agent/settings-pill-group', () => ({
  PillGroup: (props: { onChange: (value: string) => void }) => {
    pillGroup.onChange = props.onChange;
    return null;
  },
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text', EYEBROW_LINE_HEIGHT_DP: 22 }));

type R = TestRenderer.ReactTestRenderer;
type I = TestRenderer.ReactTestInstance;

// The identity the sheet must name: one title, one repository, one package, so
// a user can tell this dismissal from the next.
const FINDING_IDENTITY = {
  title: 'ReDoS in payments SDK',
  repo_full_name: 'acme/payments-sdk',
  package_name: 'payments-sdk',
  package_ecosystem: 'npm',
} as const;

type FindingAnalysis = NonNullable<SecurityFinding['analysis']>;

const SANDBOX_DEFAULTS_ANALYSIS = {
  analyzedAt: '2026-06-16T12:05:00.000Z',
  sandboxAnalysis: {
    isExploitable: false,
    exploitabilityReasoning: 'No vulnerable code path is reachable in this repository.',
    usageLocations: [],
    suggestedFix: 'No change needed.',
    suggestedAction: 'open_pr',
    summary: 'Dependency is not used by application code.',
    rawMarkdown: 'Analysis details',
    analysisAt: '2026-06-16T12:05:00.000Z',
  },
  triage: {
    needsSandboxAnalysis: false,
    needsSandboxReasoning: 'Package is only used by an inactive development tool.',
    suggestedAction: 'dismiss',
    confidence: 'high',
    triageAt: '2026-06-16T12:00:00.000Z',
  },
} satisfies FindingAnalysis;

const TRIAGE_DEFAULTS_ANALYSIS = {
  analyzedAt: '2026-06-16T12:00:00.000Z',
  triage: SANDBOX_DEFAULTS_ANALYSIS.triage,
} satisfies FindingAnalysis;

function renderScreen(): R {
  const ref: { current: R | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(DismissFindingScreen, { scope: 'personal', findingId: 'finding-1' })
    );
  });
  const r = ref.current;
  if (!r) {
    throw new Error('renderer was not created');
  }
  return r;
}

function selectReason(): void {
  act(() => {
    pillGroup.onChange('not_used');
  });
}

/** The commit control's disabled state, as the sheet header received it. */
function doneDisabled(): boolean | undefined {
  return sheetHeader.props.doneDisabled as boolean | undefined;
}

/** The commit control's in-flight state, as the sheet header received it. */
function doneBusy(): boolean | undefined {
  return sheetHeader.props.doneBusy as boolean | undefined;
}

/** Presses the sheet header's Done control, the sheet's only commit. */
function submit(): void {
  act(() => {
    (sheetHeader.props.onDone as () => void)();
  });
}

function renderedTexts(root: I): string[] {
  return root
    .findAll(n => typeof n.type === 'string' && (n.type as string) === 'Text')
    .map(n => {
      const children: unknown = n.props.children;
      const parts = Array.isArray(children) ? (children as unknown[]) : [children];
      return parts.every(part => typeof part === 'string') ? (parts as string[]).join('') : null;
    })
    .filter((text): text is string => text !== null);
}

function findCommentInput(root: I): I {
  const nodes = root.findAll(n => typeof n.type === 'string' && (n.type as string) === 'TextInput');
  const n = nodes[0];
  if (!n) {
    throw new Error('comment TextInput not found');
  }
  return n;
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

/** Every failure-body node the screen rendered, its props along. */
function findAllFailures(root: I): I[] {
  return root.findAll(n => n.type === QueryError);
}

/** The one load-failure surface the screen must show. */
function renderFailure(tree: R): I {
  const nodes = findAllFailures(tree.root);
  if (nodes.length !== 1) {
    throw new Error(`expected 1 load-failure surface, got ${nodes.length}`);
  }
  return nodes[0] as I;
}

beforeEach(() => {
  nav.focused = true;
  resetLeaveSettle();
  setSignOutActive(false);
});

describe('DismissFindingScreen dismissal CTA states', () => {
  beforeEach(() => {
    trialRole.role = undefined;
    dismiss.mutate.mockClear();
    dismiss.isPending = false;
    dismiss.isError = false;
    dismiss.error = null;
    capability.canManage = true;
    capability.status = 'allowed';
    capability.isLoading = false;
    capability.isFetching = false;
    capability.isError = false;
    capability.isPending = false;
    capability.fetchStatus = 'idle';
    capability.refetch.mockReset();
    finding.isLoading = false;
    finding.isFetching = false;
    finding.isError = false;
    finding.isPending = false;
    finding.fetchStatus = 'idle';
    finding.error = null;
    connectivity.committed = 'online';
    finding.data = { status: 'open', ...FINDING_IDENTITY };
    finding.refetch.mockReset();
    findingRetry.retry.mockClear();
    findingRetry.isRetrying = false;
    dismissDraft.draft = null;
    dismissDraft.hydrated = true;
    dismissDraft.persist.mockClear();
    dismissDraft.save.mockClear();
    dismissDraft.clear.mockClear();
    routerBack.mockClear();
    currentUser.userId = 'user-1';
    currentUser.isLoading = false;
  });

  afterEach(() => {
    sideInsets.left = 0;
    sideInsets.right = 0;
  });

  it('names the finding it dismisses above the reason group', () => {
    const tree = renderScreen();
    const texts = renderedTexts(tree.root);
    expect(texts).toContain(FINDING_IDENTITY.title);
    expect(texts).toContain(FINDING_IDENTITY.repo_full_name);
    expect(texts).toContain(
      `${FINDING_IDENTITY.package_name} (${FINDING_IDENTITY.package_ecosystem})`
    );
  });

  // The loaded form's scroller clears the landscape cutout, so the loading
  // body must sit inside the same insets or it jumps sideways when the finding
  // arrives.
  it('keeps the loading body inside the side insets the loaded form clears', () => {
    sideInsets.left = 47;
    sideInsets.right = 59;
    finding.isLoading = true;
    finding.data = undefined;
    const loading = renderScreen();
    const insetWrappers = loading.root.findAll(
      n =>
        typeof n.type === 'string' &&
        (n.type as string) === 'View' &&
        JSON.stringify(n.props.style) === JSON.stringify({ paddingLeft: 47, paddingRight: 59 })
    );
    expect(insetWrappers).toHaveLength(1);

    finding.isLoading = false;
    finding.data = { status: 'open', ...FINDING_IDENTITY };
    const loaded = renderScreen();
    expect(loaded.root.findByType(ScrollView).props.style).toEqual([
      undefined,
      { marginBottom: 0, marginLeft: 47, marginRight: 59 },
    ]);
  });

  it('ends the Android scroll frame at the keyboard top so the comment field can clear it', () => {
    finding.data = { status: 'open', ...FINDING_IDENTITY };
    keyboard.height = 883;
    try {
      const tree = renderScreen();
      expect(tree.root.findByType(ScrollView).props.style).toEqual([
        undefined,
        { marginBottom: 883 },
      ]);
    } finally {
      keyboard.height = 0;
    }
  });

  it.each(['finding', 'permissions'] as const)(
    'keeps the draft mounted and retries a cached %s failure without submitting',
    source => {
      const query = source === 'finding' ? finding : capability;
      const otherQuery = source === 'finding' ? capability : finding;
      const tree = renderScreen();
      selectReason();
      const input = findCommentInput(tree.root);
      act(() => {
        (input.props.onChangeText as (value: string) => void)('Keep this comment');
      });
      const update = () => {
        tree.update(
          createElement(DismissFindingScreen, { scope: 'personal', findingId: 'finding-1' })
        );
      };
      query.isError = true;
      finding.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
      act(update);
      const scroll = tree.root.findByType(ScrollView);
      const retry = scroll.findByType(SettingsRecoveryStatus);
      expect(tree.root.findAllByType(ScrollView)).toHaveLength(1);
      expect(tree.root.findAllByType(QueryError)).toHaveLength(0);
      expect(tree.root.findAllByType(EmptyState)).toHaveLength(0);
      act(retry.props.onRetry as () => void);
      expect(query.refetch).toHaveBeenCalledOnce();
      expect(otherQuery.refetch).not.toHaveBeenCalled();
      expect(dismiss.mutate).not.toHaveBeenCalled();
      query.isFetching = true;
      act(update);
      expect(retry.props.isRetrying).toBe(true);
      expect(findCommentInput(tree.root)).toBe(input);
      query.isFetching = false;
      query.isError = false;
      act(update);
      expect(tree.root.findByType(ScrollView)).toBe(scroll);
      expect(findCommentInput(tree.root)).toBe(input);
      expect(tree.root.findAllByType(SettingsRecoveryStatus)).toHaveLength(0);
      expect(doneDisabled()).toBe(false);
      submit();
      expect(dismiss.mutate).toHaveBeenCalledWith(
        { findingId: 'finding-1', reason: 'not_used', comment: 'Keep this comment' },
        expect.any(Object)
      );
    }
  );

  it.each(['finding', 'permissions'] as const)(
    'keeps an uncached %s failure outside the form',
    source => {
      const query = source === 'finding' ? finding : capability;
      query.isError = true;
      if (source === 'finding') {
        finding.data = undefined;
        finding.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
      } else {
        capability.status = 'error';
      }
      const tree = renderScreen();
      expect(tree.root.findAllByType(ScrollView)).toHaveLength(0);
      expect(tree.root.findAllByType(SettingsRecoveryStatus)).toHaveLength(0);
      const error = renderFailure(tree);
      // Both failures name a server answer in this setup: the sheet's own
      // title differs, the classified cause does not.
      expect(error.props.variant).toBe('server');
      if (source === 'finding') {
        // The sheet's own failure keeps its screen title, and the description
        // comes from the classified variant rather than a repeated message.
        expect(error.props.title).toBe(i18n.t('securityAgent.dismiss.couldNotLoad'));
        expect(error.props.message).toBeUndefined();
      }
      act(error.props.onRetry as () => void);
      expect(query.refetch).toHaveBeenCalledOnce();
    }
  );

  it('names the connection and offers Retry for a paused finding read', () => {
    // The finding read is the only read the form waits on that can pause: the
    // capability read comes through the hook that owns the shared organizations
    // options, which settle offline.
    finding.data = undefined;
    finding.isPending = true;
    finding.fetchStatus = 'paused';
    connectivity.committed = 'offline';
    const tree = renderScreen();

    expect(tree.root.findAllByType(ScrollView)).toHaveLength(0);
    const error = renderFailure(tree);
    expect(error.props.variant).toBe('offline');
    expect(error.props.message).toBe(i18n.t('securityAgent.dismiss.couldNotLoad'));
    // The paused branch offers the deliberate paused-read retry, not the plain
    // query refetch.
    expect(error.props.isRetrying).toBe(false);
    act(error.props.onRetry as () => void);
    expect(findingRetry.retry).toHaveBeenCalledOnce();
    expect(capability.refetch).not.toHaveBeenCalled();
    expect(finding.refetch).not.toHaveBeenCalled();
  });

  it('treats a paused capability read as the settled failure it can only be', () => {
    // The capability read settles offline, so it never reaches the paused
    // branch above: a failed role read names its own failure instead of the
    // connection, and Retry re-reads that read.
    finding.data = { status: 'open', ...FINDING_IDENTITY };
    finding.isPending = false;
    finding.fetchStatus = 'idle';
    capability.status = 'error';
    capability.isError = true;
    capability.isPending = true;
    capability.fetchStatus = 'paused';
    connectivity.committed = 'offline';
    const tree = renderScreen();

    const error = renderFailure(tree);
    // Confirmed offline with no server answer: the failure names the
    // connection rather than the default server wording.
    expect(error.props.variant).toBe('offline');
    expect(error.props.message).toBe(i18n.t('securityAgent.dismiss.couldNotCheckPermissions'));
    act(error.props.onRetry as () => void);
    expect(capability.refetch).toHaveBeenCalledOnce();
    expect(findingRetry.retry).not.toHaveBeenCalled();
  });

  it('keeps the skeleton when the capability read has not resolved with the finding loaded', () => {
    // The form's own read settled, then the capability read is still in flight
    // with no data: not a failure yet, and no data can close it.
    // `capability.isLoading` is `isPending && isFetching`, so the pre-fix gate
    // fell through to the cannot-dismiss empty state; `status === 'loading'`
    // is the state the hook reports for a read without data and holds the
    // skeleton.
    finding.data = { status: 'open', ...FINDING_IDENTITY };
    finding.isPending = false;
    finding.fetchStatus = 'idle';
    capability.status = 'loading';
    capability.isPending = true;
    capability.isFetching = true;
    capability.fetchStatus = 'fetching';
    capability.canManage = false;
    connectivity.committed = 'unknown';
    const tree = renderScreen();

    expect(findAllFailures(tree.root)).toHaveLength(0);
    expect(
      tree.root.findAllByProps({ title: i18n.t('securityAgent.dismiss.cannotDismissTitle') })
    ).toHaveLength(0);
  });

  it('keeps the skeleton for a pause while connectivity is unsettled', () => {
    // The online manager also pauses on an unsettled NetInfo report, which is
    // the normal cold-launch window: that is not a connection failure yet.
    finding.data = undefined;
    finding.isPending = true;
    finding.fetchStatus = 'paused';
    connectivity.committed = 'unknown';
    const tree = renderScreen();

    expect(findAllFailures(tree.root)).toHaveLength(0);
  });

  it('keeps the skeleton for a first finding read still in flight', () => {
    finding.data = undefined;
    finding.isLoading = true;
    finding.fetchStatus = 'fetching';
    const tree = renderScreen();

    expect(findAllFailures(tree.root)).toHaveLength(0);
  });

  it.each([
    ['denied', 'open'],
    ['allowed', 'fixed'],
    ['allowed', 'dismissed'],
  ] as const)(
    'keeps %s permissions and a %s finding blocked after refetch failures',
    (status, findingStatus) => {
      capability.status = status;
      capability.canManage = status === 'allowed';
      capability.isError = true;
      finding.data = { status: findingStatus, ...FINDING_IDENTITY };
      finding.isError = true;
      finding.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
      const tree = renderScreen();
      expect(tree.root.findAllByType(ScrollView)).toHaveLength(0);
      expect(tree.root.findAllByType(EmptyState)).toHaveLength(1);
      expect(tree.root.findAllByType(SettingsRecoveryStatus)).toHaveLength(0);
      expect(tree.root.findAllByType(QueryError)).toHaveLength(0);
    }
  );

  it.each(['NOT_FOUND', 'FORBIDDEN'])('keeps the full-body %s state outside the form', code => {
    finding.isError = true;
    finding.error = { data: { code } };
    const tree = renderScreen();
    expect(tree.root.findAllByType(ScrollView)).toHaveLength(0);
    const notFound = tree.root.findAllByType(QueryError);
    expect(notFound).toHaveLength(1);
    expect(notFound[0]?.props.variant).toBe('not-found');
    expect(notFound[0]?.props.placement).not.toBe('top');
    expect(notFound[0]?.props.onRetry).toBeUndefined();
  });

  it('keeps the dismissal CTA enabled once a reason is chosen', () => {
    renderScreen();
    selectReason();

    expect(doneDisabled()).toBe(false);
  });

  it('keeps the dismissal CTA enabled after a retryable failure and shows its copy', () => {
    dismiss.isError = true;
    dismiss.error = mapSecurityDismissOperationError(new Error('operation_in_progress'));
    const root = renderScreen();
    selectReason();

    expect(doneDisabled()).toBe(false);
    expect(renderedTexts(root.root)).toContain(IN_PROGRESS_COPY);
  });

  it('keeps the dismissal CTA live for a ledger persistence failure, whose copy invites the retry', () => {
    dismiss.isError = true;
    dismiss.error = mapSecurityDismissOperationError(new Error(PERSISTENCE_FAILED_MESSAGE));
    const root = renderScreen();
    selectReason();

    // The key was rotated, so a resubmit is a fresh intent; leaving the CTA
    // down would give the reader "try again later" with no way to try.
    expect(doneDisabled()).toBe(false);
    expect(renderedTexts(root.root)).toContain(PERSISTENCE_FAILED_MESSAGE);
  });

  it('keeps the CTA live when a stored draft predates the retry rule', () => {
    dismissDraft.draft = {
      reason: 'not_used',
      comment: '',
      lastError: PERSISTENCE_FAILED_MESSAGE,
      lastErrorKey: null,
      retryable: false,
    };

    const root = renderScreen();
    selectReason();

    expect(doneDisabled()).toBe(false);
    expect(renderedTexts(root.root)).toContain(PERSISTENCE_FAILED_MESSAGE);
  });

  it('disables the dismissal CTA and shows configuration-specific copy after a missing-configuration error', () => {
    dismiss.isError = true;
    dismiss.error = mapSecurityDismissOperationError(new Error(CONFIGURATION_ERROR_MESSAGE));
    const root = renderScreen();
    selectReason();

    expect(doneDisabled()).toBe(true);
    expect(renderedTexts(root.root)).toContain(CONFIGURATION_COPY);
    // The raw server message is replaced by the state-specific copy.
    expect(renderedTexts(root.root)).not.toContain(CONFIGURATION_ERROR_MESSAGE);
  });

  it('keeps the dismissal CTA enabled after an unreachable service and shows retry copy', () => {
    dismiss.isError = true;
    dismiss.error = mapSecurityDismissOperationError(new Error(SERVICE_UNAVAILABLE_MESSAGE));
    const root = renderScreen();
    selectReason();

    expect(doneDisabled()).toBe(false);
    expect(renderedTexts(root.root)).toContain(SERVICE_UNAVAILABLE_COPY);
    // The old ambiguous sentence must not be what the reader is told.
    expect(renderedTexts(root.root)).not.toContain(
      "Couldn't confirm — check the security review before retrying."
    );
  });

  it('gives a billing role the trial sentence and the step that ends it', () => {
    trialRole.role = 'owner';
    dismiss.isError = true;
    dismiss.error = mapSecurityDismissOperationError(trialRefusal(), true);
    const root = renderScreen();
    selectReason();

    // The plan is the fix, so the CTA stays down while the step out is offered.
    expect(doneDisabled()).toBe(true);
    expect(renderedTexts(root.root)).toContain(TRIAL_BILLING_COPY);
    expect(renderedTexts(root.root)).not.toContain(TRIAL_MEMBER_COPY);
    expect(billingSteps(root.root)).toHaveLength(1);
  });

  it('keeps every other role on the owner-naming sentence, with no step', () => {
    trialRole.role = 'member';
    dismiss.isError = true;
    dismiss.error = mapSecurityDismissOperationError(trialRefusal());
    const root = renderScreen();
    selectReason();

    expect(doneDisabled()).toBe(true);
    expect(renderedTexts(root.root)).toContain(TRIAL_MEMBER_COPY);
    expect(billingSteps(root.root)).toHaveLength(0);
  });

  it('a refusal mapped before the role settled re-reads as the billing sentence once the reader can change the plan', () => {
    trialRole.role = 'owner';
    dismiss.isError = true;
    // Mapped while the membership list was still unresolved, so the sentence
    // baked on the error is the member-worded one.
    dismiss.error = mapSecurityDismissOperationError(trialRefusal(), false);
    const root = renderScreen();
    selectReason();

    expect(doneDisabled()).toBe(true);
    expect(renderedTexts(root.root)).toContain(TRIAL_BILLING_COPY);
    expect(renderedTexts(root.root)).not.toContain(TRIAL_MEMBER_COPY);
    expect(billingSteps(root.root)).toHaveLength(1);
  });

  it('a refusal mapped before the role settled re-reads as the owner-naming sentence once the reader loses the plan', () => {
    trialRole.role = 'member';
    dismiss.isError = true;
    // Mapped while the membership list still read as a billing role.
    dismiss.error = mapSecurityDismissOperationError(trialRefusal(), true);
    const root = renderScreen();
    selectReason();

    expect(doneDisabled()).toBe(true);
    expect(renderedTexts(root.root)).toContain(TRIAL_MEMBER_COPY);
    expect(billingSteps(root.root)).toHaveLength(0);
  });

  it('marks the dismissal CTA busy while the dismissal is pending', () => {
    dismiss.isPending = true;
    renderScreen();
    selectReason();

    expect(doneBusy()).toBe(true);
  });

  it('submits the dismissal and pops the screen only on success', () => {
    renderScreen();
    selectReason();

    submit();

    expect(dismiss.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ findingId: 'finding-1', reason: 'not_used' }),
      expect.objectContaining({ onSuccess: expect.any(Function), onError: expect.any(Function) })
    );
  });

  it('records the intent as a draft before submitting', () => {
    renderScreen();
    selectReason();

    submit();

    expect(dismissDraft.persist).toHaveBeenCalledWith({
      reason: 'not_used',
      comment: '',
      lastError: null,
      lastErrorKey: null,
      retryable: null,
    });
  });

  it('clears the draft and pops on authoritative accept', () => {
    renderScreen();
    selectReason();

    submit();

    const options = dismiss.mutate.mock.calls[0]?.[1] as {
      onSuccess?: () => void;
    };
    act(() => {
      options.onSuccess?.();
    });

    expect(dismissDraft.clear).toHaveBeenCalledTimes(1);
    expect(routerBack).toHaveBeenCalledTimes(1);
  });

  it('ignores an accept callback after the auth epoch changed', () => {
    renderScreen();
    selectReason();

    submit();

    const options = dismiss.mutate.mock.calls[0]?.[1] as {
      onSuccess?: () => void;
    };
    bumpAuthEpoch();
    act(() => {
      options.onSuccess?.();
    });

    expect(dismissDraft.clear).not.toHaveBeenCalled();
    expect(routerBack).not.toHaveBeenCalled();
  });

  it('ignores an accept callback that settles while sign-out teardown is in progress', () => {
    renderScreen();
    selectReason();

    submit();

    const options = dismiss.mutate.mock.calls[0]?.[1] as {
      onSuccess?: () => void;
    };
    setSignOutActive(true);
    act(() => {
      options.onSuccess?.();
    });

    expect(dismissDraft.clear).not.toHaveBeenCalled();
    expect(routerBack).not.toHaveBeenCalled();
  });

  it('leaves the screen below alone when the sheet blurred before the acceptance settled', () => {
    renderScreen();
    selectReason();

    submit();

    const options = dismiss.mutate.mock.calls[0]?.[1] as {
      onSuccess?: () => void;
    };
    nav.focused = false;
    act(() => {
      options.onSuccess?.();
    });

    expect(dismissDraft.clear).toHaveBeenCalledTimes(1);
    expect(routerBack).not.toHaveBeenCalled();
  });

  it('pops at most once when the sheet closed before the acceptance settled', () => {
    renderScreen();
    selectReason();

    submit();

    const options = dismiss.mutate.mock.calls[0]?.[1] as {
      onSuccess?: () => void;
    };
    act(() => {
      (sheetHeader.props.onCancel as () => void)();
    });
    act(() => {
      options.onSuccess?.();
    });

    expect(routerBack).toHaveBeenCalledTimes(1);
  });

  it('ignores a failure callback after the auth epoch changed', () => {
    renderScreen();
    selectReason();

    submit();
    dismissDraft.persist.mockClear();

    const options = dismiss.mutate.mock.calls[0]?.[1] as {
      onError?: (error: Error) => void;
    };
    bumpAuthEpoch();
    act(() => {
      options.onError?.(new Error('operation_in_progress'));
    });

    expect(dismissDraft.persist).not.toHaveBeenCalled();
  });

  it('ignores a failure callback that settles while sign-out teardown is in progress', () => {
    renderScreen();
    selectReason();

    submit();
    dismissDraft.persist.mockClear();

    const options = dismiss.mutate.mock.calls[0]?.[1] as {
      onError?: (error: Error) => void;
    };
    setSignOutActive(true);
    act(() => {
      options.onError?.(new Error('operation_in_progress'));
    });

    expect(dismissDraft.persist).not.toHaveBeenCalled();
  });

  it('clears the draft without popping when the submitting screen already unmounted', () => {
    const tree = renderScreen();
    selectReason();

    submit();

    const options = dismiss.mutate.mock.calls[0]?.[1] as {
      onSuccess?: () => void;
    };
    act(() => {
      tree.unmount();
    });
    act(() => {
      options.onSuccess?.();
    });

    expect(dismissDraft.clear).toHaveBeenCalledTimes(1);
    expect(routerBack).not.toHaveBeenCalled();
  });

  it('persists lastError and retryable on a retryable failure', () => {
    renderScreen();
    selectReason();

    submit();

    const options = dismiss.mutate.mock.calls[0]?.[1] as {
      onError?: (error: Error) => void;
    };
    act(() => {
      options.onError?.(mapSecurityDismissOperationError(new Error('operation_in_progress')));
    });

    expect(dismissDraft.persist).toHaveBeenLastCalledWith({
      reason: 'not_used',
      comment: '',
      lastError: IN_PROGRESS_COPY,
      lastErrorKey: 'securityAgent.mutations.dismissalInProgress',
      retryable: true,
    });
  });

  it('persists retry copy and a retryable draft when the Worker was unreachable', () => {
    renderScreen();
    selectReason();

    submit();

    const options = dismiss.mutate.mock.calls[0]?.[1] as {
      onError?: (error: Error) => void;
    };
    act(() => {
      options.onError?.(mapSecurityDismissOperationError(new Error(SERVICE_UNAVAILABLE_MESSAGE)));
    });

    expect(dismissDraft.persist).toHaveBeenLastCalledWith({
      reason: 'not_used',
      comment: '',
      lastError: SERVICE_UNAVAILABLE_COPY,
      lastErrorKey: 'securityAgent.mutations.serviceUnavailable',
      retryable: true,
    });
  });

  it('persists the configuration copy and non-retryable on a missing-configuration failure', () => {
    renderScreen();
    selectReason();

    submit();

    const options = dismiss.mutate.mock.calls[0]?.[1] as {
      onError?: (error: Error) => void;
    };
    act(() => {
      options.onError?.(mapSecurityDismissOperationError(new Error(CONFIGURATION_ERROR_MESSAGE)));
    });

    expect(dismissDraft.persist).toHaveBeenLastCalledWith({
      reason: 'not_used',
      comment: '',
      lastError: CONFIGURATION_COPY,
      lastErrorKey: 'securityAgent.mutations.serviceNotConfiguredResubmit',
      retryable: false,
    });
  });

  it('reopening after a terminal rejection shows the stored copy and keeps the CTA down', () => {
    // The rejection happened before a command id existed, so only the durable
    // draft records it; the reopened sheet has no live mutation error.
    dismissDraft.draft = {
      reason: 'not_used',
      comment: '',
      lastError: CONFIGURATION_COPY,
      lastErrorKey: null,
      retryable: false,
    };

    const root = renderScreen();

    expect(renderedTexts(root.root)).toContain(CONFIGURATION_COPY);
    expect(doneDisabled()).toBe(true);

    // Choosing a reason is a new intent but not a new request: resubmitting the
    // same unrecoverable dismissal cannot succeed, so the CTA stays down.
    selectReason();
    expect(doneDisabled()).toBe(true);
  });
});

describe('DismissFindingScreen analysis defaults', () => {
  beforeEach(() => {
    dismissDraft.draft = null;
    dismissDraft.hydrated = true;
    dismissDraft.persist.mockClear();
    dismissDraft.save.mockClear();
    dismissDraft.clear.mockClear();
    capability.canManage = true;
    capability.status = 'allowed';
    capability.isLoading = false;
    capability.isFetching = false;
    capability.isError = false;
    capability.isPending = false;
    capability.fetchStatus = 'idle';
    finding.isLoading = false;
    finding.isFetching = false;
    finding.isError = false;
    finding.isPending = false;
    finding.fetchStatus = 'idle';
    finding.error = null;
    finding.data = { status: 'open', ...FINDING_IDENTITY };
    currentUser.userId = 'user-1';
    currentUser.isLoading = false;
  });

  it('prefills the sandbox recommendation and caps the comment field', () => {
    finding.data = {
      status: 'open',
      ...FINDING_IDENTITY,
      analysis: SANDBOX_DEFAULTS_ANALYSIS,
    };
    const tree = renderScreen();

    expect(doneDisabled()).toBe(false);
    expect(findCommentInput(tree.root).props.defaultValue).toBe(
      'No vulnerable code path is reachable in this repository.'
    );
    expect(findCommentInput(tree.root).props.maxLength).toBe(MAX_DISMISS_COMMENT_LENGTH);
    submit();
    expect(dismiss.mutate).toHaveBeenCalledWith(
      {
        findingId: 'finding-1',
        reason: 'not_used',
        comment: 'No vulnerable code path is reachable in this repository.',
      },
      expect.any(Object)
    );
  });

  it('prefills the triage recommendation with a truncated comment', () => {
    const longReasoning = {
      ...TRIAGE_DEFAULTS_ANALYSIS,
      triage: {
        ...TRIAGE_DEFAULTS_ANALYSIS.triage,
        needsSandboxReasoning: 'x'.repeat(300),
      },
    } satisfies FindingAnalysis;
    finding.data = {
      status: 'open',
      ...FINDING_IDENTITY,
      analysis: longReasoning,
    };
    const tree = renderScreen();

    expect(doneDisabled()).toBe(false);
    expect(findCommentInput(tree.root).props.defaultValue).toBe(`${'x'.repeat(279)}…`);
    submit();
    expect(dismiss.mutate).toHaveBeenCalledWith(
      { findingId: 'finding-1', reason: 'not_used', comment: `${'x'.repeat(279)}…` },
      expect.any(Object)
    );
  });

  it('keeps the seeded prefilled comment when a reason is selected before editing it', () => {
    finding.data = {
      status: 'open',
      ...FINDING_IDENTITY,
      analysis: SANDBOX_DEFAULTS_ANALYSIS,
    };
    renderScreen();
    act(() => {
      pillGroup.onChange('not_used');
    });

    expect(dismissDraft.save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reason: 'not_used',
        comment: 'No vulnerable code path is reachable in this repository.',
      })
    );
    submit();
    expect(dismiss.mutate).toHaveBeenCalledWith(
      {
        findingId: 'finding-1',
        reason: 'not_used',
        comment: 'No vulnerable code path is reachable in this repository.',
      },
      expect.any(Object)
    );
  });

  it('caps a restored durable draft comment at the dismissal comment limit', () => {
    const restored = 'y'.repeat(MAX_DISMISS_COMMENT_LENGTH + 25);
    dismissDraft.draft = {
      reason: 'inaccurate',
      comment: restored,
      lastError: null,
      lastErrorKey: null,
      retryable: null,
    };
    const tree = renderScreen();

    const capped = 'y'.repeat(MAX_DISMISS_COMMENT_LENGTH);
    expect(findCommentInput(tree.root).props.defaultValue).toBe(capped);
    submit();
    expect(dismiss.mutate).toHaveBeenCalledWith(
      { findingId: 'finding-1', reason: 'inaccurate', comment: capped },
      expect.any(Object)
    );
    expect(dismissDraft.persist).toHaveBeenCalledWith(expect.objectContaining({ comment: capped }));
  });

  it('leaves the reason unselected when the finding has no recommendation', () => {
    const tree = renderScreen();

    expect(doneDisabled()).toBe(true);
    expect(findCommentInput(tree.root).props.defaultValue).toBe('');
    expect(findCommentInput(tree.root).props.maxLength).toBe(MAX_DISMISS_COMMENT_LENGTH);
  });

  it('waits for the finding read before applying analysis defaults', () => {
    finding.isLoading = true;
    finding.data = undefined;
    const tree = renderScreen();

    expect(tree.root.findAllByType(ScrollView)).toHaveLength(0);

    finding.isLoading = false;
    finding.data = {
      status: 'open',
      ...FINDING_IDENTITY,
      analysis: SANDBOX_DEFAULTS_ANALYSIS,
    };
    act(() => {
      tree.update(
        createElement(DismissFindingScreen, { scope: 'personal', findingId: 'finding-1' })
      );
    });

    expect(doneDisabled()).toBe(false);
    expect(findCommentInput(tree.root).props.defaultValue).toBe(
      'No vulnerable code path is reachable in this repository.'
    );
  });

  it('waits for the capability read before applying analysis defaults', () => {
    finding.data = {
      status: 'open',
      ...FINDING_IDENTITY,
      analysis: SANDBOX_DEFAULTS_ANALYSIS,
    };
    capability.status = 'loading';
    capability.isLoading = true;
    capability.canManage = false;
    const tree = renderScreen();

    expect(tree.root.findAllByType(ScrollView)).toHaveLength(0);

    capability.status = 'allowed';
    capability.isLoading = false;
    capability.canManage = true;
    act(() => {
      tree.update(
        createElement(DismissFindingScreen, { scope: 'personal', findingId: 'finding-1' })
      );
    });

    expect(doneDisabled()).toBe(false);
    expect(findCommentInput(tree.root).props.defaultValue).toBe(
      'No vulnerable code path is reachable in this repository.'
    );
  });

  it('lets a durable draft with an empty reason and comment win over analysis defaults', () => {
    dismissDraft.draft = {
      reason: '',
      comment: '',
      lastError: null,
      lastErrorKey: null,
      retryable: null,
    };
    finding.data = {
      status: 'open',
      ...FINDING_IDENTITY,
      analysis: SANDBOX_DEFAULTS_ANALYSIS,
    };
    const tree = renderScreen();

    expect(doneDisabled()).toBe(true);
    expect(findCommentInput(tree.root).props.defaultValue).toBe('');
  });

  it('lets a durable draft value win over analysis defaults', () => {
    dismissDraft.draft = {
      reason: 'inaccurate',
      comment: 'Draft note',
      lastError: null,
      lastErrorKey: null,
      retryable: null,
    };
    finding.data = {
      status: 'open',
      ...FINDING_IDENTITY,
      analysis: SANDBOX_DEFAULTS_ANALYSIS,
    };
    const tree = renderScreen();

    expect(doneDisabled()).toBe(false);
    expect(findCommentInput(tree.root).props.defaultValue).toBe('Draft note');
    submit();
    expect(dismiss.mutate).toHaveBeenCalledWith(
      { findingId: 'finding-1', reason: 'inaccurate', comment: 'Draft note' },
      expect.any(Object)
    );
  });

  it('keeps user edits when a background refetch returns another analysis', () => {
    finding.data = {
      status: 'open',
      ...FINDING_IDENTITY,
      analysis: SANDBOX_DEFAULTS_ANALYSIS,
    };
    const tree = renderScreen();
    act(() => {
      pillGroup.onChange('inaccurate');
    });
    act(() => {
      (findCommentInput(tree.root).props.onChangeText as (value: string) => void)('Edited note');
    });

    finding.data = {
      status: 'open',
      ...FINDING_IDENTITY,
      analysis: TRIAGE_DEFAULTS_ANALYSIS,
    };
    act(() => {
      tree.update(
        createElement(DismissFindingScreen, { scope: 'personal', findingId: 'finding-1' })
      );
    });

    expect(findCommentInput(tree.root).props.defaultValue).toBe(
      'No vulnerable code path is reachable in this repository.'
    );
    submit();
    expect(dismiss.mutate).toHaveBeenCalledWith(
      { findingId: 'finding-1', reason: 'inaccurate', comment: 'Edited note' },
      expect.any(Object)
    );
  });

  it('caps typed comments at the dismissal comment limit before saving and submitting', () => {
    const tree = renderScreen();
    const longComment = 'x'.repeat(MAX_DISMISS_COMMENT_LENGTH + 20);

    act(() => {
      (findCommentInput(tree.root).props.onChangeText as (value: string) => void)(longComment);
    });

    const capped = 'x'.repeat(MAX_DISMISS_COMMENT_LENGTH);
    expect(dismissDraft.save).toHaveBeenLastCalledWith(
      expect.objectContaining({ comment: capped })
    );
    selectReason();
    submit();
    expect(dismiss.mutate).toHaveBeenCalledWith(
      { findingId: 'finding-1', reason: 'not_used', comment: capped },
      expect.any(Object)
    );
  });
});

describe('DismissFindingScreen draft persistence on type', () => {
  beforeEach(() => {
    dismissDraft.draft = null;
    dismissDraft.hydrated = true;
    dismissDraft.persist.mockClear();
    dismissDraft.save.mockClear();
    currentUser.userId = 'user-1';
    currentUser.isLoading = false;
  });

  it('persists the reason as a draft on selection', () => {
    renderScreen();
    selectReason();

    expect(dismissDraft.save).toHaveBeenCalledWith({
      reason: 'not_used',
      comment: '',
      lastError: null,
      lastErrorKey: null,
      retryable: null,
    });
  });

  it('persists the comment as a draft on typing', () => {
    const root = renderScreen();

    act(() => {
      (findCommentInput(root.root).props.onChangeText as (value: string) => void)('some context');
    });

    expect(dismissDraft.save).toHaveBeenCalledWith({
      reason: '',
      comment: 'some context',
      lastError: null,
      lastErrorKey: null,
      retryable: null,
    });
  });

  it('starts a fresh form when the scope changes', () => {
    const tree = renderScreen();
    selectReason();
    const firstInput = findCommentInput(tree.root);
    act(() => {
      (firstInput.props.onChangeText as (value: string) => void)('personal-only note');
    });
    expect(doneDisabled()).toBe(false);

    act(() => {
      tree.update(createElement(DismissFindingScreen, { scope: 'org-1', findingId: 'finding-1' }));
    });

    expect(doneDisabled()).toBe(true);
    const nextInput = findCommentInput(tree.root);
    expect(nextInput).not.toBe(firstInput);
    expect(nextInput.props.defaultValue).toBe('');
  });

  it('starts a fresh form when the finding changes', () => {
    const tree = renderScreen();
    selectReason();
    act(() => {
      (findCommentInput(tree.root).props.onChangeText as (value: string) => void)('first note');
    });

    act(() => {
      tree.update(
        createElement(DismissFindingScreen, { scope: 'personal', findingId: 'finding-2' })
      );
    });

    expect(doneDisabled()).toBe(true);
    expect(findCommentInput(tree.root).props.defaultValue).toBe('');
  });

  it('starts a fresh form when the signed-in account changes', () => {
    const tree = renderScreen();
    selectReason();
    act(() => {
      (findCommentInput(tree.root).props.onChangeText as (value: string) => void)('account-a note');
    });
    expect(doneDisabled()).toBe(false);

    currentUser.userId = 'user-2';
    act(() => {
      tree.update(
        createElement(DismissFindingScreen, { scope: 'personal', findingId: 'finding-1' })
      );
    });

    expect(doneDisabled()).toBe(true);
    expect(findCommentInput(tree.root).props.defaultValue).toBe('');
  });

  it('preserves the last failure when typing after a failure', () => {
    dismissDraft.draft = {
      reason: 'not_used',
      comment: '',
      lastError: 'boom',
      lastErrorKey: 'securityAgent.mutations.actionBlocked',
      retryable: true,
    };
    const root = renderScreen();

    act(() => {
      (findCommentInput(root.root).props.onChangeText as (value: string) => void)('edited');
    });

    expect(dismissDraft.save).toHaveBeenCalledWith(
      expect.objectContaining({
        comment: 'edited',
        lastError: 'boom',
        lastErrorKey: 'securityAgent.mutations.actionBlocked',
        retryable: true,
      })
    );
  });
});
