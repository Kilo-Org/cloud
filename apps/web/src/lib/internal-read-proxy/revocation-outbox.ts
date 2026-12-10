import 'server-only';
import { internal_read_proxy_revocations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { asc, eq, isNull, sql } from 'drizzle-orm';
import { revokeInternalReadProxySubject } from './client';

type RevocationReason =
  | 'admin_demoted'
  | 'permission_revoked'
  | 'account_blocked'
  | 'account_deleted';

function toRevocationReason(raw: string): RevocationReason {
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
 * Each demotion / permission-revocation / block writes a row in the same DB transaction as the
 * `internal_read_proxy_generation` bump. Even if the worker call fails transiently, live reverse
 * eligibility checks already block stale-generation tokens on the very next query, and this
 * drainer pushes the revocation floor into `TokenLedgerDO` so revoked rows are marked promptly.
 */
export async function drainPendingReadProxyRevocations(limit = 20): Promise<{
  attempted: number;
  delivered: number;
  failed: number;
}> {
  const pending = await db
    .select()
    .from(internal_read_proxy_revocations)
    .where(isNull(internal_read_proxy_revocations.delivered_at))
    .orderBy(asc(internal_read_proxy_revocations.created_at))
    .limit(limit);

  let delivered = 0;
  let failed = 0;
  for (const row of pending) {
    try {
      const result = await revokeInternalReadProxySubject({
        operationId: row.id,
        subject: row.user_id,
        minGeneration: row.target_generation,
        reason: toRevocationReason(row.reason),
      });
      if (result.status === 'revoked') {
        await db
          .update(internal_read_proxy_revocations)
          .set({
            delivered_at: new Date().toISOString(),
            attempt_count: sql`${internal_read_proxy_revocations.attempt_count} + 1`,
            last_error: null,
          })
          .where(eq(internal_read_proxy_revocations.id, row.id));
        delivered += 1;
      } else {
        await db
          .update(internal_read_proxy_revocations)
          .set({
            attempt_count: sql`${internal_read_proxy_revocations.attempt_count} + 1`,
            last_error: result.status,
          })
          .where(eq(internal_read_proxy_revocations.id, row.id));
        failed += 1;
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message.slice(0, 240) : 'unknown_error';
      await db
        .update(internal_read_proxy_revocations)
        .set({
          attempt_count: sql`${internal_read_proxy_revocations.attempt_count} + 1`,
          last_error: msg,
        })
        .where(eq(internal_read_proxy_revocations.id, row.id));
      failed += 1;
    }
  }
  return { attempted: pending.length, delivered, failed };
}
