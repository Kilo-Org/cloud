/* eslint-disable max-lines -- the load/back-state and dismiss-retry-card suites share one screen harness */

// Finding-detail load/back states and dismiss retry cards. The screen stays
// mounted while the dismiss sheet is open, so it re-reads the draft on focus.

import { createElement } from 'react';
import { type SecurityDismissDraft } from '@/lib/hooks/use-security-dismiss-draft';
import { SecurityCommandRetryCard } from './security-command-retry-card';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as OrganizationsModule from '@kilocode/app-shared/organizations';
import type * as ReactI18nextModule from 'react-i18next';

import { CenteredState } from '@/components/centered-state';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { SettingsRecoveryStatus } from './settings-recovery-status';
import { FindingDetailsPanel } from './finding-details-panel';
import { FindingAnalysisPanel } from './finding-analysis-panel';
import { FindingRemediationPanel } from './finding-remediation-panel';
import { Skeleton } from '@/components/ui/skeleton';
import { type SecurityFinding } from '@/lib/security-agent';
import { SECURITY_LEDGER_PERSISTENCE_FAILED_MESSAGE } from '@/lib/security-agent-ledger';
import { TRIAL_ENDED_BILLING_COPY_KEY, TRIAL_ENDED_COPY_KEY } from '@/lib/trial-refusal-copy';
import { FindingDetailScreen } from './finding-detail-screen';

const dismissDraft = vi.hoisted(() => ({
  draft: null as SecurityDismissDraft | null,
  clear: vi.fn(),
  refresh: vi.fn(),
}));

const finding = vi.hoisted(() => ({
  isLoading: false,
  isFetching: false,
  isError: false,
  isPending: false,
  // TanStack Query's `fetchStatus`: `paused` is a read the online manager will
  // not run, `fetching` one in flight, `idle` neither.
  fetchStatus: 'idle' as 'fetching' | 'paused' | 'idle',
  error: null as unknown,
  data: undefined as Pick<SecurityFinding, 'status' | 'repo_full_name'> | undefined,
  refetch: vi.fn(),
}));

const analysis = vi.hoisted(() => ({
  isLoading: false,
  isError: false,
  isPending: false,
  fetchStatus: 'idle' as 'fetching' | 'paused' | 'idle',
  data: undefined as unknown,
  refetch: vi.fn(),
}));

// The paused-read retry the screen offers for the finding: a plain `refetch`
// would only join the promise the online manager is holding.
const findingRetry = vi.hoisted(() => ({
  retry: vi.fn<() => Promise<void>>(),
  isRetrying: false,
}));

const connectivity = vi.hoisted(() => ({
  status: 'online' as 'online' | 'offline' | 'unknown',
}));

// The panels are stubs here (their own suites own their bodies), so the props
// the screen hands them are recorded to prove the read state reaches them.
const panelProps = vi.hoisted(() => ({
  analysis: null as Record<string, unknown> | null,
  remediation: null as Record<string, unknown> | null,
}));

const useSecurityAnalysis = vi.hoisted(() =>
  vi.fn((_scope: string, _findingId: string, _enabled?: boolean) => analysis)
);

const capability = vi.hoisted(() => ({ canManage: true }));

const trackInteraction = vi.hoisted(() => ({ mutate: vi.fn() }));
const navigation = vi.hoisted(() => ({ history: [] as string[] }));

const focusEffect = vi.hoisted(() => vi.fn());

vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  ActivityIndicator: 'ActivityIndicator',
  // EmptyState reads the scheme for its dark disc and glyph ink.
  useColorScheme: () => 'light',
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  // The header reads the window to decide whether its actions share the title
  // row; this phone is wide enough for them to.
  useWindowDimensions: () => ({ width: 390, fontScale: 1, height: 844 }),
}));
vi.mock('@/components/ui/icons', () => ({
  RotateCcw: 'RotateCcw',
  Ban: 'Ban',
  ShieldOff: 'ShieldOff',
  ChevronDown: 'ChevronDown',
  AlertCircle: 'AlertCircle',
  Lock: 'Lock',
  SearchX: 'SearchX',
  ServerCrash: 'ServerCrash',
  WifiOff: 'WifiOff',
}));
vi.mock('@/components/ui/directional-icons', () => ({ DirectionalChevronLeft: 'ChevronLeft' }));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('react-i18next', async importOriginal => ({
  // The refusal module imports `@/i18n`, whose init registers this plugin.
  ...(await importOriginal<typeof ReactI18nextModule>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('expo-router', () => ({
  useNavigationContainerRef: () => ({ addListener: () => () => undefined }),
  useRouter: () => ({
    push: (href: string) => navigation.history.push(href),
    back: () => navigation.history.pop(),
    replace: (href: string) => navigation.history.splice(-1, 1, href),
    // Parent history must not override the detail Stack's own history signal.
    canGoBack: () => true,
  }),
  useNavigation: () => ({ getState: () => ({ index: navigation.history.length - 1 }) }),
  useFocusEffect: focusEffect,
}));
// Back with no local history hands off through the push-then-retire hook (a
// literal `router.replace` crashes Android Fabric). Its own
// mechanics have their suite; here it stands in for the navigation call so the
// assertions stay about the resulting route list.
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({
    replace: (href: string) => navigation.history.splice(-1, 1, href),
  }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useMutedDisabledInk: () => '#666',
  useThemeColors: () => ({ foreground: '#000', mutedForeground: '#666' }),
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
vi.mock('@/lib/hooks/use-security-agent', () => ({
  useSecurityAgentCapability: () => capability,
  useTrackSecurityAgentInteraction: () => trackInteraction,
}));
vi.mock('@/lib/hooks/use-security-findings', () => ({
  useSecurityFinding: () => finding,
  useRetrySecurityFinding: () => findingRetry,
  useSecurityAnalysis: (scope: string, findingId: string, enabled?: boolean) =>
    useSecurityAnalysis(scope, findingId, enabled),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => connectivity.status,
}));
const dismissFailureCopy = vi.hoisted(() =>
  vi.fn((draft: { lastError: string | null }) => draft.lastError ?? '')
);

vi.mock('@/lib/hooks/use-security-dismiss-draft', () => ({
  useSecurityDismissDraft: () => dismissDraft,
  securityDismissFailureCopy: dismissFailureCopy,
}));
vi.mock('./security-command-retry-card', () => ({ SecurityCommandRetryCard: 'RetryCard' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/eyebrow', () => ({ Eyebrow: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Pressable' }));
vi.mock('@/lib/a11y/status-announcement', () => ({ useStatusAnnouncement: vi.fn() }));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: 'TabScreenScrollView',
}));
// The view switch is the shared segmented control, whose own suite owns its
// track, floor and selection tick. Here it only has to hand the screen's
// choices and the current one back, so a test can pick a view the way a press
// does.
const viewSwitch = vi.hoisted(() => ({
  props: null as null | {
    options: { value: string; label: string }[];
    value: string;
    onChange: (next: string) => void;
    accessibilityLabel: string;
    semantics?: 'choice' | 'tabs';
  },
}));
vi.mock('@/components/ui/segmented-control', () => ({
  SegmentedControl: (props: {
    options: { value: string; label: string }[];
    value: string;
    onChange: (next: string) => void;
    accessibilityLabel: string;
    semantics?: 'choice' | 'tabs';
  }) => {
    viewSwitch.props = props;
    return null;
  },
}));
vi.mock('@/components/security-agent/finding-analysis-panel', () => ({
  FindingAnalysisPanel: (props: Record<string, unknown>) => {
    panelProps.analysis = props;
    return null;
  },
}));
vi.mock('@/components/security-agent/finding-details-panel', () => ({
  FindingDetailsPanel: () => null,
}));
vi.mock('@/components/security-agent/finding-remediation-panel', () => ({
  FindingRemediationPanel: (props: Record<string, unknown>) => {
    panelProps.remediation = props;
    return null;
  },
}));
vi.mock('@/lib/utils', () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
}));

type R = TestRenderer.ReactTestRenderer;
let renderer: R | undefined = undefined;
const scopeRoot = '/(app)/security-agent/personal';
const detailPath = `${scopeRoot}/findings/finding-1`;

function renderScreen(findingId = 'finding-1'): R {
  const screen = createElement(FindingDetailScreen, { scope: 'personal', findingId });
  act(() => {
    if (renderer) {
      renderer.update(screen);
    } else {
      renderer = TestRenderer.create(screen);
    }
  });
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function press(tree: R, accessibilityLabel: string) {
  act(tree.root.findByProps({ accessibilityLabel }).props.onPress as () => void);
}

/** The view switch the screen mounted, as the shared control received it. */
function mountedViewSwitch() {
  const props = viewSwitch.props;
  if (!props) {
    throw new Error('finding view switch not mounted');
  }
  return props;
}

/** Pick one of the screen's views the way a press on the control does. */
function selectView(view: string): void {
  act(() => {
    mountedViewSwitch().onChange(view);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  trialRole.role = undefined;
  dismissDraft.draft = null;
  finding.isLoading = false;
  finding.isFetching = false;
  finding.isError = false;
  finding.isPending = false;
  finding.fetchStatus = 'idle';
  finding.error = null;
  finding.data = { status: 'open', repo_full_name: 'org/repo' };
  finding.refetch.mockReset();
  analysis.isLoading = false;
  analysis.isError = false;
  analysis.isPending = false;
  analysis.fetchStatus = 'idle';
  analysis.data = undefined;
  findingRetry.retry.mockReset();
  findingRetry.retry.mockResolvedValue(undefined);
  findingRetry.isRetrying = false;
  connectivity.status = 'online';
  panelProps.analysis = null;
  panelProps.remediation = null;
  capability.canManage = true;
  navigation.history = [detailPath];
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

describe('FindingDetailScreen view switch', () => {
  // The three views are the app's one view switch, so the screen mounts the
  // shared segmented control instead of a strip of its own: the track, the
  // selected pill and the control's floor are the primitive's.
  it('mounts the shared segmented control over the three views', () => {
    renderScreen();
    const control = mountedViewSwitch();

    expect(control.options.map(option => option.value)).toEqual([
      'details',
      'analysis',
      'remediation',
    ]);
    expect(control.value).toBe('details');
    // Each view swaps the body below the strip, so a reader hears tabs, and the
    // tab list is named by the screen's own title.
    expect(control.semantics).toBe('tabs');
    expect(control.accessibilityLabel).toBe('securityAgent.findingDetail.title');
  });
});

describe('FindingDetailScreen pane containers', () => {
  it.each([
    ['analysis', FindingAnalysisPanel],
    ['remediation', FindingRemediationPanel],
  ] as const)('keeps finding Retry outside the selected %s pane scroller', (tab, Panel) => {
    finding.isError = true;
    finding.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    const tree = renderScreen();
    selectView(tab);
    expect(tree.root.findAllByType(TabScreenScrollView)).toHaveLength(0);
    expect(tree.root.findAllByType(Panel)).toHaveLength(1);
    expect(tree.root.findAllByType(CenteredState)).toHaveLength(0);
    press(tree, 'common.retry');
    expect(finding.refetch).toHaveBeenCalledOnce();
    expect(analysis.refetch).not.toHaveBeenCalled();
  });

  it('keeps cached details mounted through a failed refetch and Retry', () => {
    const tree = renderScreen();
    const details = tree.root.findByType(FindingDetailsPanel);
    finding.isError = true;
    finding.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    renderScreen();
    expect(tree.root.findByType(FindingDetailsPanel)).toBe(details);
    expect(tree.root.findAllByType(TabScreenScrollView)).toHaveLength(1);
    expect(tree.root.findAllByType(CenteredState)).toHaveLength(0);
    expect(tree.root.findAllByType(QueryError)).toHaveLength(0);
    const retry = tree.root.findByType(SettingsRecoveryStatus);
    expect(retry.props.message).toBe('securityAgent.dismiss.couldNotLoad');
    press(tree, 'common.retry');
    expect(finding.refetch).toHaveBeenCalledOnce();
    expect(analysis.refetch).not.toHaveBeenCalled();
    finding.isFetching = true;
    renderScreen();
    expect(retry.props.isRetrying).toBe(true);
    expect(tree.root.findByType(FindingDetailsPanel)).toBe(details);
    finding.isFetching = false;
    finding.isError = false;
    finding.error = null;
    renderScreen();
    expect(tree.root.findByType(FindingDetailsPanel)).toBe(details);
    expect(tree.root.findAllByType(SettingsRecoveryStatus)).toHaveLength(0);
  });

  it.each(['NOT_FOUND', 'FORBIDDEN'])('does not retain cached details after %s', code => {
    finding.isError = true;
    finding.error = { data: { code } };
    const tree = renderScreen();
    expect(tree.root.findAllByType(FindingDetailsPanel)).toHaveLength(0);
    expect(tree.root.findAllByType(TabScreenScrollView)).toHaveLength(0);
    expect(tree.root.findAllByType(CenteredState)).toHaveLength(1);
    expect(tree.root.findAllByType(SettingsRecoveryStatus)).toHaveLength(0);
    expect(tree.root.findAllByProps({ accessibilityLabel: 'common.retry' })).toHaveLength(0);
  });
});

describe('FindingDetailScreen analysis query activation', () => {
  // The analysis query polls while a run is active, so it stays disabled until
  // an analysis surface (analysis or remediation) is the selected tab: the
  // details tab reads the finding, never its analysis.
  function enabledArg(): unknown {
    return useSecurityAnalysis.mock.lastCall?.[2];
  }

  function pressTab(index: number) {
    selectView(['details', 'analysis', 'remediation'][index] ?? 'details');
  }

  it('reads the analysis only while an analysis surface is selected', () => {
    renderScreen();
    expect(enabledArg()).toBeFalsy();

    pressTab(1);
    expect(enabledArg()).toBe(true);

    pressTab(2);
    expect(enabledArg()).toBe(true);

    pressTab(0);
    expect(enabledArg()).toBeFalsy();
  });

  it('keeps the analysis query off while the finding is unavailable', () => {
    finding.isError = true;
    finding.error = { data: { code: 'NOT_FOUND' } };
    finding.data = undefined;
    const tree = renderScreen();

    expect(tree.root.findAllByType(CenteredState)).toHaveLength(1);
    expect(useSecurityAnalysis).toHaveBeenCalled();
    expect(enabledArg()).toBeFalsy();
  });
});

describe('FindingDetailScreen dismiss retry card states', () => {
  it.each([
    null,
    { reason: 'not_used', comment: '', lastError: null, lastErrorKey: null, retryable: null },
  ])('renders no retry card without a recorded failure: %j', draft => {
    dismissDraft.draft = draft;
    expect(renderScreen().root.findAllByType(SecurityCommandRetryCard)).toHaveLength(0);
  });

  it.each([
    ['Network error', true],
    ['Security service is not configured', false],
  ] as const)('renders the %s failure with retryable=%s', (lastError, retryable) => {
    dismissDraft.draft = {
      reason: 'not_used',
      comment: '',
      lastError,
      lastErrorKey: null,
      retryable,
    };
    const card = renderScreen().root.findByType(SecurityCommandRetryCard);
    expect(card.props).toMatchObject({ lastError, retryable });
  });

  it.each([
    ['marker with retryable false', SECURITY_LEDGER_PERSISTENCE_FAILED_MESSAGE, false],
    ['legacy null retryable', 'Network error', null],
  ] as const)('matches the sheet retry rule for a %s draft', (_label, lastError, retryable) => {
    dismissDraft.draft = {
      reason: 'not_used',
      comment: '',
      lastError,
      lastErrorKey: null,
      retryable,
    };
    const card = renderScreen().root.findByType(SecurityCommandRetryCard);

    expect(card.props.retryable).toBe(true);
  });

  it('gives a billing role the plan step under a stored trial refusal', () => {
    trialRole.role = 'owner';
    dismissDraft.draft = {
      reason: 'not_used',
      comment: '',
      lastError: 'The organization trial has ended.',
      lastErrorKey: TRIAL_ENDED_BILLING_COPY_KEY,
      retryable: false,
    };
    const card = renderScreen().root.findByType(SecurityCommandRetryCard);

    expect(card.props.action).toMatchObject({ label: 'organization.hub.manageBilling' });
    // The step ends the refusal; the Retry/Discard rules still come from the
    // stored failure, and a terminal one keeps the card without a retry.
    expect(card.props.retryable).toBe(false);
  });

  it('keeps a stored trial refusal on the member copy with no step', () => {
    trialRole.role = 'member';
    dismissDraft.draft = {
      reason: 'not_used',
      comment: '',
      lastError: 'The organization trial has ended.',
      lastErrorKey: TRIAL_ENDED_COPY_KEY,
      retryable: false,
    };
    const card = renderScreen().root.findByType(SecurityCommandRetryCard);

    expect(card.props.action).toBeUndefined();
  });

  // The stored key names which refusal the draft recorded, not which reader saw
  // it: a draft written while the role read was unresolved gains the sentence
  // and the step together when a billing role opens it, and a draft written by
  // a billing role keeps the ask-an-owner copy, without a step, for a member.
  it('gives a billing role the step under a refusal stored with the ask-an-owner key', () => {
    trialRole.role = 'owner';
    dismissDraft.draft = {
      reason: 'not_used',
      comment: '',
      lastError: 'The organization trial has ended.',
      lastErrorKey: TRIAL_ENDED_COPY_KEY,
      retryable: false,
    };
    const card = renderScreen().root.findByType(SecurityCommandRetryCard);

    expect(card.props.action).toMatchObject({ label: 'organization.hub.manageBilling' });
    // The sentence is re-translated from the same role answer that built the
    // step, never from the reader the draft was written for.
    expect(dismissFailureCopy).toHaveBeenCalledWith(
      expect.objectContaining({ lastErrorKey: TRIAL_ENDED_COPY_KEY }),
      true
    );
  });

  it('keeps a member on the ask-an-owner copy with no step for a billing-keyed draft', () => {
    trialRole.role = 'member';
    dismissDraft.draft = {
      reason: 'not_used',
      comment: '',
      lastError: 'The organization trial has ended.',
      lastErrorKey: TRIAL_ENDED_BILLING_COPY_KEY,
      retryable: false,
    };
    const card = renderScreen().root.findByType(SecurityCommandRetryCard);

    expect(card.props.action).toBeUndefined();
    expect(dismissFailureCopy).toHaveBeenCalledWith(
      expect.objectContaining({ lastErrorKey: TRIAL_ENDED_BILLING_COPY_KEY }),
      false
    );
  });

  it('adds no step to a stored failure that is not the trial refusal', () => {
    trialRole.role = 'owner';
    dismissDraft.draft = {
      reason: 'not_used',
      comment: '',
      lastError: 'boom',
      lastErrorKey: 'securityAgent.mutations.actionBlocked',
      retryable: true,
    };
    const card = renderScreen().root.findByType(SecurityCommandRetryCard);

    expect(card.props.action).toBeUndefined();
    expect(card.props.retryable).toBe(true);
  });

  it('drops the card on discard by clearing the draft', () => {
    dismissDraft.draft = {
      reason: 'not_used',
      comment: '',
      lastError: 'boom',
      lastErrorKey: null,
      retryable: true,
    };
    const card = renderScreen().root.findByType(SecurityCommandRetryCard);
    act(card.props.onDiscard as () => void);

    expect(dismissDraft.clear).toHaveBeenCalledTimes(1);
  });

  it('re-reads the draft on focus', () => {
    renderScreen();

    act(focusEffect.mock.lastCall?.[0] as () => void);

    expect(dismissDraft.refresh).toHaveBeenCalledTimes(1);
  });
});

describe.each([true, false])('finding load states with local history=%s', hasLocalHistory => {
  beforeEach(() => {
    navigation.history = hasLocalHistory ? [scopeRoot, detailPath] : [detailPath];
  });

  function expectSafeBack(tree: R) {
    press(tree, 'common.goBack');
    expect(navigation.history).toEqual(
      hasLocalHistory ? [scopeRoot] : ['/(app)/security-agent/personal/findings']
    );
  }

  /** Whether the one rendered header keeps its subtitle line reserved. */
  function reservesSubtitle(tree: R): boolean {
    return tree.root.findByType(ScreenHeader).props.reserveSubtitle === true;
  }

  it('keeps Back available during loading without offering Retry', () => {
    finding.isLoading = true;
    finding.isFetching = true;
    finding.data = undefined;
    const tree = renderScreen();

    // Four body skeletons plus the bar on the header's reserved subtitle line.
    expect(tree.root.findAllByType(Skeleton)).toHaveLength(5);
    expect(reservesSubtitle(tree)).toBe(true);
    expect(tree.root.findAllByType(QueryError)).toHaveLength(0);
    expect(tree.root.findAllByProps({ accessibilityLabel: 'common.retry' })).toHaveLength(0);
    expectSafeBack(tree);
  });

  it('keeps Back safe while a transient load failure remains visible', () => {
    finding.isError = true;
    finding.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    finding.data = undefined;
    const tree = renderScreen();

    expect(tree.root.findAllByType(QueryError)).toHaveLength(1);
    // The header keeps the subtitle line it reserved while loading, and no bar
    // paints over it once the read has failed: this state leaves no skeleton.
    expect(tree.root.findAllByType(Skeleton)).toHaveLength(0);
    expect(reservesSubtitle(tree)).toBe(true);
    expectSafeBack(tree);
  });

  it('holds the failed load with retry progress while the retry runs', () => {
    finding.isError = true;
    finding.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    finding.data = undefined;
    const tree = renderScreen();
    expect(tree.root.findByType(QueryError).props.isRetrying).toBe(false);

    // React Query resets a failed query to pending when its retry starts, so
    // the surface has to survive isError turning false for the retry window.
    finding.isError = false;
    finding.error = null;
    finding.isFetching = true;
    renderScreen();

    expect(tree.root.findAllByType(QueryError)).toHaveLength(1);
    expect(tree.root.findByType(QueryError).props.isRetrying).toBe(true);
    // The body stays on the error surface; only the header's reserved subtitle
    // bar remains, so the retry window paints no body skeleton.
    expect(tree.root.findAllByType(Skeleton)).toHaveLength(1);

    finding.isFetching = false;
    finding.data = { status: 'open', repo_full_name: 'org/recovered' };
    renderScreen();

    expect(tree.root.findAllByType(QueryError)).toHaveLength(0);
    expect(tree.root.findAllByProps({ children: 'org/recovered' })).toHaveLength(1);
  });

  it('returns to the paused face when the read re-pauses after a failed retry', () => {
    // The deliberate retry runs even while offline, so it can fail and stamp
    // the failure hold. Its own Retry is a plain refetch, which only re-pauses
    // the read; the hold must not keep the paused card off the screen then,
    // because that card holds the only attempt that can run while offline.
    finding.isError = true;
    finding.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    finding.data = undefined;
    const tree = renderScreen();
    expect(tree.root.findByType(QueryError).props.variant).toBeUndefined();

    finding.isError = false;
    finding.error = null;
    finding.isPending = true;
    finding.fetchStatus = 'paused';
    finding.isFetching = false;
    connectivity.status = 'offline';
    renderScreen();

    const error = tree.root.findByType(QueryError);
    expect(error.props.variant).toBe('offline');
    expect(error.props.message).toBe('securityAgent.dismiss.couldNotLoad');
    act(error.props.onRetry as () => void);
    expect(findingRetry.retry).toHaveBeenCalledOnce();
  });

  it('does not carry a failed load onto another finding', () => {
    finding.isError = true;
    finding.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    finding.data = undefined;
    const tree = renderScreen();
    expect(tree.root.findAllByType(QueryError)).toHaveLength(1);

    finding.isError = false;
    finding.error = null;
    finding.isFetching = true;
    renderScreen('finding-2');

    expect(tree.root.findAllByType(QueryError)).toHaveLength(0);
    // Four body skeletons plus the bar on the header's reserved subtitle line.
    expect(tree.root.findAllByType(Skeleton)).toHaveLength(5);
  });

  it('recovers the finding through Retry after a transient load failure', () => {
    finding.isError = true;
    finding.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    finding.data = undefined;
    finding.refetch.mockImplementationOnce(() => {
      finding.isError = false;
      finding.error = null;
      finding.data = { status: 'open', repo_full_name: 'org/recovered' };
    });
    const tree = renderScreen();
    expect(
      tree.root.findAllByProps({ children: 'securityAgent.dismiss.couldNotLoad' })
    ).toHaveLength(1);

    press(tree, 'common.retry');
    renderScreen();

    expect(tree.root.findAllByProps({ children: 'org/recovered' })).toHaveLength(1);
    expect(tree.root.findAllByType(QueryError)).toHaveLength(0);
    expect(tree.root.findAllByProps({ accessibilityLabel: 'common.retry' })).toHaveLength(0);
    expectSafeBack(tree);
  });

  it.each(['NOT_FOUND', 'FORBIDDEN'])('shows unavailable guidance and safe Back for %s', code => {
    finding.isError = true;
    finding.error = { data: { code } };
    finding.data = undefined;
    const tree = renderScreen();

    expect(
      tree.root.findAllByProps({ children: 'securityAgent.dismiss.notFoundTitle' })
    ).toHaveLength(1);
    expect(
      tree.root.findAllByProps({ children: 'securityAgent.dismiss.notFoundDescription' })
    ).toHaveLength(1);
    expect(tree.root.findAllByProps({ accessibilityLabel: 'common.retry' })).toHaveLength(0);
    const notFound = tree.root.findByType(QueryError);
    expect(notFound.props.variant).toBe('not-found');
    expect(notFound.props.onRetry).toBeUndefined();
    // The first frame of every open is the loading one, so the not-found answer
    // keeps the line it reserved then instead of pulling the title up — held
    // blank, because no read is running to fill it.
    expect(tree.root.findAllByType(Skeleton)).toHaveLength(0);
    expect(reservesSubtitle(tree)).toBe(true);
    expectSafeBack(tree);
  });
});

describe('FindingDetailScreen paused finding read', () => {
  /** A first read the online manager paused: pending, not fetching, no data. */
  function pausedFinding() {
    finding.data = undefined;
    finding.isLoading = false;
    finding.isFetching = false;
    finding.isPending = true;
    finding.fetchStatus = 'paused';
  }

  it('names the connection instead of waiting on the skeleton', () => {
    connectivity.status = 'offline';
    pausedFinding();
    const tree = renderScreen();

    const error = tree.root.findByType(QueryError);
    expect(error.props.variant).toBe('offline');
    expect(error.props.message).toBe('securityAgent.dismiss.couldNotLoad');
    // No skeleton anywhere: neither the body placeholders nor the header's
    // reserved subtitle bar, which only a running read paints.
    expect(tree.root.findAllByType(Skeleton)).toHaveLength(0);
    expect(tree.root.findAllByType(TabScreenScrollView)).toHaveLength(0);
    // The paused surface keeps the subtitle line the loading frame reserved.
    expect(tree.root.findByType(ScreenHeader).props.reserveSubtitle).toBe(true);
  });

  it('offers the paused-read retry instead of a plain refetch', () => {
    connectivity.status = 'offline';
    pausedFinding();
    const tree = renderScreen();

    const error = tree.root.findByType(QueryError);
    act(error.props.onRetry as () => void);

    expect(findingRetry.retry).toHaveBeenCalledOnce();
    expect(finding.refetch).not.toHaveBeenCalled();
    expect(error.props.isRetrying).toBe(false);
  });

  it('keeps the skeleton while the connectivity is unsettled', () => {
    connectivity.status = 'unknown';
    pausedFinding();
    const tree = renderScreen();

    // Four body skeletons; the header paints no bar because no read is running.
    expect(tree.root.findAllByType(Skeleton)).toHaveLength(4);
    expect(tree.root.findAllByType(QueryError)).toHaveLength(0);
  });

  it('keeps the delivered finding on screen', () => {
    connectivity.status = 'offline';
    finding.isPending = false;
    finding.fetchStatus = 'idle';
    const tree = renderScreen();

    expect(tree.root.findAllByType(QueryError)).toHaveLength(0);
    expect(tree.root.findAllByType(TabScreenScrollView)).toHaveLength(1);
    expect(tree.root.findAllByProps({ children: 'org/repo' })).toHaveLength(1);
    expect(findingRetry.retry).not.toHaveBeenCalled();
  });

  it('hands both panels the analysis read state and the connectivity', () => {
    analysis.isPending = true;
    analysis.fetchStatus = 'paused';
    connectivity.status = 'offline';
    renderScreen();

    selectView('analysis');
    expect(panelProps.analysis).toMatchObject({
      isPending: true,
      fetchStatus: 'paused',
      connectivity: 'offline',
      isLoading: false,
      isError: false,
    });

    selectView('remediation');
    expect(panelProps.remediation).toMatchObject({
      isPending: true,
      fetchStatus: 'paused',
      connectivity: 'offline',
      isLoading: false,
      isError: false,
    });
  });
});
