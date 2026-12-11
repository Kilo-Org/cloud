import 'server-only';
import { randomUUID } from 'node:crypto';
import { and, eq, exists, inArray, isNotNull, sql } from 'drizzle-orm';
import {
  kilocode_users,
  uts_account_import_drain_state as drainState,
  uts_account_import_outbox as outbox,
  uts_web_authority_intents,
  uts_web_authority_outbox,
} from '@kilocode/db/schema';
import { goneOrDeletingBlockedReasonSql } from '@kilocode/db/user-soft-delete';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { AccountImportAnswer } from '@kilocode/uts-contracts';
import {
  isUtsAccountImportScrubEnabled,
  webAccountCopyEnabled,
  type UtsImportScope,
} from './account-import-config';
import { keyUtsImportSubjects, type UtsImportSubject } from './account-import-key';
import { webCopySubject } from './account-import-marker';
import type { SourceRefusal } from './account-import-source';
import { revokeInternalReadProxyForSubjects } from './web-authority-outbox';
const pending = sql`${outbox.status} = 'pending'`;
const refused = sql`${outbox.status} = 'refused'`;
const clock = sql`clock_timestamp()`;
/** The drain lease window. A tick renews it before dispatch and before a receiver pause. */
export const UTS_IMPORT_LEASE_MS = 75_000;
const LEASE_WINDOW = sql`(${UTS_IMPORT_LEASE_MS} * interval '1 millisecond')`;
/**
 * The claim window. It must outlast one tick's whole work budget, so another tick cannot claim a
 * row that a still-running tick holds.
 */
const CLAIM_WINDOW = sql`interval '300 seconds'`;
export const UTS_IMPORT_SPACING_MS = 100;

/** An authenticated source signal. It never replaces or invalidates an active claim. */
export async function enqueueUtsAccountImport(
  userId: string,
  tx?: DrizzleTransaction
): Promise<void> {
  if (!isUtsAccountImportScrubEnabled()) return;
  const subjects = await keyUtsImportSubjects([userId]);
  if (tx) await admitUtsImportPage(tx, subjects);
  else await db.transaction(connection => admitUtsImportPage(connection, subjects));
}

/** Isolate an absent import table without permitting erasure to skip an existing row. */
export async function scrubUtsAccountImport(tx: DrizzleTransaction, userId: string): Promise<void> {
  try {
    await tx.transaction(async cleanup => {
      const owner = eq(outbox.user_id, userId);
      const [row] = await cleanup.select({ key: outbox.subject_key }).from(outbox).where(owner);
      if (!row) return;
      await cleanup
        .update(outbox)
        .set({
          user_id: null,
          status: 'deleted',
          claim_id: null,
          signaled_during_claim: false,
          last_outcome: 'account_deleted',
        })
        .where(owner);
    });
  } catch (error) {
    const cause =
      typeof error === 'object' && error !== null && 'cause' in error ? error.cause : error;
    if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === '42P01') {
      const { rows } = await tx.execute<{ absent: boolean }>(sql`
        SELECT to_regclass('web_uts_import.uts_account_import_outbox') IS NULL AS absent
      `);
      if (rows[0]?.absent === true) return;
    }
    // Do not expose the driver query or its bound account ID.
    throw new Error('UTS account import cleanup failed');
  }
}

export async function admitUtsImportPage(
  tx: DrizzleTransaction,
  subjects: UtsImportSubject[]
): Promise<void> {
  if (subjects.length === 0) return;
  const copy = webAccountCopyEnabled();
  // Account deletion takes the user row first, then scrubs the outbox row. Recheck under the
  // corresponding share lock so a late scan or callback cannot restore an ID erased by deletion.
  const live = await tx
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(
      and(
        inArray(
          kilocode_users.id,
          subjects.map(subject => subject.user_id)
        ),
        copy ? webCopySubject(kilocode_users.id, kilocode_users.is_bot) : undefined,
        sql`NOT COALESCE(${goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason)}, false)`
      )
    )
    .orderBy(kilocode_users.id)
    .for('share');
  const allowed = new Set(live.map(row => row.id));
  const eligible = subjects.filter(subject => allowed.has(subject.user_id));
  if (eligible.length === 0) return;
  const reopen = copy
    ? sql`${refused} OR (${outbox.status} = 'completed' AND ${outbox.source_version} IS NULL)`
    : refused;
  await tx
    .insert(outbox)
    .values(eligible)
    .onConflictDoUpdate({
      target: outbox.subject_key,
      setWhere: sql`${reopen} OR (${pending} AND ${outbox.claim_id} IS NOT NULL)`,
      set: {
        status: 'pending',
        signaled_during_claim: isNotNull(outbox.claim_id),
        available_at: sql`CASE WHEN ${reopen} THEN ${clock} ELSE ${outbox.available_at} END`,
        enqueued_at: sql`CASE WHEN ${reopen} THEN ${clock} ELSE ${outbox.enqueued_at} END`,
        attempts: sql`CASE WHEN ${reopen} THEN 0 ELSE ${outbox.attempts} END`,
      },
    });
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
    .set({ lease_id: leaseId, lease_expires_at: sql`${clock} + ${LEASE_WINDOW}` })
    .where(
      sql`${drainState.lease_expires_at} <= ${clock} AND ${drainState.next_dispatch_at} <= ${clock}`
    );
  return rowCount === 1 ? leaseId : null;
}

/**
 * Extend this tick's lease by one window, fenced on the lease ID. A tick that a newer one replaced
 * stops instead of running beside it; a dead tick still frees the lease within one window. A
 * dispatch renewal also requires the shared receiver cooldown to be over, so a pause another tick
 * recorded after this wave claimed its rows stops the dispatch.
 */
export async function renewUtsImportDrain(
  leaseId: string,
  options: { honorCooldown?: boolean } = {}
): Promise<boolean> {
  const { rowCount } = await db
    .update(drainState)
    .set({ lease_expires_at: sql`${clock} + ${LEASE_WINDOW}` })
    .where(
      options.honorCooldown
        ? and(eq(drainState.lease_id, leaseId), sql`${drainState.next_dispatch_at} <= ${clock}`)
        : eq(drainState.lease_id, leaseId)
    );
  return rowCount === 1;
}

/**
 * Record the longest receiver pause of a dispatch wave before any row settles, so a row settlement
 * that fails cannot drop a `Retry-After` cooldown. A pause is a fact about the receiver, so the
 * shared value advances monotonically even when the observing tick lost its lease: the write never
 * touches the lease fields, and every claim gate reads `next_dispatch_at`.
 */
export async function pauseUtsImportDrain(cooldownMs: number): Promise<boolean> {
  if (cooldownMs <= 0) return true;
  const { rowCount } = await db
    .update(drainState)
    .set({
      next_dispatch_at: sql`GREATEST(${drainState.next_dispatch_at}, ${afterMs(cooldownMs)})`,
    })
    .where(eq(drainState.singleton, true));
  return rowCount === 1;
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

export type UtsImportClaim = {
  subjectKey: string;
  userId: string;
  claimId: string;
  attempts: number;
  sourceVersion: number | null;
};

/**
 * Claim up to `limit` due rows for one dispatch wave in a single statement.
 *
 * The `FOR UPDATE SKIP LOCKED` subquery picks and locks the rows, so a concurrent claimer takes
 * different rows instead of blocking. Every row shares this claim's ID; settlement still fences
 * each row on its own subject key, claim ID and attempt count.
 */
export async function claimUtsImportBatch(
  leaseId: string,
  scope: UtsImportScope,
  limit: number
): Promise<UtsImportClaim[]> {
  if (limit < 1) return [];
  const claimId = randomUUID();
  const rows = await db
    .update(outbox)
    .set({
      claim_id: claimId,
      available_at: sql`${clock} + ${CLAIM_WINDOW}`,
      attempts: sql`${outbox.attempts} + 1`,
      signaled_during_claim: false,
    })
    .where(
      inArray(
        outbox.subject_key,
        db
          .select({ subjectKey: outbox.subject_key })
          .from(outbox)
          .where(
            and(
              pending,
              scopeFilter(scope),
              sql`${outbox.available_at} <= ${clock}`,
              webAccountCopyEnabled()
                ? sql`NOT EXISTS (
                    SELECT 1 FROM ${uts_web_authority_outbox} effect
                    WHERE effect.stream = 'user' AND effect.subject = ${outbox.user_id}
                      AND effect.kind <> 'membership' AND effect.dead_reason IS NULL
                  ) AND NOT EXISTS (
                    SELECT 1 FROM ${uts_web_authority_intents} intent
                    WHERE intent.subject = ${outbox.user_id}
                  )`
                : undefined,
              exists(
                db
                  .select({ singleton: drainState.singleton })
                  .from(drainState)
                  .where(and(leaseFence(leaseId), sql`${drainState.next_dispatch_at} <= ${clock}`))
              )
            )
          )
          .orderBy(outbox.available_at, outbox.subject_key)
          .limit(limit)
          .for('update', { skipLocked: true })
      )
    )
    .returning({
      subjectKey: outbox.subject_key,
      userId: outbox.user_id,
      attempts: outbox.attempts,
      sourceVersion: outbox.source_version,
    });
  return rows.map(row => {
    if (row.userId === null) throw new Error('Pending UTS import is missing its source account');
    return { ...row, userId: row.userId, claimId };
  });
}

export type UtsImportStatus = typeof outbox.$inferSelect.status;
type RemoteRefusal = Extract<AccountImportAnswer, { outcome: 'refused' }>['error'];
export type UtsImportConflict = Exclude<RemoteRefusal, 'stale' | 'deleted'>;
export type UtsImportSettlement =
  | { status: 'completed'; reason: 'imported' | 'already_imported'; version?: number }
  | { status: 'deleted'; reason: 'deleted' | 'account_missing' | 'account_deleted' }
  | { status: 'conflict'; reason: UtsImportConflict }
  | { status: 'refused'; reason: SourceRefusal }
  | {
      status: 'pending';
      reason:
        | 'stale'
        | 'account_deletion_requested'
        | 'account_deletion_in_progress'
        | 'sso_connection_unknown'
        | 'sso_policy_misconfigured'
        | 'mailbox_proof_pending'
        | 'mailbox_proof_correction_pending'
        | 'authority_effect_pending'
        | 'uts_registration_unavailable'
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
  claim: UtsImportClaim,
  settlement: UtsImportSettlement,
  cooldownMs: number
): Promise<UtsImportStatus | null> {
  return db.transaction(async tx => {
    const claimFence = and(
      eq(outbox.subject_key, claim.subjectKey),
      eq(outbox.claim_id, claim.claimId),
      eq(outbox.attempts, claim.attempts)
    );
    // A receiver cooldown belongs to the current lease, even if deletion cleared the row claim.
    // The wave records its longest pause before any row settles; this fallback is best effort, so a
    // lease this tick no longer owns never strands a valid claim. The claim fence decides.
    if (cooldownMs > 0) {
      await tx
        .update(drainState)
        .set({
          next_dispatch_at: sql`GREATEST(${drainState.next_dispatch_at}, ${afterMs(cooldownMs)})`,
        })
        .where(leaseFence(leaseId));
    }

    const newer = sql`${outbox.source_version} IS DISTINCT FROM ${claim.sourceVersion}`;
    const readmit =
      settlement.status === 'refused' ? sql`${newer} OR ${outbox.signaled_during_claim}` : newer;
    const [settled] = await tx
      .update(outbox)
      .set({
        status: sql`CASE WHEN ${readmit} THEN 'pending' ELSE ${settlement.status} END`,
        user_id:
          settlement.status === 'deleted'
            ? sql`CASE WHEN ${readmit} THEN ${outbox.user_id} ELSE NULL END`
            : outbox.user_id,
        available_at:
          settlement.status === 'pending'
            ? sql`CASE WHEN ${readmit} THEN ${clock} ELSE ${afterMs(settlement.retryMs)} END`
            : clock,
        claim_id: null,
        signaled_during_claim: false,
        attempts: sql`CASE WHEN ${readmit} THEN 0 ELSE ${outbox.attempts} END`,
        source_version:
          settlement.status === 'completed' && settlement.version !== undefined
            ? sql`CASE WHEN ${newer} THEN ${outbox.source_version} ELSE ${settlement.version} END`
            : outbox.source_version,
        enqueued_at: sql`CASE WHEN ${readmit} THEN ${clock} ELSE ${outbox.enqueued_at} END`,
        last_outcome: sql`CASE WHEN NOT (${newer}) THEN ${settlement.reason}::text END`,
      })
      .where(claimFence)
      .returning({ status: outbox.status, userId: outbox.user_id });
    // Mirror imports can trigger UTS-side credential narrowing/recovery (including native identity
    // adoption) even without a new Web observation; advance durable read-proxy generation on completion.
    if (settled && settlement.status === 'completed' && settled.userId) {
      await revokeInternalReadProxyForSubjects(tx, [settled.userId], 'permission_revoked');
    }
    return settled?.status ?? null;
  });
}
