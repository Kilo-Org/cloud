import { StreamTicketHttpError } from '@/lib/cloud-agent-stream-ticket';
import { readTrpcErrorField } from '@/lib/trpc-error';

import { type GlanceableApproveResult } from './approve-ask';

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
function isUnauthorizedApproveError(error: unknown): boolean {
  if (error instanceof StreamTicketHttpError && error.status === UNAUTHORIZED_TICKET_STATUS) {
    return true;
  }
  return readTrpcErrorField(error, 'code') === UNAUTHORIZED_CODE;
}

/**
 * A tap that arrives unauthenticated, and what that means for the ask.
 *
 * The background contexts have no app root and no foreground refresh timer, so
 * this is the path that first sees a rotated access token; a refresh is the
 * only way to repair it, and a repaired pair makes the next tap answer.
 *
 * It never ends the ask. An unauthenticated request proves nothing about the
 * permission: the session is still waiting, and only the control plane's own
 * terminal answers (a refused stream ticket, or NOT_FOUND, PRECONDITION_FAILED,
 * NOT_APPROVABLE) can show it was answered elsewhere. Dropping the record here
 * hid a still-waiting permission from the shade and offered no way to answer
 * it, so the tap stays retryable and the notification keeps Approve with the
 * retry line.
 */
function classifyUnauthorized(): GlanceableApproveResult {
  // The grant renews its own token on the next request; a 401 here stays retryable.
  return { kind: 'retryable' };
}

/** Classify a failed answer attempt into the outcome the approval flow reports. */
export function classifyApproveError(error: unknown): GlanceableApproveResult {
  if (isUnauthorizedApproveError(error)) {
    return classifyUnauthorized();
  }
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
