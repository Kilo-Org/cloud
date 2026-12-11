import 'server-only';
import type { InternalReadProxyRevokeSubjectRequest } from '@kilocode/sts-contracts';
import { internal_read_proxy_revocations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { InternalReadProxyDeadlineExceededError, revokeInternalReadProxySubject } from './client';

export type ReadProxyRevocationReason = InternalReadProxyRevokeSubjectRequest['reason'];

function toRevocationReason(raw: string): ReadProxyRevocationReason {
  switch (raw) {
    case 'admin_demoted':
    case 'permission_revoked':
    case 'account_blocked':
    case 'account_deleted':
      return raw;
    default:
      return 'permission_revoked';
  }
}

/**
 * Records one delivery attempt for a revocation row. Returns the number of
 * rows matched (0 when the row was concurrently delivered).
 */
async function recordAttempt(
  id: string,
  fields: { deliveredAt?: string; lastError: string | null }
): Promise<number> {
  const updated = await db
    .update(internal_read_proxy_revocations)
    .set({
      ...(fields.deliveredAt === undefined ? {} : { delivered_at: fields.deliveredAt }),
      attempt_count: sql`${internal_read_proxy_revocations.attempt_count} + 1`,
      last_error: fields.lastError,
    })
    .where(
      and(
        eq(internal_read_proxy_revocations.id, id),
        isNull(internal_read_proxy_revocations.delivered_at)
      )
    )
    .returning({ id: internal_read_proxy_revocations.id });
  return updated.length;
}

/**
 * Delivers one revocation row to the proxy and records the outcome.
 * A successful proxy call whose `delivered_at` update fails reports
 * `'failed'` so the caller retries instead of believing delivery persisted;
 * a row concurrently delivered by another drain (0 rows matched) still
 * reports `'delivered'`.
 */
export async function deliverReadProxyRevocationRow(
  row: { id: string; user_id: string; target_generation: number; reason: string },
  options: { deadlineMs?: number } = {}
): Promise<'delivered' | 'failed' | 'deadline_exceeded'> {
  if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
    return 'deadline_exceeded';
  }
  let result;
  try {
    result = await revokeInternalReadProxySubject(
      {
        operationId: row.id,
        subject: row.user_id,
        maxGeneration: Math.max(0, row.target_generation - 1),
        reason: toRevocationReason(row.reason),
      },
      options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : undefined
    );
  } catch (error) {
    if (error instanceof InternalReadProxyDeadlineExceededError) {
      return 'deadline_exceeded';
    }
    const msg = error instanceof Error ? error.message.slice(0, 240) : 'unknown_error';
    try {
      await recordAttempt(row.id, { lastError: msg });
    } catch {
      // The delivery already failed; a failed attempt record does not change that.
    }
    return 'failed';
  }
  if (result.status === 'revoked') {
    try {
      await recordAttempt(row.id, {
        deliveredAt: new Date().toISOString(),
        lastError: null,
      });
    } catch {
      return 'failed';
    }
    return 'delivered';
  }
  try {
    await recordAttempt(row.id, { lastError: result.status });
  } catch {
    // The delivery already failed; a failed attempt record does not change that.
  }
  return 'failed';
}

/**
 * Best-effort outbox drainer for `internal_read_proxy_revocations`.
 * Each demotion / permission-revocation / block / deletion writes a row in the same DB transaction
 * as the `internal_read_proxy_generation` bump. Orders by `attempt_count ASC, created_at ASC` so
 * a failing row never starves newer revocations. Sends `maxGeneration = target_generation - 1`
 * so tokens issued at the new bumped generation remain valid.
 */
export async function drainPendingReadProxyRevocations(
  limit = 20,
  options: { deadlineMs?: number } = {}
): Promise<{
  attempted: number;
  delivered: number;
  failed: number;
}> {
  const pending = await db
    .select()
    .from(internal_read_proxy_revocations)
    .where(isNull(internal_read_proxy_revocations.delivered_at))
    .orderBy(
      asc(internal_read_proxy_revocations.attempt_count),
      asc(internal_read_proxy_revocations.created_at)
    )
    .limit(limit);
  let attempted = 0;
  let delivered = 0;
  let failed = 0;

  for (const row of pending) {
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
      break;
    }
    const outcome = await deliverReadProxyRevocationRow(
      {
        id: row.id,
        user_id: row.user_id,
        target_generation: row.target_generation,
        reason: row.reason,
      },
      options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : undefined
    );
    if (outcome === 'deadline_exceeded') {
      // Leave the interrupted row untouched/pending for the next cron tick.
      break;
    }
    attempted += 1;
    if (outcome === 'delivered') {
      delivered += 1;
    } else {
      failed += 1;
    }
  }
  return { attempted, delivered, failed };
}
