import { createHash } from 'node:crypto';

/**
 * Opaque, stable reference for one repository in Worker logs. Worker logs persist for 95 days in
 * Axiom, so a customer's private `owner/repo` name must never appear there. The hash prefix keeps
 * every line for one repository correlated; repository and installation IDs stay available on the
 * lines that already carry them.
 */
export function redactedRepoRef(repoFullName: string): string {
  const digest = createHash('sha256').update(repoFullName.trim().toLowerCase()).digest('hex');
  return `sha256:${digest.slice(0, 12)}`;
}

export const GITHUB_API_OPERATIONS = ['fetch_dependabot_alerts'] as const;
export type GitHubApiOperation = (typeof GITHUB_API_OPERATIONS)[number];

function isSafeHttpStatus(status: unknown): status is number {
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599;
}

/**
 * A non-success GitHub API response reduced to what is safe to log: the numeric HTTP status and
 * an allowlisted operation. Response bodies, request headers, and tokens are never retained.
 * The message carries only the numeric repository ID for stack traces and callers.
 */
export class GitHubApiError extends Error {
  readonly status: number;
  readonly operation: GitHubApiOperation;

  constructor(status: number, operation: GitHubApiOperation, repositoryId: number) {
    super(`GitHub API error ${status} for repository ${repositoryId}`);
    this.name = 'GitHubApiError';
    this.status = status;
    this.operation = operation;
  }
}

/** Structured application error codes that are safe to emit in Worker logs. */
const ALLOWED_ERROR_CODES: Record<string, true> = {
  FINDING_RENAME_CONFLICT: true,
  LEGACY_FINDING_MISMATCH: true,
};
/** Structured application reasons that are safe to emit in Worker logs. */
const ALLOWED_ERROR_REASONS: Record<string, true> = {
  legacy_finding_conflict: true,
  legacy_finding_mismatch: true,
};

export type ErrorLogIdentity = {
  error_class: string;
  sql_state?: string;
  httpStatus?: number;
  operation?: GitHubApiOperation;
  error_code?: string;
  reason?: string;
};

/**
 * Allowlisted error identity for logs. Driver messages can embed bound parameters (repository
 * names, arrays), so emit only the class name and a SQLSTATE-shaped code. A typed GitHub API
 * error additionally emits its validated HTTP status and allowlisted operation, never its body.
 */
export function errorClass(error: unknown): ErrorLogIdentity {
  if (!(error instanceof Error)) return { error_class: 'UnknownError' };
  const error_class = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(error.name) ? error.name : 'Error';
  const error_code =
    'error_code' in error &&
    typeof error.error_code === 'string' &&
    ALLOWED_ERROR_CODES[error.error_code] === true
      ? error.error_code
      : undefined;
  const reason =
    'reason' in error &&
    typeof error.reason === 'string' &&
    ALLOWED_ERROR_REASONS[error.reason] === true
      ? error.reason
      : undefined;
  const structured = {
    ...(error_code === undefined ? {} : { error_code }),
    ...(reason === undefined ? {} : { reason }),
  };
  if (error instanceof GitHubApiError) {
    return isSafeHttpStatus(error.status) && GITHUB_API_OPERATIONS.includes(error.operation)
      ? { error_class, httpStatus: error.status, operation: error.operation, ...structured }
      : { error_class, ...structured };
  }
  // Drizzle wraps the driver error: its outer error has no SQLSTATE and a message that can
  // contain bound parameters. Only a validated code from the error or its cause is emitted.
  const cause = (error as { cause?: unknown }).cause;
  const causeCode =
    typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined;
  const code = (error as { code?: unknown }).code ?? causeCode;
  const sql_state = typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
  return sql_state === undefined
    ? { error_class, ...structured }
    : { error_class, sql_state, ...structured };
}
