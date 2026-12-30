export const ACTIVE_REMEDIATION_ATTEMPT_STATUSES = ['queued', 'launching', 'running'] as const;

export const ACTIVE_ANALYSIS_STATUSES = ['pending', 'running'] as const;

export const AUTOMATIC_REMEDIATION_DEDUPE_STATUSES = [
  'queued',
  'launching',
  'running',
  'pr_opened',
  'blocked',
  'no_changes_needed',
] as const;

export const RETRYABLE_REMEDIATION_TERMINAL_STATUSES = [
  'failed',
  'blocked',
  'no_changes_needed',
  'cancelled',
] as const;

export const PR_OPENED_REMEDIATION_STATUS = 'pr_opened' as const;

export type ActiveRemediationAttemptStatus = (typeof ACTIVE_REMEDIATION_ATTEMPT_STATUSES)[number];
export type ActiveAnalysisStatus = (typeof ACTIVE_ANALYSIS_STATUSES)[number];
export type AutomaticRemediationDedupeStatus =
  (typeof AUTOMATIC_REMEDIATION_DEDUPE_STATUSES)[number];
export type RetryableRemediationTerminalStatus =
  (typeof RETRYABLE_REMEDIATION_TERMINAL_STATUSES)[number];

function statusIsOneOf(status: string | null | undefined, statuses: readonly string[]): boolean {
  return status != null && statuses.includes(status);
}

export function isActiveRemediationStatus(status: string | null | undefined): boolean {
  return statusIsOneOf(status, ACTIVE_REMEDIATION_ATTEMPT_STATUSES);
}

export function isActiveAnalysisStatus(status: string | null | undefined): boolean {
  return statusIsOneOf(status, ACTIVE_ANALYSIS_STATUSES);
}

export function isAutomaticRemediationDedupeStatus(status: string | null | undefined): boolean {
  return statusIsOneOf(status, AUTOMATIC_REMEDIATION_DEDUPE_STATUSES);
}

export function isRetryableRemediationTerminalStatus(status: string | null | undefined): boolean {
  return statusIsOneOf(status, RETRYABLE_REMEDIATION_TERMINAL_STATUSES);
}

export function isPrOpenedRemediationStatus(status: string | null | undefined): boolean {
  return status === PR_OPENED_REMEDIATION_STATUS;
}

export type EffectiveRemediationStatusInput =
  | {
      status?: string | null;
      latestAttempt?: { status?: string | null } | null;
    }
  | null
  | undefined;

/**
 * Resolves the status a user is currently seeing: the latest attempt wins,
 * falling back to the remediation summary when no attempt is available.
 */
export function getEffectiveRemediationStatus(
  summary: EffectiveRemediationStatusInput
): string | null {
  return summary?.latestAttempt?.status ?? summary?.status ?? null;
}
