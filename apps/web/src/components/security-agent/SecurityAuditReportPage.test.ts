/* eslint-disable @typescript-eslint/no-require-imports -- Jest mocks must be registered before loading the component. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { SecurityAuditLogAction } from '@kilocode/db/schema-types';
import { TRPCClientError } from '@trpc/client';
import React, { act, createElement, type ComponentProps, type ReactNode } from 'react';
import {
  QueryClient,
  QueryClientProvider,
  focusManager,
  onlineManager,
} from '@tanstack/react-query';
import type { Root } from 'react-dom/client';
import { installLinkedom } from '@/tests/setup/installLinkedom';
import type * as SecurityAuditReportPageModule from './SecurityAuditReportPage';
import type {
  SecurityAgentAuditReport,
  SecurityAgentAuditReportEvent,
  SecurityFindingAuditSection,
} from '@/lib/security-agent/db/security-audit-report';

const mockAuditReportCalls: Array<Record<string, unknown>> = [];
const mockRouterReplace = jest.fn();
const mockRouterPush = jest.fn();
let mockSearchParams = new URLSearchParams();
let mockAuditReportResult: SecurityAgentAuditReport | null = null;
let mockAuditReportPending: Promise<{ status: 'ok'; report: SecurityAgentAuditReport }> | null =
  null;
const AUDIT_REPORT_QUERY_PATH = ['securityAgent', 'getAuditReport'] as const;
const ORG_AUDIT_REPORT_QUERY_PATH = ['organizations', 'securityAgent', 'getAuditReport'] as const;
const mockAuditReportSignals = new Map<string, AbortSignal>();
let mockUtsStatus: {
  status: 'authenticated' | 'unauthenticated' | 'loading';
  identityReset?: number;
  viewerUser?: { id: string };
} | null = null;

const mockSecurityAgentState = {
  isOrg: false,
  organizationId: undefined as string | undefined,
  canViewAuditReport: true,
};

function auditReportSignalKey(path: readonly string[], input: Record<string, unknown> | undefined) {
  return JSON.stringify([path, input ?? null]);
}

function getAuditReportSignal(
  path: readonly string[],
  input: Record<string, unknown> | undefined
): AbortSignal | null {
  return mockAuditReportSignals.get(auditReportSignalKey(path, input)) ?? null;
}

function mockAuditReportProcedure(path: readonly string[]) {
  const queryKey = (input?: Record<string, unknown>) =>
    input === undefined ? [path] : [path, { input, type: 'query' }];
  return {
    queryKey,
    queryOptions: (input: Record<string, unknown>) => ({
      queryKey: queryKey(input),
      queryFn: async ({ signal }: { signal?: AbortSignal } = {}) => {
        mockAuditReportCalls.push(input);
        if (signal) {
          mockAuditReportSignals.set(auditReportSignalKey(path, input), signal);
        }
        if (mockAuditReportPending) return mockAuditReportPending;
        return mockAuditReportResult
          ? { status: 'ok' as const, report: mockAuditReportResult }
          : { status: 'query_failed' as const };
      },
    }),
  };
}

const mockTrpc = {
  securityAgent: { getAuditReport: mockAuditReportProcedure(AUDIT_REPORT_QUERY_PATH) },
  organizations: {
    securityAgent: {
      getAuditReport: mockAuditReportProcedure(ORG_AUDIT_REPORT_QUERY_PATH),
    },
  },
};

jest.mock('next/navigation', () => ({
  usePathname: () => '/security-agent/audit-report',
  useRouter: () => ({
    replace: (...args: unknown[]) => mockRouterReplace(...args),
    push: (...args: unknown[]) => mockRouterPush(...args),
  }),
  useSearchParams: () => mockSearchParams,
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
}));
jest.mock('@/components/security-agent/SecurityAgentContext', () => ({
  useSecurityAgent: () => mockSecurityAgentState,
}));
jest.mock('@/components/auth/uts-browser-status-context', () => ({
  useUtsBrowserStatus: () => mockUtsStatus,
}));
jest.mock(
  'lucide-react',
  () =>
    new Proxy(
      {},
      {
        get: () => () => null,
      }
    )
);
jest.mock('@/components/security-agent/SecurityAgentActionBar', () => {
  const mockReact = jest.requireActual<typeof React>('react');
  return {
    SecurityAgentActionBar: ({ children }: { children?: ReactNode }) =>
      mockReact.createElement('div', null, children),
    SecurityAgentActionBarField: ({ children }: { children?: ReactNode }) =>
      mockReact.createElement('div', null, children),
  };
});
jest.mock('@/components/security-agent/SeverityBadge', () => ({
  SeverityBadge: () => null,
}));
jest.mock('@/components/ui/accordion', () => {
  const mockReact = jest.requireActual<typeof React>('react');
  const Container = ({ children }: { children?: ReactNode }) =>
    mockReact.createElement('div', null, children);
  return {
    Accordion: ({ children }: { children?: ReactNode }) =>
      mockReact.createElement('div', { 'data-accordion': '' }, children),
    AccordionContent: Container,
    AccordionItem: ({ children }: { children?: ReactNode }) =>
      mockReact.createElement('div', { 'data-accordion-item': '' }, children),
    AccordionTrigger: Container,
  };
});
jest.mock('@/components/ui/alert', () => {
  const mockReact = jest.requireActual<typeof React>('react');
  const Container = ({ children }: { children?: ReactNode }) =>
    mockReact.createElement('div', null, children);
  return {
    Alert: Container,
    AlertDescription: Container,
    AlertTitle: Container,
  };
});
jest.mock('@/components/ui/badge', () => ({
  Badge: () => null,
}));
jest.mock('@/components/ui/button', () => {
  const mockReact = jest.requireActual<typeof React>('react');
  return {
    Button: ({
      children,
      variant: _variant,
      size: _size,
      asChild: _asChild,
      ...props
    }: ComponentProps<'button'> & { variant?: string; size?: string; asChild?: boolean }) =>
      mockReact.createElement('button', props, children),
  };
});
jest.mock('@/components/ui/calendar', () => ({ Calendar: () => null }));
jest.mock('@/components/ui/popover', () => ({
  Popover: () => null,
  PopoverContent: () => null,
  PopoverTrigger: () => null,
}));
jest.mock('@/components/ui/select', () => {
  const mockReact = jest.requireActual<typeof React>('react');
  return {
    Select: ({ children }: { children?: ReactNode }) =>
      mockReact.createElement('div', null, children),
    SelectContent: () => null,
    SelectItem: () => null,
    SelectTrigger: ({ children }: { children?: ReactNode }) =>
      mockReact.createElement('span', null, children),
    SelectValue: () => null,
  };
});
jest.mock('@/components/ui/skeleton', () => ({ Skeleton: () => null }));
jest.mock('@/components/ui/tooltip', () => ({
  Tooltip: () => null,
  TooltipContent: () => null,
  TooltipTrigger: () => null,
}));

const {
  SecurityAuditReportPage,
  AUDIT_REPORT_EVENTS_PAGE_SIZE,
  AUDIT_REPORT_FINDINGS_PAGE_SIZE,
  auditReportControlsReducer,
  buildAuditReportQueryInput,
  buildAuditReportSearchParams,
  createAuditReportControlsState,
  filterSecurityAgentAuditReport,
  formatAuditEventTime,
  getAuditEventDetails,
  getDefaultAuditReportDateRange,
  getAuditReportRepositoryHref,
  getAuditReportRepositoryOptions,
  getStaleRepositoryCleanupDecision,
  hasSecurityAgentAuditReportOwnerContext,
  isAuditReportPermissionError,
  normalizeAuditReportRepositoryFilter,
  paginateAuditReportItems,
  parseAuditReportFilters,
  shouldRefetchAuditReportOnSubmit,
  shouldRetryAuditReportQuery,
} = require('./SecurityAuditReportPage') as typeof SecurityAuditReportPageModule;

function finding(
  overrides: Partial<SecurityFindingAuditSection> &
    Pick<SecurityFindingAuditSection, 'findingId' | 'severity' | 'status'>
): SecurityFindingAuditSection {
  return {
    source: 'dependabot',
    sourceId: '1',
    repository: 'kilo/repo',
    title: 'Test finding',
    packageName: 'test-package',
    packageEcosystem: 'npm',
    manifestPath: 'package.json',
    patchedVersion: null,
    ghsaId: null,
    cveId: null,
    cweIds: [],
    cvssScore: null,
    dependabotUrl: null,
    firstDetectedAt: '2026-06-01T00:00:00.000Z',
    canonicalFindingId: null,
    deleted: false,
    sla: { status: 'unknown', deadline: null, reason: 'not recorded' },
    events: [],
    hasLegacySupplementalActivity: false,
    ...overrides,
  };
}

function event(
  overrides: Partial<SecurityAgentAuditReportEvent> & Pick<SecurityAgentAuditReportEvent, 'action'>
): SecurityAgentAuditReportEvent {
  return {
    id: 'event-1',
    label: 'Event',
    occurredAt: '2026-06-15T16:04:00.000Z',
    sourceOccurredAt: null,
    recordedAt: '2026-06-15T16:04:00.000Z',
    actor: { type: 'system', displayName: 'Kilo system', masked: false },
    beforeState: null,
    afterState: null,
    metadata: null,
    legacySupplemental: false,
    ...overrides,
  };
}

function report(findings: SecurityFindingAuditSection[]): SecurityAgentAuditReport {
  return {
    reportVersion: 1,
    owner: { type: 'user', id: 'user-1', displayName: 'Test User' },
    period: {
      start: '2026-06-01T00:00:00.000Z',
      endExclusive: '2026-06-16T00:00:00.000Z',
      displayEnd: '2026-06-15',
      timeZone: 'UTC',
    },
    generatedAt: '2026-06-16T00:00:00.000Z',
    dataThrough: '2026-06-16T00:00:00.000Z',
    reliableCoverageStart: '2026-06-12T00:00:00.000Z',
    evidenceBasis: 'recorded_by_kilo',
    hasLegacySupplementalActivity: true,
    totalFindingCount: findings.length,
    availableRepositories: [],
    summary: {
      findingCount: findings.length,
      activityCount: findings.reduce((count, item) => count + item.events.length, 0),
      bySeverity: { critical: 0, high: 2, medium: 0, low: 1 },
      byAction: {},
    },
    findings,
  };
}

describe('audit report date range', () => {
  it('defaults to 90 UTC calendar days ending on the current day', () => {
    expect(getDefaultAuditReportDateRange(new Date('2026-06-16T21:08:07+02:00'))).toEqual({
      startDate: '2026-03-19',
      endDate: '2026-06-16',
    });
  });
});

describe('audit report permission errors', () => {
  function clientError(
    code:
      | 'UNAUTHORIZED'
      | 'FORBIDDEN'
      | 'NOT_FOUND'
      | 'BAD_REQUEST'
      | 'METHOD_NOT_SUPPORTED'
      | 'PAYLOAD_TOO_LARGE'
      | 'INTERNAL_SERVER_ERROR'
  ) {
    return TRPCClientError.from({
      error: {
        code: -32000,
        message: code,
        data: { code, httpStatus: code === 'INTERNAL_SERVER_ERROR' ? 500 : 401, zodError: null },
      },
    });
  }

  it('classifies UNAUTHORIZED and FORBIDDEN tRPC errors as permission errors', () => {
    expect(isAuditReportPermissionError(clientError('UNAUTHORIZED'))).toBe(true);
    expect(isAuditReportPermissionError(clientError('FORBIDDEN'))).toBe(true);
  });

  it('does not classify other failures as permission errors', () => {
    expect(isAuditReportPermissionError(clientError('INTERNAL_SERVER_ERROR'))).toBe(false);
    expect(isAuditReportPermissionError(new Error('network'))).toBe(false);
    expect(isAuditReportPermissionError(null)).toBe(false);
  });

  it('classifies serialized shape.data permission codes', () => {
    const shaped = Object.assign(new TRPCClientError('Forbidden'), {
      shape: { data: { code: 'FORBIDDEN' } },
    });
    expect(isAuditReportPermissionError(shaped)).toBe(true);
  });

  it('never retries permission errors while retaining retries for transient failures', () => {
    expect(shouldRetryAuditReportQuery(0, clientError('UNAUTHORIZED'))).toBe(false);
    expect(shouldRetryAuditReportQuery(0, clientError('FORBIDDEN'))).toBe(false);
    expect(shouldRetryAuditReportQuery(0, clientError('INTERNAL_SERVER_ERROR'))).toBe(true);
    expect(shouldRetryAuditReportQuery(3, clientError('INTERNAL_SERVER_ERROR'))).toBe(false);
  });

  it('never retries canonical non-retryable tRPC error codes', () => {
    expect(shouldRetryAuditReportQuery(0, clientError('NOT_FOUND'))).toBe(false);
    expect(shouldRetryAuditReportQuery(0, clientError('BAD_REQUEST'))).toBe(false);
    expect(shouldRetryAuditReportQuery(0, clientError('METHOD_NOT_SUPPORTED'))).toBe(false);
    expect(shouldRetryAuditReportQuery(0, clientError('PAYLOAD_TOO_LARGE'))).toBe(false);
  });
});

describe('audit report owner context', () => {
  it('allows personal reports and gates organization reports only on organization context', () => {
    expect(hasSecurityAgentAuditReportOwnerContext(false, undefined)).toBe(true);
    expect(hasSecurityAgentAuditReportOwnerContext(true, 'org-1')).toBe(true);
    expect(hasSecurityAgentAuditReportOwnerContext(true, undefined)).toBe(false);
  });
});

describe('audit report control state', () => {
  it('submits a complete draft range and normalized filters in one transition', () => {
    const state = createAuditReportControlsState({
      initialRange: { startDate: '2026-03-19', endDate: '2026-06-16' },
      initialFilters: { severity: 'all', state: 'all', repository: null },
    });
    const submittedRange = { startDate: '2026-05-01', endDate: '2026-05-31' };
    const submittedFilters = {
      severity: 'high',
      state: 'ignored',
      repository: 'kilo/web',
    } as const;

    const nextState = auditReportControlsReducer(state, {
      type: 'submit-report',
      range: submittedRange,
      filters: submittedFilters,
    });

    expect(nextState.submittedRange).toBe(submittedRange);
    expect(nextState.draftFilters).toBe(submittedFilters);
    expect(nextState.submittedFilters).toBe(submittedFilters);
    expect(nextState.draftRange).toBe(state.draftRange);
    expect(nextState.isRangePickerOpen).toBe(false);
  });

  it('keeps the date picker open while selecting a complete range', () => {
    const initialState = createAuditReportControlsState({
      initialRange: { startDate: '2026-03-19', endDate: '2026-06-16' },
      initialFilters: { severity: 'all', state: 'all', repository: null },
    });
    const openState = auditReportControlsReducer(initialState, {
      type: 'set-range-picker-open',
      open: true,
    });
    const startSelectedState = auditReportControlsReducer(openState, {
      type: 'select-range-start',
      date: new Date(2026, 4, 1),
    });
    const completeRangeState = auditReportControlsReducer(startSelectedState, {
      type: 'select-range-end',
      range: { from: new Date(2026, 4, 1), to: new Date(2026, 4, 31) },
    });

    expect(startSelectedState).toMatchObject({
      isRangePickerOpen: true,
      isSelectingRangeEnd: true,
      draftRange: { from: new Date(2026, 4, 1) },
    });
    expect(completeRangeState.isRangePickerOpen).toBe(true);
    expect(completeRangeState.isSelectingRangeEnd).toBe(false);
    expect(completeRangeState.draftRange).toEqual({
      from: new Date(2026, 4, 1),
      to: new Date(2026, 4, 31),
    });
  });

  it('clears a stale submitted repository filter without discarding other draft filters', () => {
    const state = createAuditReportControlsState({
      initialRange: { startDate: '2026-03-19', endDate: '2026-06-16' },
      initialFilters: { severity: 'high', state: 'open', repository: 'legacy/renamed' },
    });
    const withDraftChanges = auditReportControlsReducer(
      { ...state, draftFilters: { severity: 'low', state: 'fixed', repository: 'legacy/renamed' } },
      { type: 'clear-stale-repository', repository: 'legacy/renamed' }
    );

    expect(withDraftChanges.submittedFilters).toEqual({
      severity: 'high',
      state: 'open',
      repository: null,
    });
    expect(withDraftChanges.draftFilters).toEqual({
      severity: 'low',
      state: 'fixed',
      repository: null,
    });

    const unrelatedRepository = auditReportControlsReducer(
      { ...state, submittedFilters: { severity: 'high', state: 'open', repository: 'kilo/web' } },
      { type: 'clear-stale-repository', repository: 'legacy/renamed' }
    );
    expect(unrelatedRepository.submittedFilters.repository).toBe('kilo/web');
  });

  it('synchronizes submitted controls when browser navigation changes the URL', () => {
    const state = createAuditReportControlsState({
      initialRange: { startDate: '2026-03-19', endDate: '2026-06-16' },
      initialFilters: { severity: 'all', state: 'all', repository: null },
    });

    const nextState = auditReportControlsReducer(state, {
      type: 'sync-from-url',
      range: { startDate: '2026-05-01', endDate: '2026-05-31' },
      filters: { severity: 'critical', state: 'open', repository: 'kilo/web' },
    });

    expect(nextState.submittedRange).toEqual({
      startDate: '2026-05-01',
      endDate: '2026-05-31',
    });
    expect(nextState.draftRange).toEqual({
      from: new Date(2026, 4, 1),
      to: new Date(2026, 4, 31),
    });
    expect(nextState.draftFilters).toEqual({
      severity: 'critical',
      state: 'open',
      repository: 'kilo/web',
    });
    expect(nextState.submittedFilters).toEqual(nextState.draftFilters);
  });
});

describe('audit report filters', () => {
  it('parses supported URL filters and defaults unsupported values to all', () => {
    expect(
      parseAuditReportFilters(
        new URLSearchParams('severity=high&state=ignored&repoFullName=kilo%2Fweb')
      )
    ).toEqual({
      severity: 'high',
      state: 'ignored',
      repository: 'kilo/web',
    });
    expect(parseAuditReportFilters(new URLSearchParams('severity=unknown&state=deleted'))).toEqual({
      severity: 'all',
      state: 'deleted',
      repository: null,
    });
    expect(parseAuditReportFilters(new URLSearchParams('state=closed'))).toEqual({
      severity: 'all',
      state: 'all',
      repository: null,
    });
  });

  it('writes submitted range and filters to shareable URL parameters', () => {
    expect(
      buildAuditReportSearchParams(
        'unrelated=preserved&severity=low',
        { startDate: '2026-05-01', endDate: '2026-05-31' },
        { severity: 'high', state: 'ignored', repository: 'kilo/web' }
      )
    ).toBe(
      'unrelated=preserved&severity=high&startDate=2026-05-01&endDate=2026-05-31&state=ignored&repoFullName=kilo%2Fweb'
    );

    expect(
      buildAuditReportSearchParams(
        'severity=high&state=ignored&repoFullName=kilo%2Fweb',
        { startDate: '2026-06-01', endDate: '2026-06-16' },
        { severity: 'all', state: 'all', repository: null }
      )
    ).toBe('startDate=2026-06-01&endDate=2026-06-16');
  });

  it('filters finding groups by severity, state, and repository while preserving complete timelines', () => {
    const input = report([
      finding({
        findingId: 'high-open',
        severity: 'high',
        status: 'open',
        events: [
          {
            id: 'event-1',
            action: 'security.finding.created',
          } as SecurityFindingAuditSection['events'][number],
        ],
      }),
      finding({
        findingId: 'high-dismissed',
        severity: 'high',
        status: 'ignored',
        repository: 'kilo/web',
        events: [
          {
            id: 'event-2',
            action: 'security.finding.created',
          } as SecurityFindingAuditSection['events'][number],
          {
            id: 'event-3',
            action: 'security.finding.dismissed',
          } as SecurityFindingAuditSection['events'][number],
        ],
        hasLegacySupplementalActivity: true,
      }),
      finding({
        findingId: 'high-dismissed-other-repository',
        severity: 'high',
        status: 'ignored',
        repository: 'kilo/api',
        events: [
          {
            id: 'event-other-repository',
            action: 'security.finding.dismissed',
          } as SecurityFindingAuditSection['events'][number],
        ],
      }),
      finding({
        findingId: 'low-dismissed',
        severity: 'low',
        status: 'ignored',
        repository: 'kilo/web',
        events: [
          {
            id: 'event-4',
            action: 'security.finding.dismissed',
          } as SecurityFindingAuditSection['events'][number],
        ],
      }),
    ]);

    const filtered = filterSecurityAgentAuditReport(input, {
      severity: 'high',
      state: 'ignored',
      repository: 'kilo/web',
    });

    expect(filtered.findings.map(item => item.findingId)).toEqual(['high-dismissed']);
    expect(filtered.findings[0]?.events).toHaveLength(2);
    expect(filtered.summary).toEqual({
      findingCount: 1,
      activityCount: 2,
      bySeverity: { critical: 0, high: 1, medium: 0, low: 0 },
      byAction: {
        'security.finding.created': 1,
        'security.finding.dismissed': 1,
      },
    });
    expect(filtered.hasLegacySupplementalActivity).toBe(true);
  });

  it('filters deleted and superseded finding evidence by displayed state', () => {
    const input = report([
      finding({
        findingId: 'deleted',
        severity: 'low',
        status: 'ignored',
        deleted: true,
      }),
      finding({
        findingId: 'superseded',
        severity: 'high',
        status: 'ignored',
        canonicalFindingId: 'current-finding',
      }),
      finding({ findingId: 'dismissed', severity: 'high', status: 'ignored' }),
    ]);

    expect(
      filterSecurityAgentAuditReport(input, {
        severity: 'all',
        state: 'deleted',
        repository: null,
      }).findings.map(item => item.findingId)
    ).toEqual(['deleted']);
    expect(
      filterSecurityAgentAuditReport(input, {
        severity: 'all',
        state: 'superseded',
        repository: null,
      }).findings.map(item => item.findingId)
    ).toEqual(['superseded']);
    expect(
      filterSecurityAgentAuditReport(input, {
        severity: 'all',
        state: 'ignored',
        repository: null,
      }).findings.map(item => item.findingId)
    ).toEqual(['dismissed']);
  });

  it('keeps report unchanged when all values are selected', () => {
    const input = report([]);
    expect(
      filterSecurityAgentAuditReport(input, {
        severity: 'all',
        state: 'all',
        repository: null,
      })
    ).toBe(input);
  });

  it('builds safe GitHub links for recorded repository names', () => {
    expect(getAuditReportRepositoryHref('Kilo-Org/security-agent')).toBe(
      'https://github.com/Kilo-Org/security-agent'
    );
    expect(getAuditReportRepositoryHref('invalid/repository/path')).toBeNull();
    expect(getAuditReportRepositoryHref('owner/repository?tab=settings')).toBeNull();
    expect(getAuditReportRepositoryHref(null)).toBeNull();
  });

  it('builds sorted repository options only from report evidence', () => {
    const findings = [
      finding({ findingId: '2', severity: 'high', status: 'open', repository: 'kilo/web' }),
      finding({ findingId: '1', severity: 'low', status: 'fixed', repository: 'kilo/api' }),
      finding({ findingId: '3', severity: 'low', status: 'fixed', repository: 'kilo/web' }),
      finding({ findingId: '4', severity: 'low', status: null, repository: null }),
    ];

    expect(getAuditReportRepositoryOptions(findings)).toEqual(['kilo/api', 'kilo/web']);
  });

  it('normalizes stale repository filters once report evidence is available', () => {
    const staleFilters = {
      severity: 'high',
      state: 'open',
      repository: 'legacy/renamed',
    } as const;
    const validFilters = { ...staleFilters, repository: 'kilo/web' };

    expect(normalizeAuditReportRepositoryFilter(staleFilters, ['kilo/api', 'kilo/web'])).toEqual({
      severity: 'high',
      state: 'open',
      repository: null,
    });
    expect(normalizeAuditReportRepositoryFilter(validFilters, ['kilo/api', 'kilo/web'])).toBe(
      validFilters
    );
  });

  it('clears stale submitted repositories without rewriting a URL that already navigated away', () => {
    expect(
      getStaleRepositoryCleanupDecision({
        staleRepository: 'legacy/renamed',
        submittedRepository: 'legacy/renamed',
        urlRepository: 'legacy/renamed',
      })
    ).toEqual({ clearSubmitted: true, rewriteUrl: true });
    expect(
      getStaleRepositoryCleanupDecision({
        staleRepository: 'legacy/renamed',
        submittedRepository: 'legacy/renamed',
        urlRepository: 'kilo/web',
      })
    ).toEqual({ clearSubmitted: true, rewriteUrl: false });
    expect(
      getStaleRepositoryCleanupDecision({
        staleRepository: 'legacy/renamed',
        submittedRepository: 'kilo/web',
        urlRepository: 'legacy/renamed',
      })
    ).toEqual({ clearSubmitted: false, rewriteUrl: false });
    expect(
      getStaleRepositoryCleanupDecision({
        staleRepository: null,
        submittedRepository: null,
        urlRepository: null,
      })
    ).toEqual({ clearSubmitted: false, rewriteUrl: false });
  });
});

describe('audit report event presentation', () => {
  it('formats event time as 24-hour UTC', () => {
    expect(formatAuditEventTime('2026-06-15T16:04:00.000Z')).toBe('16:04 UTC');
  });

  it('describes not-used dismissals without claiming the dependency is absent', () => {
    const details = getAuditEventDetails(
      event({
        action: 'security.finding.auto_dismissed' as SecurityAgentAuditReportEvent['action'],
        beforeState: { status: 'open' },
        afterState: { status: 'ignored', reason_code: 'not_used' },
      })
    );

    expect(details).toEqual([
      { label: 'State', value: 'Dismissed', previousValue: 'Open' },
      { label: 'Reason', value: 'Vulnerable code is not used' },
    ]);
  });

  it('labels fix-started dismissals', () => {
    const details = getAuditEventDetails(
      event({
        action: 'security.finding.dismissed' as SecurityAgentAuditReportEvent['action'],
        beforeState: { status: 'open' },
        afterState: { status: 'ignored', reason_code: 'fix_started' },
      })
    );

    expect(details).toEqual([
      { label: 'State', value: 'Dismissed', previousValue: 'Open' },
      { label: 'Reason', value: 'Fix started' },
    ]);
  });

  it('presents successful structured analysis without unrelated triage confidence', () => {
    const details = getAuditEventDetails(
      event({
        action: 'security.finding.analysis_completed' as SecurityAgentAuditReportEvent['action'],
        afterState: {
          analysis_status: 'completed',
          structured_extraction_status: 'succeeded',
          is_exploitable: false,
          suggested_action: 'dismiss',
          confidence: 'low',
        },
      })
    );

    expect(details).toEqual([
      { label: 'Exploitability', value: 'Not exploitable' },
      { label: 'Recommended next step', value: 'Dismiss finding' },
    ]);
  });

  it('presents a structured extraction failure without claiming an exploitability result', () => {
    const details = getAuditEventDetails(
      event({
        action: 'security.finding.analysis_completed' as SecurityAgentAuditReportEvent['action'],
        afterState: {
          analysis_status: 'completed',
          structured_extraction_status: 'failed',
          is_exploitable: 'unknown',
          suggested_action: 'manual_review',
          confidence: 'low',
        },
      })
    );

    expect(details).toEqual([
      { label: 'Structured result', value: 'Unavailable' },
      { label: 'Recommended next step', value: 'Manual review' },
    ]);
  });

  it('presents remediation requests without raw state and evidence groups', () => {
    const details = getAuditEventDetails(
      event({
        action: 'security.remediation.queued' as SecurityAgentAuditReportEvent['action'],
        afterState: { remediation_status: 'queued', attempt_number: 1 },
        metadata: { origin: 'manual' },
      })
    );

    expect(details).toEqual([
      { label: 'Attempt', value: '1' },
      { label: 'Requested', value: 'Manually' },
    ]);
  });

  it('presents pull request outcomes with one safe link and useful status', () => {
    const details = getAuditEventDetails(
      event({
        action: 'security.remediation.pr_opened' as SecurityAgentAuditReportEvent['action'],
        beforeState: { remediation_status: 'running' },
        afterState: { remediation_status: 'pr_opened', pr_number: 5, pr_draft: false },
        metadata: {
          origin: 'manual',
          pr_url: 'https://github.com/kilo/repo/pull/5',
          validation_count: 1,
        },
      })
    );

    expect(details).toEqual([
      {
        label: 'Pull request',
        value: '#5',
        href: 'https://github.com/kilo/repo/pull/5',
      },
      { label: 'Review state', value: 'Ready for review' },
      { label: 'Validation checks', value: '1' },
    ]);
  });

  it('renders the withdrawn reason label on security.finding.status_change events', () => {
    const details = getAuditEventDetails(
      event({
        action: SecurityAuditLogAction.FindingStatusChange,
        beforeState: { status: 'open' },
        afterState: { status: 'ignored', reason_code: 'withdrawn' },
      })
    );

    expect(details).toEqual([
      { label: 'State', value: 'Dismissed', previousValue: 'Open' },
      { label: 'Reason', value: 'Advisory withdrawn on GitHub' },
    ]);
  });
});

describe('audit report server query input and refetch gating', () => {
  const range = { startDate: '2026-06-01', endDate: '2026-06-15' };

  it('passes only active filters in the getAuditReport query input', () => {
    expect(
      buildAuditReportQueryInput(range, {
        severity: 'high',
        state: 'ignored',
        repository: 'kilo/web',
      })
    ).toEqual({
      startDate: '2026-06-01',
      endDate: '2026-06-15',
      severity: 'high',
      state: 'ignored',
      repoFullName: 'kilo/web',
    });
    expect(
      buildAuditReportQueryInput(range, { severity: 'all', state: 'all', repository: null })
    ).toEqual({
      startDate: '2026-06-01',
      endDate: '2026-06-15',
    });
  });

  it('refetches on submit only when both the date range and filters are unchanged', () => {
    const filters = { severity: 'high', state: 'ignored', repository: 'kilo/web' } as const;

    expect(
      shouldRefetchAuditReportOnSubmit({
        previousRange: range,
        nextRange: range,
        previousFilters: filters,
        nextFilters: { ...filters },
      })
    ).toBe(true);
    expect(
      shouldRefetchAuditReportOnSubmit({
        previousRange: range,
        nextRange: range,
        previousFilters: filters,
        nextFilters: { ...filters, severity: 'low' },
      })
    ).toBe(false);
    expect(
      shouldRefetchAuditReportOnSubmit({
        previousRange: range,
        nextRange: { startDate: '2026-06-02', endDate: '2026-06-15' },
        previousFilters: filters,
        nextFilters: filters,
      })
    ).toBe(false);
  });
});

describe('audit report query caching and focus behavior', () => {
  const START = new Date('2026-06-15T12:00:00.000Z');
  const RANGE = 'startDate=2026-06-01&endDate=2026-06-15';

  let activeCleanup: (() => Promise<void>) | undefined;

  beforeEach(() => {
    jest.useFakeTimers({ now: START });
    mockAuditReportCalls.length = 0;
    mockRouterReplace.mockClear();
    mockSearchParams = new URLSearchParams(RANGE);
    mockSecurityAgentState.isOrg = false;
    mockSecurityAgentState.organizationId = undefined;
    mockSecurityAgentState.canViewAuditReport = true;
  });

  afterEach(async () => {
    if (activeCleanup) await activeCleanup();
    activeCleanup = undefined;
    focusManager.setFocused(undefined);
    onlineManager.setOnline(true);
    jest.useRealTimers();
  });

  async function flush() {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1);
    });
  }

  async function settle(predicate: () => boolean, what: string) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (predicate()) return;
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5);
      });
    }
    throw new Error(`Did not reach ${what}`);
  }

  async function mountHarness() {
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: 60 * 1000 } },
    });
    const { window, document, container, cleanup } = installLinkedom({ globals: { React } });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.oninput = null;
    Object.defineProperty(window, 'location', {
      value: { href: 'https://example.test/', protocol: 'https:' },
      configurable: true,
      writable: true,
    });
    let root: Root | undefined;
    const render = async () => {
      const { createRoot } = await import('react-dom/client');
      root = createRoot(container);
      await act(async () => {
        root?.render(
          createElement(QueryClientProvider, { client }, createElement(SecurityAuditReportPage))
        );
      });
    };
    await render();
    activeCleanup = async () => {
      if (root) {
        await act(async () => {
          root?.unmount();
        });
        root = undefined;
      }
      client.clear();
      cleanup();
    };
    return {
      window,
      container,
      client,
      rerender: async () => {
        await act(async () => {
          root?.render(
            createElement(QueryClientProvider, { client }, createElement(SecurityAuditReportPage))
          );
        });
      },
      remount: async () => {
        if (root) {
          await act(async () => {
            root?.unmount();
          });
          root = undefined;
        }
        await render();
      },
    };
  }

  async function focusWindow() {
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
    await flush();
  }

  async function reconnect() {
    await act(async () => {
      onlineManager.setOnline(false);
    });
    await act(async () => {
      onlineManager.setOnline(true);
    });
    await flush();
  }

  it('reuses a cached report across remounts within staleTime and ignores window focus refetches', async () => {
    const harness = await mountHarness();
    await settle(() => mockAuditReportCalls.length === 1, 'the initial audit report query');

    await act(async () => {
      await jest.advanceTimersByTimeAsync(10_000);
    });
    await harness.remount();
    await flush();
    expect(mockAuditReportCalls).toHaveLength(1);

    await focusWindow();
    expect(mockAuditReportCalls).toHaveLength(1);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(61_000);
    });
    await focusWindow();
    expect(mockAuditReportCalls).toHaveLength(1);

    await reconnect();
    expect(mockAuditReportCalls).toHaveLength(1);

    await harness.remount();
    await settle(() => mockAuditReportCalls.length === 2, 'the stale remount refresh');
    expect(mockAuditReportCalls).toHaveLength(2);
  });

  it('refetches on explicit unchanged submit and loads a new range when the query key changes', async () => {
    const harness = await mountHarness();
    await settle(() => mockAuditReportCalls.length === 1, 'the initial audit report query');

    const form = harness.container.querySelector('form');
    expect(form).not.toBeNull();
    await act(async () => {
      form?.dispatchEvent(new harness.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    await settle(() => mockAuditReportCalls.length === 2, 'the explicit refresh');

    await act(async () => {
      await jest.advanceTimersByTimeAsync(61_000);
    });
    await reconnect();
    expect(mockAuditReportCalls).toHaveLength(2);

    mockSearchParams = new URLSearchParams('startDate=2026-06-02&endDate=2026-06-15');
    await harness.rerender();
    await settle(
      () =>
        mockAuditReportCalls.length === 3 &&
        mockAuditReportCalls.at(-1)?.startDate === '2026-06-02',
      'the changed range report'
    );
    expect(mockAuditReportCalls.at(-1)).toMatchObject({
      startDate: '2026-06-02',
      endDate: '2026-06-15',
    });
  });
});

describe('audit report pagination helper', () => {
  it('clamps requested pages into the available range and slices page boundaries', () => {
    const items = Array.from({ length: 120 }, (_, index) => index);

    expect(paginateAuditReportItems(items, -1, 50)).toEqual({
      items: items.slice(0, 50),
      page: 0,
      pageCount: 3,
      pageSize: 50,
      total: 120,
      startIndex: 0,
      endIndex: 50,
    });
    expect(paginateAuditReportItems(items, 99, 50)).toEqual({
      items: items.slice(100, 120),
      page: 2,
      pageCount: 3,
      pageSize: 50,
      total: 120,
      startIndex: 100,
      endIndex: 120,
    });
    expect(paginateAuditReportItems(items, 1.9, 50)).toMatchObject({
      items: items.slice(50, 100),
      page: 1,
      startIndex: 50,
      endIndex: 100,
    });
    expect(paginateAuditReportItems([], 5, 50)).toEqual({
      items: [],
      page: 0,
      pageCount: 1,
      pageSize: 50,
      total: 0,
      startIndex: 0,
      endIndex: 0,
    });
  });
});

describe('audit report pagination rendering', () => {
  let activeCleanup: (() => Promise<void>) | undefined;

  beforeEach(() => {
    mockAuditReportCalls.length = 0;
    mockAuditReportResult = null;
    mockRouterReplace.mockClear();
    mockSearchParams = new URLSearchParams('startDate=2026-06-01&endDate=2026-06-15');
    mockSecurityAgentState.isOrg = false;
    mockSecurityAgentState.organizationId = undefined;
    mockSecurityAgentState.canViewAuditReport = true;
  });

  afterEach(async () => {
    if (activeCleanup) await activeCleanup();
    activeCleanup = undefined;
    mockAuditReportResult = null;
  });

  async function settle(predicate: () => boolean, what: string) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (predicate()) return;
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
    throw new Error(`Did not reach ${what}`);
  }

  async function mountReport() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { window, document, container, cleanup } = installLinkedom({ globals: { React } });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.oninput = null;
    Object.defineProperty(window, 'location', {
      value: { href: 'https://example.test/', protocol: 'https:' },
      configurable: true,
      writable: true,
    });
    let root: Root | undefined;
    const render = async () => {
      const { createRoot } = await import('react-dom/client');
      root = createRoot(container);
      await act(async () => {
        root?.render(
          createElement(QueryClientProvider, { client }, createElement(SecurityAuditReportPage))
        );
      });
    };
    await render();
    activeCleanup = async () => {
      if (root) {
        await act(async () => {
          root?.unmount();
        });
        root = undefined;
      }
      client.clear();
      cleanup();
    };
    return {
      window,
      container,
      rerender: async () => {
        await act(async () => {
          root?.render(
            createElement(QueryClientProvider, { client }, createElement(SecurityAuditReportPage))
          );
        });
      },
      click: async (element: Element) => {
        await act(async () => {
          element.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }));
        });
      },
    };
  }

  function largeFindings(count: number) {
    return Array.from({ length: count }, (_, index) =>
      finding({
        findingId: `finding-${index + 1}`,
        severity: 'high',
        status: 'open',
        title: `Finding ${index + 1}`,
      })
    );
  }

  it('renders at most one page of findings and navigates between pages', async () => {
    mockAuditReportResult = report(largeFindings(120));
    const harness = await mountReport();
    await settle(
      () => harness.container.textContent?.includes('Showing 1–50 of 120') === true,
      'the first findings page'
    );

    let items = harness.container.querySelectorAll('[data-accordion-item]');
    expect(items).toHaveLength(AUDIT_REPORT_FINDINGS_PAGE_SIZE);
    expect(items[0]?.textContent).toContain('Finding 1');
    expect(harness.container.textContent).not.toContain('Finding 51');

    const next = harness.container.querySelector('button[aria-label="Next findings page"]');
    expect(next).not.toBeNull();
    await harness.click(next as Element);
    await settle(
      () => harness.container.textContent?.includes('Showing 51–100 of 120') === true,
      'the second findings page'
    );

    items = harness.container.querySelectorAll('[data-accordion-item]');
    expect(items).toHaveLength(AUDIT_REPORT_FINDINGS_PAGE_SIZE);
    expect(items[0]?.textContent).toContain('Finding 51');

    await harness.click(
      harness.container.querySelector('button[aria-label="Next findings page"]') as Element
    );
    await settle(
      () => harness.container.textContent?.includes('Showing 101–120 of 120') === true,
      'the third findings page'
    );
    items = harness.container.querySelectorAll('[data-accordion-item]');
    expect(items).toHaveLength(20);
    expect(items[0]?.textContent).toContain('Finding 101');
    const disabledNext = harness.container.querySelector(
      'button[aria-label="Next findings page"]'
    ) as HTMLButtonElement | null;
    expect(disabledNext?.disabled).toBe(true);
  });

  it('keeps small finding lists unchanged without pagination controls', async () => {
    mockAuditReportResult = report(largeFindings(3));
    const harness = await mountReport();
    await settle(
      () => harness.container.textContent?.includes('Showing 3 of 3') === true,
      'the small findings list'
    );

    expect(harness.container.querySelectorAll('[data-accordion-item]')).toHaveLength(3);
    expect(harness.container.querySelector('button[aria-label="Next findings page"]')).toBeNull();
  });

  it('renders at most one page of events and keeps the connector accurate for the last visible row', async () => {
    const events = Array.from({ length: 120 }, (_, index) =>
      event({
        id: `event-${index + 1}`,
        action: SecurityAuditLogAction.FindingStatusChange,
        label: `Event ${index + 1}`,
      })
    );
    mockAuditReportResult = report([
      finding({
        findingId: 'finding-with-events',
        severity: 'high',
        status: 'open',
        events,
      }),
    ]);
    const harness = await mountReport();
    await settle(
      () => harness.container.textContent?.includes('Showing 1–50 of 120') === true,
      'the first activity page'
    );

    let rows = harness.container.querySelectorAll('ol[aria-label="Chronological activity"] > li');
    expect(rows).toHaveLength(AUDIT_REPORT_EVENTS_PAGE_SIZE);
    expect(rows[0]?.textContent).toContain('Event 1');
    expect(rows[49]?.textContent).toContain('Event 50');
    expect(rows[48]?.querySelector('span.bg-border')).not.toBeNull();
    expect(rows[49]?.querySelector('span.bg-border')).toBeNull();

    await harness.click(
      harness.container.querySelector('button[aria-label="Next activity page"]') as Element
    );
    await settle(
      () => harness.container.textContent?.includes('Showing 51–100 of 120') === true,
      'the second activity page'
    );
    rows = harness.container.querySelectorAll('ol[aria-label="Chronological activity"] > li');
    expect(rows).toHaveLength(AUDIT_REPORT_EVENTS_PAGE_SIZE);
    expect(rows[0]?.textContent).toContain('Event 51');
    expect(rows[48]?.querySelector('span.bg-border')).not.toBeNull();
    expect(rows[49]?.querySelector('span.bg-border')).toBeNull();
  });

  it('resets the findings page when the report period or counts change', async () => {
    mockAuditReportResult = report(largeFindings(120));
    const harness = await mountReport();
    await settle(
      () => harness.container.textContent?.includes('Showing 1–50 of 120') === true,
      'the first findings page'
    );

    await harness.click(
      harness.container.querySelector('button[aria-label="Next findings page"]') as Element
    );
    await settle(
      () => harness.container.textContent?.includes('Showing 51–100 of 120') === true,
      'the second findings page'
    );

    mockSearchParams = new URLSearchParams('startDate=2026-06-01&endDate=2026-06-15&severity=high');
    mockAuditReportResult = report(largeFindings(60));
    await harness.rerender();
    await settle(
      () => harness.container.textContent?.includes('Showing 1–50 of 60') === true,
      'the reset findings page'
    );
    const items = harness.container.querySelectorAll('[data-accordion-item]');
    expect(items).toHaveLength(AUDIT_REPORT_FINDINGS_PAGE_SIZE);
    expect(items[0]?.textContent).toContain('Finding 1');
  });

  it('uses the filtered finding total for paginated range labels', async () => {
    const findings = [
      ...Array.from({ length: 60 }, (_, index) =>
        finding({
          findingId: `high-${index + 1}`,
          severity: 'high',
          status: 'open',
          title: `High finding ${index + 1}`,
        })
      ),
      ...Array.from({ length: 140 }, (_, index) =>
        finding({
          findingId: `low-${index + 1}`,
          severity: 'low',
          status: 'open',
          title: `Low finding ${index + 1}`,
        })
      ),
    ];
    mockSearchParams = new URLSearchParams('startDate=2026-06-01&endDate=2026-06-15&severity=high');
    const filteredFindings = findings.filter(item => item.severity === 'high');
    mockAuditReportResult = {
      ...report(filteredFindings),
      totalFindingCount: findings.length,
    };
    const harness = await mountReport();
    await settle(
      () => harness.container.textContent?.includes('Showing 1–50 of 60') === true,
      'the first filtered findings page'
    );

    await harness.click(
      harness.container.querySelector('button[aria-label="Next findings page"]') as Element
    );
    await settle(
      () => harness.container.textContent?.includes('Showing 51–60 of 60') === true,
      'the second filtered findings page'
    );
    expect(harness.container.textContent).not.toContain('Showing 51–60 of 200');
  });

  it('keeps the unfiltered total for single-page filtered finding lists', async () => {
    const findings = [
      ...Array.from({ length: 10 }, (_, index) =>
        finding({
          findingId: `high-${index + 1}`,
          severity: 'high',
          status: 'open',
          title: `High finding ${index + 1}`,
        })
      ),
      ...Array.from({ length: 190 }, (_, index) =>
        finding({
          findingId: `low-${index + 1}`,
          severity: 'low',
          status: 'open',
          title: `Low finding ${index + 1}`,
        })
      ),
    ];
    mockSearchParams = new URLSearchParams('startDate=2026-06-01&endDate=2026-06-15&severity=high');
    const filteredFindings = findings.filter(item => item.severity === 'high');
    mockAuditReportResult = {
      ...report(filteredFindings),
      totalFindingCount: findings.length,
    };
    const harness = await mountReport();
    await settle(
      () => harness.container.textContent?.includes('Showing 10 of 200') === true,
      'the single-page filtered findings label'
    );

    expect(harness.container.querySelector('button[aria-label="Next findings page"]')).toBeNull();
  });
});

describe('audit report session retirement', () => {
  const RANGE = 'startDate=2026-06-01&endDate=2026-06-15';
  const PEER_SIGN_OUT = JSON.stringify({
    event: 'session',
    data: { trigger: 'signout' },
    timestamp: 1764331200,
  });
  let activeCleanup: (() => Promise<void>) | undefined;

  beforeEach(() => {
    mockAuditReportCalls.length = 0;
    mockAuditReportPending = null;
    mockAuditReportSignals.clear();
    mockUtsStatus = {
      status: 'authenticated',
      identityReset: 0,
      viewerUser: { id: 'user-a' },
    };
    mockAuditReportResult = report([
      finding({
        findingId: 'finding-1',
        severity: 'high',
        status: 'open',
        title: 'Visible audit finding',
      }),
    ]);
    mockRouterReplace.mockClear();
    mockSearchParams = new URLSearchParams(RANGE);
    mockSecurityAgentState.isOrg = false;
    mockSecurityAgentState.organizationId = undefined;
    mockSecurityAgentState.canViewAuditReport = true;
  });

  afterEach(async () => {
    if (activeCleanup) await activeCleanup();
    activeCleanup = undefined;
    mockAuditReportResult = null;
    mockAuditReportPending = null;
    mockAuditReportSignals.clear();
    mockUtsStatus = null;
  });

  async function settle(predicate: () => boolean, what: string) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (predicate()) return;
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
    throw new Error(`Did not reach ${what}`);
  }

  function cachedAuditReportData(harness: { client: QueryClient }) {
    return harness.client
      .getQueryCache()
      .getAll()
      .filter(query => isAuditReportQueryKey(query.queryKey) && query.state.data !== undefined);
  }

  function isAuditReportQueryKey(queryKey: readonly unknown[]) {
    const path = queryKey[0];
    if (!Array.isArray(path)) return false;
    return (
      (path.length === AUDIT_REPORT_QUERY_PATH.length &&
        path.every((part, index) => part === AUDIT_REPORT_QUERY_PATH[index])) ||
      (path.length === ORG_AUDIT_REPORT_QUERY_PATH.length &&
        path.every((part, index) => part === ORG_AUDIT_REPORT_QUERY_PATH[index]))
    );
  }

  async function mountReport() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { window, document, container, cleanup } = installLinkedom({ globals: { React } });
    const localStorage = {};
    Object.defineProperty(window, 'localStorage', { value: localStorage, configurable: true });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.oninput = null;
    const reload = jest.fn();
    Object.defineProperty(window, 'location', {
      value: { href: 'https://example.test/', protocol: 'https:', reload },
      configurable: true,
      writable: true,
    });
    let root: Root | undefined;
    const render = async () => {
      const { createRoot } = await import('react-dom/client');
      root = createRoot(container);
      await act(async () => {
        root?.render(
          createElement(QueryClientProvider, { client }, createElement(SecurityAuditReportPage))
        );
      });
    };
    await render();
    activeCleanup = async () => {
      if (root) {
        await act(async () => {
          root?.unmount();
        });
        root = undefined;
      }
      client.clear();
      cleanup();
    };
    return {
      window,
      container,
      client,
      localStorage,
      reload,
      rerender: async () => {
        await act(async () => {
          root?.render(
            createElement(QueryClientProvider, { client }, createElement(SecurityAuditReportPage))
          );
        });
      },
      dispatchStorage: (key: string | null, newValue: string | null, storageArea: unknown) => {
        const event = new window.Event('storage');
        Object.assign(event, { key, newValue, storageArea });
        act(() => {
          window.dispatchEvent(event);
        });
      },
    };
  }

  it('clears findings and filters and shows a session-ended notice on a peer-tab sign-out', async () => {
    const harness = await mountReport();
    await settle(
      () => harness.container.textContent?.includes('Visible audit finding') === true,
      'the audit report findings'
    );
    expect(harness.container.querySelector('form')).not.toBeNull();
    expect(harness.client.getQueryCache().getAll()).toHaveLength(1);

    harness.dispatchStorage('nextauth.message', PEER_SIGN_OUT, harness.localStorage);

    expect(harness.container.textContent).toContain('Your session has ended');
    expect(harness.container.textContent).not.toContain('Visible audit finding');
    expect(harness.container.querySelector('form')).toBeNull();
    expect(cachedAuditReportData(harness)).toHaveLength(0);

    const reloadButton = Array.from(harness.container.querySelectorAll('button')).find(button =>
      button.textContent?.includes('Reload page')
    );
    expect(reloadButton).not.toBeUndefined();
    await act(async () => {
      reloadButton?.dispatchEvent(
        new harness.window.Event('click', { bubbles: true, cancelable: true })
      );
    });
    expect(harness.reload).toHaveBeenCalledTimes(1);
  });

  it('cancels in-flight personal and organization queries and removes both caches on peer sign-out', async () => {
    let resolvePending: (value: {
      status: 'ok';
      report: SecurityAgentAuditReport;
    }) => void = () => {};
    mockAuditReportPending = new Promise(resolve => {
      resolvePending = resolve;
    });
    const harness = await mountReport();
    await settle(() => mockAuditReportCalls.length > 0, 'the in-flight audit report query');
    const personalInput = mockAuditReportCalls[0];
    expect(personalInput).toBeDefined();
    const personalSignal = getAuditReportSignal(AUDIT_REPORT_QUERY_PATH, personalInput);
    expect(personalSignal).not.toBeNull();

    const orgInput = {
      organizationId: 'org-1',
      startDate: '2026-06-01',
      endDate: '2026-06-15',
    };
    const orgFetch = harness.client
      .fetchQuery(mockTrpc.organizations.securityAgent.getAuditReport.queryOptions(orgInput))
      .catch(() => undefined);
    await settle(
      () => getAuditReportSignal(ORG_AUDIT_REPORT_QUERY_PATH, orgInput) !== null,
      'the in-flight organization audit report query'
    );
    const orgSignal = getAuditReportSignal(ORG_AUDIT_REPORT_QUERY_PATH, orgInput);
    expect(harness.client.getQueryCache().getAll()).toHaveLength(2);
    expect(personalSignal?.aborted).toBe(false);
    expect(orgSignal?.aborted).toBe(false);

    harness.dispatchStorage('nextauth.message', PEER_SIGN_OUT, harness.localStorage);

    expect(personalSignal?.aborted).toBe(true);
    expect(orgSignal?.aborted).toBe(true);
    expect(cachedAuditReportData(harness)).toHaveLength(0);
    expect(harness.client.getQueryCache().getAll()).toHaveLength(0);

    resolvePending({ status: 'ok', report: mockAuditReportResult! });
    await act(async () => {
      await orgFetch;
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(harness.container.textContent).toContain('Your session has ended');
    expect(harness.container.textContent).not.toContain('Visible audit finding');
  });

  it('ignores unrelated or non-localStorage storage events', async () => {
    const harness = await mountReport();
    await settle(
      () => harness.container.textContent?.includes('Visible audit finding') === true,
      'the audit report findings'
    );

    harness.dispatchStorage('kilo.other', PEER_SIGN_OUT, harness.localStorage);
    harness.dispatchStorage('nextauth.message', 'not-json', harness.localStorage);
    harness.dispatchStorage(
      'nextauth.message',
      JSON.stringify({ event: 'session', data: {} }),
      harness.localStorage
    );
    harness.dispatchStorage('nextauth.message', PEER_SIGN_OUT, {});
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(harness.container.textContent).toContain('Visible audit finding');
    expect(harness.container.querySelector('form')).not.toBeNull();
    expect(harness.container.textContent).not.toContain('Your session has ended');
    expect(harness.client.getQueryCache().getAll()).toHaveLength(1);
  });

  it('latches the retired state after an unauthenticated status even when another user signs in', async () => {
    const harness = await mountReport();
    await settle(
      () => harness.container.textContent?.includes('Visible audit finding') === true,
      'the audit report findings'
    );

    mockUtsStatus = { status: 'unauthenticated', identityReset: 0, viewerUser: { id: 'user-a' } };
    await harness.rerender();

    expect(harness.container.textContent).toContain('Your session has ended');
    expect(harness.container.textContent).not.toContain('Visible audit finding');
    expect(harness.container.querySelector('form')).toBeNull();
    expect(cachedAuditReportData(harness)).toHaveLength(0);

    mockUtsStatus = { status: 'authenticated', identityReset: 1, viewerUser: { id: 'user-b' } };
    await harness.rerender();

    expect(harness.container.textContent).toContain('Your session has ended');
    expect(harness.container.textContent).not.toContain('Visible audit finding');
    expect(cachedAuditReportData(harness)).toHaveLength(0);
  });

  it('retires the report when identityReset bumps', async () => {
    const harness = await mountReport();
    await settle(
      () => harness.container.textContent?.includes('Visible audit finding') === true,
      'the audit report findings'
    );

    mockUtsStatus = { status: 'authenticated', identityReset: 1, viewerUser: { id: 'user-a' } };
    await harness.rerender();

    expect(harness.container.textContent).toContain('Your session has ended');
    expect(harness.container.textContent).not.toContain('Visible audit finding');
    expect(cachedAuditReportData(harness)).toHaveLength(0);
  });

  it('retires the report when the viewer identity changes from one user to another', async () => {
    const harness = await mountReport();
    await settle(
      () => harness.container.textContent?.includes('Visible audit finding') === true,
      'the audit report findings'
    );

    mockUtsStatus = { status: 'authenticated', identityReset: 0, viewerUser: { id: 'user-b' } };
    await harness.rerender();

    expect(harness.container.textContent).toContain('Your session has ended');
    expect(harness.container.textContent).not.toContain('Visible audit finding');
    expect(cachedAuditReportData(harness)).toHaveLength(0);
  });

  it('retires the report when a transient loading update without identity fields occurs between users', async () => {
    const harness = await mountReport();
    await settle(
      () => harness.container.textContent?.includes('Visible audit finding') === true,
      'the audit report findings'
    );

    mockUtsStatus = { status: 'loading' };
    await harness.rerender();
    expect(harness.container.textContent).toContain('Visible audit finding');

    mockUtsStatus = { status: 'authenticated', identityReset: 0, viewerUser: { id: 'user-b' } };
    await harness.rerender();

    expect(harness.container.textContent).toContain('Your session has ended');
    expect(harness.container.textContent).not.toContain('Visible audit finding');
    expect(cachedAuditReportData(harness)).toHaveLength(0);
  });

  it('does not retire on initial resolution, transient loading, or same-user updates', async () => {
    mockUtsStatus = { status: 'loading' };
    const harness = await mountReport();
    await settle(
      () => harness.container.textContent?.includes('Visible audit finding') === true,
      'the audit report findings'
    );

    mockUtsStatus = {
      status: 'authenticated',
      identityReset: 0,
      viewerUser: { id: 'user-a' },
    };
    await harness.rerender();
    expect(harness.container.textContent).toContain('Visible audit finding');
    expect(harness.container.textContent).not.toContain('Your session has ended');

    mockUtsStatus = {
      status: 'loading',
      identityReset: 0,
      viewerUser: { id: 'user-a' },
    };
    await harness.rerender();
    expect(harness.container.textContent).toContain('Visible audit finding');

    mockUtsStatus = {
      status: 'authenticated',
      identityReset: 0,
      viewerUser: { id: 'user-a' },
    };
    await harness.rerender();
    expect(harness.container.textContent).toContain('Visible audit finding');
    expect(harness.container.querySelector('form')).not.toBeNull();
    expect(harness.container.textContent).not.toContain('Your session has ended');
  });
});
