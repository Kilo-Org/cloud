import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import {
  security_findings,
  security_analysis_queue,
  security_analysis_owner_state,
  type SecurityFinding,
} from '@kilocode/db/schema';
import {
  queueStatusForSecurityAnalysisLifecycle,
  securityAnalysisFindingProjectionFromQueueSql,
  securityAnalysisPreStartSkipGuardSql,
  type AutoAnalysisFailureCode,
  type SecurityAnalysisQueueStatus,
} from '@kilocode/db';
import {
  SecurityAuditLogAction,
  SecurityFindingAuditSourceContext,
} from '@kilocode/db/schema-types';
import {
  SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
  deriveSecurityFindingAuditEventKey,
  insertSecurityFindingAuditEvent,
  type SecurityFindingAuditEventFinding,
  type SecurityFindingAuditOwner,
} from '@kilocode/worker-utils/security-finding-audit';
import {
  eq,
  and,
  sql,
  count,
  countDistinct,
  inArray,
  isNotNull,
  desc,
  or,
  isNull,
  not,
  like,
} from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import type {
  AutoAnalysisMinSeverity,
  SecuritySeverity,
  SecurityReviewOwner,
  SecurityFindingAnalysis,
  SecurityFindingAnalysisStatus,
} from '../core/types';
import {
  AUTO_ANALYSIS_MAX_ATTEMPTS,
  AUTO_ANALYSIS_OWNER_CAP,
  SECURITY_ANALYSIS_OWNER_CAP,
} from '../core/constants';

export { AUTO_ANALYSIS_MAX_ATTEMPTS, AUTO_ANALYSIS_OWNER_CAP, SECURITY_ANALYSIS_OWNER_CAP };

type Owner = { type: 'org'; id: string } | { type: 'user'; id: string };

function toOwner(owner: SecurityReviewOwner): Owner {
  if ('organizationId' in owner && owner.organizationId) {
    return { type: 'org', id: owner.organizationId };
  }
  if ('userId' in owner && owner.userId) {
    return { type: 'user', id: owner.userId };
  }
  throw new Error('Invalid owner: must have either organizationId or userId');
}

function toAuditOwner(
  finding: Pick<SecurityFinding, 'owned_by_user_id' | 'owned_by_organization_id'>
): SecurityFindingAuditOwner {
  if (finding.owned_by_organization_id) {
    return { type: 'organization', organizationId: finding.owned_by_organization_id };
  }
  if (finding.owned_by_user_id) {
    return { type: 'user', userId: finding.owned_by_user_id };
  }
  throw new Error('Security finding has no audit owner');
}

function ownerAuditKeyPart(
  finding: Pick<SecurityFinding, 'owned_by_user_id' | 'owned_by_organization_id'>
): string {
  if (finding.owned_by_organization_id) return `organization:${finding.owned_by_organization_id}`;
  if (finding.owned_by_user_id) return `user:${finding.owned_by_user_id}`;
  throw new Error('Security finding has no audit owner');
}

function toAuditFinding(finding: SecurityFinding): SecurityFindingAuditEventFinding {
  return finding;
}

export type AutoAnalysisQueueStatus = SecurityAnalysisQueueStatus;
export type { AutoAnalysisFailureCode };

const severityRankBySeverity = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
} satisfies Record<SecuritySeverity, number>;

function minSeverityToMaxRank(minSeverity: AutoAnalysisMinSeverity): number {
  switch (minSeverity) {
    case 'critical':
      return severityRankBySeverity.critical;
    case 'high':
      return severityRankBySeverity.high;
    case 'medium':
      return severityRankBySeverity.medium;
    case 'all':
      return severityRankBySeverity.low;
  }
}

/**
 * Update the analysis status of a finding.
 * Returns false if the finding was superseded (guard tripped, no rows updated).
 */
export async function updateAnalysisStatus(
  findingId: string,
  status: SecurityFindingAnalysisStatus,
  updates: {
    sessionId?: string;
    cliSessionId?: string;
    error?: string;
    analysis?: SecurityFindingAnalysis;
  } = {}
): Promise<boolean> {
  try {
    const updateData: Record<string, unknown> = {
      analysis_status: status,
      updated_at: sql`now()`,
    };

    if (updates.sessionId !== undefined) {
      updateData.session_id = updates.sessionId;
    }
    if (updates.cliSessionId !== undefined) {
      updateData.cli_session_id = updates.cliSessionId;
    }
    if (updates.error !== undefined) {
      updateData.analysis_error = updates.error;
    }
    if (updates.analysis !== undefined) {
      updateData.analysis = updates.analysis;
    }

    if (status === 'pending') {
      updateData.analysis_error = null;
      // Preserve analysis if explicitly provided (e.g. triage data before sandbox runs)
      if (updates.analysis === undefined) {
        updateData.analysis = null;
      }
      updateData.analysis_completed_at = null;
      updateData.session_id = null;
      updateData.cli_session_id = null;
    }
    if (status === 'running') {
      // Only set started_at once (coalesce keeps the original value)
      updateData.analysis_started_at = sql`coalesce(${security_findings.analysis_started_at}, now())`;
    }
    if (status === 'completed' || status === 'failed') {
      updateData.analysis_completed_at = sql`now()`;
    }

    const updated = await db.transaction(async tx => {
      // Lock/project the queue row first so web and worker transitions share
      // the queue-before-findings lock order.
      await projectAnalysisStatusToQueue(tx, findingId, status, updates.error);
      const rows =
        status === 'completed' || status === 'failed'
          ? await updateTerminalAnalysisStatusWithAuditEvent(
              tx,
              findingId,
              status,
              updateData,
              updates
            )
          : await tx
              .update(security_findings)
              .set(updateData)
              .where(analysisStatusUpdatePredicate(findingId))
              .returning({ id: security_findings.id });

      if (rows.length === 0) throw new AnalysisStatusUpdateGuardedError();
      return true;
    });
    return updated;
  } catch (error) {
    if (error instanceof AnalysisStatusUpdateGuardedError) return false;
    captureException(error, {
      tags: { operation: 'updateAnalysisStatus' },
      extra: { findingId, status, updatedFields: Object.keys(updates) },
    });
    throw error;
  }
}

/** Rolls back the queue projection when the guarded finding update matched no row. */
class AnalysisStatusUpdateGuardedError extends Error {}

/** Keep the queue row's scheduler projection aligned with the canonical finding state. */
async function projectAnalysisStatusToQueue(
  tx: DrizzleTransaction,
  findingId: string,
  status: SecurityFindingAnalysisStatus,
  errorMessage?: string
): Promise<void> {
  const queueStatus = queueStatusForSecurityAnalysisLifecycle(status);
  if (!queueStatus) return;
  await tx
    .update(security_analysis_queue)
    .set({
      queue_status: queueStatus,
      ...(status === 'completed' ? { failure_code: null, last_error_redacted: null } : {}),
      ...(status === 'failed' ? { last_error_redacted: errorMessage ?? null } : {}),
      updated_at: sql`now()`,
    })
    .where(
      and(
        eq(security_analysis_queue.finding_id, findingId),
        inArray(security_analysis_queue.queue_status, ['pending', 'running'])
      )
    );
}

function analysisStatusUpdatePredicate(findingId: string) {
  return and(
    eq(security_findings.id, findingId),
    or(
      isNull(security_findings.ignored_reason),
      not(like(security_findings.ignored_reason, 'superseded:%'))
    )
  );
}

async function updateTerminalAnalysisStatusWithAuditEvent(
  tx: DrizzleTransaction,
  findingId: string,
  status: 'completed' | 'failed',
  updateData: Record<string, unknown>,
  updates: {
    error?: string;
    analysis?: SecurityFindingAnalysis;
  }
): Promise<Array<{ id: string }>> {
  const [previousFinding] = await tx
    .select()
    .from(security_findings)
    .where(analysisStatusUpdatePredicate(findingId))
    .limit(1);

  if (!previousFinding) return [];

  const [updatedFinding] = await tx
    .update(security_findings)
    .set(updateData)
    .where(analysisStatusUpdatePredicate(findingId))
    .returning();

  if (!updatedFinding) return [];

  await insertAnalysisAuditEvent(tx, {
    previousFinding,
    updatedFinding,
    status,
    analysis: updates.analysis,
  });

  return [{ id: updatedFinding.id }];
}

async function insertAnalysisAuditEvent(
  db: Parameters<typeof insertSecurityFindingAuditEvent>[0],
  params: {
    previousFinding: SecurityFinding;
    updatedFinding: SecurityFinding;
    status: 'completed' | 'failed';
    analysis?: SecurityFindingAnalysis;
  }
): Promise<void> {
  const { previousFinding, updatedFinding, status, analysis } = params;
  const action =
    status === 'completed'
      ? SecurityAuditLogAction.FindingAnalysisCompleted
      : SecurityAuditLogAction.FindingAnalysisFailed;
  const occurredAt = updatedFinding.analysis_completed_at ?? new Date().toISOString();
  const correlationId = analysis?.correlationId ?? updatedFinding.session_id ?? 'none';
  const modelSlug = analysis?.analysisModel ?? analysis?.modelUsed ?? analysis?.triageModel ?? null;
  const triage = analysis?.triage;
  const sandbox = analysis?.sandboxAnalysis;
  const suggestedAction = sandbox?.suggestedAction ?? triage?.suggestedAction;

  await insertSecurityFindingAuditEvent(db, {
    owner: toAuditOwner(updatedFinding),
    finding: toAuditFinding(updatedFinding),
    actor: SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
    action,
    occurredAt,
    eventKey: deriveSecurityFindingAuditEventKey([
      ownerAuditKeyPart(updatedFinding),
      updatedFinding.id,
      action,
      correlationId,
    ]),
    sourceContext: SecurityFindingAuditSourceContext.AnalysisWorker,
    beforeState: { analysis_status: previousFinding.analysis_status ?? 'unknown' },
    afterState:
      status === 'completed'
        ? {
            analysis_status: 'completed',
            ...(suggestedAction ? { suggested_action: suggestedAction } : {}),
            ...(!sandbox && triage?.confidence ? { confidence: triage.confidence } : {}),
            ...(sandbox?.extractionStatus
              ? { structured_extraction_status: sandbox.extractionStatus }
              : {}),
            ...(sandbox?.isExploitable !== undefined && sandbox.extractionStatus !== 'failed'
              ? { is_exploitable: sandbox.isExploitable }
              : {}),
          }
        : { analysis_status: 'failed' },
    metadata:
      status === 'completed'
        ? {
            ...(analysis?.correlationId ? { correlation_id: analysis.correlationId } : {}),
            ...(modelSlug ? { model_slug: modelSlug } : {}),
            ...(analysis?.triageModel ? { triage_model_slug: analysis.triageModel } : {}),
            ...(analysis?.analysisModel ? { analysis_model_slug: analysis.analysisModel } : {}),
            ...(triage?.needsSandboxAnalysis !== undefined
              ? { needs_sandbox_analysis: triage.needsSandboxAnalysis }
              : {}),
          }
        : {
            failure_code: 'analysis_failed',
            ...(updatedFinding.session_id ? { session_id: updatedFinding.session_id } : {}),
          },
  });
}

/**
 * Clear analysis_status so a superseded finding no longer counts against
 * the owner's concurrency cap in countRunningAnalyses().
 */
export async function clearAnalysisStatus(findingId: string): Promise<void> {
  await db.transaction(async tx => {
    // Lock/project the queue row before the finding to match worker lock order.
    await tx
      .update(security_analysis_queue)
      .set({
        queue_status: 'completed',
        failure_code: 'SKIPPED_NO_LONGER_ELIGIBLE',
        last_error_redacted: null,
        updated_at: sql`now()`,
      })
      .where(
        and(
          eq(security_analysis_queue.finding_id, findingId),
          inArray(security_analysis_queue.queue_status, ['pending', 'running'])
        )
      );
    await tx
      .update(security_findings)
      .set({
        analysis_status: null,
        updated_at: sql`now()`,
      })
      .where(eq(security_findings.id, findingId));
  });
}

export async function countRunningAnalyses(owner: SecurityReviewOwner): Promise<number> {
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

    const result = await db
      .select({ count: count() })
      .from(security_findings)
      .where(and(...conditions));

    return result[0]?.count || 0;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'countRunningAnalyses' },
      extra: { owner },
    });
    throw error;
  }
}

export async function canStartAnalysis(
  owner: SecurityReviewOwner,
  maxConcurrent = SECURITY_ANALYSIS_OWNER_CAP
): Promise<{ allowed: boolean; currentCount: number; limit: number }> {
  const currentCount = await countRunningAnalyses(owner);
  return {
    allowed: currentCount < maxConcurrent,
    currentCount,
    limit: maxConcurrent,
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

/**
 * Inflight = findings already flipped to pending/running, plus scheduled queue
 * claims that reserve a slot while the finding status is still null. Distinct
 * by finding: a finding counted in the first term cannot add a second slot
 * through its queue row. Callers must hold the owner's
 * `security_analysis_owner_state` row lock `FOR UPDATE`.
 */
async function countInflightAnalysesUnderOwnerLock(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  owner: Owner,
  excludeFindingId?: string
): Promise<number> {
  const [inflight] = await tx
    .select({ total: countDistinct(security_findings.id) })
    .from(security_findings)
    .leftJoin(security_analysis_queue, eq(security_analysis_queue.finding_id, security_findings.id))
    .where(
      and(
        ownerFindingsCondition(owner),
        or(
          inArray(security_findings.analysis_status, ['pending', 'running']),
          and(
            isNull(security_findings.analysis_status),
            inArray(security_analysis_queue.queue_status, ['pending', 'running'])
          )
        ),
        excludeFindingId === undefined
          ? undefined
          : sql`${security_findings.id} <> ${excludeFindingId}::uuid`
      )
    );
  return inflight?.total ?? 0;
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

export async function getFindingsPendingAnalysis(
  owner: SecurityReviewOwner,
  limit = 10
): Promise<string[]> {
  try {
    const ownerConverted = toOwner(owner);
    const conditions = [];

    conditions.push(ownerFindingsCondition(ownerConverted));

    conditions.push(eq(security_findings.status, 'open'));
    conditions.push(sql`${security_findings.analysis_status} IS NULL`);

    const findings = await db
      .select({ id: security_findings.id })
      .from(security_findings)
      .where(and(...conditions))
      .limit(limit);

    return findings.map(f => f.id);
  } catch (error) {
    captureException(error, {
      tags: { operation: 'getFindingsPendingAnalysis' },
      extra: { owner, limit },
    });
    throw error;
  }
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

export async function listSecurityFindingsWithAnalysis(params: {
  owner: SecurityReviewOwner;
  limit?: number;
  offset?: number;
}): Promise<SecurityFinding[]> {
  try {
    const { owner, limit = 10, offset = 0 } = params;
    const ownerConverted = toOwner(owner);
    const conditions = [];

    conditions.push(ownerFindingsCondition(ownerConverted));

    conditions.push(isNotNull(security_findings.analysis_status));

    const findings = await db
      .select()
      .from(security_findings)
      .where(and(...conditions))
      .orderBy(desc(security_findings.analysis_started_at))
      .limit(limit)
      .offset(offset);

    return findings;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'listSecurityFindingsWithAnalysis' },
      extra: { params },
    });
    throw error;
  }
}

export async function countSecurityFindingsWithAnalysis(
  owner: SecurityReviewOwner
): Promise<number> {
  try {
    const ownerConverted = toOwner(owner);
    const conditions = [];

    conditions.push(ownerFindingsCondition(ownerConverted));

    conditions.push(isNotNull(security_findings.analysis_status));

    const result = await db
      .select({ count: count() })
      .from(security_findings)
      .where(and(...conditions));

    return result[0]?.count || 0;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'countSecurityFindingsWithAnalysis' },
      extra: { owner },
    });
    throw error;
  }
}

export async function setOwnerAutoAnalysisEnabledAtNow(
  owner: SecurityReviewOwner,
  /** Run inside the caller's transaction; defaults to the primary db. */
  tx?: DrizzleTransaction
): Promise<void> {
  const ownerConverted = toOwner(owner);
  const ownerCondition =
    ownerConverted.type === 'org'
      ? eq(security_analysis_owner_state.owned_by_organization_id, ownerConverted.id)
      : eq(security_analysis_owner_state.owned_by_user_id, ownerConverted.id);
  const executor = tx ?? db;

  await executor
    .insert(security_analysis_owner_state)
    .values({
      owned_by_organization_id: ownerConverted.type === 'org' ? ownerConverted.id : null,
      owned_by_user_id: ownerConverted.type === 'user' ? ownerConverted.id : null,
      auto_analysis_enabled_at: sql`now()`,
      updated_at: sql`now()`,
    })
    .onConflictDoNothing();

  await executor
    .update(security_analysis_owner_state)
    .set({ auto_analysis_enabled_at: sql`now()`, updated_at: sql`now()` })
    .where(and(ownerCondition, isNull(security_analysis_owner_state.auto_analysis_enabled_at)));
}

/**
 * Unconditionally reset auto_analysis_enabled_at to now().
 * Used when auto-analysis is re-enabled (toggled OFF then ON) so the time
 * boundary reflects the latest activation, not the original one.
 */
export async function resetOwnerAutoAnalysisEnabledAt(
  owner: SecurityReviewOwner,
  /** Run inside the caller's transaction; defaults to the primary db. */
  tx?: DrizzleTransaction
): Promise<void> {
  const ownerConverted = toOwner(owner);
  const ownerCondition =
    ownerConverted.type === 'org'
      ? eq(security_analysis_owner_state.owned_by_organization_id, ownerConverted.id)
      : eq(security_analysis_owner_state.owned_by_user_id, ownerConverted.id);
  const executor = tx ?? db;

  await executor
    .insert(security_analysis_owner_state)
    .values({
      owned_by_organization_id: ownerConverted.type === 'org' ? ownerConverted.id : null,
      owned_by_user_id: ownerConverted.type === 'user' ? ownerConverted.id : null,
      auto_analysis_enabled_at: sql`now()`,
      updated_at: sql`now()`,
    })
    .onConflictDoNothing();

  await executor
    .update(security_analysis_owner_state)
    .set({ auto_analysis_enabled_at: sql`now()`, updated_at: sql`now()` })
    .where(ownerCondition);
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
  const maxRank = minSeverityToMaxRank(params.autoAnalysisMinSeverity);

  const ownerCondition =
    ownerConverted.type === 'org'
      ? sql`${security_findings.owned_by_organization_id} = ${ownerConverted.id}`
      : sql`${security_findings.owned_by_user_id} = ${ownerConverted.id}`;

  const executor = params.tx ?? db;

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
      CASE ${security_findings.severity}
        WHEN 'critical' THEN 0
        WHEN 'high' THEN 1
        WHEN 'medium' THEN 2
        WHEN 'low' THEN 3
        ELSE 3
      END,
      ${params.admittedConfigRevision},
      now(),
      now()
    FROM ${security_findings}
    WHERE ${ownerCondition}
      AND ${security_findings.status} = 'open'
      AND CASE ${security_findings.severity}
            WHEN 'critical' THEN 0
            WHEN 'high' THEN 1
            WHEN 'medium' THEN 2
            WHEN 'low' THEN 3
            ELSE 3
          END <= ${maxRank}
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

export async function transitionAutoAnalysisQueueFromCallback(params: {
  findingId: string;
  attemptToken?: string;
  toStatus: 'completed' | 'failed';
  failureCode?: AutoAnalysisFailureCode;
  errorMessage?: string;
}): Promise<void> {
  await db.execute(sql`
    WITH queue_update AS (
      UPDATE security_analysis_queue
      SET
        queue_status = ${params.toStatus},
        failure_code = ${params.failureCode ?? null},
        last_error_redacted = ${params.errorMessage ?? null},
        updated_at = now()
      WHERE finding_id = ${params.findingId}::uuid
        ${params.attemptToken ? sql`AND claim_token = ${params.attemptToken}` : sql``}
        AND queue_status IN ('pending', 'running')
      RETURNING finding_id, queue_status, last_error_redacted, failure_code
    ),
    finding_update AS (
      UPDATE security_findings AS f
      SET ${securityAnalysisFindingProjectionFromQueueSql({
        queueStatus: sql`q.queue_status`,
        errorMessage: sql`q.last_error_redacted`,
      })}
      FROM queue_update AS q
      WHERE f.id = q.finding_id
        AND f.analysis_status IN ('pending', 'running')
        AND ${securityAnalysisPreStartSkipGuardSql(sql`q.failure_code`)}
        AND (f.ignored_reason IS NULL OR f.ignored_reason NOT LIKE 'superseded:%')
      RETURNING f.id
    )
    SELECT 1
  `);
}
