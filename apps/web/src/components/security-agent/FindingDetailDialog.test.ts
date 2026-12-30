import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => undefined }));

type CapturedQuery = {
  label: string;
  options: Record<string, unknown>;
};

const mockCapturedQueries: CapturedQuery[] = [];
let mockAnalysisData: Record<string, unknown> | undefined;
let mockStatusData: FindingStatusSnapshot[] | undefined;
let mockStatusDataUpdatedAt = 0;
const mockRefetchAnalysis = jest.fn(async () => undefined);
const mockRefetchStatuses = jest.fn(async () => undefined);

const makeProcedure = (name: string) => ({
  queryOptions: (input?: unknown) => ({
    queryKey: ['mock-trpc', name, input],
    queryFn: async () => undefined,
  }),
});

const mockTrpc = {
  securityAgent: {
    getAnalysis: makeProcedure('getAnalysis'),
    getFindingStatuses: makeProcedure('getFindingStatuses'),
  },
  organizations: {
    securityAgent: {
      getAnalysis: makeProcedure('getAnalysis'),
      getFindingStatuses: makeProcedure('getFindingStatuses'),
    },
  },
};

const mockSecurityAgentState = {
  handleStartAnalysis: jest.fn(),
  handleStartRemediation: jest.fn(),
  handleRetryRemediation: jest.fn(),
  handleCancelRemediation: jest.fn(),
  trackUiInteraction: jest.fn(),
  startingAnalysisIds: new Set<string>(),
  startingRemediationIds: new Set<string>(),
  cancellingRemediationAttemptIds: new Set<string>(),
};

jest.mock('@/components/ui/accordion', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => children ?? null;
  return {
    Accordion: Pass,
    AccordionContent: Pass,
    AccordionItem: Pass,
    AccordionTrigger: Pass,
  };
});
jest.mock('@/components/ui/alert-dialog', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => children ?? null;
  return {
    AlertDialog: Pass,
    AlertDialogAction: Pass,
    AlertDialogCancel: Pass,
    AlertDialogContent: Pass,
    AlertDialogDescription: Pass,
    AlertDialogFooter: Pass,
    AlertDialogHeader: Pass,
    AlertDialogTitle: Pass,
    AlertDialogTrigger: Pass,
  };
});
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));
jest.mock('@/components/ui/dialog', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => children ?? null;
  return {
    Dialog: Pass,
    DialogClose: Pass,
    DialogContent: Pass,
    DialogDescription: Pass,
    DialogTitle: Pass,
  };
});
jest.mock('@/components/ui/tabs', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => children ?? null;
  return { Tabs: Pass, TabsContent: Pass, TabsList: Pass, TabsTrigger: Pass };
});
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));
jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('./SecurityAgentContext', () => ({
  useSecurityAgent: () => mockSecurityAgentState,
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
}));
jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: Record<string, unknown>) => {
    const queryKey = Array.isArray(options.queryKey) ? options.queryKey : [];
    const label = String(queryKey[1] ?? 'unknown');
    mockCapturedQueries.push({ label, options });
    if (label === 'getAnalysis') {
      return {
        data: mockAnalysisData,
        dataUpdatedAt: mockAnalysisData === undefined ? 0 : 1,
        isFetching: false,
        isError: false,
        errorUpdatedAt: 0,
        refetch: mockRefetchAnalysis,
      };
    }
    return {
      data: mockStatusData,
      dataUpdatedAt: mockStatusDataUpdatedAt,
      isFetching: false,
      isError: false,
      errorUpdatedAt: 0,
      refetch: mockRefetchStatuses,
    };
  },
}));

import type { SecurityFinding } from '@kilocode/db/schema';
import type { SecurityFindingWithRemediation } from '@/lib/security-agent/db/security-remediation';
import type { FindingStatusSnapshot } from './security-findings-polling';
import {
  AttemptRecord,
  FindingDetailDialog,
  getEffectiveRemediationPrUrl,
  getRemediationPresentation,
  getVerifiedRemediationPrUrl,
} from './FindingDetailDialog';

Object.assign(globalThis, { React });

const validPrUrl = 'https://github.com/acme/repo/pull/123';

function attempt(overrides: Partial<Parameters<typeof AttemptRecord>[0]['attempt']> = {}) {
  return {
    id: 'attempt-1',
    status: 'pr_opened',
    origin: 'manual',
    attemptNumber: 1,
    requestedByUserId: 'user-1',
    remediationModelSlug: 'model-slug',
    branchName: 'security/fix-1',
    prUrl: validPrUrl,
    prNumber: 123,
    prDraft: false,
    failureCode: null,
    blockedReason: null,
    lastErrorRedacted: null,
    validationEvidence: null,
    riskNotes: null,
    draftReason: null,
    cancellationRequestedAt: null,
    queuedAt: '2026-06-01T00:00:00.000Z',
    launchedAt: null,
    completedAt: null,
    updatedAt: '2026-06-01T00:00:00.000Z',
    ...overrides,
  };
}

const summary = {
  prUrl: null,
  prNumber: null,
  prDraft: null,
  failureCode: null,
  blockedReason: null,
};

const finding = {} as SecurityFinding;

describe('getVerifiedRemediationPrUrl', () => {
  it('accepts canonical GitHub pull request URLs only for pr_opened outcomes', () => {
    expect(getVerifiedRemediationPrUrl('pr_opened', validPrUrl)).toBe(validPrUrl);
    expect(
      getVerifiedRemediationPrUrl('pr_opened', 'https://github.com/acme/new.repo-name/pull/42')
    ).toBe('https://github.com/acme/new.repo-name/pull/42');

    for (const status of [
      'blocked',
      'failed',
      'no_changes_needed',
      'cancelled',
      'queued',
      'launching',
      'running',
      null,
      undefined,
    ]) {
      expect(getVerifiedRemediationPrUrl(status, validPrUrl)).toBeNull();
    }
  });

  it('rejects dangerous schemes, untrusted origins, and malformed URLs', () => {
    for (const url of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'http://github.com/acme/repo/pull/1',
      'https://github.com.evil.example/acme/repo/pull/1',
      'https://evilgithub.com/acme/repo/pull/1',
      'https://' + 'user' + ':pass' + '@github.com/acme/repo/pull/1',
      'https://github.com:8443/acme/repo/pull/1',
      'https://github.com/acme/repo/pull/1?foo=bar',
      'https://github.com/acme/repo/pull/1#fragment',
      'https://github.com/acme/repo/pull/0',
      'https://github.com/acme/repo/pull/01',
      'https://github.com/acme/repo/pull/abc',
      'https://github.com/acme/repo/pull/1/',
      'https://github.com/../repo/pull/1',
      'https://github.com/acme/../pull/1',
      'https://github.com/acme/repo/pull/1 trailing',
      'not a url',
    ]) {
      expect(getVerifiedRemediationPrUrl('pr_opened', url)).toBeNull();
    }
  });
});

describe('getEffectiveRemediationPrUrl', () => {
  it('requires the effective status to be pr_opened before exposing a URL', () => {
    expect(
      getEffectiveRemediationPrUrl(
        { status: 'pr_opened', prUrl: validPrUrl },
        { status: 'pr_opened', prUrl: validPrUrl }
      )
    ).toBe(validPrUrl);
    expect(
      getEffectiveRemediationPrUrl(
        { status: 'blocked', prUrl: validPrUrl },
        { status: 'blocked', prUrl: validPrUrl }
      )
    ).toBeNull();
    expect(
      getEffectiveRemediationPrUrl(
        { status: 'pr_opened', prUrl: validPrUrl },
        { status: 'failed', prUrl: validPrUrl }
      )
    ).toBeNull();
    expect(
      getEffectiveRemediationPrUrl({ status: 'pr_opened', prUrl: 'javascript:alert(1)' }, null)
    ).toBeNull();
  });
});

describe('AttemptRecord', () => {
  it('renders a safe external link for a verified pr_opened attempt', () => {
    const html = renderToStaticMarkup(React.createElement(AttemptRecord, { attempt: attempt() }));

    expect(html).toContain('href="https://github.com/acme/repo/pull/123"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('maps draft and non-draft pr_opened attempts to matching label and tone classes', () => {
    const draftHtml = renderToStaticMarkup(
      React.createElement(AttemptRecord, {
        attempt: attempt({ status: 'pr_opened', prDraft: true }),
      })
    );
    expect(draftHtml).toContain('Draft PR opened');
    expect(draftHtml).toContain(
      'border-status-warning-border bg-status-warning-surface text-status-warning'
    );

    const nonDraftHtml = renderToStaticMarkup(
      React.createElement(AttemptRecord, {
        attempt: attempt({ status: 'pr_opened', prDraft: false }),
      })
    );
    expect(nonDraftHtml).toContain('PR opened');
    expect(nonDraftHtml).toContain(
      'border-status-success-border bg-status-success-surface text-status-success'
    );
  });

  it('preserves mapped tones for other attempt statuses and active cancellations', () => {
    const warningStatuses = [
      { status: 'queued' },
      { status: 'launching' },
      { status: 'running' },
      { status: 'running', cancellationRequestedAt: '2026-06-01T00:00:00.000Z' },
    ] as const;
    for (const overrides of warningStatuses) {
      const html = renderToStaticMarkup(
        React.createElement(AttemptRecord, {
          attempt: attempt(overrides),
        })
      );
      expect(html).toContain(
        'border-status-warning-border bg-status-warning-surface text-status-warning'
      );
    }

    const failedHtml = renderToStaticMarkup(
      React.createElement(AttemptRecord, { attempt: attempt({ status: 'failed' }) })
    );
    expect(failedHtml).toContain(
      'border-status-destructive-border bg-status-destructive-surface text-status-destructive'
    );

    for (const status of ['no_changes_needed', 'cancelled', 'unknown_status'] as const) {
      const html = renderToStaticMarkup(
        React.createElement(AttemptRecord, { attempt: attempt({ status }) })
      );
      expect(html).toContain(
        'border-status-neutral-border bg-status-neutral-surface text-status-neutral'
      );
    }
  });

  it('renders shared status, origin, and validation evidence labels', () => {
    const html = renderToStaticMarkup(
      React.createElement(AttemptRecord, {
        attempt: attempt({
          status: 'running',
          origin: 'auto_policy',
          validationEvidence: [{}],
        }),
      })
    );

    expect(html).toContain('In progress');
    expect(html).toContain('Automatic policy');
    expect(html).toContain('Validation check 1');
  });

  it('never renders an anchor for unverified or non-pr_opened prUrl values', () => {
    for (const current of [
      attempt({ status: 'blocked' }),
      attempt({ status: 'failed' }),
      attempt({ status: 'no_changes_needed' }),
      attempt({ status: 'cancelled' }),
      attempt({ status: 'running' }),
      attempt({ status: 'pr_opened', prUrl: 'javascript:alert(1)' }),
      attempt({ status: 'pr_opened', prUrl: 'https://github.com.evil.example/acme/repo/pull/1' }),
    ]) {
      const html = renderToStaticMarkup(React.createElement(AttemptRecord, { attempt: current }));

      expect(html).not.toContain('<a ');
      expect(html).not.toContain('javascript:');
      expect(html).not.toContain('github.com.evil.example');
    }
  });
});

describe('getRemediationPresentation', () => {
  it('does not show existing-PR copy for a non-pr_opened status with a prUrl', () => {
    const presentation = getRemediationPresentation({
      status: 'blocked',
      finding,
      latestAttempt: attempt({ status: 'blocked', prUrl: validPrUrl }),
      summary: { ...summary, prUrl: validPrUrl },
      canStart: false,
      unavailableReason: null,
      unavailableCopy: null,
      isAwaitingStart: false,
    });
    const text = JSON.stringify(presentation);

    expect(text).not.toContain('Related pull request recorded');
    expect(text).not.toContain('Review the existing remediation');
  });
});

const DIALOG_FINDING_ID = '00000000-0000-4000-8000-000000000001';

function dialogFinding(
  overrides: Partial<SecurityFindingWithRemediation> = {}
): SecurityFindingWithRemediation {
  return {
    id: DIALOG_FINDING_ID,
    status: 'open',
    analysis_status: 'running',
    analysis: null,
    analysis_error: null,
    cli_session_id: null,
    ignored_reason: null,
    ignored_by: null,
    fixed_at: null,
    updated_at: '2026-06-01T00:00:00.000Z',
    first_detected_at: '2026-06-01T00:00:00.000Z',
    last_synced_at: '2026-06-01T00:00:00.000Z',
    title: 'Test finding',
    description: 'Test description',
    package_name: 'left-pad',
    package_ecosystem: 'npm',
    vulnerable_version_range: '<1.0.0',
    patched_version: '1.0.0',
    severity: 'high',
    repo_full_name: 'acme/repo',
    source: 'dependabot',
    source_id: 'source-1',
    cve_id: null,
    ghsa_id: null,
    manifest_path: 'package.json',
    dependabot_html_url: null,
    sla_due_at: null,
    remediationSummary: null,
    remediationCapability: null,
    ...overrides,
  } as unknown as SecurityFindingWithRemediation;
}

function analysisData(
  overrides: {
    status?: string | null;
    analysisStatus?: string;
    findingStatus?: string;
    remediationSummary?: unknown;
    remediationAttempts?: unknown[];
    remediationAttemptsHasMore?: boolean;
  } = {}
): Record<string, unknown> {
  return {
    findingState: {
      status: overrides.findingStatus ?? 'open',
      ignoredReason: null,
      ignoredBy: null,
      fixedAt: null,
      updatedAt: '2026-06-01T00:00:00.000Z',
    },
    status: overrides.status !== undefined ? overrides.status : 'running',
    startedAt: '2026-06-01T00:00:00.000Z',
    completedAt: null,
    error: null,
    analysis: null,
    sessionId: null,
    cliSessionId: null,
    remediationSummary: overrides.remediationSummary ?? null,
    remediationCapability: {
      canStart: false,
      startReason: null,
      canRetry: false,
      retryReason: null,
      canCancel: false,
      cancelAttemptId: null,
    },
    remediationAttempts: overrides.remediationAttempts ?? [],
    remediationAttemptsHasMore: overrides.remediationAttemptsHasMore ?? false,
    remediationTimeline: [],
  };
}

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed: Record<string, unknown> = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.entries(installed).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {
      value,
      configurable: true,
      writable: true,
    });
    return [name, descriptor] as const;
  });

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

describe('FindingDetailDialog status polling', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask', 'nextTick'] });
    mockCapturedQueries.length = 0;
    mockAnalysisData = undefined;
    mockStatusData = undefined;
    mockStatusDataUpdatedAt = 0;
    mockRefetchAnalysis.mockClear();
    mockRefetchStatuses.mockClear();
    mockSecurityAgentState.startingAnalysisIds = new Set<string>();
    mockSecurityAgentState.startingRemediationIds = new Set<string>();
    dom = installDom();
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
    dom.cleanup();
    jest.useRealTimers();
  });

  function renderDialog(overrides: Partial<React.ComponentProps<typeof FindingDetailDialog>> = {}) {
    const finding = dialogFinding();
    act(() => {
      root.render(
        React.createElement(FindingDetailDialog, {
          finding,
          open: true,
          onOpenChange: jest.fn(),
          onDismiss: jest.fn(),
          canDismiss: true,
          onOpenFinding: jest.fn(),
          onStartAnalysis: jest.fn(),
          analysisAtCapacity: false,
          ...overrides,
        })
      );
    });
  }

  function setStatusData(data: FindingStatusSnapshot[]) {
    mockStatusData = data;
    mockStatusDataUpdatedAt += 1;
  }

  function advance(ms: number) {
    act(() => {
      jest.advanceTimersByTime(ms);
    });
  }

  function captured(label: string): CapturedQuery[] {
    return mockCapturedQueries.filter(query => query.label === label);
  }

  function enabledStatusQueries(): CapturedQuery[] {
    return captured('getFindingStatuses').filter(query => query.options.enabled === true);
  }

  function statusSnapshot(overrides: Partial<FindingStatusSnapshot> = {}): FindingStatusSnapshot {
    return {
      id: DIALOG_FINDING_ID,
      status: 'open',
      analysisStatus: 'running',
      remediationStatus: null,
      ...overrides,
    };
  }

  it('fetches full analysis without an interval and polls statuses with backoff', () => {
    mockAnalysisData = analysisData();
    renderDialog();

    const analysisQueries = captured('getAnalysis');
    expect(analysisQueries.every(query => query.options.refetchInterval === undefined)).toBe(true);
    expect(analysisQueries.some(query => query.options.enabled === true)).toBe(true);
    expect(enabledStatusQueries()).toHaveLength(1);

    setStatusData([statusSnapshot()]);
    renderDialog();
    advance(4999);
    expect(mockRefetchStatuses).not.toHaveBeenCalled();
    advance(1);
    expect(mockRefetchStatuses).toHaveBeenCalledTimes(1);

    setStatusData([statusSnapshot()]);
    renderDialog();
    advance(9999);
    expect(mockRefetchStatuses).toHaveBeenCalledTimes(1);
    advance(1);
    expect(mockRefetchStatuses).toHaveBeenCalledTimes(2);
  });

  it('refetches full analysis when a polled status changes, not when it is unchanged', () => {
    mockAnalysisData = analysisData();
    renderDialog();

    setStatusData([statusSnapshot()]);
    renderDialog();
    expect(mockRefetchAnalysis).not.toHaveBeenCalled();

    setStatusData([statusSnapshot({ analysisStatus: 'completed' })]);
    renderDialog();
    expect(mockRefetchAnalysis).toHaveBeenCalledTimes(1);

    setStatusData([statusSnapshot({ analysisStatus: 'completed' })]);
    renderDialog();
    expect(mockRefetchAnalysis).toHaveBeenCalledTimes(1);
  });

  it('keeps status polling while a start command is in flight and stops when cleared', () => {
    mockAnalysisData = analysisData({
      status: 'completed',
      findingStatus: 'fixed',
      remediationAttempts: [attempt({ status: 'completed' })],
    });
    mockSecurityAgentState.startingAnalysisIds = new Set([DIALOG_FINDING_ID]);
    renderDialog();

    expect(enabledStatusQueries()).toHaveLength(1);
    setStatusData([
      statusSnapshot({
        status: 'fixed',
        analysisStatus: 'completed',
        remediationStatus: 'completed',
      }),
    ]);
    renderDialog();
    advance(5000);
    expect(mockRefetchStatuses).toHaveBeenCalledTimes(1);

    mockSecurityAgentState.startingAnalysisIds = new Set<string>();
    renderDialog();
    const callsAfterClear = mockRefetchStatuses.mock.calls.length;
    advance(120000);
    expect(mockRefetchStatuses).toHaveBeenCalledTimes(callsAfterClear);
  });

  it('keeps polling when a non-latest remediation attempt is still active', () => {
    mockAnalysisData = analysisData({
      status: 'completed',
      findingStatus: 'fixed',
      remediationAttempts: [
        attempt({ status: 'completed' }),
        attempt({ id: 'attempt-2', status: 'running' }),
      ],
    });
    renderDialog();

    expect(enabledStatusQueries()).toHaveLength(1);
    setStatusData([
      statusSnapshot({
        status: 'fixed',
        analysisStatus: 'completed',
        remediationStatus: 'completed',
      }),
    ]);
    renderDialog();
    advance(5000);
    expect(mockRefetchStatuses).toHaveBeenCalledTimes(1);
  });

  it('treats explicit null analysis fields as authoritative over the initial finding', () => {
    mockAnalysisData = analysisData({
      status: null,
      findingStatus: 'open',
      remediationAttempts: [],
    });
    renderDialog({
      finding: dialogFinding({
        analysis_status: 'running',
        remediationSummary: {
          id: 'remediation-1',
          status: 'running',
          latestAttemptId: null,
          prUrl: null,
          prNumber: null,
          prDraft: null,
          prHeadBranch: null,
          prBaseBranch: null,
          failureCode: null,
          blockedReason: null,
          outcomeSummary: null,
          completedAt: null,
          updatedAt: '2026-06-01T00:00:00.000Z',
          latestAttempt: null,
        },
      }),
    });

    expect(enabledStatusQueries()).toHaveLength(0);
  });

  it('polls statuses for a pending start command before getAnalysis has loaded', () => {
    mockAnalysisData = undefined;
    mockSecurityAgentState.startingAnalysisIds = new Set([DIALOG_FINDING_ID]);
    renderDialog();

    expect(enabledStatusQueries()).toHaveLength(1);

    mockCapturedQueries.length = 0;
    mockSecurityAgentState.startingAnalysisIds = new Set<string>();
    mockSecurityAgentState.startingRemediationIds = new Set([DIALOG_FINDING_ID]);
    renderDialog();

    expect(enabledStatusQueries()).toHaveLength(1);
  });

  it('stops polling when closed or terminal without a pending command', () => {
    mockAnalysisData = analysisData({
      status: 'completed',
      findingStatus: 'fixed',
      remediationAttempts: [attempt({ status: 'completed' })],
    });
    renderDialog();
    expect(enabledStatusQueries()).toHaveLength(0);

    mockAnalysisData = analysisData();
    renderDialog();
    expect(enabledStatusQueries()).toHaveLength(1);
    setStatusData([statusSnapshot()]);
    renderDialog();
    advance(5000);
    expect(mockRefetchStatuses).toHaveBeenCalledTimes(1);

    renderDialog({ open: false });
    advance(120000);
    expect(mockRefetchStatuses).toHaveBeenCalledTimes(1);
  });

  it('polls organization statuses without interval polling of organization analysis', () => {
    mockAnalysisData = analysisData();
    renderDialog({ organizationId: 'org-1' });

    const analysisQueries = captured('getAnalysis');
    expect(analysisQueries.every(query => query.options.refetchInterval === undefined)).toBe(true);
    const analysisQuery = analysisQueries.find(query => query.options.enabled === true);
    expect(analysisQuery).toBeDefined();
    expect((analysisQuery!.options.queryKey as unknown[])[2]).toMatchObject({
      organizationId: 'org-1',
    });
    const statusQuery = enabledStatusQueries().at(-1);
    expect(statusQuery).toBeDefined();
    expect((statusQuery!.options.queryKey as unknown[])[2]).toMatchObject({
      organizationId: 'org-1',
      findingIds: [DIALOG_FINDING_ID],
    });
  });

  it.each([
    { hasMore: true, expectedCount: '50+' },
    { hasMore: false, expectedCount: '50' },
  ])(
    'labels remediation attempt history with truncation metadata (hasMore: $hasMore)',
    ({ hasMore, expectedCount }) => {
      mockAnalysisData = analysisData({
        remediationAttempts: Array.from({ length: 50 }, (_, index) =>
          attempt({ id: `attempt-${index + 1}`, attemptNumber: index + 1, status: 'completed' })
        ),
        remediationAttemptsHasMore: hasMore,
      });
      renderDialog();

      expect(dom.container.textContent).toContain(`Remediation attempt history (${expectedCount})`);
    }
  );
});
