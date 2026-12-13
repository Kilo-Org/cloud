import 'server-only';
import type { InternalReadProxyRevokeSubjectRequest } from '@kilocode/sts-contracts';
import { internal_read_proxy_revocations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, asc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { InternalReadProxyDeadlineExceededError, revokeInternalReadProxySubject } from './client';

export type ReadProxyRevocationReason = InternalReadProxyRevokeSubjectRequest['reason'];

/**
 * Distinct subject queues a drain runs concurrently; each subject's rows coalesce into one
 * delivery.
 */
export const DRAIN_CONCURRENCY = 8;

/** Attempt threshold above which pending rows are reported in the `stalled` observability metric. */
export const STALLED_REVOCATION_ATTEMPTS = 50;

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

/** Persists one delivery-attempt failure for a batch of rows sharing an error, in one UPDATE. */
async function recordFailedBatch(ids: readonly string[], lastError: string): Promise<void> {
  await db
    .update(internal_read_proxy_revocations)
    .set({
      attempt_count: sql`${internal_read_proxy_revocations.attempt_count} + 1`,
      last_error: lastError,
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
  options: { deadlineMs?: number }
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
      options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}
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
  options: { deadlineMs?: number } = {}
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
 * Rows are grouped by subject so rows for one subject coalesce into one delivery while
 * distinct subjects deliver concurrently (up to `DRAIN_CONCURRENCY` queues) through
 * the shared STS service-token client (which handles caching, mint coalescing,
 * renewal, and denial invalidation). Rows the proxy confirms are persisted with a
 * single batched `delivered_at` UPDATE; if that UPDATE fails those rows count as
 * `'failed'`, matching the single-row contract. Failed rows are likewise persisted
 * with one batched UPDATE per distinct error. Ordering by `attempt_count ASC, created_at ASC`
 * prevents failing rows from starving newer revocations without ever abandoning rows after
 * a sustained outage; rows at or past `STALLED_REVOCATION_ATTEMPTS` are reported in `stalled`.
 */
export type DrainReadProxyRevocationsSummary = {
  attempted: number;
  delivered: number;
  failed: number;
  stalled: number;
  selectMs: number;
  deliverMs: number;
  totalMs: number;
};

export async function drainPendingReadProxyRevocations(
  limit = 20,
  options: { deadlineMs?: number } = {}
): Promise<DrainReadProxyRevocationsSummary> {
  const totalStartedAt = Date.now();
  const selectStartedAt = Date.now();
  const pending = await db
    .select()
    .from(internal_read_proxy_revocations)
    .where(isNull(internal_read_proxy_revocations.delivered_at))
    .orderBy(
      asc(internal_read_proxy_revocations.attempt_count),
      asc(internal_read_proxy_revocations.created_at)
    )
    .limit(limit);
  const selectMs = Date.now() - selectStartedAt;
  // Stalled-row observability: when the bounded SELECT returned fewer than `limit` rows,
  // `pending` already holds every undelivered row, so count stalled rows in memory with no
  // second query. Only a full batch (`pending.length === limit`) cannot prove the total, so
  // only then run the fail-soft `COUNT(*)` beside delivery, awaited after delivery, and
  // never let telemetry failure or latency gate revocation dispatch.
  const stalledPromise: Promise<number | null> | null =
    pending.length === limit
      ? db
          .select({ value: sql<number>`count(*)` })
          .from(internal_read_proxy_revocations)
          .where(
            and(
              isNull(internal_read_proxy_revocations.delivered_at),
              gte(internal_read_proxy_revocations.attempt_count, STALLED_REVOCATION_ATTEMPTS)
            )
          )
          .then(
            rows => Number(rows[0]?.value ?? 0),
            () => null
          )
      : null;
  const stalledFromPending = pending.filter(
    row => row.attempt_count >= STALLED_REVOCATION_ATTEMPTS
  ).length;
  if (pending.length === 0) {
    const stalled = stalledPromise === null ? stalledFromPending : ((await stalledPromise) ?? 0);
    if (stalled > 0) {
      console.warn(
        JSON.stringify({ event: 'internal_read_proxy.revocation_drain_stalled', stalled })
      );
    }
    return {
      attempted: 0,
      delivered: 0,
      failed: 0,
      stalled,
      selectMs,
      deliverMs: 0,
      totalMs: Date.now() - totalStartedAt,
    };
  }

  const deliverStartedAt = Date.now();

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
  const failedRows: Array<{ id: string; lastError: string }> = [];

  let nextQueue = 0;
  async function runSubjectQueue(): Promise<void> {
    while (nextQueue < queues.length) {
      const queue = queues[nextQueue];
      nextQueue += 1;
      if (!queue) {
        return;
      }
      // Coalesce the subject's whole queue into one delivery: the ledger floors a subject
      // at `Math.max(existingFloor, maxGeneration + 1)`, so delivering the row with the
      // highest `target_generation` (ties: the latest row wins) subsumes every lower row.
      // `target_generation` is NOT NULL (no revoke-all sentinel), so the maximum always
      // dominates. Row-level accounting is preserved: every covered row counts attempted,
      // and on success all covered rows join the one batched delivered UPDATE; on failure
      // every covered row joins the batched failed UPDATE, staying pending for a retry.
      if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
        return;
      }
      let representative = queue[0];
      for (const row of queue) {
        if (
          representative === undefined ||
          row.target_generation >= representative.target_generation
        ) {
          representative = row;
        }
      }
      if (representative === undefined) {
        return;
      }
      const attempt = await attemptRevocation(
        {
          id: representative.id,
          user_id: representative.user_id,
          target_generation: representative.target_generation,
          reason: representative.reason,
        },
        options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}
      );
      if (attempt.outcome === 'deadline_exceeded') {
        // Leave the interrupted queue pending for the next tick.
        return;
      }
      attempted += queue.length;
      if (attempt.outcome === 'delivered') {
        for (const row of queue) {
          deliveredIds.push(row.id);
        }
      } else {
        failed += queue.length;
        for (const row of queue) {
          failedRows.push({ id: row.id, lastError: attempt.lastError });
        }
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(DRAIN_CONCURRENCY, queues.length) }, () => runSubjectQueue())
  );

  // Persist every terminal outcome concurrently: the delivered batch and each distinct-error
  // failed batch start together and settle via `allSettled`, so one batch's latency or
  // failure never delays the others. Accounting stays exact: a rejected delivered-batch
  // write counts those rows failed (the proxy confirmed them but the DB did not persist
  // delivery, so the caller retries), while failed-batch errors stay fail-soft because
  // those rows already count failed.
  let delivered = 0;
  const persistenceWrites: Array<Promise<unknown>> = [];
  if (deliveredIds.length > 0) {
    persistenceWrites.push(
      recordDeliveredBatch(deliveredIds).then(
        () => {
          delivered = deliveredIds.length;
        },
        () => {
          failed += deliveredIds.length;
        }
      )
    );
  }
  if (failedRows.length > 0) {
    const failedIdsByError = new Map<string, string[]>();
    for (const failedRow of failedRows) {
      const ids = failedIdsByError.get(failedRow.lastError);
      if (ids) {
        ids.push(failedRow.id);
      } else {
        failedIdsByError.set(failedRow.lastError, [failedRow.id]);
      }
    }
    for (const [lastError, ids] of failedIdsByError) {
      persistenceWrites.push(recordFailedBatch(ids, lastError).catch(() => undefined));
    }
  }
  await Promise.allSettled(persistenceWrites);
  const deliverMs = Date.now() - deliverStartedAt;
  const stalled = stalledPromise === null ? stalledFromPending : ((await stalledPromise) ?? 0);
  if (stalled > 0) {
    console.warn(
      JSON.stringify({ event: 'internal_read_proxy.revocation_drain_stalled', stalled })
    );
  }
  return {
    attempted,
    delivered,
    failed,
    stalled,
    selectMs,
    deliverMs,
    totalMs: Date.now() - totalStartedAt,
  };
}
