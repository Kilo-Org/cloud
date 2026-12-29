/**
 * Cron drainer for the invite-email outbox (P2-B-11).
 *
 * One pass: reclaim stale claims, claim due rows, send the invite email, mark
 * delivered/retry/fail. The row transitions live in
 * `@kilocode/db/external-side-effect-outbox`; this module orchestrates them and
 * sends via `sendOrganizationInviteEmail`. A send error backs off and retries
 * up to `INVITE_EMAIL_OUTBOX_MAX_ATTEMPTS` before failing.
 */
import 'server-only';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { sendOrganizationInviteEmail } from '@kilocode/web-shared/lib/email';
import { redactEmailAddressesInAuditText } from '@kilocode/web-shared/lib/redact-email-addresses-in-text';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import {
  claimDueInviteEmails,
  cleanupInviteEmailOutbox,
  markInviteEmailDelivered,
  markInviteEmailFailed,
  markInviteEmailRetry,
  purgeExpiredExternalSideEffectOutbox,
  reclaimStaleInviteEmails,
} from '@kilocode/db/external-side-effect-outbox';
import type { ExternalSideEffectOutboxRow, InviteEmailOutboxPayload } from '@kilocode/db/schema';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';

const logInfo = sentryLogger('invite-email-outbox', 'info');
const logWarning = sentryLogger('invite-email-outbox', 'warning');
const logError = sentryLogger('invite-email-outbox', 'error');

const DEFAULT_CLAIM_LIMIT = 100;
// Bound in-flight send + mark pipelines so a burst does not fan out without limit.
const DEFAULT_DISPATCH_CONCURRENCY = 10;

export type InviteEmailOutboxDispatchSummary = {
  reclaimed: number;
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
};

type OutboxDispatchOutcome = 'delivered' | 'retried' | 'failed';

/**
 * Drains the invite-email outbox in one cron pass and returns a per-step
 * summary for the cron route.
 */
export async function dispatchQueuedInviteEmails(params?: {
  limit?: number;
  concurrency?: number;
}): Promise<InviteEmailOutboxDispatchSummary> {
  // Reclaim `sending` claims left behind by crashed drainers.
  const reclaimed = await reclaimStaleInviteEmails(db);
  for (const row of reclaimed) {
    logWarning('Reclaimed stale invite email outbox claim', outboxLogFields(row));
  }

  const requestedLimit = params?.limit ?? DEFAULT_CLAIM_LIMIT;
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(0, Math.floor(requestedLimit))
    : DEFAULT_CLAIM_LIMIT;

  // Keep the outbox bounded: delete rows for accepted/expired/deleted
  // invitations and redact legacy or unclaimable rows before claiming new work,
  // then apply bounded retention cleanup to terminal and stale pending rows.
  if (limit > 0) {
    await cleanupInviteEmailOutbox(db, limit);
    await purgeExpiredExternalSideEffectOutbox(db, limit);
  }

  const requestedConcurrency = params?.concurrency ?? DEFAULT_DISPATCH_CONCURRENCY;
  const concurrency = Number.isFinite(requestedConcurrency)
    ? Math.max(1, Math.floor(requestedConcurrency))
    : DEFAULT_DISPATCH_CONCURRENCY;

  // Claim due `pending` rows in bounded batches and send each with bounded concurrency.
  const counts: Record<OutboxDispatchOutcome, number> = { delivered: 0, retried: 0, failed: 0 };
  let claimedTotal = 0;
  let remaining = limit;
  while (remaining > 0) {
    const claimed = await claimDueInviteEmails(db, remaining);
    if (claimed.length === 0) {
      break;
    }
    claimedTotal += claimed.length;
    remaining -= claimed.length;
    const outcomes = await dispatchBatch(claimed, concurrency);
    for (const outcome of outcomes) {
      counts[outcome] += 1;
    }
  }

  return { reclaimed: reclaimed.length, claimed: claimedTotal, ...counts };
}

async function dispatchBatch(
  rows: ExternalSideEffectOutboxRow[],
  concurrency: number
): Promise<OutboxDispatchOutcome[]> {
  const outcomes = new Array<OutboxDispatchOutcome>(rows.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, rows.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < rows.length) {
        const index = nextIndex;
        nextIndex += 1;
        const row = rows[index];
        if (!row) {
          continue;
        }
        outcomes[index] = await dispatchInviteEmail(row);
      }
    })
  );
  return outcomes;
}

/**
 * Sends one claimed invite email and drives its delivery mark. Marks are
 * claim-fenced on `claimed_at`, so a late mark from a reclaimed claim is a
 * no-op that leaves the row to the newer claim.
 */
async function dispatchInviteEmail(
  row: ExternalSideEffectOutboxRow
): Promise<OutboxDispatchOutcome> {
  const claimedAt = row.claimed_at;
  if (!claimedAt) {
    // Unreachable through `claimDueInviteEmails`, which always stamps the claim.
    logError('Invite email outbox row claimed without a claim token', outboxLogFields(row));
    return 'failed';
  }

  const payload = row.payload;
  if (!isCompleteInviteEmailPayload(payload)) {
    logError('Invite email outbox details incomplete', outboxLogFields(row));
    await markInviteEmailFailed(db, {
      id: row.id,
      claimedAt,
      error: 'invite_payload_incomplete',
    });
    return 'failed';
  }

  let result;
  try {
    result = await sendOrganizationInviteEmail({
      to: payload.to,
      organizationName: payload.organizationName,
      inviterName: payload.inviterName,
      acceptInviteUrl: payload.acceptInviteUrl,
    });
  } catch (error) {
    const message = scrubInviteEmailError(error, payload);
    logError('Invite email outbox send failed', { ...outboxLogFields(row), error: message });
    const retry = await markInviteEmailRetry(db, { id: row.id, claimedAt, error: message });
    return retry?.outcome === 'failed' ? 'failed' : 'retried';
  }

  if (!result.sent) {
    const reason = scrubInviteEmailError(result.reason, payload);
    logError('Invite email outbox send rejected', {
      ...outboxLogFields(row),
      reason,
    });
    const retry = await markInviteEmailRetry(db, { id: row.id, claimedAt, error: reason });
    return retry?.outcome === 'failed' ? 'failed' : 'retried';
  }

  const delivered = await markInviteEmailDelivered(db, { id: row.id, claimedAt });
  if (!delivered) {
    // The claim was reclaimed and re-claimed mid-flight; the newer claim owns
    // the row now.
    logWarning(
      'Invite email delivery mark skipped: claim already transitioned',
      outboxLogFields(row)
    );
    return 'delivered';
  }
  logInfo('Delivered invite email', outboxLogFields(delivered));
  return 'delivered';
}

function isCompleteInviteEmailPayload(payload: unknown): payload is InviteEmailOutboxPayload {
  if (!payload || typeof payload !== 'object') return false;
  const candidate = payload as Record<string, unknown>;
  if (candidate.redacted === true) return false;
  return (
    typeof candidate.invitationId === 'string' &&
    typeof candidate.to === 'string' &&
    candidate.to.length > 0 &&
    typeof candidate.organizationName === 'string' &&
    typeof candidate.inviterName === 'string' &&
    typeof candidate.acceptInviteUrl === 'string' &&
    candidate.acceptInviteUrl.length > 0
  );
}

function inviteTokenSegment(acceptInviteUrl: string): string | null {
  const marker = '/users/accept-invite/';
  const markerIndex = acceptInviteUrl.indexOf(marker);
  if (markerIndex === -1) return null;
  const rest = acceptInviteUrl.slice(markerIndex + marker.length);
  const token = rest.split(/[/?#]/)[0];
  return token && token.length > 0 ? token : null;
}

function scrubInviteEmailError(error: unknown, payload: InviteEmailOutboxPayload): string {
  const tokenSegment = inviteTokenSegment(payload.acceptInviteUrl);
  const secrets = [
    payload.to,
    payload.inviterName,
    payload.organizationName,
    payload.acceptInviteUrl,
    ...(tokenSegment ? [tokenSegment] : []),
  ].filter(secret => secret.length > 0);
  secrets.sort((left, right) => right.length - left.length);
  const sanitized = sanitizeErrorForTelemetry(error, secrets);
  return redactEmailAddressesInAuditText(sanitized.message).replace(
    /\/users\/accept-invite\/[^\s"'<>)]*/g,
    '[redacted-invite-url]'
  );
}

function outboxLogFields(row: ExternalSideEffectOutboxRow): Record<string, unknown> {
  return {
    outbox_id: row.id,
    invitation_id: row.invitation_id,
    status: row.status,
    attempts: row.attempts,
    dispatch_source: 'cron',
  };
}
