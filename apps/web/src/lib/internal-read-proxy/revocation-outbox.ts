import 'server-only';
import type { InternalReadProxyRevokeSubjectRequest } from '@kilocode/sts-contracts';
import { internal_read_proxy_revocations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, asc, eq, isNull, lt, sql } from 'drizzle-orm';
import { InternalReadProxyDeadlineExceededError, revokeInternalReadProxySubject } from './client';

const MAX_REVOCATION_ATTEMPTS = 50;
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
 * Best-effort outbox drainer for `internal_read_proxy_revocations`.
 * Each demotion / permission-revocation / block / deletion writes a row in the same DB transaction
 * as the `internal_read_proxy_generation` bump. Orders by `attempt_count ASC, created_at ASC` so
 * a failing row never starves newer revocations. Sends `maxGeneration = target_generation - 1`
 * so tokens issued at the new bumped generation remain valid.
 */
export async function drainPendingReadProxyRevocations(
  limit = 20,
  options: { deadlineMs?: number; targetOperationId?: string } = {}
): Promise<{
  attempted: number;
  delivered: number;
  failed: number;
  deliveredOperationIds: string[];
}> {
  const orderClauses = [
    ...(options.targetOperationId
      ? [
          sql`CASE WHEN ${internal_read_proxy_revocations.id} = ${options.targetOperationId} THEN 0 ELSE 1 END`,
        ]
      : []),
    asc(internal_read_proxy_revocations.attempt_count),
    asc(internal_read_proxy_revocations.created_at),
  ];
  const pending = await db
    .select()
    .from(internal_read_proxy_revocations)
    .where(
      and(
        isNull(internal_read_proxy_revocations.delivered_at),
        lt(internal_read_proxy_revocations.attempt_count, MAX_REVOCATION_ATTEMPTS)
      )
    )
    .orderBy(...orderClauses)
    .limit(limit);
  let attempted = 0;
  let delivered = 0;
  let failed = 0;
  const deliveredOperationIds: string[] = [];

  for (const row of pending) {
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
      break;
    }
    attempted += 1;
    try {
      const result = await revokeInternalReadProxySubject(
        {
          operationId: row.id,
          subject: row.user_id,
          maxGeneration: Math.max(0, row.target_generation - 1),
          reason: toRevocationReason(row.reason),
        },
        options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : undefined
      );
      if (result.status === 'revoked') {
        await db
          .update(internal_read_proxy_revocations)
          .set({
            delivered_at: new Date().toISOString(),
            attempt_count: sql`${internal_read_proxy_revocations.attempt_count} + 1`,
            last_error: null,
          })
          .where(
            and(
              eq(internal_read_proxy_revocations.id, row.id),
              isNull(internal_read_proxy_revocations.delivered_at)
            )
          )
          .catch(() => undefined);
        delivered += 1;
        deliveredOperationIds.push(row.id);
      } else {
        await db
          .update(internal_read_proxy_revocations)
          .set({
            attempt_count: sql`${internal_read_proxy_revocations.attempt_count} + 1`,
            last_error: result.status,
          })
          .where(
            and(
              eq(internal_read_proxy_revocations.id, row.id),
              isNull(internal_read_proxy_revocations.delivered_at)
            )
          )
          .catch(() => undefined);
        failed += 1;
      }
    } catch (error) {
      if (error instanceof InternalReadProxyDeadlineExceededError) {
        // Leave the interrupted row untouched/pending for the next cron tick.
        attempted -= 1;
        break;
      }
      const msg = error instanceof Error ? error.message.slice(0, 240) : 'unknown_error';
      await db
        .update(internal_read_proxy_revocations)
        .set({
          attempt_count: sql`${internal_read_proxy_revocations.attempt_count} + 1`,
          last_error: msg,
        })
        .where(
          and(
            eq(internal_read_proxy_revocations.id, row.id),
            isNull(internal_read_proxy_revocations.delivered_at)
          )
        )
        .catch(() => undefined);
      failed += 1;
    }
  }
  return { attempted, delivered, failed, deliveredOperationIds };
}
