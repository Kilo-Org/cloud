import { StreamTicketHttpError } from '@/lib/cloud-agent-stream-ticket';
import { readTrpcErrorField } from '@/lib/trpc-error';

/**
 * Failure classification for the shared glanceable approve flow. Split out of
 * `approve-ask` so that module keeps room under the repo's max-lines limit — no
 * behavior change.
 */

/** Terminal codes: the ask is already answered or no longer pending. */
const GONE_TRPC_CODES: ReadonlySet<string> = new Set([
  'NOT_FOUND',
  'PRECONDITION_FAILED',
  'NOT_APPROVABLE',
]);

/** The code the API answers when the request carried no usable session. */
const UNAUTHORIZED_CODE = 'UNAUTHORIZED';

/**
 * The stream-ticket statuses that mean this caller can never stream the ask's
 * session: the route answers 403 for a session the user does not own and 404
 * for one it cannot find, and neither changes on a second tap.
 */
const GONE_TICKET_STATUSES: ReadonlySet<number> = new Set([400, 403, 404, 410]);

/**
 * The stream-ticket status that means the tap's credential is expired or
 * missing, not that the ask is gone: the route answers 401 before it can decide
 * ownership. The background contexts have no foreground refresh timer, so a 401
 * has to run the same credential refresh an `UNAUTHORIZED` tRPC answer does;
 * without it the ask stays retryable but the next tap fails on the same dead
 * token, which only a refresh can rotate.
 */
const UNAUTHORIZED_TICKET_STATUS = 401;

/**
 * The stream-ticket route's distinct SSO refusal: a 403 whose body names
 * `sso_required`. The ask is still waiting behind an organization SSO
 * sign-in the background context cannot perform, so it is never `gone` and
 * never acked: a tap after the user signs in with SSO can still answer it.
 */
const SSO_REQUIRED_TICKET_ERROR = 'sso_required';

/** True when the failure is a stale credential, whichever transport reported it. */
export function isUnauthorizedApproveError(error: unknown): boolean {
  if (error instanceof StreamTicketHttpError && error.status === UNAUTHORIZED_TICKET_STATUS) {
    return true;
  }
  return readTrpcErrorField(error, 'code') === UNAUTHORIZED_CODE;
}

/** Classify a non-unauthorized approve error as terminal (`gone`) or retryable. */
export function classifyApproveFailure(error: unknown): { kind: 'gone' } | { kind: 'retryable' } {
  if (
    error instanceof StreamTicketHttpError &&
    error.status === 403 &&
    error.message === SSO_REQUIRED_TICKET_ERROR
  ) {
    return { kind: 'retryable' };
  }
  if (error instanceof StreamTicketHttpError && GONE_TICKET_STATUSES.has(error.status)) {
    return { kind: 'gone' };
  }
  const code = readTrpcErrorField(error, 'code');
  if (code !== undefined && GONE_TRPC_CODES.has(code)) {
    return { kind: 'gone' };
  }
  // A transport, timeout, or 5xx failure is worth another tap.
  return { kind: 'retryable' };
}
