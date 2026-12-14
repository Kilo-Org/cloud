import {
  ClearCredentialRecoveryAnswerSchema,
  ClearCredentialRecoveryRefusalSchema,
  ClearCredentialRecoveryRequestSchema,
  UTS_RECOVERY_CLEAR_BLOCK_TOO_RECENT,
  UTS_RECOVERY_CLEAR_SCOPE,
  UTS_STAFF_AUTHORIZATION_HEADER,
} from '@kilocode/uts-contracts';
import { staffFailure, type StaffCheck } from '../operator/staff';
import { readBoundedJson } from '../request-body';
import { jsonResponse } from '../responses';
import type { FeedPublish } from '../revocation/publish';
import { callerFailure, type ServiceTokenVerifier } from '../subjects/service-tokens';
import type { ClearCredentialRecoveryOutcome } from './store';

/**
 * `POST /internal/recovery/clear` (0051): the staff action that lifts one account's
 * credential-recovery quarantine.
 *
 * Two credentials are required, so neither side alone can clear a quarantine:
 * - an STS service token for `uts:recovery.clear` from the `web` workload, which proves the admin
 *   console asked;
 * - the approving operator's own UTS access token for the same scope, minted from their live
 *   browser session after the Web guard's target-bound passkey step-up, which proves a named staff
 *   account approved. The route checks the account against the staff list and re-reads that
 *   session: live, active, and unrevoked, but not a second passkey ceremony.
 *
 * A staff token can also carry a signed `decision_binding` for one exact clear (`recovery_clear`,
 * its subject and its operation id). A token that carries one clears only that exact request: any
 * other action, subject or operation id refuses 403 before any write. A token with no binding
 * still clears while the Web confirmation UI migrates (dual-accept), but the route logs
 * `uts.recovery_clear.unbound_staff_token` for every such call so the migration stays visible.
 *
 * The identity store writes the receipt, the audit row, the account's `unblocked_account` feed
 * entry and the account update in one transaction; the feed then publishes the entry. A store that
 * did not confirm the write, or a publish no feed object confirmed, answers 503, never 200: a
 * repeat of the same operation id finds its own receipt and answers its live entry, so a retry
 * with the caller's stable id is safe. The one repeat that is not a replay is a receipt whose
 * account a newer quarantine holds again: that is a terminal `operation_conflict` 409, and the
 * newer quarantine stands. An account that is not quarantined (or whose clear another action
 * already made) is a clean `not_quarantined` refusal; a prepared authority hold or an unresolved
 * mailbox move is `hold_active` / `mailbox_pending`; a block younger than a minute is
 * `block_too_recent` with its wait, the same rule the app's own unblock keeps, and distinct from
 * every 503.
 */
export type ClearRecoveryDeps = {
  /** The STS check of the route's one scope (src/subjects/service-tokens.ts). */
  callers: ServiceTokenVerifier;
  /** The approving operator's token: signature, scope, staff list and live browser session. */
  staff: (authorization: string | null) => Promise<StaffCheck>;
  /** The identity-store write, one transaction; null while the operator store is unbound. */
  record:
    | ((input: {
        subject: string;
        sourceVersion: number;
        /** The caller's receipt key, stable across its HTTP retries. */
        operationId: string;
        actor: { accountId: string; sessionId: string };
      }) => Promise<ClearCredentialRecoveryOutcome>)
    | null;
  publish: FeedPublish;
};

const retryLater = (seconds: number) =>
  jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': String(seconds) });

function logFailure(event: string, fields: Record<string, unknown>): void {
  console.error(JSON.stringify({ event, ...fields }));
}

function logWarning(event: string, fields: Record<string, unknown>): void {
  console.warn(JSON.stringify({ event, ...fields }));
}

export async function handleClearCredentialRecovery(
  request: Request,
  deps: ClearRecoveryDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  // The body is read, bounded and under a deadline, before either credential is checked: nothing
  // the caller controls then waits between the staff check and the clear it admits.
  const raw = await readBoundedJson(request, 1024);
  const caller = await deps.callers(request.headers.get('Authorization'), UTS_RECOVERY_CLEAR_SCOPE);
  if (caller.status !== 'verified') return callerFailure(caller);
  const staff = await deps.staff(request.headers.get(UTS_STAFF_AUTHORIZATION_HEADER));
  if (staff.status !== 'ok') return staffFailure(staff);

  const body = ClearCredentialRecoveryRequestSchema.safeParse(raw);
  if (!body.success) return jsonResponse({ error: 'invalid_request' }, 400);
  const { subject, source_version: sourceVersion, operation_id: operationId } = body.data;
  // A bound staff token clears only the exact request its approval named; refuse before any
  // write. An unbound token proceeds (dual-accept) and leaves the warning that tracks the
  // remaining unbound callers.
  const binding = staff.decisionBinding;
  if (
    binding !== undefined &&
    (binding.action !== 'recovery_clear' ||
      binding.subject !== subject ||
      binding.operation_id !== operationId)
  ) {
    logFailure('uts.recovery.clear.decision_binding_mismatch', { operationId, subject });
    return jsonResponse({ error: 'decision_binding_mismatch' }, 403);
  }
  if (binding === undefined) {
    logWarning('uts.recovery_clear.unbound_staff_token', {
      operationId,
      subject,
      staffSessionId: staff.sessionId,
    });
  }
  if (deps.record === null) {
    logFailure('uts.recovery.clear.store_unavailable', { workload: caller.workload });
    return retryLater(5);
  }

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
      return jsonResponse(
        ClearCredentialRecoveryRefusalSchema.parse({ error: outcome.error }),
        409
      );
    case 'block_too_recent':
      logFailure('uts.recovery.clear.block_too_recent', { operationId, subject });
      return jsonResponse(
        ClearCredentialRecoveryRefusalSchema.parse({
          error: UTS_RECOVERY_CLEAR_BLOCK_TOO_RECENT,
          retry_after_seconds: outcome.retryAfterSeconds,
        }),
        409,
        { 'Retry-After': String(outcome.retryAfterSeconds) }
      );
    case 'cleared': {
      const published = await deps.publish(outcome.entries);
      if (published !== 'published') {
        // The row is durable and each feed object's backfill adds it within its next runs, but the
        // caller asked for the quarantine gone from the feed now: answer a retry with its own name
        // so a failed publish is never read as a refusal or a wait.
        logFailure('uts.recovery.clear.unpublished', { operationId, subject, outcome: published });
        return jsonResponse({ error: 'feed_publish_failed' }, 503, { 'Retry-After': '5' });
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
      return jsonResponse(
        ClearCredentialRecoveryAnswerSchema.parse({ subject, replayed: outcome.replayed }),
        200
      );
    }
  }
}
