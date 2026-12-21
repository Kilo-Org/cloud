import { SecuritySeverity } from '@kilocode/db/schema-types';
import { SECURITY_SEVERITIES as CANONICAL_SECURITY_SEVERITIES } from '@kilocode/app-shared/security-agent';

export const SECURITY_SEVERITIES = CANONICAL_SECURITY_SEVERITIES;

export {
  DEPENDABOT_ALERT_STATES,
  DependabotAlertStateSchema,
  DismissReasonSchema,
  OutcomeFilterSchema,
  SECURITY_DISMISS_REASONS,
  SECURITY_FINDING_SORT_OPTIONS,
  SECURITY_OUTCOME_FILTERS,
  SecurityFindingLifecycleStatusSchema,
  SecurityFindingSortBySchema,
  SecurityFindingStatus,
  SecurityFindingStatusSchema,
  SecuritySeveritySchema,
  isStatusImplyingOutcome,
  mapDependabotStateToStatus,
  outcomeClearsStatusFilter,
} from '@kilocode/app-shared/security-agent';
export type {
  DependabotAlertStateValue,
  DismissReason,
  SecurityFindingSortBy,
  SecurityOutcomeFilter,
} from '@kilocode/app-shared/security-agent';

export type SecuritySeverityRank = 0 | 1 | 2 | 3;

export const LOWEST_SECURITY_SEVERITY_RANK: SecuritySeverityRank = 3;

export const SECURITY_SEVERITY_RANKS = {
  [SecuritySeverity.CRITICAL]: 0,
  [SecuritySeverity.HIGH]: 1,
  [SecuritySeverity.MEDIUM]: 2,
  [SecuritySeverity.LOW]: LOWEST_SECURITY_SEVERITY_RANK,
} as const satisfies Record<SecuritySeverity, SecuritySeverityRank>;

export function isSecuritySeverity(value: string): value is SecuritySeverity {
  return SECURITY_SEVERITIES.includes(value as SecuritySeverity);
}

export function getSecuritySeverityRank(severity: string | null): SecuritySeverityRank | null {
  if (!severity || !isSecuritySeverity(severity)) return null;
  return SECURITY_SEVERITY_RANKS[severity];
}

export type SecuritySeverityThreshold = SecuritySeverity | 'all';

export function getSecuritySeverityThresholdRank(
  threshold: SecuritySeverityThreshold
): SecuritySeverityRank {
  return threshold === 'all' ? LOWEST_SECURITY_SEVERITY_RANK : SECURITY_SEVERITY_RANKS[threshold];
}
