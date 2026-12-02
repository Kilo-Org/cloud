import 'server-only';
import { randomUUID } from 'node:crypto';
import { and, eq, exists, inArray, isNotNull, isNull, not, notExists, sql } from 'drizzle-orm';
import {
  kilocode_users,
  uts_account_import_drain_state as drainState,
  uts_account_import_outbox as outbox,
  uts_web_authority_versions as versions,
} from '@kilocode/db/schema';
import { goneOrDeletingBlockedReasonSql } from '@kilocode/db/user-soft-delete';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { AccountImportAnswer } from '@kilocode/uts-contracts';
import { isUtsAccountImportScrubEnabled, type UtsImportScope } from './account-import-config';
import { keyUtsImportSubjects, type UtsImportSubject } from './account-import-key';
import type { DeferredUtsImportSource, SourceRefusal } from './account-import-source';
import { readLockedImportVersions, webAuthorityAdmissionEnabled } from './web-authority-admission';

const pending = sql`${outbox.status} = 'pending'`;
const refused = sql`${outbox.status} = 'refused'`;
const clock = sql`clock_timestamp()`;
const leaseWindow = sql`interval '75 seconds'`;
export const UTS_IMPORT_SPACING_MS = 100;

const signals = sql`${refused} OR (${pending} AND ${outbox.claim_id} IS NOT NULL)`;

// A dispatch reference lives only on the private outbox row; it is never an outcome label.
export const hasUtsBulkDispatch = sql`COALESCE(${outbox.last_outcome} LIKE 'dispatch:%', false)`;

export function encodeUtsBulkDispatch(ref: {
  epoch: string;
  sourceVersion: number;
  snapshotDigest: string | null;
}): string {
  return `dispatch:${ref.epoch}:${ref.sourceVersion}:${ref.snapshotDigest}`;
}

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
): Promise<number> {
  if (subjects.length === 0) return 0;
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
        sql`NOT COALESCE(${goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason)}, false)`,
        webAuthorityAdmissionEnabled()
          ? notExists(
              tx
                .select({ subject: versions.subject })
                .from(versions)
                .where(
                  and(
                    eq(versions.stream, 'user'),
                    eq(versions.subject, kilocode_users.id),
                    eq(versions.hold_required, true),
                    isNull(versions.enrolled_epoch)
                  )
                )
            )
          : undefined
      )
    )
    .orderBy(kilocode_users.id)
    .for('share');
  const allowed = new Set(live.map(row => row.id));
  const eligible = subjects.filter(subject => allowed.has(subject.user_id));
  if (eligible.length === 0) return 0;
  const rows = await tx
    .insert(outbox)
    .values(eligible)
    .onConflictDoUpdate({
      target: outbox.subject_key,
      setWhere: signals,
      set: {
        status: 'pending',
        signaled_during_claim: isNotNull(outbox.claim_id),
        available_at: sql`CASE WHEN ${refused} THEN ${clock} ELSE ${outbox.available_at} END`,
        enqueued_at: sql`CASE WHEN ${refused} THEN ${clock} ELSE ${outbox.enqueued_at} END`,
        attempts: sql`CASE WHEN ${refused} THEN 0 ELSE ${outbox.attempts} END`,
      },
    })
    .returning({ signaled: outbox.signaled_during_claim });
  return rows.reduce((queued, row) => queued + (row.signaled ? 0 : 1), 0);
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

type Claim = { subjectKey: string; userId: string; claimId: string; attempts: number };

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
        outbox.subject_key,
        db
          .select({ subjectKey: outbox.subject_key })
          .from(outbox)
          .where(
            and(
              pending,
              not(hasUtsBulkDispatch),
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
          .orderBy(outbox.available_at, outbox.subject_key)
          .limit(1)
          .for('update', { skipLocked: true })
      )
    )
    .returning({
      subjectKey: outbox.subject_key,
      userId: outbox.user_id,
      attempts: outbox.attempts,
    });
  if (!row) return null;
  if (row.userId === null) throw new Error('Pending UTS import is missing its source account');
  return { ...row, userId: row.userId, claimId };
}

type Status = typeof outbox.$inferSelect.status;
type RemoteRefusal = Extract<AccountImportAnswer, { outcome: 'refused' }>['error'];
export type UtsImportConflict =
  | Exclude<RemoteRefusal, 'stale' | 'deleted'>
  | 'needs_reconciliation';
export type UtsImportSettlement =
  | {
      status: 'completed';
      reason: 'imported' | 'already_imported' | 'authority_reconciliation_required';
      sourceVersion?: number;
    }
  | { status: 'deleted'; reason: 'deleted' | 'account_missing' | 'account_deleted' }
  | { status: 'conflict'; reason: UtsImportConflict }
  | { status: 'refused'; reason: SourceRefusal }
  | {
      status: 'pending';
      reason:
        | 'stale'
        | DeferredUtsImportSource
        | 'account_deletion_in_progress'
        | 'sso_connection_unknown'
        | 'item_unavailable'
        | 'sso_policy_misconfigured'
        | 'uts_registration_unavailable'
        | 'work_budget'
        | 'throttled'
        | 'unexpected_reply'
        | 'sender_unavailable';
      retryMs: number;
    };

export const importAuthorityGap = {
  status: 'completed',
  reason: 'authority_reconciliation_required',
} as const satisfies UtsImportSettlement;

function afterMs(ms: number) {
  return sql`${clock} + (${ms} * interval '1 millisecond')`;
}

export async function settleUtsImport(
  leaseId: string,
  claim: Claim,
  decision: UtsImportSettlement,
  cooldownMs: number
): Promise<Status | null> {
  return db.transaction(async tx => {
    const claimFence = and(
      eq(outbox.subject_key, claim.subjectKey),
      eq(outbox.claim_id, claim.claimId),
      eq(outbox.attempts, claim.attempts)
    );
    const { rowCount } = await tx
      .update(drainState)
      .set({
        next_dispatch_at: sql`GREATEST(${drainState.next_dispatch_at}, ${afterMs(cooldownMs)})`,
      })
      // A receiver pause belongs to the current lease, even if deletion cleared its row claim.
      .where(leaseFence(leaseId));
    if (rowCount !== 1) return null;
    let settlement = decision;
    if (decision.status === 'completed' && decision.sourceVersion !== undefined) {
      const versions = await readLockedImportVersions(tx, [claim.userId]);
      if ((versions.get(claim.userId) ?? 0) > decision.sourceVersion)
        settlement = importAuthorityGap;
    }

    const readmit = settlement.status === 'refused' ? outbox.signaled_during_claim : sql`false`;
    const [settled] = await tx
      .update(outbox)
      .set({
        status: sql`CASE WHEN ${readmit} THEN 'pending' ELSE ${settlement.status} END`,
        user_id: settlement.status === 'deleted' ? null : outbox.user_id,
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
