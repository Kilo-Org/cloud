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
import {
  SecurityAuditLogAction,
  SecurityFindingAuditSourceContext,
} from '@kilocode/db/schema-types';
import {
  SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
  SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN,
  deriveSecurityFindingAuditEventKey,
  insertSecurityFindingAuditEvent,
  securityFindingAuditOwnerKeyPart,
  toSecurityFindingAuditOwner,
  type SecurityFindingAuditEventFinding,
} from '@kilocode/worker-utils/security-finding-audit';
import { getSecuritySeverityRankSql } from '@kilocode/worker-utils/security-severity-sql';
import {
  getSecuritySeverityThresholdRank,
  LOWEST_SECURITY_SEVERITY_RANK,
} from '@kilocode/worker-utils/security-severity';

import { eq, and, sql, or, isNull, not, like } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type {
  AutoAnalysisMinSeverity,
  SecurityReviewOwner,
  SecurityFindingAnalysis,
  SecurityFindingAnalysisStatus,
} from '../core/types';
import {
  AUTO_ANALYSIS_MAX_ATTEMPTS,
  AUTO_ANALYSIS_OWNER_CAP,
  SECURITY_ANALYSIS_OWNER_CAP,
} from '../core/constants';
import type { Owner } from '@/lib/owner';
import { toOwner } from './owner';

export { AUTO_ANALYSIS_MAX_ATTEMPTS, AUTO_ANALYSIS_OWNER_CAP, SECURITY_ANALYSIS_OWNER_CAP };

type TerminalAnalysisFinding = SecurityFindingAuditEventFinding & {
  analysis_completed_at: string | null;
};

const terminalAuditFindingColumns = {
  id: security_findings.id,
  owned_by_user_id: security_findings.owned_by_user_id,
  owned_by_organization_id: security_findings.owned_by_organization_id,
  repo_full_name: security_findings.repo_full_name,
  source: security_findings.source,
  source_id: security_findings.source_id,
  severity: security_findings.severity,
  ghsa_id: security_findings.ghsa_id,
  cve_id: security_findings.cve_id,
  package_name: security_findings.package_name,
  package_ecosystem: security_findings.package_ecosystem,
  patched_version: security_findings.patched_version,
  manifest_path: security_findings.manifest_path,
  title: security_findings.title,
  status: security_findings.status,
  fixed_at: security_findings.fixed_at,
  sla_due_at: security_findings.sla_due_at,
  dependabot_html_url: security_findings.dependabot_html_url,
  cwe_ids: security_findings.cwe_ids,
  cvss_score: security_findings.cvss_score,
  session_id: security_findings.session_id,
  first_detected_at: security_findings.first_detected_at,
  analysis_completed_at: security_findings.analysis_completed_at,
} satisfies Record<keyof TerminalAnalysisFinding, AnyPgColumn>;

function toAuditFinding(finding: TerminalAnalysisFinding): SecurityFindingAuditEventFinding {
  return finding;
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

    if (status === 'completed' || status === 'failed') {
      const rows = await updateTerminalAnalysisStatusWithAuditEvent(
        findingId,
        status,
        updateData,
        updates
      );
      return rows.length > 0;
    }

    const rows = await db
      .update(security_findings)
      .set(updateData)
      .where(analysisStatusUpdatePredicate(findingId))
      .returning({ id: security_findings.id });

    return rows.length > 0;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'updateAnalysisStatus' },
      extra: { findingId, status, updatedFields: Object.keys(updates) },
    });
    throw error;
  }
}

function analysisStatusUpdatePredicate(findingId: string) {
  return and(
    eq(security_findings.id, findingId),
    or(
      isNull(security_findings.ignored_reason),
      not(like(security_findings.ignored_reason, SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN))
    )
  );
}

async function updateTerminalAnalysisStatusWithAuditEvent(
  findingId: string,
  status: 'completed' | 'failed',
  updateData: Record<string, unknown>,
  updates: {
    error?: string;
    analysis?: SecurityFindingAnalysis;
  }
): Promise<Array<{ id: string }>> {
  return db.transaction(async tx => {
    const [previousFinding] = await tx
      .select({ analysis_status: security_findings.analysis_status })
      .from(security_findings)
      .where(analysisStatusUpdatePredicate(findingId))
      .limit(1);

    if (!previousFinding) return [];

    const [updatedFinding] = await tx
      .update(security_findings)
      .set(updateData)
      .where(analysisStatusUpdatePredicate(findingId))
      .returning(terminalAuditFindingColumns);

    if (!updatedFinding) return [];

    await insertAnalysisAuditEvent(tx, {
      previousFinding,
      updatedFinding,
      status,
      analysis: updates.analysis,
    });

    return [{ id: updatedFinding.id }];
  });
}

async function insertAnalysisAuditEvent(
  db: Parameters<typeof insertSecurityFindingAuditEvent>[0],
  params: {
    previousFinding: { analysis_status: string | null };
    updatedFinding: TerminalAnalysisFinding;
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
    owner: toSecurityFindingAuditOwner(updatedFinding),
    finding: toAuditFinding(updatedFinding),
    actor: SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
    action,
    occurredAt,
    eventKey: deriveSecurityFindingAuditEventKey([
      securityFindingAuditOwnerKeyPart(updatedFinding),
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
