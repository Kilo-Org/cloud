import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SECURITY_FINDING_FILTERS,
  DEPENDABOT_ALERT_STATES,
  getNextSecurityFindingsOffset,
  hasActiveSecurityFindingFilters,
  isSecurityFindingDbStatus,
  isSecuritySeverity,
  mapDependabotAlertStateToFindingStatus,
  parseSecurityFindingFilters,
  SECURITY_AUTOMATION_MIN_SEVERITIES,
  SECURITY_FINDING_DB_STATUSES,
  SECURITY_FINDING_NARROWING_KEYS,
  SECURITY_FINDING_STATUSES,
  SECURITY_SEVERITIES,
  SecurityAutomationMinSeveritySchema,
  SecuritySeveritySchema,
  selectSecurityFindingOutcome,
  selectSecurityFindingStatus,
  toSecurityFindingParams,
  toSecurityFindingQuery,
} from './filters';
import {
  MAX_DISMISS_COMMENT_LENGTH,
  SECURITY_DISMISSAL_REASONS,
  truncateDismissComment,
} from './presentation';

describe('dismissal comment contract', () => {
  it('matches the GitHub dismissed_comment limit of 280 characters', () => {
    expect(MAX_DISMISS_COMMENT_LENGTH).toBe(280);
  });

  it('leaves comments within the limit unchanged', () => {
    const comment = 'x'.repeat(280);
    expect(truncateDismissComment(comment)).toBe(comment);
    expect(truncateDismissComment('')).toBe('');
  });

  it('truncates longer comments to 279 characters plus an ellipsis', () => {
    expect(truncateDismissComment('x'.repeat(281))).toBe(`${'x'.repeat(279)}…`);
  });
});

const STATUS_IMPLYING_OUTCOMES_IN_TEST = [
  'exploitable',
  'not_exploitable',
  'safe_to_dismiss',
  'needs_review',
  'triage_complete',
  'fixed',
  'dismissed',
] as const;

describe('SECURITY_FINDING_NARROWING_KEYS', () => {
  it('classifies every narrowing filter field of SecurityFindingQuery', () => {
    expect(SECURITY_FINDING_NARROWING_KEYS).toEqual([
      'status',
      'severity',
      'outcomeFilter',
      'repoFullName',
      'overdue',
    ]);
  });
});

describe('DEFAULT_SECURITY_FINDING_FILTERS', () => {
  it('opens on open findings, unfiltered otherwise, sorted by severity', () => {
    expect(DEFAULT_SECURITY_FINDING_FILTERS).toEqual({
      status: 'open',
      severity: 'all',
      outcome: 'all',
      repoFullName: null,
      sortBy: 'severity_desc',
    });
  });
});

describe('toSecurityFindingQuery', () => {
  it('maps the default filters to the server query, omitting "all" sentinels', () => {
    expect(toSecurityFindingQuery(DEFAULT_SECURITY_FINDING_FILTERS)).toEqual({
      status: 'open',
      sortBy: 'severity_desc',
      limit: 50,
      offset: 0,
    });
  });

  it('includes severity, outcomeFilter, and repoFullName when set to a real value', () => {
    expect(
      toSecurityFindingQuery({
        status: 'all',
        severity: 'critical',
        outcome: 'exploitable',
        repoFullName: 'kilocode/cloud',
        sortBy: 'sla_due_at_asc',
      })
    ).toEqual({
      severity: 'critical',
      outcomeFilter: 'exploitable',
      repoFullName: 'kilocode/cloud',
      sortBy: 'sla_due_at_asc',
      limit: 50,
      offset: 0,
    });
  });

  it('omits status when the UI sentinel "all" is selected', () => {
    const query = toSecurityFindingQuery({ ...DEFAULT_SECURITY_FINDING_FILTERS, status: 'all' });
    expect(query).not.toHaveProperty('status');
  });

  it('forwards overdue only when explicitly set', () => {
    expect(toSecurityFindingQuery(DEFAULT_SECURITY_FINDING_FILTERS)).not.toHaveProperty('overdue');
    expect(
      toSecurityFindingQuery({ ...DEFAULT_SECURITY_FINDING_FILTERS, overdue: true })
    ).toMatchObject({ overdue: true });
  });

  it.each(STATUS_IMPLYING_OUTCOMES_IN_TEST)(
    'omits status when outcome %s already implies a status',
    outcome => {
      expect(
        toSecurityFindingQuery({ ...DEFAULT_SECURITY_FINDING_FILTERS, outcome })
      ).not.toHaveProperty('status');
    }
  );
});

describe('parseSecurityFindingFilters', () => {
  it.each(STATUS_IMPLYING_OUTCOMES_IN_TEST)(
    'drops a conflicting status when a route selects a status-implying outcome %s',
    outcome => {
      expect(
        parseSecurityFindingFilters({ status: 'closed', outcomeFilter: outcome })
      ).toMatchObject({
        status: 'all',
        outcome,
      });
    }
  );

  it('falls back to defaults for missing params', () => {
    expect(parseSecurityFindingFilters({})).toEqual(DEFAULT_SECURITY_FINDING_FILTERS);
  });

  it('falls back to defaults for invalid/unrecognized values', () => {
    expect(
      parseSecurityFindingFilters({
        status: 'bogus',
        severity: 'ultra',
        outcomeFilter: 'nonsense',
        sortBy: 'random',
      })
    ).toEqual(DEFAULT_SECURITY_FINDING_FILTERS);
  });

  it('survives Dashboard deep-link params: repoFullName, outcomeFilter, overdue', () => {
    expect(
      parseSecurityFindingFilters({
        repoFullName: 'kilocode/cloud',
        outcomeFilter: 'exploitable',
        overdue: 'true',
      })
    ).toMatchObject({
      repoFullName: 'kilocode/cloud',
      outcome: 'exploitable',
      overdue: true,
    });
  });

  it('treats a missing overdue param as unset (not false)', () => {
    expect(parseSecurityFindingFilters({}).overdue).toBeUndefined();
  });

  it('treats any non-"true" overdue value as unset', () => {
    expect(parseSecurityFindingFilters({ overdue: 'false' }).overdue).toBeUndefined();
  });
});

describe('filter selection', () => {
  it.each(STATUS_IMPLYING_OUTCOMES_IN_TEST)(
    'clears a status-implying outcome %s when a concrete status is selected',
    outcome => {
      expect(
        selectSecurityFindingStatus(
          { ...DEFAULT_SECURITY_FINDING_FILTERS, status: 'all', outcome },
          'closed'
        )
      ).toMatchObject({ status: 'closed', outcome: 'all' });
    }
  );

  it.each(STATUS_IMPLYING_OUTCOMES_IN_TEST)(
    'clears status when a status-implying outcome %s is selected',
    outcome => {
      expect(selectSecurityFindingOutcome(DEFAULT_SECURITY_FINDING_FILTERS, outcome)).toMatchObject(
        { status: 'all', outcome }
      );
    }
  );

  it('preserves status for outcomes that do not imply one', () => {
    expect(
      selectSecurityFindingOutcome(DEFAULT_SECURITY_FINDING_FILTERS, 'analyzing')
    ).toMatchObject({ status: 'open', outcome: 'analyzing' });
  });
});

describe('getNextSecurityFindingsOffset', () => {
  it('returns the next absolute offset when more findings remain', () => {
    expect(getNextSecurityFindingsOffset(20, 50, 100)).toBe(70);
  });

  it('stops after loading all findings remaining after a non-zero offset', () => {
    expect(getNextSecurityFindingsOffset(20, 80, 100)).toBeUndefined();
  });

  it('stops on an empty page even when the backend count still reports rows', () => {
    // A concurrent move between the count and the page read can empty a page;
    // handing back the same offset would re-request it forever.
    expect(getNextSecurityFindingsOffset(0, 0, 100)).toBeUndefined();
    expect(getNextSecurityFindingsOffset(50, 0, 100)).toBeUndefined();
  });

  it('stops when the loaded count is negative', () => {
    expect(getNextSecurityFindingsOffset(20, -1, 100)).toBeUndefined();
  });
});

describe('hasActiveSecurityFindingFilters', () => {
  it('is false for the default-open filters alone', () => {
    expect(hasActiveSecurityFindingFilters(DEFAULT_SECURITY_FINDING_FILTERS)).toBe(false);
  });

  it('is true when status differs from the default', () => {
    expect(
      hasActiveSecurityFindingFilters({ ...DEFAULT_SECURITY_FINDING_FILTERS, status: 'all' })
    ).toBe(true);
  });

  it('is true when severity, outcome, repoFullName, sortBy, or overdue is set', () => {
    expect(
      hasActiveSecurityFindingFilters({ ...DEFAULT_SECURITY_FINDING_FILTERS, severity: 'critical' })
    ).toBe(true);
    expect(
      hasActiveSecurityFindingFilters({
        ...DEFAULT_SECURITY_FINDING_FILTERS,
        outcome: 'exploitable',
      })
    ).toBe(true);
    expect(
      hasActiveSecurityFindingFilters({
        ...DEFAULT_SECURITY_FINDING_FILTERS,
        repoFullName: 'kilocode/cloud',
      })
    ).toBe(true);
    expect(
      hasActiveSecurityFindingFilters({
        ...DEFAULT_SECURITY_FINDING_FILTERS,
        sortBy: 'severity_asc',
      })
    ).toBe(true);
    expect(
      hasActiveSecurityFindingFilters({ ...DEFAULT_SECURITY_FINDING_FILTERS, overdue: true })
    ).toBe(true);
  });
});

describe('SECURITY_DISMISSAL_REASONS', () => {
  it('exposes the five GitHub dismissal reasons including fix_started', () => {
    expect(SECURITY_DISMISSAL_REASONS).toEqual([
      'fix_started',
      'no_bandwidth',
      'tolerable_risk',
      'inaccurate',
      'not_used',
    ]);
  });
});

describe('canonical security finding contracts', () => {
  it('preserves public status, severity, and alert state values', () => {
    expect(SECURITY_FINDING_STATUSES).toEqual(['open', 'fixed', 'ignored', 'closed']);
    expect(SECURITY_FINDING_DB_STATUSES).toEqual(['open', 'fixed', 'ignored']);
    expect(SECURITY_SEVERITIES).toEqual(['critical', 'high', 'medium', 'low']);
    expect(DEPENDABOT_ALERT_STATES).toEqual(['open', 'fixed', 'dismissed', 'auto_dismissed']);
  });

  it('keeps the severity schema aligned with the canonical severity list', () => {
    expect(SecuritySeveritySchema.options).toEqual([...SECURITY_SEVERITIES]);
    for (const severity of SECURITY_SEVERITIES) {
      expect(SecuritySeveritySchema.safeParse(severity).success).toBe(true);
    }
    expect(SecuritySeveritySchema.safeParse('unknown').success).toBe(false);
  });

  it('exposes the canonical automation minimum-severity contract', () => {
    expect(SECURITY_AUTOMATION_MIN_SEVERITIES).toEqual(['critical', 'high', 'medium', 'all']);
    expect(SecurityAutomationMinSeveritySchema.options).toEqual([
      ...SECURITY_AUTOMATION_MIN_SEVERITIES,
    ]);

    for (const severity of SECURITY_AUTOMATION_MIN_SEVERITIES) {
      expect(SecurityAutomationMinSeveritySchema.safeParse(severity).success).toBe(true);
    }
    expect(SecurityAutomationMinSeveritySchema.safeParse('low').success).toBe(false);
    expect(SecurityAutomationMinSeveritySchema.safeParse('unknown').success).toBe(false);
  });

  it('checks severity and DB-status membership from the canonical contracts', () => {
    for (const severity of SECURITY_SEVERITIES) {
      expect(isSecuritySeverity(severity)).toBe(true);
    }
    for (const status of SECURITY_FINDING_DB_STATUSES) {
      expect(isSecurityFindingDbStatus(status)).toBe(true);
    }

    expect(isSecuritySeverity('unknown')).toBe(false);
    expect(isSecuritySeverity('constructor')).toBe(false);
    expect(isSecurityFindingDbStatus('closed')).toBe(false);
    expect(isSecurityFindingDbStatus('unknown')).toBe(false);
  });

  it.each([
    ['open', 'open'],
    ['fixed', 'fixed'],
    ['dismissed', 'ignored'],
    ['auto_dismissed', 'ignored'],
  ] as const)('maps Dependabot alert state %s to finding status %s', (state, status) => {
    expect(mapDependabotAlertStateToFindingStatus(state)).toBe(status);
  });
});

describe('toSecurityFindingParams', () => {
  it('leaves every param unset for the default filters', () => {
    expect(toSecurityFindingParams(DEFAULT_SECURITY_FINDING_FILTERS)).toEqual({
      status: undefined,
      severity: undefined,
      outcomeFilter: undefined,
      repoFullName: undefined,
      sortBy: undefined,
      overdue: undefined,
    });
    expect(
      parseSecurityFindingFilters(toSecurityFindingParams(DEFAULT_SECURITY_FINDING_FILTERS))
    ).toEqual(DEFAULT_SECURITY_FINDING_FILTERS);
  });

  it('round-trips every filter the sheet can set through the route', () => {
    const filters = {
      status: 'closed' as const,
      severity: 'high' as const,
      outcome: 'analyzing' as const,
      repoFullName: 'kilocode/cloud',
      sortBy: 'sla_due_at_asc' as const,
      overdue: true,
    };
    expect(parseSecurityFindingFilters(toSecurityFindingParams(filters))).toEqual(filters);
  });

  it('keeps a terminal outcome readable without inventing a status', () => {
    const filters = {
      ...DEFAULT_SECURITY_FINDING_FILTERS,
      status: 'all' as const,
      outcome: 'fixed' as const,
    };
    const params = toSecurityFindingParams(filters);
    expect(params.status).toBeUndefined();
    expect(parseSecurityFindingFilters(params)).toEqual(filters);
  });

  it('is idempotent for an unnormalized status/outcome pair', () => {
    const unnormalized = {
      ...DEFAULT_SECURITY_FINDING_FILTERS,
      status: 'open' as const,
      outcome: 'dismissed' as const,
    };
    const once = toSecurityFindingParams(unnormalized);
    const twice = toSecurityFindingParams(parseSecurityFindingFilters(once));
    expect(twice).toEqual(once);
    expect(parseSecurityFindingFilters(twice).status).toBe('all');
  });
});
