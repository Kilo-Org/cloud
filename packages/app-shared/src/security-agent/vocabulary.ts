import { z } from 'zod';

/**
 * Canonical security-finding severity vocabulary, ordering, rank map, and
 * threshold conversion. Every runtime (web, mobile, workers, sync) derives its
 * severity contracts from this module instead of re-declaring the list.
 */
export const SecuritySeverity = {
  CRITICAL: 'critical',
  HIGH: 'high',
  MEDIUM: 'medium',
  LOW: 'low',
} as const;
export type SecuritySeverity = (typeof SecuritySeverity)[keyof typeof SecuritySeverity];

export const SEVERITY_ORDER = [
  SecuritySeverity.CRITICAL,
  SecuritySeverity.HIGH,
  SecuritySeverity.MEDIUM,
  SecuritySeverity.LOW,
] as const;

export const SECURITY_SEVERITIES = SEVERITY_ORDER;

export type SecuritySeverityRank = 0 | 1 | 2 | 3;
export const LOWEST_SECURITY_SEVERITY_RANK: SecuritySeverityRank = 3;

export const SECURITY_SEVERITY_RANKS = {
  [SecuritySeverity.CRITICAL]: 0,
  [SecuritySeverity.HIGH]: 1,
  [SecuritySeverity.MEDIUM]: 2,
  [SecuritySeverity.LOW]: LOWEST_SECURITY_SEVERITY_RANK,
} as const satisfies Record<SecuritySeverity, SecuritySeverityRank>;

export const SecuritySeveritySchema = z.enum(SEVERITY_ORDER);
export const securitySeveritySchema = SecuritySeveritySchema;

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

/**
 * Canonical dismissal reason codes, matching the GitHub API dismiss reasons
 * and the stored `ignored_reason`/`reason_code` values. Order is part of the
 * contract: every picker and audit label map follows it.
 */
export const SECURITY_DISMISSAL_REASONS = [
  'fix_started',
  'no_bandwidth',
  'tolerable_risk',
  'inaccurate',
  'not_used',
] as const;

export const DISMISS_REASONS = SECURITY_DISMISSAL_REASONS;

export const DismissReasonSchema = z.enum(SECURITY_DISMISSAL_REASONS);
export type DismissReason = z.infer<typeof DismissReasonSchema>;
export type SecurityDismissalReason = DismissReason;

export function isDismissReason(value: string): value is DismissReason {
  return DismissReasonSchema.safeParse(value).success;
}
