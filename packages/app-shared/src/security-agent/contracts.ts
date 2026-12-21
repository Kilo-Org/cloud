import * as z from 'zod';

/** Canonical GitHub Dependabot dismissal reasons accepted by the API and sync workers. */
export const SECURITY_DISMISS_REASONS = [
  'fix_started',
  'no_bandwidth',
  'tolerable_risk',
  'inaccurate',
  'not_used',
] as const;

export const DismissReasonSchema = z.enum(SECURITY_DISMISS_REASONS);
export type DismissReason = z.infer<typeof DismissReasonSchema>;

export const SECURITY_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export const SecuritySeveritySchema = z.enum(SECURITY_SEVERITIES);
export type SecuritySeverity = z.infer<typeof SecuritySeveritySchema>;

export const SecurityFindingStatus = {
  OPEN: 'open',
  FIXED: 'fixed',
  IGNORED: 'ignored',
} as const;

export type SecurityFindingStatus =
  (typeof SecurityFindingStatus)[keyof typeof SecurityFindingStatus];

export const SECURITY_FINDING_STATUS_VALUES = [
  SecurityFindingStatus.OPEN,
  SecurityFindingStatus.FIXED,
  SecurityFindingStatus.IGNORED,
] as const;

/** Stored finding statuses (without the UI-only `closed` filter value). */
export const SecurityFindingLifecycleStatusSchema = z.enum(SECURITY_FINDING_STATUS_VALUES);

/** Finding statuses accepted by the list/filter API (`closed` expands to fixed+ignored). */
export const SECURITY_FINDING_STATUS_FILTER_VALUES: readonly [
  ...typeof SECURITY_FINDING_STATUS_VALUES,
  'closed',
] = [...SECURITY_FINDING_STATUS_VALUES, 'closed'];

export const SecurityFindingStatusSchema = z.enum(SECURITY_FINDING_STATUS_FILTER_VALUES);

export const SECURITY_OUTCOME_FILTERS = [
  'all',
  'not_analyzed',
  'analyzing',
  'failed',
  'exploitable',
  'not_exploitable',
  'safe_to_dismiss',
  'needs_review',
  'triage_complete',
  'fixed',
  'dismissed',
] as const;

export const OutcomeFilterSchema = z.enum(SECURITY_OUTCOME_FILTERS);
export type SecurityOutcomeFilter = z.infer<typeof OutcomeFilterSchema>;

/** Outcome filters that imply a terminal lifecycle status by themselves. */
export const STATUS_IMPLYING_OUTCOMES = new Set<SecurityOutcomeFilter>(['fixed', 'dismissed']);

export function isStatusImplyingOutcome(outcome: string | null | undefined): boolean {
  return outcome != null && STATUS_IMPLYING_OUTCOMES.has(outcome as SecurityOutcomeFilter);
}

/**
 * Outcomes that are mutually exclusive with a lifecycle status filter in the
 * web findings list (analysis results and terminal states).
 */
const OUTCOME_FILTERS_CLEARING_STATUS = new Set<SecurityOutcomeFilter>([
  'exploitable',
  'not_exploitable',
  'safe_to_dismiss',
  'needs_review',
  'triage_complete',
  'fixed',
  'dismissed',
]);

export function outcomeClearsStatusFilter(outcome: string | null | undefined): boolean {
  return outcome != null && OUTCOME_FILTERS_CLEARING_STATUS.has(outcome as SecurityOutcomeFilter);
}

export const SECURITY_FINDING_SORT_OPTIONS = [
  'severity_desc',
  'severity_asc',
  'sla_due_at_asc',
] as const;

export const SecurityFindingSortBySchema = z.enum(SECURITY_FINDING_SORT_OPTIONS);
export type SecurityFindingSortBy = z.infer<typeof SecurityFindingSortBySchema>;

export const DEPENDABOT_ALERT_STATES = ['open', 'fixed', 'dismissed', 'auto_dismissed'] as const;

export const DependabotAlertStateSchema = z.enum(DEPENDABOT_ALERT_STATES);
export type DependabotAlertStateValue = z.infer<typeof DependabotAlertStateSchema>;

export function mapDependabotStateToStatus(state: string): SecurityFindingStatus {
  switch (state) {
    case 'open':
      return SecurityFindingStatus.OPEN;
    case 'fixed':
      return SecurityFindingStatus.FIXED;
    case 'dismissed':
    case 'auto_dismissed':
      return SecurityFindingStatus.IGNORED;
    default:
      return SecurityFindingStatus.OPEN;
  }
}
