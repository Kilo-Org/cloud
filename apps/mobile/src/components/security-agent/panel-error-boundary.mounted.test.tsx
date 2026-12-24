// Panel render-crash containment: a malformed payload can still throw in a
// nested render path, so PanelErrorBoundary must degrade that throw to the
// local retryable error rather than letting it reach the app's root boundary.
// Missing `analysisAt` is a separate recoverable case: it renders the
// not-recorded label instead of throwing.

import { type ComponentProps } from 'react';
import { PanelErrorBoundary } from './panel-error-boundary';
import { FindingAnalysisPanel } from './finding-analysis-panel';
import { QueryError } from '@/components/query-error';
import { TabScreenScrollView } from '@/components/tab-screen';
import { KvRow } from '@/components/ui/kv-row';
import { act, TestRenderer } from '@/test/renderer';
import { setTelemetrySink, type TelemetryEvent } from '@/lib/telemetry/error-sink';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type SecurityAnalysis } from '@/lib/security-agent';

let events: TelemetryEvent[] = [];

const capacity = vi.hoisted(() => ({
  runningCount: 0 as number | undefined,
  concurrencyLimit: 3,
  state: 'available' as 'loading' | 'error' | 'available' | 'full',
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
}));
const startAnalysis = vi.hoisted(() => ({
  mutate: vi.fn(),
  isPending: false,
}));
const routerPush = vi.hoisted(() => vi.fn());

vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: vi.fn() },
  // EmptyState reads the scheme for its dark disc and glyph ink.
  useColorScheme: () => 'light',
  Platform: { OS: 'ios' },
  I18nManager: { isRTL: false },
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: routerPush }),
  useFocusEffect: () => undefined,
}));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/icons', () => ({
  RotateCcw: 'RotateCcw',
  ExternalLink: 'ExternalLink',
  ScanSearch: 'ScanSearch',
  Ban: 'Ban',
  ShieldOff: 'ShieldOff',
  AlertCircle: 'AlertCircle',
  Lock: 'Lock',
  SearchX: 'SearchX',
  ServerCrash: 'ServerCrash',
  WifiOff: 'WifiOff',
}));
vi.mock('@/lib/hooks/use-security-agent', () => ({
  useSecurityAnalysisCapacity: () => capacity,
}));
vi.mock('@/lib/hooks/use-security-findings', () => ({
  useStartSecurityAnalysis: () => startAnalysis,
  useRetrySecurityAnalysis: () => ({ retry: vi.fn(), isRetrying: false }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useMutedDisabledInk: () => '#fff',
  useThemeColors: () => ({
    primaryForeground: '#fff',
    foreground: '#000',
    mutedForeground: '#666',
  }),
}));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/agents/markdown-text', () => ({ MarkdownText: 'MarkdownText' }));
vi.mock('@/components/security-agent/collapsible-section', () => ({
  CollapsibleSection: (props: { children?: unknown }) => props.children ?? null,
}));
vi.mock('@/components/security-agent/finding-status-badge', () => ({
  FindingStatusBadge: () => null,
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: () => null }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

type R = TestRenderer.ReactTestRenderer;

function malformedSandboxPayload(): Record<string, unknown> {
  return {
    status: 'completed',
    analysis: { sandboxAnalysis: { ...completeSandbox(), usageLocations: 5 } },
  };
}

function missingAnalysisAtPayload(): Record<string, unknown> {
  const { analysisAt: _analysisAt, ...sandbox } = completeSandbox();
  return { status: 'completed', analysis: { sandboxAnalysis: sandbox } };
}

function completeSandbox(): Record<string, unknown> {
  return {
    isExploitable: true,
    extractionStatus: 'succeeded',
    summary: 'reachable path',
    exploitabilityReasoning: 'reasoning',
    suggestedAction: 'open_pr',
    suggestedFix: 'fix it',
    analysisAt: '2026-06-17T11:44:59.000Z',
    usageLocations: [],
  };
}

function analysisFixture(overrides: Record<string, unknown> = {}): SecurityAnalysis {
  return {
    findingState: { status: 'open' },
    status: 'completed',
    startedAt: null,
    completedAt: null,
    error: null,
    analysis: null,
    sessionId: null,
    cliSessionId: null,
    remediationSummary: null,
    remediationCapability: { canStart: false, canRetry: false, canCancel: false },
    remediationAttempts: [],
    ...overrides,
  } as unknown as SecurityAnalysis;
}

function ThrowingPanel({ message }: Readonly<{ message: string }>): never {
  throw new Error(message);
}

function mountBoundary(
  analysis: SecurityAnalysis | undefined,
  props: Partial<ComponentProps<typeof PanelErrorBoundary>> = {}
): R {
  const ref: { current: R | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      <PanelErrorBoundary onRetry={() => undefined} {...props}>
        <FindingAnalysisPanel
          scope="personal"
          findingId="finding-1"
          analysis={analysis}
          isLoading={false}
          isError={false}
          isPending={false}
          fetchStatus="idle"
          connectivity="online"
          onRetry={() => undefined}
        />
      </PanelErrorBoundary>
    );
  });
  const r = ref.current;
  if (!r) {
    throw new Error('renderer was not created');
  }
  return r;
}

describe('PanelErrorBoundary with the real analysis panel', () => {
  beforeEach(() => {
    events = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    capacity.runningCount = 0;
    capacity.concurrencyLimit = 3;
    capacity.isLoading = false;
    capacity.isError = false;
    startAnalysis.isPending = false;
    startAnalysis.mutate.mockClear();
  });

  it('renders the local retryable error for a completed payload with invalid usageLocations', () => {
    const tree = mountBoundary(analysisFixture(malformedSandboxPayload()));

    const error = tree.root.findByType(QueryError);
    expect(error.props.message).toBe('securityAgent.analysis.couldNotLoad');
    // The panel's own content is gone; the finding's error state is local.
    expect(tree.root.findAllByType(FindingAnalysisPanel)).toHaveLength(0);
    expect(tree.root.findAllByType(TabScreenScrollView)).toHaveLength(0);
  });
  it('shows not-recorded when a completed payload has no analysisAt', () => {
    const tree = mountBoundary(analysisFixture(missingAnalysisAtPayload()));
    const analyzedRow = tree.root
      .findAllByType(KvRow)
      .find(row => row.props.label === 'securityAgent.analysis.analyzed');

    expect(analyzedRow?.props.value).toBe('securityAgent.analysis.notRecorded');
    expect(tree.root.findAllByType(FindingAnalysisPanel)).toHaveLength(1);
    expect(events).toHaveLength(0);
  });

  it('reports the panel crash through the telemetry sink with its component stack', () => {
    mountBoundary(analysisFixture(malformedSandboxPayload()));

    expect(events).toHaveLength(1);
    const event = events[0];
    expect(event?.level).toBe('error');
    expect(event?.tags).toEqual({
      'error.subsystem': 'security-agent-finding-detail',
      'error.operation': 'render_panel',
    });
    const componentStack = event?.extra?.componentStack;
    expect(typeof componentStack).toBe('string');
    expect((componentStack as string).length).toBeGreaterThan(0);
    expect(event?.fingerprint?.slice(0, 2)).toEqual([
      'security-agent-finding-detail',
      'render_panel',
    ]);
  });

  it('strips volatile values from the message fingerprint', () => {
    for (const message of ['GET https://example.test:8443/v1/items?page=2 failed', '?page=2', '']) {
      act(() => {
        TestRenderer.create(
          <PanelErrorBoundary onRetry={() => undefined}>
            <ThrowingPanel message={message} />
          </PanelErrorBoundary>
        );
      });
    }

    expect(events).toHaveLength(3);
    expect(events[0]?.fingerprint).toEqual([
      'security-agent-finding-detail',
      'render_panel',
      'Error',
      'GET <host><path> failed',
    ]);
    expect(events[1]?.fingerprint?.[3]).toBe('unknown');
    expect(events[2]?.fingerprint?.[3]).toBe('unknown');
  });

  it('keeps a healthy panel rendered without emitting telemetry', () => {
    const tree = mountBoundary(
      analysisFixture({ analysis: { sandboxAnalysis: completeSandbox() } })
    );

    expect(tree.root.findAllByType(FindingAnalysisPanel)).toHaveLength(1);
    expect(tree.root.findAllByType(TabScreenScrollView)).toHaveLength(1);
    expect(events).toHaveLength(0);
  });

  it('recovers the panel when the fallback Retry refetches a whole payload', () => {
    // What the detail screen's retry does: the fallback's Retry refetches the
    // analysis query, and the parent bumps the boundary's key only once that
    // refetch settles. While the stale crashing payload is still cached, the
    // fresh boundary instance would throw again and pin the fallback through
    // the refetch.
    let query = analysisFixture(malformedSandboxPayload());
    let refetchCount = 0;
    const onRetry = vi.fn<() => void>(() => {
      refetchCount += 1;
      // The screen's handler swaps the cached payload only as the refetch
      // settles; drive the query through that order here.
      query = analysisFixture({ analysis: { sandboxAnalysis: completeSandbox() } });
    });
    const tree = mountBoundary(query, { onRetry });
    expect(tree.root.findByType(QueryError)).toBeDefined();

    // First press: the fallback's own Retry button, wired to onRetry.
    const error = tree.root.findByType(QueryError);
    expect(error.props.message).toBe('securityAgent.analysis.couldNotLoad');
    expect(tree.root.findAllByType(FindingAnalysisPanel)).toHaveLength(0);
    const fallbackRetry = error.props.onRetry as () => void;
    act(() => {
      fallbackRetry();
    });

    // The refetch settled before the parent remounts the boundary: the fresh
    // instance mounts against the recovered payload and renders the panel.
    const recovered = (
      <PanelErrorBoundary key="analysis-1" onRetry={onRetry}>
        <FindingAnalysisPanel
          scope="personal"
          findingId="finding-1"
          analysis={query}
          isLoading={false}
          isError={false}
          isPending={false}
          fetchStatus="idle"
          connectivity="online"
          onRetry={() => undefined}
        />
      </PanelErrorBoundary>
    );
    act(() => {
      tree.update(recovered);
    });

    expect(refetchCount).toBe(1);
    expect(tree.root.findAllByType(QueryError)).toHaveLength(0);
    expect(tree.root.findAllByType(FindingAnalysisPanel)).toHaveLength(1);
    expect(tree.root.findAllByType(TabScreenScrollView)).toHaveLength(1);
  });

  it('renders the Remediation tab copy through the fallbackMessage override', () => {
    const tree = mountBoundary(analysisFixture(malformedSandboxPayload()), {
      fallbackMessage: 'securityAgent.remediation.couldNotLoad',
    });

    expect(tree.root.findByType(QueryError).props.message).toBe(
      'securityAgent.remediation.couldNotLoad'
    );
  });
});
