import 'server-only';
import { randomUUID } from 'node:crypto';
import { and, eq, exists, isNotNull, sql } from 'drizzle-orm';
import {
  uts_account_import_drain_state as drainState,
  uts_account_import_outbox as outbox,
} from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { AccountImportAnswer } from '@kilocode/uts-contracts';
import type { UtsImportScope } from './account-import-config';
import type { SourceRefusal } from './account-import-source';

const pending = sql`${outbox.status} = 'pending'`;
const refused = sql`${outbox.status} = 'refused'`;
const clock = sql`clock_timestamp()`;
const leaseWindow = sql`interval '75 seconds'`;
export const UTS_IMPORT_SPACING_MS = 100;

const reopen = { status: 'pending', enqueued_at: clock, available_at: clock, attempts: 0 } as const;

/** An authenticated source signal. It never replaces or invalidates an active claim. */
export async function enqueueUtsAccountImport(userId: string): Promise<void> {
  await db
    .insert(outbox)
    .values({ user_id: userId })
    .onConflictDoUpdate({
      target: outbox.user_id,
      setWhere: sql`${refused} OR (${pending} AND ${outbox.claim_id} IS NOT NULL)`,
      set: {
        status: 'pending',
        signaled_during_claim: isNotNull(outbox.claim_id),
        available_at: sql`CASE WHEN ${refused} THEN ${clock} ELSE ${outbox.available_at} END`,
        enqueued_at: sql`CASE WHEN ${refused} THEN ${clock} ELSE ${outbox.enqueued_at} END`,
        attempts: sql`CASE WHEN ${refused} THEN 0 ELSE ${outbox.attempts} END`,
      },
    });
}

export async function admitUtsImportPage(
  tx: DrizzleTransaction,
  userIds: readonly string[]
): Promise<number> {
  if (userIds.length === 0) return 0;
  const { rowCount } = await tx
    .insert(outbox)
    .values(userIds.map(user_id => ({ user_id })))
    .onConflictDoUpdate({ target: outbox.user_id, setWhere: refused, set: reopen });
  return rowCount ?? 0;
}

function scopeFilter(scope: UtsImportScope) {
  return scope.mode === 'canary' ? eq(outbox.user_id, scope.userId) : undefined;
}

export async function oldestUtsImportSeconds(scope: UtsImportScope): Promise<number> {
  const [row] = await db
    .select({
      seconds: sql<number>`GREATEST(0, EXTRACT(epoch FROM (${clock} - ${outbox.enqueued_at})))::float8`,
    })
    .from(outbox)
    .where(and(pending, scopeFilter(scope)))
    .orderBy(outbox.enqueued_at)
    .limit(1);
  return row?.seconds ?? 0;
}

function leaseFence(leaseId: string) {
  return and(eq(drainState.lease_id, leaseId), sql`${drainState.lease_expires_at} > ${clock}`);
}

export async function acquireUtsImportDrain(): Promise<string | null> {
  await db.insert(drainState).values({ singleton: true }).onConflictDoNothing();
  const leaseId = randomUUID();
  const { rowCount } = await db
    .update(drainState)
    .set({ lease_id: leaseId, lease_expires_at: sql`${clock} + ${leaseWindow}` })
    .where(
      sql`${drainState.lease_expires_at} <= ${clock} AND ${drainState.next_dispatch_at} <= ${clock}`
    );
  return rowCount === 1 ? leaseId : null;
}

export async function releaseUtsImportDrain(leaseId: string): Promise<void> {
  await db
    .update(drainState)
    .set({
      lease_id: null,
      lease_expires_at: clock,
      next_dispatch_at: sql`GREATEST(${drainState.next_dispatch_at}, ${afterMs(UTS_IMPORT_SPACING_MS)})`,
    })
    .where(eq(drainState.lease_id, leaseId));
}

type Claim = { userId: string; claimId: string; attempts: number };

export async function claimUtsImport(
  leaseId: string,
  scope: UtsImportScope
): Promise<Claim | null> {
  const claimId = randomUUID();
  const [row] = await db
    .update(outbox)
    .set({
      claim_id: claimId,
      available_at: sql`${clock} + ${leaseWindow}`,
      attempts: sql`${outbox.attempts} + 1`,
      signaled_during_claim: false,
    })
    .where(
      eq(
        outbox.user_id,
        db
          .select({ userId: outbox.user_id })
          .from(outbox)
          .where(
            and(
              pending,
              scopeFilter(scope),
              sql`${outbox.available_at} <= ${clock}`,
              exists(
                db
                  .select({ singleton: drainState.singleton })
                  .from(drainState)
                  .where(and(leaseFence(leaseId), sql`${drainState.next_dispatch_at} <= ${clock}`))
              )
            )
          )
          .orderBy(outbox.available_at, outbox.user_id)
          .limit(1)
          .for('update', { skipLocked: true })
      )
    )
    .returning({ userId: outbox.user_id, attempts: outbox.attempts });
  return row ? { ...row, claimId } : null;
}

type Status = typeof outbox.$inferSelect.status;
type RemoteRefusal = Extract<AccountImportAnswer, { outcome: 'refused' }>['error'];
export type UtsImportConflict = Exclude<RemoteRefusal, 'stale' | 'deleted'>;
export type UtsImportSettlement =
  | { status: 'completed'; reason: 'imported' | 'already_imported' }
  | { status: 'deleted'; reason: 'deleted' | 'account_missing' | 'account_deleting' }
  | { status: 'conflict'; reason: UtsImportConflict }
  | { status: 'refused'; reason: SourceRefusal }
  | {
      status: 'pending';
      reason:
        | 'stale'
        | 'sso_connection_unknown'
        | 'sso_policy_misconfigured'
        | 'work_budget'
        | 'throttled'
        | 'unexpected_reply'
        | 'sender_unavailable';
      retryMs: number;
    };

function afterMs(ms: number) {
  return sql`${clock} + (${ms} * interval '1 millisecond')`;
}

export async function settleUtsImport(
  leaseId: string,
  claim: Claim,
  settlement: UtsImportSettlement,
  cooldownMs: number
): Promise<Status | null> {
  return db.transaction(async tx => {
    const claimFence = and(
      eq(outbox.user_id, claim.userId),
      eq(outbox.claim_id, claim.claimId),
      eq(outbox.attempts, claim.attempts)
    );
    const { rowCount } = await tx
      .update(drainState)
      .set({
        next_dispatch_at: afterMs(cooldownMs),
      })
      .where(
        and(
          leaseFence(leaseId),
          exists(tx.select({ id: outbox.user_id }).from(outbox).where(claimFence))
        )
      );
    if (rowCount !== 1) return null;

    const readmit = settlement.status === 'refused' ? outbox.signaled_during_claim : sql`false`;
    const [settled] = await tx
      .update(outbox)
      .set({
        status: sql`CASE WHEN ${readmit} THEN 'pending' ELSE ${settlement.status} END`,
        available_at: settlement.status === 'pending' ? afterMs(settlement.retryMs) : clock,
        claim_id: null,
        signaled_during_claim: false,
        attempts: sql`CASE WHEN ${readmit} THEN 0 ELSE ${outbox.attempts} END`,
        enqueued_at: sql`CASE WHEN ${readmit} THEN ${clock} ELSE ${outbox.enqueued_at} END`,
        last_outcome: settlement.reason,
      })
      .where(claimFence)
      .returning({ status: outbox.status });
    return settled?.status ?? null;
  });
}
