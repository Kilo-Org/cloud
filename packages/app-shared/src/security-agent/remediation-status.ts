export const ACTIVE_REMEDIATION_ATTEMPT_STATUSES = ['queued', 'launching', 'running'] as const;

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

export type ParsedSecurityRemediationPrUrl = {
  repoFullName: string;
  number: number;
};

/**
 * Parses a GitHub pull request URL for a remediation outcome. Only canonical
 * https://github.com/<owner>/<repo>/pull/<positive-int> URLs are accepted;
 * credentials, custom ports, other hosts, and other schemes are rejected.
 */
export function parseSecurityRemediationPrUrl(
  url: string | null | undefined
): ParsedSecurityRemediationPrUrl | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'github.com' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return null;
  }
  const match = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/([1-9][0-9]*)\/?$/);
  const owner = match?.[1];
  const repo = match?.[2];
  const number = match?.[3];
  if (!owner || !repo || !number) return null;
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
  const prNumber = Number(number);
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return null;
  return { repoFullName: `${owner}/${repo}`, number: prNumber };
}

/**
 * Returns the canonical URL only when the remediation status is pr_opened and
 * the URL is a safe GitHub pull request URL; otherwise returns null.
 */
export function toSafeRemediationPrUrl(
  status: string | null | undefined,
  url: string | null | undefined
): string | null {
  if (!isPrOpenedRemediationStatus(status)) return null;
  const parsed = parseSecurityRemediationPrUrl(url);
  if (!parsed) return null;
  return `https://github.com/${parsed.repoFullName}/pull/${parsed.number}`;
}
