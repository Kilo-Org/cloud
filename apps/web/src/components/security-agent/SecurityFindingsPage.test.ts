import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act } from 'react';
import type * as ReactDOMClient from 'react-dom/client';
import type { Root } from 'react-dom/client';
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
const mockFindingDetailDialogProps: { value: Record<string, unknown> } = { value: {} };
const mockInvalidateQueries = jest.fn(
  async (_filters: { queryKey: readonly unknown[]; exact?: boolean }) => undefined
);
const mockSetQueriesData = jest.fn((_filters: unknown, updater: (data: unknown) => unknown) => {
  const updated = updater(mockQueryDataByLabel.listFindings);
  if (updated !== mockQueryDataByLabel.listFindings) {
    mockQueryDataByLabel.listFindings = updated;
  }
  return updated;
});
const mockRefetch = jest.fn(async () => ({}));
const mockRouterReplace = jest.fn();
const mockRouterPush = jest.fn();
const mockHistoryReplaceState = jest.fn();
const mockHistoryState = { __historyState: 'app-router' };
let mockSearchParams = new URLSearchParams();
const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');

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
    getAnalysisCapacity: makeProcedure('getAnalysisCapacity'),
  },
  organizations: {
    securityAgent: {
      getFinding: makeProcedure('getFinding'),
      getFindingStatuses: makeProcedure('getFindingStatuses'),
      getStats: makeProcedure('getStats'),
      getLastSyncTime: makeProcedure('getLastSyncTime'),
      listFindings: makeProcedure('listFindings'),
      getAnalysisCapacity: makeProcedure('getAnalysisCapacity'),
    },
  },
};

const mockSecurityAgentState = {
  organizationId: undefined as string | undefined,
  isOrg: false,
  configData: { slaEnabled: true } as { slaEnabled: boolean } | undefined,
  configError: null as unknown,
  hasIntegration: true,
  isEnabled: true as boolean | undefined,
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
  useRouter: () => ({
    push: (...args: unknown[]) => mockRouterPush(...args),
    replace: (...args: unknown[]) => mockRouterReplace(...args),
  }),
  useSearchParams: () => mockSearchParams,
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
  FindingDetailDialog: (props: Record<string, unknown>) => {
    mockFindingDetailDialogProps.value = props;
    return null;
  },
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
    const data = mockQueryDataByLabel[label];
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
  useQueryClient: () => ({
    invalidateQueries: mockInvalidateQueries,
    setQueriesData: mockSetQueriesData,
  }),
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

function mainListFindingsInput(): Record<string, unknown> {
  const query = capturedQueries('listFindings').at(-1);
  return ((query?.options.queryKey as unknown[] | undefined)?.[2] ?? {}) as Record<string, unknown>;
}

function parsedReplaceUrl(): URLSearchParams {
  const url = String(mockHistoryReplaceState.mock.calls.at(-1)?.[2] ?? '');
  return new URLSearchParams(url.split('?')[1] ?? '');
}

function expectShallowUrlReplace(expectedUrl: string) {
  expect(mockHistoryReplaceState).toHaveBeenLastCalledWith(mockHistoryState, '', expectedUrl);
  expect(mockRouterReplace).not.toHaveBeenCalled();
}

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  const linkedom = requireFromHere('linkedom') as {
    parseHTML: (html: string) => { window: Record<string, any>; document: Document };
  };
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  if (!window.location) {
    Object.defineProperty(window, 'location', {
      value: { protocol: 'http:' },
      configurable: true,
    });
  }
  const installed = {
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
    return [name, Object.getOwnPropertyDescriptor(globalThis, name), value] as const;
  });
  for (const entry of saved) {
    Object.defineProperty(globalThis, entry[0], {
      value: entry[2],
      configurable: true,
      writable: true,
    });
  }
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

function mountPage(): { root: Root; rerender: () => void; cleanup: () => void } {
  const dom = installDom();
  const { createRoot } = jest.requireActual<typeof ReactDOMClient>('react-dom/client');
  let root: Root | undefined;
  act(() => {
    root = createRoot(dom.container);
    root.render(React.createElement(SecurityFindingsPage));
  });
  const mountedRoot = root;
  if (!mountedRoot) throw new Error('root missing');
  return {
    root: mountedRoot,
    rerender: () => mountedRoot.render(React.createElement(SecurityFindingsPage)),
    cleanup: () => {
      act(() => mountedRoot.unmount());
      dom.cleanup();
    },
  };
}

beforeEach(() => {
  Object.defineProperty(globalThis, 'window', {
    value: {
      history: {
        state: mockHistoryState,
        replaceState: (...args: unknown[]) => mockHistoryReplaceState(...args),
      },
    },
    configurable: true,
    writable: true,
  });
  mockCapturedQueries.length = 0;
  mockFindingsCardProps.value = {};
  mockFindingDetailDialogProps.value = {};
  for (const key of Object.keys(mockQueryDataByLabel)) {
    delete mockQueryDataByLabel[key];
  }
  mockInvalidateQueries.mockClear();
  mockSetQueriesData.mockClear();
  mockRefetch.mockClear();
  mockRouterReplace.mockClear();
  mockRouterPush.mockClear();
  mockHistoryReplaceState.mockClear();
  mockSearchParams = new URLSearchParams();
  mockSecurityAgentState.organizationId = undefined;
  mockSecurityAgentState.isOrg = false;
  mockSecurityAgentState.configData = { slaEnabled: true };
  mockSecurityAgentState.configError = null;
  mockSecurityAgentState.isEnabled = true;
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

afterEach(() => {
  if (originalWindowDescriptor) {
    Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, 'window');
  }
});

describe('SecurityFindingsPage URL filter state', () => {
  it('derives filters and sort order from URL params and updates them on navigation', () => {
    mockSearchParams = new URLSearchParams('status=closed&severity=high');
    const { rerender, cleanup } = mountPage();
    try {
      expect(mockFindingsCardProps.value.filters).toEqual({
        status: 'closed',
        severity: 'high',
        outcomeFilter: undefined,
        repoFullName: undefined,
        overdue: undefined,
      });
      expect(mockFindingsCardProps.value.sortBy).toBe('severity_desc');
      expect(mainListFindingsInput()).toMatchObject({
        status: 'closed',
        severity: 'high',
        sortBy: 'severity_desc',
        limit: 10,
        offset: 0,
      });

      act(() => {
        (mockFindingsCardProps.value.onPageChange as (page: number) => void)(2);
      });
      expect(mockFindingsCardProps.value.page).toBe(2);
      expect(mainListFindingsInput()).toMatchObject({ offset: 10 });

      act(() => {
        mockSearchParams = new URLSearchParams('status=fixed&severity=medium');
        rerender();
      });
      expect(mockFindingsCardProps.value.filters).toMatchObject({
        status: 'fixed',
        severity: 'medium',
      });
      expect(mockFindingsCardProps.value.page).toBe(1);
      expect(mainListFindingsInput()).toMatchObject({
        status: 'fixed',
        severity: 'medium',
        offset: 0,
      });

      act(() => {
        (mockFindingsCardProps.value.onPageChange as (page: number) => void)(2);
      });
      expect(mockFindingsCardProps.value.page).toBe(2);
      act(() => {
        mockSearchParams = new URLSearchParams(
          `status=fixed&severity=medium&findingId=${FINDING_ID}`
        );
        rerender();
      });
      expect(mockFindingsCardProps.value.page).toBe(2);
      expect(mainListFindingsInput()).toMatchObject({ offset: 10 });
    } finally {
      cleanup();
    }
  });

  it('clears stale filter params, preserves unrelated params, and round-trips status choices', () => {
    mockSearchParams = new URLSearchParams(
      `status=closed&severity=high&outcomeFilter=dismissed&repoFullName=acme/repo&overdue=true&sortBy=sla_due_at_asc&findingId=${FINDING_ID}`
    );
    renderPage();

    const onFiltersChange = mockFindingsCardProps.value.onFiltersChange as (filters: {
      status?: string;
      severity?: string;
      outcomeFilter?: string;
      repoFullName?: string;
      overdue?: boolean;
    }) => void;
    onFiltersChange({ status: 'open' });

    expectShallowUrlReplace(
      `/security-agent/findings?sortBy=sla_due_at_asc&findingId=${FINDING_ID}`
    );

    onFiltersChange({
      status: undefined,
      severity: 'high',
      outcomeFilter: 'exploitable',
      repoFullName: 'acme/repo',
      overdue: true,
    });
    const params = parsedReplaceUrl();
    expect(params.get('status')).toBeNull();
    expect(params.get('severity')).toBe('high');
    expect(params.get('outcomeFilter')).toBe('exploitable');
    expect(params.get('repoFullName')).toBe('acme/repo');
    expect(params.get('overdue')).toBe('true');
    expect(params.get('findingId')).toBe(FINDING_ID);

    mockSearchParams = new URLSearchParams('overdue=true');
    renderPage();
    expect(mockFindingsCardProps.value.sortBy).toBe('sla_due_at_asc');
    (mockFindingsCardProps.value.onSortByChange as (sortBy: string) => void)('severity_desc');
    expect(parsedReplaceUrl().get('sortBy')).toBe('severity_desc');

    mockSearchParams = new URLSearchParams('status=open');
    renderPage();
    (mockFindingsCardProps.value.onSortByChange as (sortBy: string) => void)('severity_desc');
    expect(parsedReplaceUrl().get('sortBy')).toBeNull();
    expect(mockRouterReplace).not.toHaveBeenCalled();
  });

  it('uses shallow history updates without router navigation for filters, sort, and finding selection', () => {
    mockSearchParams = new URLSearchParams(
      `status=open&custom=keep&sortBy=severity_desc&findingId=${FINDING_ID}`
    );
    renderPage();

    const onFiltersChange = mockFindingsCardProps.value.onFiltersChange as (filters: {
      status?: string;
      severity?: string;
      overdue?: boolean;
    }) => void;
    onFiltersChange({ status: 'closed', severity: 'high', overdue: true });
    expect(mockHistoryReplaceState).toHaveBeenCalledTimes(1);
    expect(mockHistoryReplaceState.mock.calls[0]?.[0]).toBe(mockHistoryState);
    const filterParams = parsedReplaceUrl();
    expect(filterParams.get('status')).toBe('closed');
    expect(filterParams.get('severity')).toBe('high');
    expect(filterParams.get('overdue')).toBe('true');
    expect(filterParams.get('custom')).toBe('keep');
    expect(filterParams.get('findingId')).toBe(FINDING_ID);

    (mockFindingsCardProps.value.onSortByChange as (sortBy: string) => void)('sla_due_at_asc');
    expect(mockHistoryReplaceState).toHaveBeenCalledTimes(2);
    expect(mockHistoryReplaceState.mock.calls[1]?.[0]).toBe(mockHistoryState);
    expect(parsedReplaceUrl().get('sortBy')).toBe('sla_due_at_asc');

    mockSearchParams = new URLSearchParams(
      `status=closed&custom=keep&sortBy=sla_due_at_asc&findingId=${FINDING_ID}`
    );
    renderPage();
    const onOpenFinding = mockFindingDetailDialogProps.value.onOpenFinding as (
      findingId: string
    ) => void;
    onOpenFinding(SECOND_FINDING_ID);
    expect(mockHistoryReplaceState).toHaveBeenCalledTimes(3);
    expect(mockHistoryReplaceState.mock.calls[2]?.[0]).toBe(mockHistoryState);
    const selectionParams = parsedReplaceUrl();
    expect(selectionParams.get('findingId')).toBe(SECOND_FINDING_ID);
    expect(selectionParams.get('status')).toBe('closed');
    expect(selectionParams.get('sortBy')).toBe('sla_due_at_asc');
    expect(selectionParams.get('custom')).toBe('keep');
    expect(mockRouterReplace).not.toHaveBeenCalled();
  });

  it('uses router.push for configuration route navigation', () => {
    renderPage();

    (mockFindingsCardProps.value.onEnableClick as () => void)();

    expect(mockRouterPush).toHaveBeenCalledWith('/security-agent/config');
    expect(mockHistoryReplaceState).not.toHaveBeenCalled();
  });

  it('falls back to safe defaults for invalid params and passes unset filters as undefined', () => {
    mockSearchParams = new URLSearchParams(
      'status=bogus&severity=bogus&outcomeFilter=bogus&sortBy=bogus&overdue=maybe'
    );
    renderPage();

    expect(mockFindingsCardProps.value.filters).toEqual({
      status: 'open',
      severity: undefined,
      outcomeFilter: undefined,
      repoFullName: undefined,
      overdue: undefined,
    });
    expect(mockFindingsCardProps.value.sortBy).toBe('severity_desc');
    expect(mainListFindingsInput()).toMatchObject({
      status: 'open',
      sortBy: 'severity_desc',
      limit: 10,
      offset: 0,
    });

    mockSearchParams = new URLSearchParams('status=all&severity=all&outcomeFilter=all');
    renderPage();
    expect(mockFindingsCardProps.value.filters).toEqual({
      status: undefined,
      severity: undefined,
      outcomeFilter: undefined,
      repoFullName: undefined,
      overdue: undefined,
    });
  });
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

describe('SecurityFindingsPage findings query gating', () => {
  function mainListFindingsQuery(): CapturedQuery | undefined {
    return capturedQueries('listFindings').at(-1);
  }

  it('starts findings queries immediately when config has not loaded yet', () => {
    mockSecurityAgentState.isEnabled = undefined;
    mockSecurityAgentState.configData = undefined;
    mockSearchParams = new URLSearchParams(`findingId=${FINDING_ID}`);

    renderPage();

    expect(mainListFindingsQuery()?.options.enabled).toBe(true);
    expect(capturedQueries('getStats').at(-1)?.options.enabled).toBe(true);
    expect(capturedQueries('getLastSyncTime').at(-1)?.options.enabled).toBe(true);
    expect(capturedQueries('getFinding').at(-1)?.options.enabled).toBe(true);
    expect(mainListFindingsInput()).toMatchObject({
      sortBy: 'severity_desc',
      limit: 10,
      offset: 0,
    });
  });

  it('keeps all findings queries disabled when the agent is off', () => {
    mockSecurityAgentState.isEnabled = false;
    mockSecurityAgentState.configData = undefined;
    mockSearchParams = new URLSearchParams(`findingId=${FINDING_ID}`);

    renderPage();

    for (const label of ['listFindings', 'getStats', 'getLastSyncTime', 'getFinding']) {
      const queries = capturedQueries(label);
      expect(queries.length).toBeGreaterThan(0);
      expect(queries.every(query => query.options.enabled === false)).toBe(true);
    }
  });

  it('keeps findings queries and hydrated findings disabled when config loading fails', () => {
    mockSecurityAgentState.isEnabled = undefined;
    mockSecurityAgentState.configData = undefined;
    mockSecurityAgentState.configError = new Error('config unavailable');
    mockQueryDataByLabel.listFindings = {
      findings: [makeFinding()],
      totalCount: 1,
      runningCount: 0,
      concurrencyLimit: 3,
    };
    mockSearchParams = new URLSearchParams(`findingId=${FINDING_ID}`);

    renderPage();

    for (const label of ['listFindings', 'getStats', 'getLastSyncTime', 'getFinding']) {
      const queries = capturedQueries(label);
      expect(queries.length).toBeGreaterThan(0);
      expect(queries.every(query => query.options.enabled === false)).toBe(true);
    }
    expect(mockFindingsCardProps.value.findings).toEqual([]);
    expect(mockFindingsCardProps.value.totalCount).toBe(0);
  });

  it('keeps severity_asc ungated and preserves its direction when SLA tracking is off', () => {
    mockSecurityAgentState.isEnabled = undefined;
    mockSecurityAgentState.configData = undefined;
    mockSecurityAgentState.configError = null;
    mockSearchParams = new URLSearchParams('sortBy=severity_asc');

    renderPage();
    expect(mainListFindingsQuery()?.options.enabled).toBe(true);
    expect(mainListFindingsInput()).toMatchObject({ sortBy: 'severity_asc' });

    mockSecurityAgentState.isEnabled = true;
    mockSecurityAgentState.configData = { slaEnabled: false };
    renderPage();
    expect(mainListFindingsQuery()?.options.enabled).toBe(true);
    expect(mainListFindingsInput()).toMatchObject({ sortBy: 'severity_asc' });
    expect(mockFindingsCardProps.value.sortBy).toBe('severity_asc');
  });

  it('waits for config only for SLA-only lists and applies the resolved SLA setting', () => {
    mockSecurityAgentState.isEnabled = undefined;
    mockSecurityAgentState.configData = undefined;
    mockSearchParams = new URLSearchParams('overdue=true');

    const { rerender, cleanup } = mountPage();
    try {
      expect(mainListFindingsQuery()?.options.enabled).toBe(false);
      expect(mainListFindingsInput()).toMatchObject({
        sortBy: 'sla_due_at_asc',
        overdue: true,
      });
      expect(capturedQueries('getStats').at(-1)?.options.enabled).toBe(true);
      expect(capturedQueries('getLastSyncTime').at(-1)?.options.enabled).toBe(true);
      expect(mockFindingsCardProps.value.sortBy).toBe('sla_due_at_asc');

      mockSecurityAgentState.configData = { slaEnabled: false };
      act(() => {
        rerender();
      });

      expect(mainListFindingsQuery()?.options.enabled).toBe(true);
      expect(mainListFindingsInput()).toMatchObject({
        sortBy: 'severity_desc',
        overdue: undefined,
      });
      expect(mockFindingsCardProps.value.sortBy).toBe('severity_desc');
    } finally {
      cleanup();
    }
  });

  it('gates SLA sort requests on config while leaving non-SLA lists ungated', () => {
    mockSecurityAgentState.isEnabled = undefined;
    mockSecurityAgentState.configData = undefined;
    mockSearchParams = new URLSearchParams('sortBy=sla_due_at_asc');

    renderPage();
    expect(mainListFindingsQuery()?.options.enabled).toBe(false);
    expect(mainListFindingsInput()).toMatchObject({ sortBy: 'sla_due_at_asc' });

    mockSearchParams = new URLSearchParams('sortBy=severity_desc');
    renderPage();
    expect(mainListFindingsQuery()?.options.enabled).toBe(true);
    expect(mainListFindingsInput()).toMatchObject({ sortBy: 'severity_desc' });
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

    const listFindingsQueries = capturedQueries('listFindings');
    expect(listFindingsQueries).toHaveLength(1);
    expect(listFindingsQueries[0].options.refetchInterval).toBeUndefined();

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
    expect(listFindingsQueries).toHaveLength(1);
    expect(listFindingsQueries[0].options.refetchInterval).toBeUndefined();
    expect(enabledStatusQueries()).toHaveLength(0);

    const capacityQuery = capturedQueries('getAnalysisCapacity').at(-1);
    expect(capacityQuery).toBeDefined();
    expect(capacityQuery?.options.enabled).toBe(true);
    expect(capacityQuery?.options.staleTime).toBe(0);
    expect(capacityQuery?.options.queryKey).toEqual([
      'mock-trpc',
      'getAnalysisCapacity',
      undefined,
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

    mockQueryDataByLabel.getAnalysisCapacity = {
      runningCount: 1,
      concurrencyLimit: 3,
      canStartAnalysis: true,
      activeAnalysisFindingIds: [SECOND_FINDING_ID],
    };
    renderPage();
    expect(mockFindingsCardProps.value.runningCount).toBe(2);

    mockQueryDataByLabel.getAnalysisCapacity = {
      runningCount: 2,
      concurrencyLimit: 3,
      canStartAnalysis: false,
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
    mockQueryDataByLabel.getAnalysisCapacity = {
      runningCount: 0,
      concurrencyLimit: 3,
      canStartAnalysis: true,
      activeAnalysisFindingIds: [],
    };

    renderPage();

    expect(mockFindingsCardProps.value.runningCount).toBe(0);
    expect(mockFindingsCardProps.value.concurrencyLimit).toBe(3);
  });

  it('patches cached findings when an in-flight analysis status changes without invalidating the list', () => {
    mockQueryDataByLabel.listFindings = {
      findings: [makeFinding({ analysis_status: 'pending' })],
      totalCount: 1,
      runningCount: 1,
      concurrencyLimit: 3,
    };
    const { rerender, cleanup } = mountPage();
    try {
      expect(mockInvalidateQueries).not.toHaveBeenCalled();
      act(() => {
        mockQueryDataByLabel.getFindingStatuses = [
          {
            id: FINDING_ID,
            status: 'open',
            analysisStatus: 'running',
            remediationStatus: null,
          },
        ];
        rerender();
      });
      expect(mockSetQueriesData).toHaveBeenCalledTimes(1);
      expect(mockSetQueriesData.mock.calls[0][0]).toEqual({
        queryKey: ['mock-trpc', 'listFindings', undefined],
      });
      expect(mockInvalidateQueries).toHaveBeenCalledTimes(1);
      expect(mockInvalidateQueries).toHaveBeenCalledWith({
        queryKey: ['mock-trpc', 'getAnalysisCapacity', undefined],
        exact: true,
      });
      const cached = mockQueryDataByLabel.listFindings as {
        findings: SecurityFindingWithRemediation[];
      };
      expect(cached.findings[0].analysis_status).toBe('running');
    } finally {
      cleanup();
    }
  });

  it('invalidates cached findings and capacity when analysis reaches a terminal status', () => {
    mockQueryDataByLabel.listFindings = {
      findings: [makeFinding({ analysis_status: 'running' })],
      totalCount: 1,
      runningCount: 1,
      concurrencyLimit: 3,
    };
    mockQueryDataByLabel.getAnalysisCapacity = {
      runningCount: 1,
      concurrencyLimit: 3,
      activeAnalysisFindingIds: [FINDING_ID],
      canStartAnalysis: false,
    };
    const { rerender, cleanup } = mountPage();
    try {
      act(() => {
        mockQueryDataByLabel.getFindingStatuses = [
          {
            id: FINDING_ID,
            status: 'open',
            analysisStatus: 'completed',
            remediationStatus: null,
          },
        ];
        rerender();
      });
      expect(mockInvalidateQueries).toHaveBeenCalledWith({
        queryKey: ['mock-trpc', 'listFindings', undefined],
      });
      expect(mockInvalidateQueries).toHaveBeenCalledWith({
        queryKey: ['mock-trpc', 'getAnalysisCapacity', undefined],
        exact: true,
      });
      const cached = mockQueryDataByLabel.listFindings as {
        findings: SecurityFindingWithRemediation[];
      };
      expect(cached.findings[0].analysis_status).toBe('running');
    } finally {
      cleanup();
    }
  });

  it('invalidates list and stats when a polled lifecycle status changes', () => {
    mockQueryDataByLabel.listFindings = {
      findings: [makeFinding({ analysis_status: 'running' })],
      totalCount: 1,
      runningCount: 1,
      concurrencyLimit: 3,
    };
    const { rerender, cleanup } = mountPage();
    try {
      act(() => {
        mockQueryDataByLabel.getFindingStatuses = [
          {
            id: FINDING_ID,
            status: 'fixed',
            analysisStatus: 'completed',
            remediationStatus: null,
          },
        ];
        rerender();
      });
      expect(mockSetQueriesData).not.toHaveBeenCalled();
      expect(mockInvalidateQueries).toHaveBeenCalledWith({
        queryKey: ['mock-trpc', 'listFindings', undefined],
      });
      expect(mockInvalidateQueries).toHaveBeenCalledWith({
        queryKey: ['mock-trpc', 'getAnalysisCapacity', undefined],
        exact: true,
      });
      expect(mockInvalidateQueries).toHaveBeenCalledWith({
        queryKey: ['mock-trpc', 'getStats', undefined],
      });
    } finally {
      cleanup();
    }
  });

  it('invalidates the list whenever a remediation status changes', () => {
    const cachedSummary = {
      status: 'failed',
      latestAttempt: { status: 'failed' },
    } as unknown as SecurityFindingWithRemediation['remediationSummary'];
    mockQueryDataByLabel.listFindings = {
      findings: [
        makeFinding({
          analysis_status: 'running',
          remediationSummary: cachedSummary,
          remediationCapability: {
            canStart: false,
            startReason: 'analysis_required',
            canRetry: true,
            retryReason: 'retry_not_allowed',
            canCancel: false,
            cancelAttemptId: null,
          },
        }),
      ],
      totalCount: 1,
      runningCount: 1,
      concurrencyLimit: 3,
    };
    const { rerender, cleanup } = mountPage();
    try {
      act(() => {
        mockQueryDataByLabel.getFindingStatuses = [
          {
            id: FINDING_ID,
            status: 'open',
            analysisStatus: 'running',
            remediationStatus: 'running',
          },
        ];
        rerender();
      });
      expect(mockSetQueriesData).toHaveBeenCalledTimes(1);
      expect(mockInvalidateQueries).toHaveBeenCalledTimes(2);
      expect(mockInvalidateQueries).toHaveBeenCalledWith({
        queryKey: ['mock-trpc', 'listFindings', undefined],
      });
      expect(mockInvalidateQueries).toHaveBeenCalledWith({
        queryKey: ['mock-trpc', 'getAnalysisCapacity', undefined],
        exact: true,
      });
      const cached = mockQueryDataByLabel.listFindings as {
        findings: SecurityFindingWithRemediation[];
      };
      expect(cached.findings[0].remediationSummary).toBe(cachedSummary);
      expect(cached.findings[0].remediationCapability.canRetry).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('invalidates list and stats when a polled finding disappears', () => {
    mockQueryDataByLabel.listFindings = {
      findings: [makeFinding({ analysis_status: 'running' })],
      totalCount: 1,
      runningCount: 1,
      concurrencyLimit: 3,
    };
    const { rerender, cleanup } = mountPage();
    try {
      act(() => {
        mockQueryDataByLabel.getFindingStatuses = [];
        rerender();
      });
      expect(mockSetQueriesData).not.toHaveBeenCalled();
      expect(mockInvalidateQueries).toHaveBeenCalledWith({
        queryKey: ['mock-trpc', 'listFindings', undefined],
      });
      expect(mockInvalidateQueries).toHaveBeenCalledWith({
        queryKey: ['mock-trpc', 'getAnalysisCapacity', undefined],
        exact: true,
      });
      expect(mockInvalidateQueries).toHaveBeenCalledWith({
        queryKey: ['mock-trpc', 'getStats', undefined],
      });
    } finally {
      cleanup();
    }
  });

  it('keeps the capacity query disabled when no analysis is running', () => {
    mockQueryDataByLabel.listFindings = {
      findings: [makeFinding({ analysis_status: 'completed' })],
      totalCount: 1,
      runningCount: 0,
      concurrencyLimit: 3,
    };

    renderPage();

    const capacityQuery = capturedQueries('getAnalysisCapacity').at(-1);
    expect(capacityQuery?.options.enabled).toBe(false);
  });

  it('scopes capacity queries and invalidation to the organization owner', () => {
    mockSecurityAgentState.isOrg = true;
    mockSecurityAgentState.organizationId = 'org-1';
    mockQueryDataByLabel.listFindings = {
      findings: [makeFinding({ analysis_status: 'running' })],
      totalCount: 1,
      runningCount: 1,
      concurrencyLimit: 3,
    };
    const { rerender, cleanup } = mountPage();
    try {
      const listFindingsQuery = capturedQueries('listFindings').at(-1);
      expect(listFindingsQuery?.options.queryKey).toEqual([
        'mock-trpc',
        'listFindings',
        expect.objectContaining({ organizationId: 'org-1' }),
      ]);
      const capacityQuery = capturedQueries('getAnalysisCapacity').at(-1);
      expect(capacityQuery?.options.enabled).toBe(true);
      expect(capacityQuery?.options.queryKey).toEqual([
        'mock-trpc',
        'getAnalysisCapacity',
        { organizationId: 'org-1' },
      ]);

      act(() => {
        mockQueryDataByLabel.getFindingStatuses = [
          {
            id: FINDING_ID,
            status: 'open',
            analysisStatus: 'completed',
            remediationStatus: null,
          },
        ];
        rerender();
      });
      expect(mockInvalidateQueries).toHaveBeenCalledWith({
        queryKey: ['mock-trpc', 'listFindings', { organizationId: 'org-1' }],
      });
      expect(mockInvalidateQueries).toHaveBeenCalledWith({
        queryKey: ['mock-trpc', 'getAnalysisCapacity', { organizationId: 'org-1' }],
        exact: true,
      });
    } finally {
      cleanup();
    }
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
    expect(disappeared.removedIds).toEqual([FINDING_ID]);
    expect(disappeared.changedSnapshots).toEqual([]);
    expect(disappeared.invalidation).toEqual({ listFindings: true, stats: true });
  });
});
