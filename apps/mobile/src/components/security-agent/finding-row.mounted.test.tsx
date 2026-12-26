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

import type * as SecurityAgentModule from '@kilocode/app-shared/security-agent';

import { Button } from '@/components/ui/button';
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

vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  Linking: { openURL: mocks.linkingOpenUrl },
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
vi.mock('@/components/ui/icons', () => ({ ExternalLink: 'ExternalLink' }));
vi.mock('@/components/security-agent/finding-tone', () => ({
  FINDING_ICONS: new Proxy({}, { get: () => 'Icon' }),
  FINDING_TONE_TEXT_CLASS: { muted: 'text-muted-foreground' },
  findingToneColor: () => '#000',
}));
vi.mock('@/lib/hooks/use-security-findings', () => ({
  useStartSecurityAnalysis: (...args: unknown[]) => mocks.useStartSecurityAnalysis(...args),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000', mutedForeground: '#666' }),
}));
vi.mock('@/lib/utils', () => ({
  cn: (...values: unknown[]) => values.filter(Boolean).join(' '),
  lookup: (dictionary: Readonly<Record<string, unknown>>, key: string) =>
    Object.hasOwn(dictionary, key) ? dictionary[key] : undefined,
}));
vi.mock('@kilocode/app-shared/security-agent', async importOriginal => {
  const actual = await importOriginal<typeof SecurityAgentModule>();
  return {
    ...actual,
    getSecurityAnalysisPresentation: () => ({ icon: 'scan', tone: 'muted', spinning: false }),
    getSecurityDeadlinePresentation: () => null,
    getSecurityFindingAnalysisState: () => 'not-analyzed',
  };
});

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

function renderRow(
  capacityState: SecurityAnalysisCapacityState,
  finding: SecurityFinding = findingFixture(),
  isStartingAnalysis = false
): R {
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

describe('FindingRow quick Analyze action', () => {
  beforeEach(() => {
    mocks.useStartSecurityAnalysis.mockClear();
    mocks.onStartAnalysis.mockClear();
  });

  it('delegates analysis starts to the screen-provided handler', () => {
    const tree = renderRow('available');
    const button = tree.root.findByType(Button);
    expect(button.props.disabled).toBe(false);
    expect(button.props.loading).toBe(false);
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
    expect(button.props.loading).toBe(state === 'loading');
  });

  it('reads as busy while the start request is in flight', () => {
    const tree = renderRow('available', findingFixture(), true);
    expect(tree.root.findByType(Button).props.loading).toBe(true);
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

  it('keeps Analyze when a pr_opened summary has no PR URL', () => {
    const tree = renderRow(
      'available',
      findingFixture({ remediationSummary: { ...PR_OPENED, prUrl: null } })
    );
    const button = tree.root.findByType(Button);
    expect(button.props.disabled).toBe(false);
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
      expect(mocks.toastError).toHaveBeenCalledWith('common.couldNotOpen');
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
