import { describe, expect, it } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SecurityAuditLogAction } from '@kilocode/db/schema-types';
import { TRPCClientError } from '@trpc/client';
import type {
  SecurityAgentAuditReport,
  SecurityAgentAuditReportEvent,
  SecurityFindingAuditSection,
} from '@/lib/security-agent/db/security-audit-report';
import {
  AUDIT_REPORT_EVENTS_PAGE_SIZE,
  AUDIT_REPORT_FINDINGS_PAGE_SIZE,
  AUDIT_REPORT_QUERY_STALE_TIME,
  auditReportControlsReducer,
  buildAuditReportQueryInput,
  buildAuditReportSearchParams,
  createAuditReportControlsState,
  filterSecurityAgentAuditReport,
  FindingDetails,
  FindingTimelineList,
  formatAuditEventTime,
  getAuditEventDetails,
  getAuditReportQueryOptions,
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
} from './SecurityAuditReportPage';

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

describe('audit report query caching', () => {
  it('keeps cached report data across refocus and remounts while preserving retry behavior', () => {
    const queryKey = ['securityAgent', 'getAuditReport', { startDate: '2026-06-01' }];
    const options = getAuditReportQueryOptions({
      queryKey,
      enabled: true,
    });

    expect(options.queryKey).toEqual(queryKey);
    expect(options.enabled).toBe(true);
    expect(options.staleTime).toBe(5 * 60 * 1000);
    expect(options.staleTime).toBe(AUDIT_REPORT_QUERY_STALE_TIME);
    expect(options.refetchOnWindowFocus).toBe(false);
    expect(options.retry).toBe(shouldRetryAuditReportQuery);

    expect(getAuditReportQueryOptions().staleTime).toBeGreaterThan(0);
    expect(getAuditReportQueryOptions().refetchOnWindowFocus).toBe(false);
  });
});

describe('audit report pagination', () => {
  it('handles empty and undersized lists cleanly', () => {
    expect(paginateAuditReportItems([], 1, 25)).toEqual({
      items: [],
      page: 1,
      pageSize: 25,
      totalItems: 0,
      totalPages: 1,
      startIndex: 0,
      endIndex: 0,
    });

    const three = ['a', 'b', 'c'];
    expect(paginateAuditReportItems(three, 4, 25)).toEqual({
      items: three,
      page: 1,
      pageSize: 25,
      totalItems: 3,
      totalPages: 1,
      startIndex: 1,
      endIndex: 3,
    });
  });

  it('slices exact page boundaries and clamps out-of-range page numbers', () => {
    const items = Array.from({ length: 60 }, (_, index) => index);
    const secondPage = paginateAuditReportItems(items, 2, 25);
    expect(secondPage.items).toHaveLength(25);
    expect(secondPage.items[0]).toBe(25);
    expect(secondPage.items[24]).toBe(49);
    expect(secondPage.page).toBe(2);
    expect(secondPage.totalPages).toBe(3);
    expect(secondPage.startIndex).toBe(26);
    expect(secondPage.endIndex).toBe(50);

    const lastPage = paginateAuditReportItems(items, 99, 25);
    expect(lastPage.page).toBe(3);
    expect(lastPage.items).toHaveLength(10);
    expect(lastPage.items[0]).toBe(50);
    expect(lastPage.endIndex).toBe(60);

    expect(paginateAuditReportItems(items, 0, 25).page).toBe(1);
    expect(paginateAuditReportItems(items, -5, 25).page).toBe(1);
    expect(paginateAuditReportItems(items, Number.NaN, 25).page).toBe(1);
  });

  it('bounds rendered work for very large finding and event payloads', () => {
    const events = Array.from({ length: 10_000 }, (_, index) =>
      event({ id: `event-${index}`, action: SecurityAuditLogAction.FindingStatusChange })
    );
    const findings = Array.from({ length: 500 }, (_, index) =>
      finding({
        findingId: `finding-${index}`,
        severity: 'high',
        status: 'open',
        events,
      })
    );

    const findingPage = paginateAuditReportItems(findings, 1, AUDIT_REPORT_FINDINGS_PAGE_SIZE);
    expect(findingPage.items).toHaveLength(AUDIT_REPORT_FINDINGS_PAGE_SIZE);
    expect(findingPage.totalPages).toBe(20);

    const eventPage = paginateAuditReportItems(events, 1, AUDIT_REPORT_EVENTS_PAGE_SIZE);
    expect(eventPage.items).toHaveLength(AUDIT_REPORT_EVENTS_PAGE_SIZE);
    expect(eventPage.totalPages).toBe(200);
  });
});

// Jest's SWC transform compiles JSX with the classic runtime for files without a React import.
(globalThis as { React?: typeof React }).React = React;

function textContent(html: string): string {
  return html
    .replace(/<!-- -->/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('audit report rendered work bounds', () => {
  it('caps findings per page, paginates only beyond one page, and preserves total counts', () => {
    const findings = Array.from({ length: 60 }, (_, index) =>
      finding({
        findingId: `finding-${index}`,
        severity: 'high',
        status: 'open',
      })
    );

    const html = renderToStaticMarkup(
      React.createElement(FindingTimelineList, {
        findings,
        totalFindingCount: 100,
      })
    );

    expect(html.match(/data-slot="accordion-item"/g)).toHaveLength(AUDIT_REPORT_FINDINGS_PAGE_SIZE);
    expect(textContent(html)).toContain('Showing 1–25 of 100');
    expect(textContent(html)).toContain('Previous');
    expect(textContent(html)).toContain('Next');
    expect(textContent(html)).toContain('Page 1 of 3');
  });

  it('hides pagination controls when findings fit on one page', () => {
    const findings = Array.from({ length: 3 }, (_, index) =>
      finding({
        findingId: `finding-${index}`,
        severity: 'low',
        status: 'fixed',
      })
    );

    const html = renderToStaticMarkup(
      React.createElement(FindingTimelineList, {
        findings,
        totalFindingCount: 3,
      })
    );

    expect(html.match(/data-slot="accordion-item"/g)).toHaveLength(3);
    expect(textContent(html)).not.toContain('Previous');
    expect(textContent(html)).not.toContain('Next');
  });

  it('caps event rows per page and ends the connector on the last visible row', () => {
    const events = Array.from({ length: 120 }, (_, index) =>
      event({
        id: `event-${index}`,
        action: SecurityAuditLogAction.FindingStatusChange,
      })
    );
    const target = finding({
      findingId: 'finding-large',
      severity: 'high',
      status: 'open',
      events,
    });

    const html = renderToStaticMarkup(React.createElement(FindingDetails, { finding: target }));

    expect(html.match(/<li /g)).toHaveLength(AUDIT_REPORT_EVENTS_PAGE_SIZE);
    expect(html.match(/bg-border absolute top-7 -bottom-7 w-px/g)).toHaveLength(
      AUDIT_REPORT_EVENTS_PAGE_SIZE - 1
    );
    expect(textContent(html)).toContain('1–50 of 120');
    expect(textContent(html)).toContain('Page 1 of 3');
  });

  it('hides event pagination controls when events fit on one page', () => {
    const target = finding({
      findingId: 'finding-small',
      severity: 'low',
      status: 'fixed',
      events: [
        event({ id: 'event-1', action: SecurityAuditLogAction.FindingStatusChange }),
        event({ id: 'event-2', action: SecurityAuditLogAction.FindingStatusChange }),
      ],
    });

    const html = renderToStaticMarkup(React.createElement(FindingDetails, { finding: target }));

    expect(html.match(/<li /g)).toHaveLength(2);
    expect(html.match(/bg-border absolute top-7 -bottom-7 w-px/g)).toHaveLength(1);
    expect(textContent(html)).not.toContain('Page ');
  });
});
