import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SecurityFindingWithRemediation } from '@/lib/security-agent/db/security-remediation';

Object.assign(globalThis, { React });

type CapturedQuery = {
  label: string;
  options: Record<string, unknown>;
};

const mockCapturedQueries: CapturedQuery[] = [];
const mockQueryDataByLabel: Record<string, unknown> = {};
const mockFindingsCardProps: { value: Record<string, unknown> } = { value: {} };
const mockInvalidateQueries = jest.fn(async () => undefined);
const mockRefetch = jest.fn(async () => ({}));

const makeProcedure = (name: string) => ({
  queryOptions: (input?: unknown) => ({
    queryKey: ['mock-trpc', name, input],
    queryFn: async () => mockQueryDataByLabel[name],
  }),
  queryKey: (input?: unknown) => ['mock-trpc', name, input],
});

const mockTrpc = {
  securityAgent: {
    getFinding: makeProcedure('getFinding'),
    getFindingStatuses: makeProcedure('getFindingStatuses'),
    getStats: makeProcedure('getStats'),
    getLastSyncTime: makeProcedure('getLastSyncTime'),
    listFindings: makeProcedure('listFindings'),
  },
  organizations: {
    securityAgent: {
      getFinding: makeProcedure('getFinding'),
      getFindingStatuses: makeProcedure('getFindingStatuses'),
      getStats: makeProcedure('getStats'),
      getLastSyncTime: makeProcedure('getLastSyncTime'),
      listFindings: makeProcedure('listFindings'),
    },
  },
};

const mockSecurityAgentState = {
  organizationId: undefined,
  isOrg: false,
  configData: { slaEnabled: true },
  hasIntegration: true,
  isEnabled: true,
  filteredRepositories: [],
  trackUiInteraction: jest.fn(),
  handleSync: jest.fn(),
  handleDismiss: jest.fn(),
  handleStartAnalysis: jest.fn(),
  handleStartRemediation: jest.fn(),
  handleRetryRemediation: jest.fn(),
  handleCancelRemediation: jest.fn(),
  isSyncing: false,
  isDismissing: false,
  startingAnalysisIds: new Set<string>(),
  startingRemediationIds: new Set<string>(),
  cancellingRemediationAttemptIds: new Set<string>(),
  gitHubError: null,
};

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));
jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('@/components/ui/alert', () => ({
  Alert: () => null,
  AlertDescription: () => null,
  AlertTitle: () => null,
}));
jest.mock('@/components/ui/button', () => ({ Button: () => null }));
jest.mock('@/components/security-agent/SecurityFindingsCard', () => ({
  SecurityFindingsCard: (props: Record<string, unknown>) => {
    mockFindingsCardProps.value = props;
    return null;
  },
}));
jest.mock('@/components/security-agent/FindingDetailDialog', () => ({
  FindingDetailDialog: () => null,
}));
jest.mock('@/components/security-agent/DismissFindingDialog', () => ({
  DismissFindingDialog: () => null,
}));
jest.mock('@/components/security-agent/SecurityAgentContext', () => ({
  useSecurityAgent: () => mockSecurityAgentState,
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
}));
jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: Record<string, unknown>) => {
    const queryKey = Array.isArray(options.queryKey) ? options.queryKey : [];
    const label =
      queryKey[0] === 'mock-trpc' ? String(queryKey[1]) : String(queryKey[0] ?? 'unknown');
    mockCapturedQueries.push({ label, options });
    const input = queryKey[2];
    const isCapacityRead =
      label === 'listFindings' &&
      typeof input === 'object' &&
      input !== null &&
      (input as { limit?: unknown }).limit === 1;
    const data = isCapacityRead
      ? (mockQueryDataByLabel.listFindingsCapacity ?? mockQueryDataByLabel[label])
      : mockQueryDataByLabel[label];
    return {
      data,
      isLoading: false,
      isFetching: false,
      isError: false,
      dataUpdatedAt: data === undefined ? 0 : 1,
      errorUpdatedAt: 0,
      refetch: mockRefetch,
    };
  },
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));

import type {
  FindingStatusSnapshot,
  FindingStatusTransitionResult,
} from './security-findings-polling';

let SecurityFindingsPage: () => React.ReactNode;
let detectFindingStatusTransitions: (params: {
  previous: ReadonlyMap<string, FindingStatusSnapshot>;
  requestedIds: readonly string[];
  statuses: readonly FindingStatusSnapshot[];
}) => FindingStatusTransitionResult;
let FINDING_STATUS_POLL_INITIAL_MS: number;
let FINDING_STATUS_POLL_MAX_MS: number;
let getActiveVisibleFindingIds: (findings: readonly SecurityFindingWithRemediation[]) => string[];
let getNextFindingStatusPollDelay: (previousDelayMs: number | null) => number;
let isVisibleFindingActive: (finding: SecurityFindingWithRemediation) => boolean;

beforeAll(async () => {
  ({
    detectFindingStatusTransitions,
    FINDING_STATUS_POLL_INITIAL_MS,
    FINDING_STATUS_POLL_MAX_MS,
    getActiveVisibleFindingIds,
    getNextFindingStatusPollDelay,
    isVisibleFindingActive,
  } = await import('./security-findings-polling'));
  ({ SecurityFindingsPage } = await import('./SecurityFindingsPage'));
});

const FINDING_ID = '00000000-0000-4000-8000-000000000001';
const SECOND_FINDING_ID = '00000000-0000-4000-8000-000000000002';

function makeFinding(
  overrides: Partial<SecurityFindingWithRemediation> = {}
): SecurityFindingWithRemediation {
  return {
    id: FINDING_ID,
    status: 'open',
    analysis_status: null,
    remediationSummary: null,
    ...overrides,
  } as SecurityFindingWithRemediation;
}

function makeRemediationSummary(status: string | null) {
  return {
    status,
    latestAttempt: null,
  } as unknown as SecurityFindingWithRemediation['remediationSummary'];
}

function renderPage(): string {
  return renderToStaticMarkup(React.createElement(SecurityFindingsPage));
}

function capturedQueries(label: string): CapturedQuery[] {
  return mockCapturedQueries.filter(query => query.label === label);
}

function enabledStatusQueries(): CapturedQuery[] {
  return capturedQueries('getFindingStatuses').filter(query => query.options.enabled === true);
}

beforeEach(() => {
  mockCapturedQueries.length = 0;
  mockFindingsCardProps.value = {};
  for (const key of Object.keys(mockQueryDataByLabel)) {
    delete mockQueryDataByLabel[key];
  }
  mockInvalidateQueries.mockClear();
  mockRefetch.mockClear();
  mockSecurityAgentState.startingAnalysisIds = new Set<string>();
  mockSecurityAgentState.handleStartAnalysis = jest.fn();
  mockQueryDataByLabel.getFinding = undefined;
  mockQueryDataByLabel.getStats = undefined;
  mockQueryDataByLabel.getLastSyncTime = undefined;
  mockQueryDataByLabel.listFindings = {
    findings: [],
    totalCount: 0,
    runningCount: 0,
    concurrencyLimit: 3,
  };
});

describe('SecurityFindingsPage summary fallback', () => {
  it('passes the zeroed findings summary when stats data is unavailable', () => {
    renderPage();

    expect(mockFindingsCardProps.value.stats).toEqual({
      total: 0,
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      open: 0,
      fixed: 0,
      ignored: 0,
    });
  });
});

describe('SecurityFindingsPage scoped status polling', () => {
  it('does not poll listFindings and polls lightweight statuses for active visible findings', () => {
    mockQueryDataByLabel.listFindings = {
      findings: [makeFinding({ analysis_status: 'running' })],
      totalCount: 1,
      runningCount: 0,
      concurrencyLimit: 3,
    };

    renderPage();

    const listFindingsQuery = capturedQueries('listFindings')[0];
    expect(listFindingsQuery).toBeDefined();
    expect(listFindingsQuery.options.refetchInterval).toBeUndefined();

    const statusQueries = enabledStatusQueries();
    expect(statusQueries).toHaveLength(1);
    expect(statusQueries[0].options.queryKey).toEqual([
      'mock-trpc',
      'getFindingStatuses',
      { findingIds: [FINDING_ID] },
    ]);
  });

  it('keeps a lightweight owner-wide capacity poll when only non-visible analyses are running', () => {
    mockQueryDataByLabel.listFindings = {
      findings: [
        makeFinding({
          analysis_status: 'completed',
          remediationSummary: makeRemediationSummary('failed'),
        }),
      ],
      totalCount: 1,
      runningCount: 3,
      concurrencyLimit: 3,
    };

    renderPage();

    const listFindingsQueries = capturedQueries('listFindings');
    expect(listFindingsQueries[0].options.refetchInterval).toBeUndefined();
    expect(enabledStatusQueries()).toHaveLength(0);

    const capacityQuery = listFindingsQueries.find(query => {
      const input = (query.options.queryKey as unknown[] | undefined)?.[2] as
        | { limit?: number; offset?: number }
        | undefined;
      return input?.limit === 1 && input?.offset === 0;
    });
    expect(capacityQuery).toBeDefined();
    expect(capacityQuery?.options.enabled).toBe(true);
    expect(capacityQuery?.options.queryKey).toEqual([
      'mock-trpc',
      'listFindings',
      { status: 'open', limit: 1, offset: 0 },
    ]);
    const refetchInterval = capacityQuery?.options.refetchInterval as (query: {
      state: { data?: { runningCount?: number; concurrencyLimit?: number } };
    }) => unknown;
    expect(refetchInterval({ state: { data: { runningCount: 3, concurrencyLimit: 3 } } })).toBe(
      5000
    );
    expect(refetchInterval({ state: { data: { runningCount: 1, concurrencyLimit: 3 } } })).toBe(
      5000
    );
    expect(refetchInterval({ state: { data: { runningCount: 0, concurrencyLimit: 3 } } })).toBe(
      false
    );
  });

  it('counts a page-started analysis once across pre- and post-reservation capacity snapshots', () => {
    mockQueryDataByLabel.listFindings = {
      findings: [makeFinding({ id: FINDING_ID, analysis_status: null })],
      totalCount: 1,
      runningCount: 1,
      concurrencyLimit: 3,
      activeAnalysisFindingIds: [SECOND_FINDING_ID],
    };
    mockSecurityAgentState.handleStartAnalysis = jest.fn((...args: unknown[]) => {
      const findingId = args[0];
      if (typeof findingId === 'string') {
        mockSecurityAgentState.startingAnalysisIds.add(findingId);
      }
    });

    renderPage();
    const startAnalysis = mockFindingsCardProps.value.onStartAnalysis as (
      findingId: string
    ) => void;
    startAnalysis(FINDING_ID);
    expect(mockSecurityAgentState.handleStartAnalysis).toHaveBeenCalledWith(FINDING_ID, undefined);

    mockQueryDataByLabel.listFindingsCapacity = {
      findings: [],
      totalCount: 0,
      runningCount: 1,
      concurrencyLimit: 3,
      activeAnalysisFindingIds: [SECOND_FINDING_ID],
    };
    renderPage();
    expect(mockFindingsCardProps.value.runningCount).toBe(2);

    mockQueryDataByLabel.listFindingsCapacity = {
      findings: [],
      totalCount: 0,
      runningCount: 2,
      concurrencyLimit: 3,
      activeAnalysisFindingIds: [FINDING_ID, SECOND_FINDING_ID],
    };
    renderPage();
    expect(mockFindingsCardProps.value.runningCount).toBe(2);
  });

  it('uses fresh capacity counters so actions unlock as soon as a slot frees up', () => {
    mockQueryDataByLabel.listFindings = {
      findings: [
        makeFinding({
          analysis_status: 'completed',
          remediationSummary: makeRemediationSummary('failed'),
        }),
      ],
      totalCount: 1,
      runningCount: 3,
      concurrencyLimit: 3,
    };
    mockQueryDataByLabel.listFindingsCapacity = {
      findings: [],
      totalCount: 0,
      runningCount: 0,
      concurrencyLimit: 3,
      activeAnalysisFindingIds: [],
    };

    renderPage();

    expect(mockFindingsCardProps.value.runningCount).toBe(0);
    expect(mockFindingsCardProps.value.concurrencyLimit).toBe(3);
  });

  it('polls statuses for visible findings with an active remediation', () => {
    mockQueryDataByLabel.listFindings = {
      findings: [
        makeFinding({
          analysis_status: 'completed',
          remediationSummary: makeRemediationSummary('queued'),
        }),
      ],
      totalCount: 1,
      runningCount: 0,
      concurrencyLimit: 3,
    };

    renderPage();

    const statusQueries = enabledStatusQueries();
    expect(statusQueries).toHaveLength(1);
    expect(statusQueries[0].options.queryKey).toEqual([
      'mock-trpc',
      'getFindingStatuses',
      { findingIds: [FINDING_ID] },
    ]);
  });
});

describe('finding status polling helpers', () => {
  it('selects only visible findings with active analysis or active remediation', () => {
    const findings = [
      makeFinding({ id: FINDING_ID, analysis_status: 'pending' }),
      makeFinding({
        id: SECOND_FINDING_ID,
        analysis_status: 'running',
      }),
      makeFinding({ id: '00000000-0000-4000-8000-000000000003', analysis_status: 'completed' }),
      makeFinding({
        id: '00000000-0000-4000-8000-000000000004',
        analysis_status: 'failed',
        remediationSummary: makeRemediationSummary('running'),
      }),
    ];

    expect(getActiveVisibleFindingIds(findings)).toEqual([
      FINDING_ID,
      SECOND_FINDING_ID,
      '00000000-0000-4000-8000-000000000004',
    ]);
    expect(isVisibleFindingActive(makeFinding({ analysis_status: 'completed' }))).toBe(false);
  });

  it('backs off exponentially from 5s to a 30s cap', () => {
    expect(FINDING_STATUS_POLL_INITIAL_MS).toBe(5000);
    expect(FINDING_STATUS_POLL_MAX_MS).toBe(30000);
    expect(getNextFindingStatusPollDelay(null)).toBe(5000);
    expect(getNextFindingStatusPollDelay(5000)).toBe(10000);
    expect(getNextFindingStatusPollDelay(10000)).toBe(20000);
    expect(getNextFindingStatusPollDelay(20000)).toBe(30000);
    expect(getNextFindingStatusPollDelay(30000)).toBe(30000);
  });

  it('invalidates the list on any transition and stats only on lifecycle changes or disappearance', () => {
    const baseline: FindingStatusSnapshot = {
      id: FINDING_ID,
      status: 'open',
      analysisStatus: 'running',
      remediationStatus: null,
    };
    const previous = new Map([[FINDING_ID, baseline]]);

    const unchanged = detectFindingStatusTransitions({
      previous,
      requestedIds: [FINDING_ID],
      statuses: [{ ...baseline }],
    });
    expect(unchanged.changed).toBe(false);
    expect(unchanged.activeIds).toEqual([FINDING_ID]);
    expect(unchanged.invalidation).toEqual({ listFindings: false, stats: false });

    const analysisFinished = detectFindingStatusTransitions({
      previous,
      requestedIds: [FINDING_ID],
      statuses: [{ ...baseline, analysisStatus: 'completed' }],
    });
    expect(analysisFinished.changed).toBe(true);
    expect(analysisFinished.activeIds).toEqual([]);
    expect(analysisFinished.invalidation).toEqual({ listFindings: true, stats: false });

    const lifecycleChanged = detectFindingStatusTransitions({
      previous,
      requestedIds: [FINDING_ID],
      statuses: [{ ...baseline, status: 'fixed', analysisStatus: 'completed' }],
    });
    expect(lifecycleChanged.changed).toBe(true);
    expect(lifecycleChanged.invalidation).toEqual({ listFindings: true, stats: true });

    const disappeared = detectFindingStatusTransitions({
      previous,
      requestedIds: [FINDING_ID],
      statuses: [],
    });
    expect(disappeared.changed).toBe(true);
    expect(disappeared.activeIds).toEqual([]);
    expect(disappeared.invalidation).toEqual({ listFindings: true, stats: true });
  });
});
