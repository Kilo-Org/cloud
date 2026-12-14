import 'server-only';
import { randomUUID } from 'node:crypto';
import { and, eq, exists, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import {
  kilocode_users,
  user_deletion_requests,
  uts_account_import_drain_state as drainState,
  uts_account_import_outbox as outbox,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { goneOrDeletingBlockedReasonSql } from '@kilocode/db/user-soft-delete';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  ACTIVE_DELETION_REQUEST_STATUSES,
  DELETION_REQUEST_HOLD_MS,
} from '@kilocode/web-shared/lib/user/account-status';
import type { AccountImportAnswer } from '@kilocode/uts-contracts';
import {
  isUtsAccountImportScrubEnabled,
  webAccountCopyEnabled,
  type UtsImportScope,
} from './account-import-config';
import { keyUtsImportSubjects, type UtsImportSubject } from './account-import-key';
import { webCopySubject } from './account-import-marker';
import type { SourceRefusal } from './account-snapshot';
import { webAuthorityEnabled } from './web-authority-events';

/**
 * Whether non-retired user authority effects outside membership are pending for `subject`: the
 * outbox half of the pending-effects predicate. Keep each read in its original snapshot with its
 * original parameters; this names only the identical SQL fragment.
 */
export function pendingWebAuthorityOutboxEffectsSql(subject: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${uts_web_authority_outbox}
    WHERE ${uts_web_authority_outbox.stream} = 'user'
      AND ${uts_web_authority_outbox.subject} = ${subject}
      AND ${uts_web_authority_outbox.kind} <> 'membership'
      AND ${uts_web_authority_outbox.dead_reason} IS NULL
  )`;
}

/**
 * Whether any authority effect is pending for `subject`: a prepared intent, or a non-retired
 * non-membership outbox row. The sign-in resolve/settle reads compose this same fragment.
 */
export function hasPendingWebAuthorityEffectsSql(subject: SQL): SQL {
  return sql`(EXISTS (
      SELECT 1 FROM ${uts_web_authority_intents}
      WHERE ${uts_web_authority_intents.subject} = ${subject}
    ) OR ${pendingWebAuthorityOutboxEffectsSql(subject)})`;
}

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

/**
 * Completes the pending, unclaimed, exact-version import row an immediate delivery already
 * satisfied, so the cron drain never has to claim and rebuild it. Only runs when monotonic web
 * authority versioning is enabled (so every mirror mutation advances `source_version` via
 * `markUtsAccountCopy`), and atomically verifies both the outbox row and live authority version
 * with zero pending authority intents/outbox so a racing account change can never be erased.
 * The caller swallows errors; the cron retry path stays the backstop.
 */
export async function acknowledgeImmediateUtsAccountImport(
  userId: string,
  sourceVersion: number
): Promise<boolean> {
  if (!webAuthorityEnabled()) return false;
  const [row] = await db
    .update(outbox)
    .set({
      status: 'completed',
      available_at: clock,
      claim_id: null,
      signaled_during_claim: false,
      last_outcome: 'imported',
    })
    .where(
      and(
        eq(outbox.user_id, userId),
        eq(outbox.status, 'pending'),
        isNull(outbox.claim_id),
        eq(outbox.source_version, sourceVersion),
        sql`EXISTS (
          SELECT 1 FROM ${uts_web_authority_versions}
          WHERE ${uts_web_authority_versions.stream} = 'user'
            AND ${uts_web_authority_versions.subject} = ${userId}
            AND ${uts_web_authority_versions.source_version} = ${sourceVersion}
            AND NOT ${uts_web_authority_versions.deleted}
            AND NOT ${uts_web_authority_versions.mailbox_unconfirmed}
        )`,
        sql`NOT EXISTS (
          SELECT 1 FROM ${uts_web_authority_intents}
          WHERE ${uts_web_authority_intents.subject} = ${userId}
        )`,
        sql`NOT ${pendingWebAuthorityOutboxEffectsSql(sql`${userId}`)}`
      )
    )
    .returning({ status: outbox.status });
  return row !== undefined;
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
  const leaseId = randomUUID();
  const rows = await db
    .insert(drainState)
    .values({
      singleton: true,
      lease_id: leaseId,
      lease_expires_at: sql`${clock} + ${LEASE_WINDOW}`,
    })
    .onConflictDoUpdate({
      target: drainState.singleton,
      set: {
        lease_id: leaseId,
        lease_expires_at: sql`${clock} + ${LEASE_WINDOW}`,
      },
      setWhere: sql`${drainState.lease_expires_at} <= ${clock} AND ${drainState.next_dispatch_at} <= ${clock}`,
    })
    .returning({ leaseId: drainState.lease_id });
  return rows.length === 1 ? leaseId : null;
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
              // An account with a live deletion request or pending deletion hold cannot import
              // cleanly through the backfill outbox (deletion completion reaches UTS via the
              // authority outbox instead); skip claiming it so the cron does not burn retries.
              sql`NOT EXISTS (
                  SELECT 1 FROM ${user_deletion_requests}
                  WHERE ${user_deletion_requests.user_id} = ${outbox.user_id}
                    AND ${inArray(user_deletion_requests.status, ACTIVE_DELETION_REQUEST_STATUSES)}
                ) AND NOT EXISTS (
                  SELECT 1 FROM ${kilocode_users}
                  WHERE ${kilocode_users.id} = ${outbox.user_id}
                    AND ${kilocode_users.account_deletion_requested_at} IS NOT NULL
                    AND ${kilocode_users.account_deletion_requested_at} > ${clock} - (${DELETION_REQUEST_HOLD_MS} * interval '1 millisecond')
                )`,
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

async function runSettleUtsImportUpdate(
  executor: Pick<typeof db, 'update'>,
  claim: UtsImportClaim,
  settlement: UtsImportSettlement
): Promise<UtsImportStatus | null> {
  const claimFence = and(
    eq(outbox.subject_key, claim.subjectKey),
    eq(outbox.claim_id, claim.claimId),
    eq(outbox.attempts, claim.attempts)
  );
  const newer = sql`${outbox.source_version} IS DISTINCT FROM ${claim.sourceVersion}`;
  const readmit =
    settlement.status === 'refused' ? sql`${newer} OR ${outbox.signaled_during_claim}` : newer;
  const [settled] = await executor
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
    .returning({ status: outbox.status });
  return settled?.status ?? null;
}

export async function settleUtsImport(
  leaseId: string,
  claim: UtsImportClaim,
  settlement: UtsImportSettlement,
  cooldownMs: number
): Promise<UtsImportStatus | null> {
  // When no per-row cooldown write is needed, the single fenced UPDATE is already atomic;
  // skipping `BEGIN`/`COMMIT` removes 2 DB round-trips per row.
  if (cooldownMs <= 0) {
    return runSettleUtsImportUpdate(db, claim, settlement);
  }
  return db.transaction(async tx => {
    // A receiver cooldown belongs to the current lease, even if deletion cleared the row claim.
    // The wave records its longest pause before any row settles; this fallback is best effort, so a
    // lease this tick no longer owns never strands a valid claim. The claim fence decides.
    await tx
      .update(drainState)
      .set({
        next_dispatch_at: sql`GREATEST(${drainState.next_dispatch_at}, ${afterMs(cooldownMs)})`,
      })
      .where(leaseFence(leaseId));
    return runSettleUtsImportUpdate(tx, claim, settlement);
  });
}

/**
 * Settles an entire wave of cooldown-free rows in one bulk `UPDATE ... FROM jsonb_to_recordset`
 * statement (collapses up to 64 transactions / 192 statements into 1 DB round-trip while keeping
 * every row's `(subject_key, claim_id, attempts)` fence and readmit semantics identical).
 */
export async function settleUtsImportBatch(
  entries: readonly { claim: UtsImportClaim; settlement: UtsImportSettlement }[]
): Promise<Map<string, UtsImportStatus>> {
  const result = new Map<string, UtsImportStatus>();
  if (entries.length === 0) return result;
  const payload = JSON.stringify(
    entries.map(({ claim, settlement }) => ({
      subject_key: claim.subjectKey,
      claim_id: claim.claimId,
      attempts: claim.attempts,
      source_version: claim.sourceVersion,
      status: settlement.status,
      reason: settlement.reason,
      retry_ms: settlement.status === 'pending' ? settlement.retryMs : null,
      version:
        settlement.status === 'completed' && settlement.version !== undefined
          ? settlement.version
          : null,
    }))
  );
  const { rows } = await db.execute<{ subject_key: string; status: UtsImportStatus }>(sql`
    UPDATE ${outbox} AS o
    SET
      status = CASE
        WHEN (o.source_version IS DISTINCT FROM v.source_version)
          OR (v.status = 'refused' AND o.signaled_during_claim)
        THEN 'pending'
        ELSE v.status
      END,
      user_id = CASE
        WHEN v.status = 'deleted'
          AND NOT (o.source_version IS DISTINCT FROM v.source_version)
        THEN NULL
        ELSE o.user_id
      END,
      available_at = CASE
        WHEN v.status = 'pending'
          AND NOT (o.source_version IS DISTINCT FROM v.source_version)
        THEN ${clock} + (v.retry_ms * interval '1 millisecond')
        ELSE ${clock}
      END,
      claim_id = NULL,
      signaled_during_claim = false,
      attempts = CASE
        WHEN (o.source_version IS DISTINCT FROM v.source_version)
          OR (v.status = 'refused' AND o.signaled_during_claim)
        THEN 0
        ELSE o.attempts
      END,
      source_version = CASE
        WHEN v.status = 'completed'
          AND v.version IS NOT NULL
          AND NOT (o.source_version IS DISTINCT FROM v.source_version)
        THEN v.version
        ELSE o.source_version
      END,
      enqueued_at = CASE
        WHEN (o.source_version IS DISTINCT FROM v.source_version)
          OR (v.status = 'refused' AND o.signaled_during_claim)
        THEN ${clock}
        ELSE o.enqueued_at
      END,
      last_outcome = CASE
        WHEN NOT (o.source_version IS DISTINCT FROM v.source_version)
        THEN v.reason
        ELSE NULL
      END
    FROM jsonb_to_recordset(${payload}::jsonb) AS v(
      subject_key text,
      claim_id uuid,
      attempts integer,
      source_version bigint,
      status text,
      reason text,
      retry_ms integer,
      version bigint
    )
    WHERE o.subject_key = v.subject_key
      AND o.claim_id = v.claim_id
      AND o.attempts = v.attempts
    RETURNING o.subject_key, o.status
  `);
  for (const row of rows) result.set(row.subject_key, row.status);
  return result;
}
