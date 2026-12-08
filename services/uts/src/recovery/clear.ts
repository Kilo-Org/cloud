import {
  ClearCredentialRecoveryAnswerSchema,
  ClearCredentialRecoveryRequestSchema,
  UTS_RECOVERY_CLEAR_SCOPE,
  UTS_RECOVERY_STAFF_TOKEN_HEADER,
} from '@kilocode/uts-contracts';
import { staffFailure, type StaffCheck } from '../operator/staff';
import { jsonResponse } from '../responses';
import type { FeedPublish } from '../revocation/publish';
import type { ServiceTokenCheck, ServiceTokenVerifier } from '../subjects/service-tokens';
import type { ClearCredentialRecoveryOutcome } from './store';

/**
 * `POST /internal/recovery/clear` (0051): the staff action that lifts one account's
 * credential-recovery quarantine.
 *
 * Two credentials are required, so neither side alone can clear a quarantine:
 * - an STS service token for `uts:recovery.clear` from the `web` workload, which proves the admin
 *   console asked;
 * - the approving operator's own UTS access token for the same scope, minted from their live
 *   browser session after a passkey step-up, which proves a named staff account approved. The
 *   route checks the account against the staff list and re-reads the session's passkey freshness.
 *
 * The identity store writes the receipt, the audit row, the account's `unblocked_account` feed
 * entry and the account update in one transaction; the feed then publishes the entry. A store that
 * did not confirm the write, or a publish no feed object confirmed, answers 503, never 200: a
 * repeat then finds the quarantine already cleared and answers its live entry, so a retry is safe.
 * An account that is not quarantined is a clean `not_quarantined` refusal; a block younger than a
 * minute is `unblock_too_soon` with the wait, the same rule the app's own unblock keeps.
 */
export type ClearRecoveryDeps = {
  /** The STS check of the route's one scope (src/subjects/service-tokens.ts). */
  callers: ServiceTokenVerifier;
  /** The approving operator's token: signature, scope, staff list and live passkey step-up. */
  staff: (authorization: string | null) => Promise<StaffCheck>;
  /** The identity-store write, one transaction; null while the operator store is unbound. */
  record:
    | ((input: {
        subject: string;
        sourceVersion: number;
        /** The receipt's operation id, minted once for this attempt. */
        operationId: string;
        actor: { accountId: string; sessionId: string };
      }) => Promise<ClearCredentialRecoveryOutcome>)
    | null;
  publish: FeedPublish;
  /** One operation id per attempt, from the Worker's own randomness. */
  newOperationId: () => string;
};

const retryLater = (seconds: number) =>
  jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': String(seconds) });

function callerFailure(caller: Exclude<ServiceTokenCheck, { status: 'verified' }>): Response {
  switch (caller.status) {
    case 'missing':
    case 'invalid':
      return jsonResponse({ error: 'invalid_token' }, 401, { 'WWW-Authenticate': 'Bearer' });
    case 'unavailable':
      return retryLater(caller.retryAfterSeconds);
    case 'insufficient_scope':
    case 'workload_refused':
      return jsonResponse({ error: 'insufficient_scope' }, 403);
  }
}

function logFailure(event: string, fields: Record<string, unknown>): void {
  console.error(JSON.stringify({ event, ...fields }));
}

export async function handleClearCredentialRecovery(
  request: Request,
  deps: ClearRecoveryDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const caller = await deps.callers(
    request.headers.get('Authorization'),
    UTS_RECOVERY_CLEAR_SCOPE
  );
  if (caller.status !== 'verified') return callerFailure(caller);
  const staff = await deps.staff(request.headers.get(UTS_RECOVERY_STAFF_TOKEN_HEADER));
  if (staff.status !== 'ok') return staffFailure(staff);

  const body = ClearCredentialRecoveryRequestSchema.safeParse(
    await request.json().catch(() => null)
  );
  if (!body.success) return jsonResponse({ error: 'invalid_request' }, 400);
  const { subject, source_version: sourceVersion } = body.data;
  if (deps.record === null) {
    logFailure('uts.recovery.clear.store_unavailable', { workload: caller.workload });
    return retryLater(5);
  }

  const operationId = deps.newOperationId();
  let outcome: ClearCredentialRecoveryOutcome;
  try {
    outcome = await deps.record({
      subject,
      sourceVersion,
      operationId,
      actor: { accountId: staff.accountId, sessionId: staff.sessionId },
    });
  } catch (error) {
    // No row committed: the quarantine stands and a retry is safe.
    logFailure('uts.recovery.clear.record_failed', {
      operationId,
      error: String(error),
    });
    return retryLater(5);
  }
  switch (outcome.status) {
    case 'refused':
      logFailure('uts.recovery.clear.refused', { operationId, subject, error: outcome.error });
      return jsonResponse({ error: outcome.error }, 409);
    case 'retryable':
      logFailure('uts.recovery.clear.block_too_recent', { operationId, subject });
      return retryLater(outcome.retryAfterSeconds);
    case 'cleared': {
      const published = await deps.publish(outcome.entries);
      if (published !== 'published') {
        // The row is durable and each feed object's backfill adds it within its next runs, but the
        // caller asked for the quarantine gone from the feed now: answer a retry, which finds the
        // cleared account and publishes its live entry again.
        logFailure('uts.recovery.clear.unpublished', { operationId, subject, outcome: published });
        return retryLater(5);
      }
      console.log(
        JSON.stringify({
          event: 'uts.recovery.cleared',
          operationId,
          workload: caller.workload,
          staffSessionId: staff.sessionId,
          published,
        })
      );
      return jsonResponse(ClearCredentialRecoveryAnswerSchema.parse({ subject }), 200);
    }
  }
}
