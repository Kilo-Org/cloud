import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import {
  security_findings,
  security_analysis_queue,
  security_analysis_owner_state,
} from '@kilocode/db/schema';
import { getSecuritySeverityRankSql } from '@kilocode/worker-utils/security-severity-sql';
import {
  getSecuritySeverityThresholdRank,
  LOWEST_SECURITY_SEVERITY_RANK,
} from '@kilocode/worker-utils/security-severity';

import { eq, and, sql, or, isNull, isNotNull } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import type { AutoAnalysisMinSeverity, SecurityReviewOwner } from '../core/types';
import {
  AUTO_ANALYSIS_MAX_ATTEMPTS,
  AUTO_ANALYSIS_OWNER_CAP,
  SECURITY_ANALYSIS_OWNER_CAP,
} from '../core/constants';
import type { Owner } from '@/lib/owner';
import { toOwner } from './owner';

export { AUTO_ANALYSIS_MAX_ATTEMPTS, AUTO_ANALYSIS_OWNER_CAP, SECURITY_ANALYSIS_OWNER_CAP };

/**
 * Clear analysis_status so a superseded finding no longer counts against
 * the owner's concurrency cap in countRunningAnalyses().
 */
export async function clearAnalysisStatus(findingId: string): Promise<void> {
  await db
    .update(security_findings)
    .set({
      analysis_status: null,
      updated_at: sql`now()`,
    })
    .where(eq(security_findings.id, findingId));
}

async function listActiveAnalysisFindingIds(owner: SecurityReviewOwner): Promise<string[]> {
  try {
    const ownerConverted = toOwner(owner);
    const conditions = [];

    conditions.push(ownerFindingsCondition(ownerConverted));

    conditions.push(
      or(
        eq(security_findings.analysis_status, 'pending'),
        eq(security_findings.analysis_status, 'running')
      )
    );

    const rows = await db
      .select({ id: security_findings.id })
      .from(security_findings)
      .where(and(...conditions));

    return rows.map(row => row.id);
  } catch (error) {
    captureException(error, {
      tags: { operation: 'countRunningAnalyses' },
      extra: { owner },
    });
    throw error;
  }
}

export async function countRunningAnalyses(owner: SecurityReviewOwner): Promise<number> {
  return (await listActiveAnalysisFindingIds(owner)).length;
}

export async function canStartAnalysis(
  owner: SecurityReviewOwner,
  maxConcurrent = SECURITY_ANALYSIS_OWNER_CAP
): Promise<{
  allowed: boolean;
  currentCount: number;
  limit: number;
  activeAnalysisFindingIds: string[];
}> {
  const activeAnalysisFindingIds = await listActiveAnalysisFindingIds(owner);
  const currentCount = activeAnalysisFindingIds.length;
  return {
    allowed: currentCount < maxConcurrent,
    currentCount,
    limit: maxConcurrent,
    activeAnalysisFindingIds,
  };
}

export type AnalysisStartReservation =
  | { reserved: true }
  | { reserved: false; reason: 'cap'; currentCount: number; limit: number }
  | { reserved: false; reason: 'in_progress' };

/**
 * Atomically reserves one of the owner's concurrent analysis slots for a new
 * start and takes the per-finding start lease in the same transaction.
 *
 * The per-owner `security_analysis_owner_state` row is locked `FOR UPDATE`,
 * which serializes admission against other manual starts and against
 * auto-analysis queue claims (which lock the same row). The inflight count
 * inside that lock is the admission decision; the per-finding conditional
 * update (`tryAcquireAnalysisStartLease` predicate) then flips the finding to
 * `pending`, which is the reservation state every cap reader already counts.
 *
 * A restart reuses the finding's own slot, so `tryReserveAnalysisRestartSlot`
 * only validates the cap under the same lock and writes no state.
 */
export async function tryReserveAnalysisStartSlot(
  owner: SecurityReviewOwner,
  findingId: string,
  maxConcurrent = SECURITY_ANALYSIS_OWNER_CAP
): Promise<AnalysisStartReservation> {
  const ownerConverted = toOwner(owner);
  const orgId = ownerConverted.type === 'org' ? ownerConverted.id : null;
  const userId = ownerConverted.type === 'user' ? ownerConverted.id : null;

  return db.transaction(async tx => {
    await tx
      .insert(security_analysis_owner_state)
      .values({
        owned_by_organization_id: orgId,
        owned_by_user_id: userId,
      })
      .onConflictDoNothing();

    const [stateRow] = await tx
      .select({ id: security_analysis_owner_state.id })
      .from(security_analysis_owner_state)
      .where(ownerCondition(ownerConverted))
      .for('update')
      .limit(1);
    if (!stateRow) {
      // The upsert above created the row; a concurrent delete between insert
      // and select is the only way to get here. Retry once via a fresh
      // transaction by rejecting and letting the caller's ledger admit retry
      // semantics apply.
      throw new Error('security_analysis_owner_state row missing after upsert');
    }

    // The count runs inside the FOR UPDATE lock taken above; see
    // countInflightAnalysesUnderOwnerLock for what counts as inflight.
    const currentCount = await countInflightAnalysesUnderOwnerLock(tx, ownerConverted);
    if (currentCount >= maxConcurrent) {
      return { reserved: false, reason: 'cap', currentCount, limit: maxConcurrent } as const;
    }

    const acquired = await acquireAnalysisStartLease(tx, findingId);
    if (!acquired) {
      return { reserved: false, reason: 'in_progress' } as const;
    }
    return { reserved: true } as const;
  });
}

/**
 * Validates that a restart keeps the owner within the concurrent analysis
 * cap. A restart reuses the finding's own running slot, so the restarted
 * finding is excluded from the count and no state is written. The
 * `security_analysis_owner_state` row lock serializes this against new
 * starts (which reserve slots) and auto-analysis claims.
 */
export async function tryReserveAnalysisRestartSlot(
  owner: SecurityReviewOwner,
  findingId: string,
  maxConcurrent = SECURITY_ANALYSIS_OWNER_CAP
): Promise<AnalysisStartReservation> {
  const ownerConverted = toOwner(owner);

  return db.transaction(async tx => {
    await tx
      .insert(security_analysis_owner_state)
      .values({
        owned_by_organization_id: ownerConverted.type === 'org' ? ownerConverted.id : null,
        owned_by_user_id: ownerConverted.type === 'user' ? ownerConverted.id : null,
      })
      .onConflictDoNothing();

    const [stateRow] = await tx
      .select({ id: security_analysis_owner_state.id })
      .from(security_analysis_owner_state)
      .where(ownerCondition(ownerConverted))
      .for('update')
      .limit(1);
    if (!stateRow) {
      throw new Error('security_analysis_owner_state row missing after upsert');
    }

    // Inflight excludes the restarted finding: a restart reuses its own slot.
    const currentCount = await countInflightAnalysesUnderOwnerLock(tx, ownerConverted, findingId);
    if (currentCount >= maxConcurrent) {
      return { reserved: false, reason: 'cap', currentCount, limit: maxConcurrent } as const;
    }
    return { reserved: true } as const;
  });
}

/**
 * Clears a pending start reservation when the submission failed before the
 * Worker accepted the command. Guarded: only a `pending` status is cleared,
 * and only when no queue row owns the finding, so a Worker that did receive
 * the command keeps lifecycle control (mirrors `cleanupStaleAnalyses`).
 */
export async function releaseAnalysisStartReservation(findingId: string): Promise<void> {
  await db
    .update(security_findings)
    .set({ analysis_status: null, updated_at: sql`now()` })
    .where(
      and(
        eq(security_findings.id, findingId),
        eq(security_findings.analysis_status, 'pending'),
        sql`NOT EXISTS (
          SELECT 1
          FROM ${security_analysis_queue}
          WHERE ${security_analysis_queue.finding_id} = ${security_findings.id}
            AND ${security_analysis_queue.queue_status} IN ('pending', 'running')
        )`
      )
    );
}

function ownerCondition(owner: Owner) {
  return owner.type === 'org'
    ? eq(security_analysis_owner_state.owned_by_organization_id, owner.id)
    : eq(security_analysis_owner_state.owned_by_user_id, owner.id);
}

function ownerFindingsCondition(owner: Owner) {
  return owner.type === 'org'
    ? eq(security_findings.owned_by_organization_id, owner.id)
    : eq(security_findings.owned_by_user_id, owner.id);
}

function ownerQueueCondition(owner: Owner) {
  return owner.type === 'org'
    ? eq(security_analysis_queue.owned_by_organization_id, owner.id)
    : eq(security_analysis_queue.owned_by_user_id, owner.id);
}

/**
 * Inflight = findings already flipped to pending/running, plus scheduled queue
 * claims that reserve a slot while the finding status is still null. Distinct
 * by finding: a finding counted in the first term cannot add a second slot
 * through its queue row. The two arms are disjoint (`analysis_status IN
 * ('pending', 'running')` vs `analysis_status IS NULL`) and each matches an
 * existing partial index, so this stays bounded to the owner's inflight rows
 * even under the caller's `FOR UPDATE` lock on
 * `security_analysis_owner_state`.
 */
async function countInflightAnalysesUnderOwnerLock(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  owner: Owner,
  excludeFindingId?: string
): Promise<number> {
  const excludeFindingCondition =
    excludeFindingId === undefined
      ? sql``
      : sql`AND ${security_findings.id} <> ${excludeFindingId}::uuid`;
  const excludeQueueFindingCondition =
    excludeFindingId === undefined
      ? sql``
      : sql`AND ${security_analysis_queue.finding_id} <> ${excludeFindingId}::uuid`;

  const inflight = await tx.execute<{ total: number | string | null }>(sql`
    SELECT (
      (
        SELECT count(*)::int
        FROM ${security_findings}
        WHERE ${ownerFindingsCondition(owner)}
          AND ${security_findings.analysis_status} IN ('pending', 'running')
          ${excludeFindingCondition}
      ) + (
        SELECT count(*)::int
        FROM ${security_analysis_queue}
        INNER JOIN ${security_findings}
          ON ${security_findings.id} = ${security_analysis_queue.finding_id}
        WHERE ${ownerQueueCondition(owner)}
          AND ${ownerFindingsCondition(owner)}
          AND ${security_findings.analysis_status} IS NULL
          AND ${security_analysis_queue.queue_status} IN ('pending', 'running')
          ${excludeQueueFindingCondition}
      )
    ) AS total
  `);
  return Number(inflight.rows[0]?.total ?? 0);
}

/**
 * Shared start-lease predicate of `tryAcquireAnalysisStartLease`, scoped to a
 * transaction by the slot reservations and to the primary `db` by the Worker
 * pre-launch path.
 */
async function acquireAnalysisStartLease(
  executor: DrizzleConnection,
  findingId: string
): Promise<boolean> {
  const [lease] = await executor
    .update(security_findings)
    .set({ analysis_status: 'pending', updated_at: sql`now()` })
    .where(
      and(
        eq(security_findings.id, findingId),
        eq(security_findings.status, 'open'),
        or(
          isNull(security_findings.analysis_status),
          eq(security_findings.analysis_status, 'completed'),
          eq(security_findings.analysis_status, 'failed')
        )
      )
    )
    .returning({ id: security_findings.id });
  return Boolean(lease);
}

/** Clean up stale "running" analyses from crashed sessions. */
export async function cleanupStaleAnalyses(maxAgeMinutes = 30): Promise<number> {
  try {
    const result = await db
      .update(security_findings)
      .set({
        analysis_status: 'failed',
        analysis_error: 'Analysis timed out or was interrupted',
        analysis_completed_at: sql`now()`,
        updated_at: sql`now()`,
      })
      .where(
        and(
          eq(security_findings.analysis_status, 'running'),
          sql`${security_findings.analysis_started_at} < now() - make_interval(mins => ${maxAgeMinutes})`,
          sql`NOT EXISTS (
            SELECT 1
            FROM ${security_analysis_queue}
            WHERE ${security_analysis_queue.finding_id} = ${security_findings.id}
              AND ${security_analysis_queue.queue_status} IN ('pending', 'running')
          )`
        )
      )
      .returning({ id: security_findings.id });

    return result.length;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'cleanupStaleAnalyses' },
      extra: { maxAgeMinutes },
    });
    throw error;
  }
}

/**
 * Reap start reservations left in `pending` with no active queue row and no
 * recent update; the finding becomes startable again. The Worker's pre-launch
 * failure paths clear the same state synchronously; this sweep covers
 * admissions that stopped before reaching the Worker.
 */
export async function cleanupStaleStartReservations(maxAgeMinutes = 10): Promise<number> {
  try {
    const result = await db
      .update(security_findings)
      .set({ analysis_status: null, updated_at: sql`now()` })
      .where(
        and(
          eq(security_findings.analysis_status, 'pending'),
          sql`${security_findings.updated_at} < now() - make_interval(mins => ${maxAgeMinutes})`,
          sql`NOT EXISTS (
            SELECT 1
            FROM ${security_analysis_queue}
            WHERE ${security_analysis_queue.finding_id} = ${security_findings.id}
              AND ${security_analysis_queue.queue_status} IN ('pending', 'running')
          )`
        )
      )
      .returning({ id: security_findings.id });
    return result.length;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'cleanupStaleStartReservations' },
      extra: { maxAgeMinutes },
    });
    throw error;
  }
}

/**
 * Record the auto-analysis activation boundary for an owner in a single upsert.
 * Preserves an existing non-null boundary unless `overwrite` is set, which
 * moves the boundary to now() when auto-analysis is re-enabled.
 */
export async function upsertOwnerAutoAnalysisEnabledAt(
  owner: SecurityReviewOwner,
  /** Run inside the caller's transaction; defaults to the primary db. */
  tx?: DrizzleTransaction,
  options?: { overwrite?: boolean }
): Promise<void> {
  const ownerConverted = toOwner(owner);
  const target =
    ownerConverted.type === 'org'
      ? security_analysis_owner_state.owned_by_organization_id
      : security_analysis_owner_state.owned_by_user_id;
  const executor = tx ?? db;

  await executor
    .insert(security_analysis_owner_state)
    .values({
      owned_by_organization_id: ownerConverted.type === 'org' ? ownerConverted.id : null,
      owned_by_user_id: ownerConverted.type === 'user' ? ownerConverted.id : null,
      auto_analysis_enabled_at: sql`now()`,
      updated_at: sql`now()`,
    })
    .onConflictDoUpdate({
      target,
      targetWhere: isNotNull(target),
      set: { auto_analysis_enabled_at: sql`now()`, updated_at: sql`now()` },
      ...(options?.overwrite
        ? {}
        : { setWhere: isNull(security_analysis_owner_state.auto_analysis_enabled_at) }),
    });
}

export async function tryAcquireAnalysisStartLease(findingId: string): Promise<boolean> {
  return acquireAnalysisStartLease(db, findingId);
}

/**
 * Enqueue all existing unanalyzed findings for an owner into the auto-analysis queue.
 * Called when `auto_analysis_include_existing` is toggled ON so pre-existing
 * findings are picked up without waiting for the next sync cron.
 *
 * Only enqueues findings that:
 *  - belong to the owner
 *  - are open
 *  - have no existing queue row
 *  - have no in-flight analysis (analysis_status is null, completed, or failed)
 *
 * Returns the number of findings enqueued.
 */
export async function enqueueBacklogFindings(params: {
  owner: SecurityReviewOwner;
  autoAnalysisMinSeverity: AutoAnalysisMinSeverity;
  /** Run inside the caller's transaction; defaults to the primary db. */
  tx?: DrizzleTransaction;
  /** The config revision that admitted these queue rows. */
  admittedConfigRevision: number;
}): Promise<number> {
  const ownerConverted = toOwner(params.owner);
  const maxRank = getSecuritySeverityThresholdRank(params.autoAnalysisMinSeverity);

  const ownerCondition =
    ownerConverted.type === 'org'
      ? sql`${security_findings.owned_by_organization_id} = ${ownerConverted.id}`
      : sql`${security_findings.owned_by_user_id} = ${ownerConverted.id}`;

  const executor = params.tx ?? db;

  const severityRankSql = getSecuritySeverityRankSql(security_findings.severity, {
    fallbackRank: LOWEST_SECURITY_SEVERITY_RANK,
  });
  // severity_rank maps null severity to low (3).
  const result = await executor.execute<{ id: string }>(sql`
    INSERT INTO ${security_analysis_queue} (
      finding_id,
      owned_by_organization_id,
      owned_by_user_id,
      queue_status,
      severity_rank,
      admitted_config_revision,
      queued_at,
      updated_at
    )
    SELECT
      ${security_findings.id},
      ${security_findings.owned_by_organization_id},
      ${security_findings.owned_by_user_id},
      'queued',
      ${severityRankSql},
      ${params.admittedConfigRevision},
      now(),
      now()
    FROM ${security_findings}
    WHERE ${ownerCondition}
      AND ${security_findings.status} = 'open'
      AND ${severityRankSql} <= ${maxRank}
      AND (
        ${security_findings.analysis_status} IS NULL
        OR ${security_findings.analysis_status} IN ('completed', 'failed')
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${security_analysis_queue}
        WHERE ${security_analysis_queue.finding_id} = ${security_findings.id}
      )
    ON CONFLICT (finding_id) DO NOTHING
    RETURNING ${security_analysis_queue.id}
  `);

  return result.rows.length;
}
