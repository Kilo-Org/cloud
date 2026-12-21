import { describe, expect, it } from 'vitest';
import {
  DependabotAlertStateSchema,
  DismissReasonSchema,
  OutcomeFilterSchema,
  SECURITY_DISMISS_REASONS,
  SecurityFindingLifecycleStatusSchema,
  SecurityFindingSortBySchema,
  SecurityFindingStatus,
  SecurityFindingStatusSchema,
  SecuritySeveritySchema,
  mapDependabotStateToStatus,
} from './contracts';

describe('security-agent contracts', () => {
  it('accepts exactly the canonical dismissal reasons and rejects unknown values', () => {
    expect(SECURITY_DISMISS_REASONS).toEqual([
      'fix_started',
      'no_bandwidth',
      'tolerable_risk',
      'inaccurate',
      'not_used',
    ]);
    for (const reason of SECURITY_DISMISS_REASONS) {
      expect(DismissReasonSchema.safeParse(reason).success).toBe(true);
    }
    expect(DismissReasonSchema.safeParse('unknown').success).toBe(false);
  });

  it('keeps stored statuses distinct from the UI-only closed filter', () => {
    for (const status of ['open', 'fixed', 'ignored'] as const) {
      expect(SecurityFindingLifecycleStatusSchema.safeParse(status).success).toBe(true);
      expect(SecurityFindingStatusSchema.safeParse(status).success).toBe(true);
    }
    expect(SecurityFindingLifecycleStatusSchema.safeParse('closed').success).toBe(false);
    expect(SecurityFindingStatusSchema.safeParse('closed').success).toBe(true);
    expect(SecurityFindingStatusSchema.safeParse('unknown').success).toBe(false);
  });

  it.each([
    ['open', SecurityFindingStatus.OPEN],
    ['fixed', SecurityFindingStatus.FIXED],
    ['dismissed', SecurityFindingStatus.IGNORED],
    ['auto_dismissed', SecurityFindingStatus.IGNORED],
  ] as const)('maps Dependabot state %s to finding status %s', (state, status) => {
    expect(mapDependabotStateToStatus(state)).toBe(status);
  });

  it('falls back to open for an unknown Dependabot state', () => {
    expect(mapDependabotStateToStatus('reopened')).toBe(SecurityFindingStatus.OPEN);
    expect(DependabotAlertStateSchema.safeParse('reopened').success).toBe(false);
  });

  it('exposes the canonical severity, outcome, and sort option sets', () => {
    for (const severity of ['critical', 'high', 'medium', 'low']) {
      expect(SecuritySeveritySchema.safeParse(severity).success).toBe(true);
    }
    expect(OutcomeFilterSchema.safeParse('all').success).toBe(true);
    expect(OutcomeFilterSchema.safeParse('exploitable').success).toBe(true);
    expect(OutcomeFilterSchema.safeParse('unknown').success).toBe(false);
    for (const sortBy of ['severity_desc', 'severity_asc', 'sla_due_at_asc']) {
      expect(SecurityFindingSortBySchema.safeParse(sortBy).success).toBe(true);
    }
  });
});
