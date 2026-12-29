/* eslint-disable max-lines -- the Analyze, link-routing, navigation, and remediation action suites share one row harness. */
// The row's quick action is the only place the findings list offers Analyze,
// and it is also where an opened remediation PR is offered. These cases pin the
// enablement contract for Analyze — available runs, every unavailable capacity
// state keeps it disabled and names the reason for assistive tech — and the
// link route it shares with the remediation panel: a supported review link
// navigates in-app, everything else goes through the shared external-link
// helper.

import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { FindingRow } from './finding-row';
import { type SecurityFinding } from '@/lib/security-agent';
import { type SecurityAnalysisCapacityState } from '@/lib/security-analysis-capacity';

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
  openBrowser: vi.fn(),
  linkingOpenUrl: vi.fn(),
  toastError: vi.fn(),
  useStartSecurityAnalysis: vi.fn((..._args: unknown[]) => ({ mutate: vi.fn(), isPending: false })),
  onStartAnalysis: vi.fn(),
}));

const layoutDirection = vi.hoisted(() => ({ isRTL: false }));

vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  Linking: { openURL: mocks.linkingOpenUrl },
  I18nManager: layoutDirection,
}));
vi.mock('expo-web-browser', () => ({ openBrowserAsync: mocks.openBrowser }));
vi.mock('sonner-native', () => ({ toast: { error: mocks.toastError } }));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: mocks.routerPush }),
  useFocusEffect: () => undefined,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/spinning-icon', () => ({ SpinningIcon: 'SpinningIcon' }));
vi.mock('@/components/ui/icons', () => ({
  Brain: 'Brain',
  ExternalLink: 'ExternalLink',
  GitPullRequest: 'GitPullRequest',
  Loader2: 'Loader2',
  RefreshCw: 'RefreshCw',
  XCircle: 'XCircle',
}));
vi.mock('@/components/security-agent/finding-tone', () => ({
  FINDING_ICONS: new Proxy({}, { get: () => 'Icon' }),
  FINDING_TONE_TEXT_CLASS: { muted: 'text-muted-foreground' },
  findingToneColor: () => '#000',
}));
vi.mock('@/lib/hooks/use-security-findings', () => ({
  useStartSecurityAnalysis: (...args: unknown[]) => mocks.useStartSecurityAnalysis(...args),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    foreground: '#000',
    mutedForeground: '#666',
    primaryForeground: '#fff',
  }),
}));
vi.mock('@/lib/utils', () => ({
  cn: (...values: unknown[]) => values.filter(Boolean).join(' '),
  lookup: (dictionary: Readonly<Record<string, unknown>>, key: string) =>
    Object.hasOwn(dictionary, key) ? dictionary[key] : undefined,
}));
vi.mock('@kilocode/app-shared/security-agent', async importOriginal => ({
  ...(await importOriginal<object>()),
  getSecurityAnalysisPresentation: () => ({ icon: 'scan', tone: 'muted', spinning: false }),
  getSecurityDeadlinePresentation: () => null,
  getSecurityFindingAnalysisState: () => 'not-analyzed',
}));

type R = TestRenderer.ReactTestRenderer;

const PR_OPENED = { status: 'pr_opened' } as const;

function findingFixture(overrides: Record<string, unknown> = {}): SecurityFinding {
  return {
    id: 'finding-1',
    status: 'open',
    severity: 'high',
    title: 'Unsanitized input in handler',
    repo_full_name: 'kilo/demo',
    analysis_status: null,
    analysis: null,
    remediationSummary: null,
    remediationCapability: { canStart: false, canRetry: false, canCancel: false },
    ...overrides,
  } as unknown as SecurityFinding;
}

type RemediationRowProps = {
  isStartingRemediation?: boolean;
  isCancellingRemediation?: boolean;
  onStartRemediation?: (finding: SecurityFinding) => void;
  onRetryRemediation?: (finding: SecurityFinding) => void;
  onCancelRemediation?: (finding: SecurityFinding) => void;
};

type RenderRowOptions = RemediationRowProps & { isStartingAnalysis?: boolean };

function renderRow(
  capacityState: SecurityAnalysisCapacityState,
  finding: SecurityFinding = findingFixture(),
  options: RenderRowOptions = {}
): R {
  const { isStartingAnalysis = false, ...remediation } = options;
  const ref: { current: R | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(FindingRow, {
        finding,
        scope: 'personal',
        slaEnabled: false,
        capacityState,
        isStartingAnalysis,
        onStartAnalysis: (startedFinding: SecurityFinding) => {
          mocks.onStartAnalysis(startedFinding);
        },
        ...remediation,
      })
    );
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function pressQuickAction(tree: R): void {
  const button = tree.root.findByType(Button);
  act(button.props.onPress as () => void);
}

function quickActionLabels(tree: R): unknown[] {
  return tree.root.findAllByType(Text).map(node => node.props.children);
}

describe('FindingRow quick Analyze action', () => {
  beforeEach(() => {
    mocks.useStartSecurityAnalysis.mockClear();
    mocks.onStartAnalysis.mockClear();
  });

  it('delegates analysis starts to the screen-provided handler', () => {
    const tree = renderRow('available');
    const button = tree.root.findByType(Button);
    expect(button.props.disabled).toBe(false);
    expect(button.props.accessibilityState).toBeUndefined();
    expect(button.props.accessibilityHint).toBeUndefined();
    act(button.props.onPress as () => void);
    expect(mocks.onStartAnalysis).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'finding-1' })
    );
    // The mutation and its organization observers belong to the list screen,
    // never to each mounted row.
    expect(mocks.useStartSecurityAnalysis).not.toHaveBeenCalled();
  });

  it.each([
    { state: 'full', hint: 'securityAgent.analysis.capacityFull' },
    { state: 'error', hint: 'securityAgent.analysis.couldNotCheckCapacity' },
    { state: 'loading', hint: undefined },
  ] as const)('keeps the action disabled and explained while $state', ({ state, hint }) => {
    const tree = renderRow(state);
    const button = tree.root.findByType(Button);
    expect(button.props.disabled).toBe(true);
    expect(button.props.accessibilityHint).toBe(hint);
    // Only the capacity read itself reads as busy; a full or failed read must
    // not spin forever.
    expect(button.props.accessibilityState).toEqual(
      state === 'loading' ? { busy: true } : undefined
    );
  });

  it('reads as busy while the start request is in flight', () => {
    const tree = renderRow('available', findingFixture(), { isStartingAnalysis: true });
    const button = tree.root.findByType(Button);
    expect(button.props.disabled).toBe(true);
    expect(button.props.accessibilityState).toEqual({ busy: true });
    expect(quickActionLabels(tree)).toContain('securityAgent.findingRow.analyze');
    expect(
      tree.root.findAllByType('SpinningIcon').filter(node => node.props.icon === 'Loader2')
    ).toHaveLength(1);
  });

  it('aligns server-authored titles to the RTL start edge', () => {
    layoutDirection.isRTL = true;
    try {
      const tree = renderRow('available');
      const title = tree.root
        .findAllByType(Text)
        .find(node => node.props.children === 'Unsanitized input in handler');
      expect(title?.props.style).toEqual({ textAlign: 'right' });
    } finally {
      layoutDirection.isRTL = false;
    }
  });

  it('offers no Analyze action once the finding is analyzed', () => {
    const tree = renderRow('available', findingFixture({ analysis_status: 'completed' }));
    expect(tree.root.findAllByType(Button)).toHaveLength(0);
    expect(mocks.useStartSecurityAnalysis).not.toHaveBeenCalled();
  });

  it('shows the remediation PR instead of Analyze when one is open', () => {
    const tree = renderRow(
      'available',
      findingFixture({
        remediationSummary: { ...PR_OPENED, prUrl: 'https://example.com/pr/1' },
      })
    );
    const button = tree.root.findByType(Button);
    expect(button.props.disabled).toBeUndefined();
    expect(button.props.accessibilityHint).toBeUndefined();
  });
});

function prOpened(prUrl: string): Record<string, unknown> {
  return { remediationSummary: { ...PR_OPENED, prUrl } };
}

describe('FindingRow quick action link routing', () => {
  beforeEach(() => {
    mocks.routerPush.mockReset();
    mocks.openBrowser.mockReset();
    mocks.linkingOpenUrl.mockReset();
    mocks.toastError.mockReset();
  });

  it('opens a supported review link on the in-app review route', () => {
    pressQuickAction(
      renderRow('available', findingFixture(prOpened('https://github.com/kilo/demo/pull/123')))
    );

    expect(mocks.routerPush).toHaveBeenCalledWith('/(app)/pr-review/kilo/demo/123');
    expect(mocks.openBrowser).not.toHaveBeenCalled();
    expect(mocks.linkingOpenUrl).not.toHaveBeenCalled();
  });

  it('opens a review link its provider does not serve in the browser', async () => {
    const url = 'https://github.example.com/kilo/demo/pull/123';
    pressQuickAction(renderRow('available', findingFixture(prOpened(url))));

    await vi.waitFor(() => {
      expect(mocks.openBrowser).toHaveBeenCalledWith(url);
    });
    expect(mocks.routerPush).not.toHaveBeenCalled();
    expect(mocks.linkingOpenUrl).not.toHaveBeenCalled();
  });

  it('keeps an unsupported destination out of the OS opener', async () => {
    pressQuickAction(renderRow('available', findingFixture(prOpened('ftp://example.com/pr/123'))));

    await vi.waitFor(() => {
      expect(mocks.toastError.mock.calls[0]?.[0]).toBe('common.couldNotOpen');
    });
    expect(mocks.routerPush).not.toHaveBeenCalled();
    expect(mocks.openBrowser).not.toHaveBeenCalled();
    expect(mocks.linkingOpenUrl).not.toHaveBeenCalled();
  });
});

describe('FindingRow open navigation', () => {
  beforeEach(() => {
    mocks.routerPush.mockReset();
  });

  it('opens the finding once on a fast double tap on the row', () => {
    const tree = renderRow('available');
    const row = tree.root.find(
      node => String(node.type) === 'Pressable' && node.props.accessibilityRole === 'button'
    );

    act(() => {
      (row.props.onPress as () => void)();
      (row.props.onPress as () => void)();
    });

    expect(mocks.routerPush).toHaveBeenCalledTimes(1);
    expect(mocks.routerPush).toHaveBeenCalledWith(
      '/(app)/security-agent/personal/findings/finding-1'
    );
  });
});

describe('FindingRow remediation quick actions', () => {
  function remediationCapability(overrides: Record<string, unknown> = {}) {
    return { canStart: false, canRetry: false, canCancel: false, ...overrides };
  }

  it('renders Fix for startable remediation and starts it', () => {
    const onStartRemediation = vi.fn<(finding: SecurityFinding) => void>();
    const finding = findingFixture({
      analysis_status: 'completed',
      remediationCapability: remediationCapability({ canStart: true }),
    });
    const tree = renderRow('available', finding, { onStartRemediation });
    expect(quickActionLabels(tree)).toContain('securityAgent.findingRow.fix');
    const button = tree.root.findByType(Button);
    expect(button.props.accessibilityState).toBeUndefined();
    expect(button.props.disabled).toBe(false);
    act(button.props.onPress as () => void);
    expect(onStartRemediation).toHaveBeenCalledWith(finding);
  });

  it('renders Retry fix for retryable remediation and retries it', () => {
    const onRetryRemediation = vi.fn<(finding: SecurityFinding) => void>();
    const finding = findingFixture({
      analysis_status: 'completed',
      remediationCapability: remediationCapability({ canRetry: true }),
    });
    const tree = renderRow('available', finding, { onRetryRemediation });
    expect(quickActionLabels(tree)).toContain('securityAgent.findingRow.retryFix');
    const button = tree.root.findByType(Button);
    expect(button.props.accessibilityState).toBeUndefined();
    expect(button.props.disabled).toBe(false);
    act(button.props.onPress as () => void);
    expect(onRetryRemediation).toHaveBeenCalledWith(finding);
  });

  it('renders Cancel for cancellable remediation and requests cancellation', () => {
    const onCancelRemediation = vi.fn<(finding: SecurityFinding) => void>();
    const finding = findingFixture({
      analysis_status: 'completed',
      remediationCapability: remediationCapability({
        canCancel: true,
        cancelAttemptId: 'attempt-1',
      }),
    });
    const tree = renderRow('available', finding, { onCancelRemediation });
    expect(quickActionLabels(tree)).toContain('common.cancel');
    const button = tree.root.findByType(Button);
    expect(button.props.accessibilityState).toBeUndefined();
    expect(button.props.disabled).toBe(false);
    act(button.props.onPress as () => void);
    expect(onCancelRemediation).toHaveBeenCalledWith(finding);
  });

  it('falls back to the summary latest attempt id for Cancel', () => {
    const finding = findingFixture({
      analysis_status: 'completed',
      remediationCapability: remediationCapability({ canCancel: true }),
      remediationSummary: { latestAttemptId: 'attempt-fallback' },
    });
    const tree = renderRow('available', finding, {
      onCancelRemediation: vi.fn<(finding: SecurityFinding) => void>(),
    });
    expect(quickActionLabels(tree)).toContain('common.cancel');
  });

  it('prefers View PR over remediation actions when a PR is open', () => {
    const finding = findingFixture({
      remediationSummary: { status: 'pr_opened', prUrl: 'https://github.com/kilo/demo/pull/1' },
      remediationCapability: remediationCapability({
        canStart: true,
        canRetry: true,
        canCancel: true,
        cancelAttemptId: 'attempt-1',
      }),
    });
    const tree = renderRow('available', finding, {
      onStartRemediation: vi.fn<(finding: SecurityFinding) => void>(),
      onRetryRemediation: vi.fn<(finding: SecurityFinding) => void>(),
      onCancelRemediation: vi.fn<(finding: SecurityFinding) => void>(),
    });
    expect(quickActionLabels(tree)).toContain('securityAgent.findingRow.viewPr');
    expect(quickActionLabels(tree)).not.toContain('securityAgent.findingRow.fix');
  });

  it.each([
    {
      action: 'Fix',
      capability: { canStart: true },
      inFlight: { isStartingRemediation: true },
      label: 'securityAgent.findingRow.fix',
    },
    {
      action: 'Retry fix',
      capability: { canRetry: true },
      inFlight: { isStartingRemediation: true },
      label: 'securityAgent.findingRow.retryFix',
    },
    {
      action: 'Cancel',
      capability: { canCancel: true, cancelAttemptId: 'attempt-1' },
      inFlight: { isCancellingRemediation: true },
      label: 'common.cancel',
    },
  ])(
    'keeps the $action action disabled and loading while in flight',
    ({ capability, inFlight, label }) => {
      const finding = findingFixture({
        analysis_status: 'completed',
        remediationCapability: remediationCapability(capability),
      });
      const tree = renderRow('available', finding, {
        ...inFlight,
        onStartRemediation: vi.fn<(finding: SecurityFinding) => void>(),
        onRetryRemediation: vi.fn<(finding: SecurityFinding) => void>(),
        onCancelRemediation: vi.fn<(finding: SecurityFinding) => void>(),
      });
      expect(quickActionLabels(tree)).toContain(label);
      const button = tree.root.findByType(Button);
      expect(button.props.disabled).toBe(true);
      expect(button.props.accessibilityState).toEqual({ busy: true });
      expect(
        tree.root.findAllByType('SpinningIcon').filter(node => node.props.icon === 'Loader2')
      ).toHaveLength(1);
    }
  );

  it('falls back to a read-only label when remediation handlers are absent', () => {
    const finding = findingFixture({
      analysis_status: 'completed',
      remediationCapability: remediationCapability({ canStart: true }),
    });
    const tree = renderRow('available', finding);
    expect(tree.root.findAllByType(Button)).toHaveLength(0);
    expect(quickActionLabels(tree)).toContain('securityAgent.findingRow.nextRemediationAvailable');
  });
});
