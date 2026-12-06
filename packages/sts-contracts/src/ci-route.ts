import { z } from 'zod';

/**
 * The contracts every CI route shares: a GitHub Actions job posts its GitHub OIDC token (audience:
 * the STS issuer) and gets a short-lived credential, then revokes it when the job ends. Each route
 * narrows the shared refusal and limit reasons with its own policy reasons.
 */

/** Non-retryable refusals of the caller itself, on every CI mint and revoke route. */
export const CI_CALLER_DENIED_REASONS = [
  'identity_rejected',
  'unknown_workload',
  'environment_mismatch',
] as const;
export type CiCallerDeniedReason = (typeof CI_CALLER_DENIED_REASONS)[number];

export const RetryAfterSchema = z.number().int().positive().max(3600);

export const InvalidRequestSchema = z.strictObject({ status: z.literal('invalid_request') });

export const UnavailableSchema = z.strictObject({
  status: z.literal('unavailable'),
  retryAfterSeconds: RetryAfterSchema,
});

/** The statuses a CI mint answer has; each route's result is a discriminated union of them. */
type CiResultStatus =
  | { status: 'ok' }
  | { status: 'invalid_request' }
  | { status: 'denied'; reason: string }
  | { status: 'limited' }
  | { status: 'unavailable' };

/**
 * HTTP status of a CI mint answer: ok 200, invalid_request 400, denied 401 (identity) or 403,
 * limited 429 and unavailable 503, both with `Retry-After`.
 */
export function ciIssueResultHttpStatus(
  result: CiResultStatus
): 200 | 400 | 401 | 403 | 429 | 503 {
  switch (result.status) {
    case 'ok':
      return 200;
    case 'invalid_request':
      return 400;
    case 'denied':
      return result.reason === 'identity_rejected' ? 401 : 403;
    case 'limited':
      return 429;
    case 'unavailable':
      return 503;
  }
}

/** The statuses a CI revoke answer has: a mint's, less `ok` and `limited`, plus its own two. */
type CiRevokeResultStatus =
  | { status: 'revoked' }
  | { status: 'not_found' }
  | { status: 'invalid_request' }
  | { status: 'denied'; reason: string }
  | { status: 'unavailable' };

/**
 * HTTP status of a CI revoke answer: revoked 200, not_found 404, the rest as for a mint.
 */
export function ciRevokeResultHttpStatus(
  result: CiRevokeResultStatus
): 200 | 400 | 401 | 403 | 404 | 503 {
  switch (result.status) {
    case 'revoked':
      return 200;
    case 'not_found':
      return 404;
    case 'invalid_request':
      return 400;
    case 'denied':
      return result.reason === 'identity_rejected' ? 401 : 403;
    case 'unavailable':
      return 503;
  }
}
