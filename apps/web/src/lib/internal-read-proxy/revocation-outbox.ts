import 'server-only';
import type { InternalReadProxyRevokeSubjectRequest } from '@kilocode/sts-contracts';
import { internal_read_proxy_revocations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  InternalReadProxyDeadlineExceededError,
  mintInternalReadProxyRevokeStsToken,
  revokeInternalReadProxySubject,
} from './client';

export type ReadProxyRevocationReason = InternalReadProxyRevokeSubjectRequest['reason'];

/** Distinct subject queues a drain runs concurrently; per-subject order stays sequential. */
export const DRAIN_CONCURRENCY = 8;

export type ReadProxyRevocationRow = {
  id: string;
  user_id: string;
  target_generation: number;
  reason: string;
};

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

/** Records one delivery attempt for a pending revocation row. */
async function recordAttempt(
  id: string,
  fields: { deliveredAt?: string; lastError: string | null }
): Promise<void> {
  await db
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
    );
}

/** Persists `delivered_at` for a whole drain batch that the proxy confirmed, in one UPDATE. */
async function recordDeliveredBatch(ids: readonly string[]): Promise<void> {
  await db
    .update(internal_read_proxy_revocations)
    .set({
      delivered_at: new Date().toISOString(),
      attempt_count: sql`${internal_read_proxy_revocations.attempt_count} + 1`,
      last_error: null,
    })
    .where(
      and(
        inArray(internal_read_proxy_revocations.id, [...ids]),
        isNull(internal_read_proxy_revocations.delivered_at)
      )
    );
}

type RevocationAttempt =
  | { outcome: 'delivered' }
  | { outcome: 'failed'; lastError: string }
  | { outcome: 'deadline_exceeded' };

/** Calls the proxy for one row without persisting anything; callers record the outcome. */
async function attemptRevocation(
  row: ReadProxyRevocationRow,
  options: { deadlineMs?: number; stsToken?: string }
): Promise<RevocationAttempt> {
  if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
    return { outcome: 'deadline_exceeded' };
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
      {
        ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
        ...(options.stsToken !== undefined ? { stsToken: options.stsToken } : {}),
      }
    );
  } catch (error) {
    if (error instanceof InternalReadProxyDeadlineExceededError) {
      return { outcome: 'deadline_exceeded' };
    }
    return {
      outcome: 'failed',
      lastError: error instanceof Error ? error.message.slice(0, 240) : 'unknown_error',
    };
  }
  if (result.status === 'revoked') {
    return { outcome: 'delivered' };
  }
  return { outcome: 'failed', lastError: result.status };
}

/**
 * Delivers one revocation row to the proxy and records the outcome.
 * A successful proxy call whose `delivered_at` update fails reports
 * `'failed'` so the caller retries instead of believing delivery persisted;
 * a row concurrently delivered by another drain (0 rows matched) still
 * reports `'delivered'`.
 */
export async function deliverReadProxyRevocationRow(
  row: ReadProxyRevocationRow,
  options: { deadlineMs?: number; stsToken?: string } = {}
): Promise<'delivered' | 'failed' | 'deadline_exceeded'> {
  const attempt = await attemptRevocation(row, options);
  if (attempt.outcome === 'deadline_exceeded') {
    return 'deadline_exceeded';
  }
  if (attempt.outcome === 'delivered') {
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
    await recordAttempt(row.id, { lastError: attempt.lastError });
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
 *
 * One STS token is minted for the whole batch. Rows are grouped by subject so
 * rows for one subject stay strictly ordered while distinct subjects deliver
 * concurrently (up to `DRAIN_CONCURRENCY` queues). Rows the proxy confirms are
 * persisted with a single batched `delivered_at` UPDATE; if that UPDATE fails
 * those rows count as `'failed'`, matching the single-row contract.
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
  if (pending.length === 0) {
    return { attempted: 0, delivered: 0, failed: 0 };
  }

  // Refresh the shared STS bearer if the drain runs longer than 20s (safely under the STS
  // client's 30s held-token reuse margin during a 40s cron window), coalescing concurrent refreshes.
  const STS_BATCH_REFRESH_MS = 20_000;
  let stsToken: string;
  let stsTokenMintedAt = Date.now();
  let refreshingToken: Promise<string> | null = null;
  try {
    stsToken = await mintInternalReadProxyRevokeStsToken(
      options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}
    );
    stsTokenMintedAt = Date.now();
  } catch (error) {
    if (error instanceof InternalReadProxyDeadlineExceededError) {
      // No row was started; every pending row stays untouched for the next tick.
      return { attempted: 0, delivered: 0, failed: 0 };
    }
    // Match the old per-row accounting: each row records the mint failure as an
    // attempt and counts as failed, stopping at the deadline.
    const msg = error instanceof Error ? error.message.slice(0, 240) : 'unknown_error';
    let attempted = 0;
    for (const row of pending) {
      if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
        break;
      }
      try {
        await recordAttempt(row.id, { lastError: msg });
      } catch {
        // The delivery already failed; a failed attempt record does not change that.
      }
      attempted += 1;
    }
    return { attempted, delivered: 0, failed: attempted };
  }

  const queuesBySubject = new Map<string, ReadProxyRevocationRow[]>();
  for (const row of pending) {
    const queue = queuesBySubject.get(row.user_id);
    if (queue) {
      queue.push(row);
    } else {
      queuesBySubject.set(row.user_id, [row]);
    }
  }
  const queues = [...queuesBySubject.values()];

  let attempted = 0;
  let failed = 0;
  const deliveredIds: string[] = [];

  let nextQueue = 0;
  async function runSubjectQueue(): Promise<void> {
    while (nextQueue < queues.length) {
      const queue = queues[nextQueue];
      nextQueue += 1;
      if (!queue) {
        return;
      }
      for (const row of queue) {
        if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
          return;
        }
        let bearer = stsToken;
        if (Date.now() - stsTokenMintedAt >= STS_BATCH_REFRESH_MS) {
          try {
            refreshingToken ??= mintInternalReadProxyRevokeStsToken(
              options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}
            ).finally(() => {
              refreshingToken = null;
            });
            stsToken = await refreshingToken;
            stsTokenMintedAt = Date.now();
            bearer = stsToken;
          } catch (refreshError) {
            if (refreshError instanceof InternalReadProxyDeadlineExceededError) {
              return;
            }
            // Fall through with existing bearer or let the delivery record the failure cleanly.
          }
        }
        const rowPayload = {
          id: row.id,
          user_id: row.user_id,
          target_generation: row.target_generation,
          reason: row.reason,
        };
        let attempt = await attemptRevocation(rowPayload, {
          stsToken: bearer,
          ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
        });
        if (
          attempt.outcome === 'failed' &&
          attempt.lastError === 'identity_rejected' &&
          (options.deadlineMs === undefined || Date.now() < options.deadlineMs)
        ) {
          try {
            refreshingToken ??= mintInternalReadProxyRevokeStsToken(
              options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}
            ).finally(() => {
              refreshingToken = null;
            });
            stsToken = await refreshingToken;
            stsTokenMintedAt = Date.now();
            attempt = await attemptRevocation(rowPayload, {
              stsToken,
              ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
            });
          } catch (retryError) {
            if (retryError instanceof InternalReadProxyDeadlineExceededError) {
              return;
            }
          }
        }
        if (attempt.outcome === 'deadline_exceeded') {
          // Leave the interrupted row (and its queue) pending for the next tick.
          return;
        }
        attempted += 1;
        if (attempt.outcome === 'delivered') {
          deliveredIds.push(row.id);
        } else {
          failed += 1;
          try {
            await recordAttempt(row.id, { lastError: attempt.lastError });
          } catch {
            // The delivery already failed; a failed attempt record does not change that.
          }
        }
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(DRAIN_CONCURRENCY, queues.length) }, () => runSubjectQueue())
  );

  let delivered = 0;
  if (deliveredIds.length > 0) {
    try {
      await recordDeliveredBatch(deliveredIds);
      delivered = deliveredIds.length;
    } catch {
      // The proxy confirmed these rows but the DB did not persist delivery;
      // count them failed so the caller retries instead of believing them delivered.
      failed += deliveredIds.length;
    }
  }
  return { attempted, delivered, failed };
}
