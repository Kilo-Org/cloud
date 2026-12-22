import type { WorkerDb } from '@kilocode/db/client';
import {
  security_analysis_queue,
  security_analysis_owner_state,
  security_findings,
  agent_configs,
  kilocode_users,
  organization_memberships,
} from '@kilocode/db/schema';
import { and, asc, eq, inArray, isNull, not, like, or, sql } from 'drizzle-orm';
import { UNCONFIRMED_SESSION_REGISTRATION_MESSAGE } from '@kilocode/worker-utils/cloud-agent-next-client';
import { z } from 'zod';
import type { QueueOwner, SecurityAgentConfig, SecurityFindingAnalysis } from '../types.js';
import { securityFindingSelection } from './finding-selection.js';
import {
  ACTIVE_SECURITY_ANALYSIS_QUEUE_STATUSES,
  AUTO_ANALYSIS_OWNER_CAP,
  INFLIGHT_SECURITY_FINDING_ANALYSIS_STATUSES,
  SECURITY_ANALYSIS_OWNER_CAP,
  SECURITY_ANALYSIS_QUEUE_STATUS,
  SecurityFindingAnalysisStatus,
  TERMINAL_SECURITY_FINDING_ANALYSIS_STATUSES,
  projectFindingAnalysisStatus,
  projectedFindingAnalysisStatus,
  safeParseSecurityAgentConfig,
  sqlStatusListSql,
  sqlStringLiteral,
} from '@kilocode/worker-utils/security-auto-analysis-policy';

const activeQueueStatusListSql = sqlStatusListSql(ACTIVE_SECURITY_ANALYSIS_QUEUE_STATUSES);
const inflightFindingStatusListSql = sqlStatusListSql(INFLIGHT_SECURITY_FINDING_ANALYSIS_STATUSES);
const terminalFindingStatusListSql = sqlStatusListSql(TERMINAL_SECURITY_FINDING_ANALYSIS_STATUSES);
const queuedStatusSql = sqlStringLiteral(SECURITY_ANALYSIS_QUEUE_STATUS.QUEUED);
const pendingQueueStatusSql = sqlStringLiteral(SECURITY_ANALYSIS_QUEUE_STATUS.PENDING);
const failedQueueStatusSql = sqlStringLiteral(SECURITY_ANALYSIS_QUEUE_STATUS.FAILED);
const runningQueueStatusSql = sqlStringLiteral(SECURITY_ANALYSIS_QUEUE_STATUS.RUNNING);

export type ClaimedQueueRow = {
  id: string;
  finding_id: string;
  claim_token: string;
  attempt_count: number;
  owned_by_organization_id: string | null;
  owned_by_user_id: string | null;
};

export type ActorUser = {
  id: string;
  email?: string;
  name?: string;
  api_token_pepper: string | null;
};

export type AuthoritativeActorUser = ActorUser & {
  is_admin: boolean;
};

type ClaimRowsForOwnerResult = {
  rows: ClaimedQueueRow[];
  config: SecurityAgentConfig;
  isAgentEnabled: boolean;
  autoAnalysisEnabledAt: string | null;
  blocked: boolean;
};

export function parseSecurityConfig(config: unknown): SecurityAgentConfig {
  return safeParseSecurityAgentConfig(config);
}

function ownerWhereOwnerState(owner: QueueOwner) {
  return owner.type === 'org'
    ? eq(security_analysis_owner_state.owned_by_organization_id, owner.id)
    : eq(security_analysis_owner_state.owned_by_user_id, owner.id);
}

function ownerMatchSql(owner: QueueOwner, table?: string) {
  const organizationColumn = table
    ? `${table}.owned_by_organization_id`
    : 'owned_by_organization_id';
  const userColumn = table ? `${table}.owned_by_user_id` : 'owned_by_user_id';
  return owner.type === 'org'
    ? sql`${sql.raw(organizationColumn)} = ${owner.id}::uuid`
    : sql`${sql.raw(userColumn)} = ${owner.id}`;
}

type OwnerStateRow = {
  blocked_until: string | Date | null;
  auto_analysis_enabled_at: string | Date | null;
};

function normalizeTimestamp(value: string | Date | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : value;
}

export async function getSecurityAgentConfigForOwner(
  db: WorkerDb,
  owner: QueueOwner
): Promise<SecurityAgentConfig> {
  const rows = await db
    .select({ config: agent_configs.config })
    .from(agent_configs)
    .where(
      and(
        eq(agent_configs.agent_type, 'security_scan'),
        eq(agent_configs.platform, 'github'),
        owner.type === 'org'
          ? eq(agent_configs.owned_by_organization_id, owner.id)
          : eq(agent_configs.owned_by_user_id, owner.id)
      )
    )
    .limit(1);
  return parseSecurityConfig(rows[0]?.config);
}

type DueOwnerRow = { owner_id: string };

export async function discoverDueOwners(db: WorkerDb, limit: number): Promise<QueueOwner[]> {
  if (limit <= 0) return [];

  const orgRows = await db.execute<DueOwnerRow>(sql`
    WITH RECURSIVE due_org_owners AS (
      (
        SELECT q.owned_by_organization_id AS owner_id, 1 AS depth
        FROM security_analysis_queue AS q
        WHERE q.queue_status = ${queuedStatusSql}
          AND q.owned_by_organization_id IS NOT NULL
          AND coalesce(q.next_retry_at, '-infinity'::timestamptz) <= now()
          AND NOT EXISTS (
            SELECT 1
            FROM security_analysis_owner_state AS s
            WHERE s.owned_by_organization_id = q.owned_by_organization_id
              AND s.blocked_until > now()
          )
        ORDER BY q.owned_by_organization_id ASC,
          coalesce(q.next_retry_at, '-infinity'::timestamptz) ASC
        LIMIT 1
      )
      UNION ALL
      SELECT next_owner.owner_id, current_owner.depth + 1
      FROM due_org_owners AS current_owner
      CROSS JOIN LATERAL (
        SELECT q.owned_by_organization_id AS owner_id
        FROM security_analysis_queue AS q
        WHERE q.queue_status = ${queuedStatusSql}
          AND q.owned_by_organization_id > current_owner.owner_id
          AND coalesce(q.next_retry_at, '-infinity'::timestamptz) <= now()
          AND NOT EXISTS (
            SELECT 1
            FROM security_analysis_owner_state AS s
            WHERE s.owned_by_organization_id = q.owned_by_organization_id
              AND s.blocked_until > now()
          )
        ORDER BY q.owned_by_organization_id ASC,
          coalesce(q.next_retry_at, '-infinity'::timestamptz) ASC
        LIMIT 1
      ) AS next_owner
      WHERE current_owner.depth < ${limit}
    )
    SELECT owner_id::text AS owner_id
    FROM due_org_owners
    ORDER BY due_org_owners.owner_id ASC
    LIMIT ${limit}
  `);

  const owners: QueueOwner[] = orgRows.rows.map(row => ({
    type: 'org',
    id: row.owner_id,
  }));

  const remaining = limit - owners.length;
  if (remaining <= 0) return owners;

  const userRows = await db.execute<DueOwnerRow>(sql`
    WITH RECURSIVE due_user_owners AS (
      (
        SELECT q.owned_by_user_id AS owner_id, 1 AS depth
        FROM security_analysis_queue AS q
        WHERE q.queue_status = ${queuedStatusSql}
          AND q.owned_by_user_id IS NOT NULL
          AND coalesce(q.next_retry_at, '-infinity'::timestamptz) <= now()
          AND NOT EXISTS (
            SELECT 1
            FROM security_analysis_owner_state AS s
            WHERE s.owned_by_user_id = q.owned_by_user_id
              AND s.blocked_until > now()
          )
        ORDER BY q.owned_by_user_id ASC,
          coalesce(q.next_retry_at, '-infinity'::timestamptz) ASC
        LIMIT 1
      )
      UNION ALL
      SELECT next_owner.owner_id, current_owner.depth + 1
      FROM due_user_owners AS current_owner
      CROSS JOIN LATERAL (
        SELECT q.owned_by_user_id AS owner_id
        FROM security_analysis_queue AS q
        WHERE q.queue_status = ${queuedStatusSql}
          AND q.owned_by_user_id > current_owner.owner_id
          AND coalesce(q.next_retry_at, '-infinity'::timestamptz) <= now()
          AND NOT EXISTS (
            SELECT 1
            FROM security_analysis_owner_state AS s
            WHERE s.owned_by_user_id = q.owned_by_user_id
              AND s.blocked_until > now()
          )
        ORDER BY q.owned_by_user_id ASC,
          coalesce(q.next_retry_at, '-infinity'::timestamptz) ASC
        LIMIT 1
      ) AS next_owner
      WHERE current_owner.depth < ${remaining}
    )
    SELECT owner_id
    FROM due_user_owners
    ORDER BY due_user_owners.owner_id ASC
    LIMIT ${remaining}
  `);

  for (const row of userRows.rows) {
    owners.push({ type: 'user', id: row.owner_id });
  }
  return owners;
}

export async function claimRowsForOwner(
  db: WorkerDb,
  params: { owner: QueueOwner; jobId: string; maxPerOwner: number }
): Promise<ClaimRowsForOwnerResult> {
  return db.transaction(async tx => {
    const ownerMatch = ownerMatchSql(params.owner);
    const readLockedState = () =>
      tx.execute<OwnerStateRow>(sql`
        SELECT blocked_until, auto_analysis_enabled_at
        FROM security_analysis_owner_state
        WHERE ${ownerMatch}
        FOR UPDATE
      `);

    let stateRows = await readLockedState();
    if (stateRows.rows.length === 0) {
      const insertValues =
        params.owner.type === 'org'
          ? sql`(${params.owner.id}::uuid, NULL)`
          : sql`(NULL, ${params.owner.id})`;
      await tx.execute(sql`
        INSERT INTO security_analysis_owner_state (owned_by_organization_id, owned_by_user_id)
        VALUES ${insertValues}
        ON CONFLICT DO NOTHING
      `);
      stateRows = await readLockedState();
    }

    const state = stateRows.rows[0] ?? { blocked_until: null, auto_analysis_enabled_at: null };
    const blockedUntil = normalizeTimestamp(state.blocked_until);
    const autoAnalysisEnabledAt = normalizeTimestamp(state.auto_analysis_enabled_at);
    const blocked =
      blockedUntil !== null && Number.isFinite(Date.parse(blockedUntil))
        ? Date.parse(blockedUntil) > Date.now()
        : false;

    const combinedRows = await tx.execute<{
      config: unknown;
      is_enabled: boolean | null;
      total_inflight: number | string | null;
      auto_inflight: number | string | null;
    }>(sql`
      SELECT
        config_row.config AS config,
        config_row.is_enabled AS is_enabled,
        CASE
          WHEN ${blocked} OR NOT coalesce(config_row.is_enabled, false) THEN 0
          ELSE (
            SELECT count(*)::int
            FROM security_findings AS f
            WHERE ${ownerMatchSql(params.owner, 'f')}
              AND (
                f.analysis_status IN (${inflightFindingStatusListSql})
                OR (
                  f.analysis_status IS NULL
                  AND EXISTS (
                    SELECT 1
                    FROM security_analysis_queue AS q
                    WHERE q.finding_id = f.id
                      AND q.queue_status IN (${activeQueueStatusListSql})
                  )
                )
              )
          )
        END AS total_inflight,
        CASE
          WHEN ${blocked} OR NOT coalesce(config_row.is_enabled, false) THEN 0
          ELSE (
            SELECT count(*)::int
            FROM security_analysis_queue AS q
            WHERE ${ownerMatchSql(params.owner, 'q')}
              AND q.queue_status IN (${activeQueueStatusListSql})
              AND EXISTS (
                SELECT 1
                FROM security_findings AS f
                WHERE f.id = q.finding_id
                  AND (
                    f.analysis_status IS NULL
                    OR NOT (f.analysis_status IN (${terminalFindingStatusListSql}))
                  )
              )
          )
        END AS auto_inflight
      FROM (SELECT 1) AS anchor
      LEFT JOIN LATERAL (
        SELECT config, is_enabled
        FROM agent_configs
        WHERE agent_type = 'security_scan'
          AND platform = 'github'
          AND ${ownerMatch}
        LIMIT 1
      ) AS config_row ON true
    `);

    const configRow = combinedRows.rows[0];
    const parsedConfig = parseSecurityConfig(configRow?.config);
    const isAgentEnabled = configRow?.is_enabled ?? false;

    const emptyResult: ClaimRowsForOwnerResult = {
      rows: [],
      config: parsedConfig,
      isAgentEnabled,
      autoAnalysisEnabledAt,
      blocked,
    };

    if (!isAgentEnabled || !parsedConfig.auto_analysis_enabled || blocked) {
      return emptyResult;
    }

    const totalInflight = Number(configRow?.total_inflight ?? 0);
    const autoInflight = Number(configRow?.auto_inflight ?? 0);
    const availableByTotal = Math.max(0, SECURITY_ANALYSIS_OWNER_CAP - totalInflight);
    const availableByAuto = Math.max(0, AUTO_ANALYSIS_OWNER_CAP - autoInflight);
    const claimLimit = Math.min(params.maxPerOwner, availableByTotal, availableByAuto);

    if (claimLimit <= 0) {
      return emptyResult;
    }

    const claimedRows = await tx.execute<ClaimedQueueRow>(sql`
      UPDATE security_analysis_queue
      SET
        queue_status = 'pending',
        claimed_at = now(),
        claimed_by_job_id = ${params.jobId},
        claim_token = gen_random_uuid()::text,
        updated_at = now()
      WHERE id IN (
        SELECT id
        FROM security_analysis_queue
        WHERE queue_status = ${queuedStatusSql}
          AND ${ownerMatch}
          AND coalesce(next_retry_at, '-infinity'::timestamptz) <= now()
        ORDER BY severity_rank ASC, queued_at ASC, id ASC
        LIMIT ${claimLimit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING
        id,
        finding_id,
        claim_token,
        attempt_count,
        owned_by_organization_id::text,
        owned_by_user_id
    `);

    return {
      rows: claimedRows.rows,
      config: parsedConfig,
      isAgentEnabled,
      autoAnalysisEnabledAt,
      blocked,
    };
  });
}

export async function updateQueueFromPending(
  db: WorkerDb,
  params: {
    rowId: string;
    claimToken: string;
    status: 'queued' | 'running' | 'completed' | 'failed';
    failureCode: string | null;
    errorMessage: string | null;
    incrementAttempt: boolean;
    nextRetryAt: string | null;
    preserveUnconfirmedRegistrationMarker?: boolean;
  }
): Promise<{ updated: boolean; attemptCount: number | null }> {
  const projectionTransition =
    params.status === 'failed'
      ? 'start-failed-terminal'
      : params.status === 'queued'
        ? 'prelaunch-requeue'
        : params.status === 'running'
          ? 'start-sandbox-running'
          : 'prelaunch-skip';
  const projection = projectFindingAnalysisStatus(projectionTransition);
  const findingProjectionSql =
    projection.type === 'set'
      ? projection.status === SecurityFindingAnalysisStatus.RUNNING
        ? sql`
            analysis_status = ${sqlStringLiteral(projection.status)},
            analysis_error = NULL,
            analysis_started_at = coalesce(analysis_started_at, now()),
            updated_at = now()
          `
        : sql`
            analysis_status = ${sqlStringLiteral(projection.status)},
            analysis_error = ${params.errorMessage},
            analysis_completed_at = now(),
            updated_at = now()
          `
      : sql`
          analysis_status = NULL,
          updated_at = now()
        `;
  const findingProjectionGuard =
    projection.type === 'clear-pending'
      ? sql`analysis_status = ${sqlStringLiteral(SecurityFindingAnalysisStatus.PENDING)}`
      : sql`analysis_status IS NULL OR NOT (analysis_status IN (${terminalFindingStatusListSql}))`;

  const rows = await db.execute<{ attempt_count: number }>(sql`
    WITH queue_update AS (
      UPDATE security_analysis_queue
      SET
        queue_status = ${params.status},
        attempt_count = CASE
          WHEN ${params.incrementAttempt} THEN attempt_count + 1
          ELSE attempt_count
        END,
        failure_code = ${params.failureCode},
        last_error_redacted = ${params.errorMessage},
        next_retry_at = ${params.nextRetryAt},
        claimed_at = CASE
          WHEN ${params.status} = ${queuedStatusSql} THEN NULL
          ELSE claimed_at
        END,
        claimed_by_job_id = CASE
          WHEN ${params.status} = ${queuedStatusSql} THEN NULL
          ELSE claimed_by_job_id
        END,
        claim_token = CASE
          WHEN ${params.status} = ${queuedStatusSql} THEN NULL
          ELSE claim_token
        END,
        updated_at = now()
      WHERE id = ${params.rowId}::uuid
        AND queue_status = ${pendingQueueStatusSql}
        AND claim_token = ${params.claimToken}
        AND (
          NOT ${params.preserveUnconfirmedRegistrationMarker ?? false}
          OR failure_code IS DISTINCT FROM 'START_CALL_AMBIGUOUS'
          OR last_error_redacted IS DISTINCT FROM ${UNCONFIRMED_SESSION_REGISTRATION_MESSAGE}
        )
      RETURNING finding_id, attempt_count
    ),
    finding_update AS (
      UPDATE security_findings
      SET ${findingProjectionSql}
      WHERE id IN (SELECT finding_id FROM queue_update)
        AND (${findingProjectionGuard})
      RETURNING id
    )
    SELECT attempt_count FROM queue_update
  `);

  const updatedRow = rows.rows[0];
  return {
    updated: updatedRow !== undefined,
    attemptCount: updatedRow?.attempt_count ?? null,
  };
}

export async function markScheduledAnalysisRegistrationUnconfirmed(
  db: WorkerDb,
  claim: { queueRowId: string; claimToken: string }
): Promise<boolean> {
  const result = await db.execute<{ id: string }>(sql`
    UPDATE security_analysis_queue
    SET
      failure_code = 'START_CALL_AMBIGUOUS',
      last_error_redacted = ${UNCONFIRMED_SESSION_REGISTRATION_MESSAGE},
      updated_at = now()
    WHERE id = ${claim.queueRowId}::uuid
      AND queue_status = ${pendingQueueStatusSql}
      AND claim_token = ${claim.claimToken}
    RETURNING id
  `);
  return result.rows.length > 0;
}

export async function ensureManualAnalysisQueueRow(
  db: WorkerDb,
  params: { finding: SecurityFindingRecord; claimToken: string; jobId: string }
): Promise<boolean> {
  const severityRank =
    params.finding.severity === 'critical'
      ? 0
      : params.finding.severity === 'high'
        ? 1
        : params.finding.severity === 'medium'
          ? 2
          : 3;
  // Insert a fresh manual-analysis claim, revive a terminal row, let an
  // explicit user retry supersede an unclaimed scheduled retry, or let a
  // re-delivered command take back the pending row its earlier delivery
  // claimed. A pending or running row owned by any other job remains untouched
  // because another launch already owns it.
  const rows = await db
    .insert(security_analysis_queue)
    .values({
      finding_id: params.finding.id,
      owned_by_organization_id: params.finding.owned_by_organization_id,
      owned_by_user_id: params.finding.owned_by_user_id,
      queue_status: SECURITY_ANALYSIS_QUEUE_STATUS.PENDING,
      severity_rank: severityRank,
      queued_at: sql`now()`.mapWith(String),
      claimed_at: sql`now()`.mapWith(String),
      claimed_by_job_id: params.jobId,
      claim_token: params.claimToken,
      updated_at: sql`now()`.mapWith(String),
    })
    .onConflictDoUpdate({
      target: security_analysis_queue.finding_id,
      set: {
        queue_status: SECURITY_ANALYSIS_QUEUE_STATUS.PENDING,
        severity_rank: severityRank,
        queued_at: sql`now()`,
        claimed_at: sql`now()`,
        claimed_by_job_id: params.jobId,
        claim_token: params.claimToken,
        attempt_count: 0,
        next_retry_at: null,
        failure_code: null,
        last_error_redacted: null,
        updated_at: sql`now()`,
      },
      setWhere: or(
        inArray(security_analysis_queue.queue_status, [
          SECURITY_ANALYSIS_QUEUE_STATUS.QUEUED,
          SECURITY_ANALYSIS_QUEUE_STATUS.COMPLETED,
          SECURITY_ANALYSIS_QUEUE_STATUS.FAILED,
        ]),
        and(
          eq(security_analysis_queue.queue_status, SECURITY_ANALYSIS_QUEUE_STATUS.PENDING),
          eq(security_analysis_queue.claimed_by_job_id, params.jobId)
        )
      ),
    })
    .returning({ id: security_analysis_queue.id });
  return rows.length > 0;
}

export type ActiveAnalysisRestartPreparation =
  | {
      status: 'ready';
      claimToken: string;
      oldCloudAgentSessionId: string | null;
    }
  | { status: 'launch-started' | 'no-op' };

export async function prepareActiveAnalysisRestart(
  db: WorkerDb,
  params: { findingId: string; owner: QueueOwner; commandId: string }
): Promise<ActiveAnalysisRestartPreparation> {
  // The job ID identifies a redelivery. The claim is private and remains stable on replay,
  // including for older rows whose stored claim was derived from the command ID.
  const jobId = `manual-restart:${params.commandId}`;

  return db.transaction(async tx => {
    const queueRows = await tx
      .select({
        id: security_analysis_queue.id,
        status: security_analysis_queue.queue_status,
        claimToken: security_analysis_queue.claim_token,
        claimedByJobId: security_analysis_queue.claimed_by_job_id,
        ownedByOrganizationId: security_analysis_queue.owned_by_organization_id,
        ownedByUserId: security_analysis_queue.owned_by_user_id,
      })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, params.findingId))
      .for('update')
      .limit(1);
    const queue = queueRows[0];
    if (!queue) return { status: 'no-op' };
    const findingRows = await tx
      .select({
        id: security_findings.id,
        status: security_findings.status,
        analysisStatus: security_findings.analysis_status,
        cloudAgentSessionId: security_findings.session_id,
        ownedByOrganizationId: security_findings.owned_by_organization_id,
        ownedByUserId: security_findings.owned_by_user_id,
      })
      .from(security_findings)
      .where(eq(security_findings.id, params.findingId))
      .for('update')
      .limit(1);
    const finding = findingRows[0];
    if (!finding || finding.status !== 'open') return { status: 'no-op' };

    const expectedOrganizationId = params.owner.type === 'org' ? params.owner.id : null;
    const expectedUserId = params.owner.type === 'user' ? params.owner.id : null;
    const ownerMatches =
      queue.ownedByOrganizationId === expectedOrganizationId &&
      queue.ownedByUserId === expectedUserId &&
      finding.ownedByOrganizationId === expectedOrganizationId &&
      finding.ownedByUserId === expectedUserId;
    if (!ownerMatches) return { status: 'no-op' };

    const storedToken = queue.claimToken;
    const ownClaim =
      storedToken !== null && (storedToken === jobId || queue.claimedByJobId === jobId);
    // Older rows kept the deterministic command-derived claim. Upgrade it to a random attempt
    // proof so its callback target uses the binding path and the deterministic value never travels.
    const claimToken = ownClaim && storedToken !== jobId ? storedToken : crypto.randomUUID();
    if (ownClaim) {
      if (
        queue.status === SECURITY_ANALYSIS_QUEUE_STATUS.RUNNING ||
        finding.analysisStatus === SecurityFindingAnalysisStatus.RUNNING
      ) {
        return { status: 'launch-started' };
      }
      if (
        queue.status !== SECURITY_ANALYSIS_QUEUE_STATUS.PENDING ||
        (finding.analysisStatus !== null &&
          finding.analysisStatus !== SecurityFindingAnalysisStatus.PENDING)
      ) {
        return { status: 'no-op' };
      }
    } else if (
      queue.status !== SECURITY_ANALYSIS_QUEUE_STATUS.RUNNING ||
      finding.analysisStatus !== SecurityFindingAnalysisStatus.RUNNING
    ) {
      return { status: 'no-op' };
    }

    const resetProjection = projectFindingAnalysisStatus('restart-reset');
    if (resetProjection.type !== 'clear') {
      throw new Error('Restart preparation must clear the finding projection');
    }
    const oldCloudAgentSessionId = finding.cloudAgentSessionId;
    await tx
      .update(security_analysis_queue)
      .set({
        queue_status: SECURITY_ANALYSIS_QUEUE_STATUS.PENDING,
        queued_at: sql`now()`.mapWith(String),
        claimed_at: sql`now()`.mapWith(String),
        claimed_by_job_id: jobId,
        claim_token: claimToken,
        attempt_count: 0,
        reopen_requeue_count: 0,
        next_retry_at: null,
        failure_code: null,
        last_error_redacted: null,
        updated_at: sql`now()`.mapWith(String),
      })
      .where(eq(security_analysis_queue.id, queue.id));
    await tx
      .update(security_findings)
      .set({
        analysis_status: null,
        analysis_error: null,
        analysis_started_at: null,
        analysis_completed_at: null,
        session_id: null,
        cli_session_id: null,
        updated_at: sql`now()`.mapWith(String),
      })
      .where(eq(security_findings.id, finding.id));

    return { status: 'ready', claimToken, oldCloudAgentSessionId };
  });
}

export async function transitionManualAnalysisQueueFromStart(
  db: WorkerDb,
  params: {
    findingId: string;
    claimToken: string;
    status: 'running' | 'completed' | 'failed';
    failureCode: string | null;
    errorMessage: string | null;
  }
): Promise<void> {
  const projectionTransition =
    params.status === 'failed'
      ? 'start-failed-pre-launch'
      : params.status === 'completed'
        ? 'callback-completed'
        : 'start-sandbox-running';
  const projection = projectFindingAnalysisStatus(projectionTransition);
  const findingProjectionSql =
    projection.type === 'set'
      ? projection.status === SecurityFindingAnalysisStatus.RUNNING
        ? sql`
            analysis_status = ${sqlStringLiteral(projection.status)},
            analysis_error = NULL,
            analysis_started_at = coalesce(analysis_started_at, now()),
            updated_at = now()
          `
        : sql`
            analysis_status = ${sqlStringLiteral(projection.status)},
            analysis_error = ${params.errorMessage},
            analysis_completed_at = now(),
            updated_at = now()
          `
      : sql`
          analysis_status = NULL,
          updated_at = now()
        `;
  const findingProjectionGuard =
    projection.type === 'clear-pending'
      ? sql`analysis_status = ${sqlStringLiteral(SecurityFindingAnalysisStatus.PENDING)}`
      : projection.type === 'set'
        ? sql`analysis_status IS NULL OR NOT (analysis_status IN (${terminalFindingStatusListSql}))`
        : sql`analysis_status IN (${inflightFindingStatusListSql})`;

  await db.execute(sql`
    WITH queue_update AS (
      UPDATE security_analysis_queue
      SET
        queue_status = ${params.status},
        failure_code = ${params.failureCode},
        last_error_redacted = ${params.errorMessage},
        updated_at = now()
      WHERE finding_id = ${params.findingId}::uuid
        AND claim_token = ${params.claimToken}
        AND queue_status = ${pendingQueueStatusSql}
      RETURNING finding_id
    ),
    finding_update AS (
      UPDATE security_findings
      SET ${findingProjectionSql}
      WHERE id IN (SELECT finding_id FROM queue_update)
        AND (${findingProjectionGuard})
      RETURNING id
    )
    SELECT 1
  `);
}

/**
 * Settles a `pending` queue row previously prepared by `prepareActiveAnalysisRestart` for this
 * command. Leaves an active `running` run and any other command's claim untouched.
 */
export async function settlePreparedActiveRestartClaim(
  db: WorkerDb,
  params: {
    findingId: string;
    commandId: string;
    failureCode: string | null;
    errorMessage: string | null;
  }
): Promise<void> {
  const projection = projectFindingAnalysisStatus('start-failed-pre-launch');
  if (projection.type !== 'clear-pending') {
    throw new Error('Pre-launch restart settlement must clear a pending projection');
  }
  const jobId = `manual-restart:${params.commandId}`;
  await db.execute(sql`
    WITH queue_update AS (
      UPDATE security_analysis_queue
      SET
        queue_status = ${failedQueueStatusSql},
        failure_code = ${params.failureCode},
        last_error_redacted = ${params.errorMessage},
        updated_at = now()
      WHERE finding_id = ${params.findingId}::uuid
        AND queue_status = ${pendingQueueStatusSql}
        AND (claimed_by_job_id = ${jobId} OR claim_token = ${jobId})
      RETURNING finding_id
    ),
    finding_update AS (
      UPDATE security_findings
      SET
        analysis_status = NULL,
        updated_at = now()
      WHERE id IN (SELECT finding_id FROM queue_update)
        AND analysis_status = ${sqlStringLiteral(SecurityFindingAnalysisStatus.PENDING)}
      RETURNING id
    )
    SELECT 1
  `);
}

export async function getAnalysisActorById(
  db: WorkerDb,
  userId: string
): Promise<AuthoritativeActorUser | null> {
  const rows = await db
    .select({
      id: kilocode_users.id,
      email: kilocode_users.google_user_email,
      name: kilocode_users.google_user_name,
      api_token_pepper: kilocode_users.api_token_pepper,
      is_admin: kilocode_users.is_admin,
    })
    .from(kilocode_users)
    .where(
      and(
        eq(kilocode_users.id, userId),
        isNull(kilocode_users.blocked_at),
        isNull(kilocode_users.blocked_reason)
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

export async function resolveAutoAnalysisActor(
  db: WorkerDb,
  owner: QueueOwner
): Promise<{ user: ActorUser; mode: 'owner' | 'member_fallback' } | null> {
  if (owner.type === 'user') {
    const rows = await db
      .select({
        id: kilocode_users.id,
        email: kilocode_users.google_user_email,
        name: kilocode_users.google_user_name,
        api_token_pepper: kilocode_users.api_token_pepper,
      })
      .from(kilocode_users)
      .where(
        and(
          eq(kilocode_users.id, owner.id),
          isNull(kilocode_users.blocked_at),
          isNull(kilocode_users.blocked_reason)
        )
      )
      .limit(1);

    const user = rows[0];
    return user ? { user, mode: 'owner' } : null;
  }

  // Org: prefer owners, then fall back to the first member, in one query
  const rows = await db
    .select({
      id: kilocode_users.id,
      api_token_pepper: kilocode_users.api_token_pepper,
      role: organization_memberships.role,
    })
    .from(organization_memberships)
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .where(
      and(
        eq(organization_memberships.organization_id, owner.id),
        inArray(organization_memberships.role, ['owner', 'member']),
        isNull(kilocode_users.blocked_at),
        isNull(kilocode_users.blocked_reason)
      )
    )
    .orderBy(
      sql`CASE WHEN ${organization_memberships.role} = 'owner' THEN 0 ELSE 1 END`,
      asc(kilocode_users.created_at),
      asc(kilocode_users.id)
    )
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  const user: ActorUser = { id: row.id, api_token_pepper: row.api_token_pepper };
  return { user, mode: row.role === 'owner' ? 'owner' : 'member_fallback' };
}

export async function markOwnerActorResolutionFailure(
  db: WorkerDb,
  owner: QueueOwner
): Promise<void> {
  await db
    .update(security_analysis_owner_state)
    .set({
      block_reason: 'ACTOR_RESOLUTION_FAILED',
      blocked_until: sql`now() + interval '30 minutes'`.mapWith(String),
      consecutive_actor_resolution_failures: sql`${security_analysis_owner_state.consecutive_actor_resolution_failures} + 1`,
      last_actor_resolution_failure_at: sql`now()`.mapWith(String),
    })
    .where(ownerWhereOwnerState(owner));
}

export async function clearOwnerActorResolutionFailure(
  db: WorkerDb,
  owner: QueueOwner
): Promise<void> {
  await db.execute(sql`
    UPDATE security_analysis_owner_state
    SET
      consecutive_actor_resolution_failures = 0,
      last_actor_resolution_failure_at = NULL,
      blocked_until = CASE
        WHEN block_reason = 'ACTOR_RESOLUTION_FAILED' THEN NULL
        ELSE blocked_until
      END,
      block_reason = CASE
        WHEN block_reason = 'ACTOR_RESOLUTION_FAILED' THEN NULL
        ELSE block_reason
      END,
      updated_at = now()
    WHERE ${ownerWhereOwnerState(owner)}
  `);
}

export async function markOwnerCreditFailure(db: WorkerDb, owner: QueueOwner): Promise<void> {
  await db
    .update(security_analysis_owner_state)
    .set({
      blocked_until: sql`now() + interval '30 minutes'`.mapWith(String),
      block_reason: 'INSUFFICIENT_CREDITS',
    })
    .where(ownerWhereOwnerState(owner));
}

export async function getSecurityFindingById(db: WorkerDb, findingId: string) {
  const rows = await db
    .select(securityFindingSelection)
    .from(security_findings)
    .where(eq(security_findings.id, findingId))
    .limit(1);

  return rows[0] ?? null;
}

export type SecurityFindingRecord = NonNullable<Awaited<ReturnType<typeof getSecurityFindingById>>>;

/** Reads only the mutable scalar status column without fetching wide JSONB fields. */
export async function getSecurityFindingStatusById(
  db: WorkerDb,
  findingId: string
): Promise<{ status: SecurityFindingRecord['status'] } | null> {
  const rows = await db
    .select({ status: security_findings.status })
    .from(security_findings)
    .where(eq(security_findings.id, findingId))
    .limit(1);

  return rows[0] ?? null;
}

export async function getSecurityFindingsByIds(
  db: WorkerDb,
  findingIds: readonly string[]
): Promise<Map<string, SecurityFindingRecord>> {
  const uniqueIds = [...new Set(findingIds)];
  const findings = new Map<string, SecurityFindingRecord>();
  if (uniqueIds.length === 0) return findings;

  const rows = await db
    .select(securityFindingSelection)
    .from(security_findings)
    .where(inArray(security_findings.id, uniqueIds));

  for (const row of rows) {
    findings.set(row.id, row);
  }
  return findings;
}

export async function getActiveAnalysisAttemptToken(
  db: WorkerDb,
  findingId: string
): Promise<string | null> {
  const rows = await db
    .select({ claimToken: security_analysis_queue.claim_token })
    .from(security_analysis_queue)
    .where(
      and(
        eq(security_analysis_queue.finding_id, findingId),
        inArray(security_analysis_queue.queue_status, [...ACTIVE_SECURITY_ANALYSIS_QUEUE_STATUSES])
      )
    )
    .limit(1);

  return rows[0]?.claimToken ?? null;
}

type AnalysisLeaseDb = WorkerDb | Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

export async function tryAcquireAnalysisStartLease(
  db: AnalysisLeaseDb,
  findingId: string
): Promise<boolean> {
  const reservedStatus = projectedFindingAnalysisStatus('reserve-pending');
  const rows = await db
    .update(security_findings)
    .set({
      analysis_status: reservedStatus,
      updated_at: sql`now()`.mapWith(String),
    })
    .where(
      and(
        eq(security_findings.id, findingId),
        eq(security_findings.status, 'open'),
        or(
          isNull(security_findings.analysis_status),
          inArray(security_findings.analysis_status, [
            ...TERMINAL_SECURITY_FINDING_ANALYSIS_STATUSES,
          ])
        )
      )
    )
    .returning({ id: security_findings.id });

  return rows.length > 0;
}

export async function setFindingPending(
  db: WorkerDb,
  claim: { findingId: string; claimToken: string },
  analysis: SecurityFindingAnalysis | null,
  options: { phase: 'reserve' | 'prepare'; selector?: string }
): Promise<'written' | 'stale' | 'invalid-selector'> {
  // The private claim must never be stored on the public finding.
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(claim.claimToken));
  const attempt = Array.from(new Uint8Array(digest), byte =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  return db.transaction(async tx => {
    const [queue] = await tx
      .select({ id: security_analysis_queue.id })
      .from(security_analysis_queue)
      .where(
        and(
          eq(security_analysis_queue.finding_id, claim.findingId),
          eq(security_analysis_queue.claim_token, claim.claimToken),
          eq(security_analysis_queue.queue_status, SECURITY_ANALYSIS_QUEUE_STATUS.PENDING)
        )
      )
      .for('update');
    if (!queue) return 'stale';
    const guard = and(
      eq(security_findings.id, claim.findingId),
      or(
        isNull(security_findings.analysis_status),
        eq(security_findings.analysis_status, SecurityFindingAnalysisStatus.PENDING)
      ),
      or(
        isNull(security_findings.ignored_reason),
        not(like(security_findings.ignored_reason, 'superseded:%'))
      )
    );
    const [finding] = await tx
      .select({
        attempt: sql<string | null>`${security_findings.analysis}->>'resultReadAttempt'`,
        mode: sql<string | null>`${security_findings.analysis}->>'resultReadAuth'`,
      })
      .from(security_findings)
      .where(guard)
      .for('update');
    if (!finding) return 'stale';
    const pinned = finding.attempt === attempt;
    if (pinned && finding.mode === 'invalid') return 'invalid-selector';
    if (pinned && options.phase === 'reserve') return 'written';
    if (!pinned && options.phase === 'prepare') return 'stale';
    const selector = options.selector;
    let mode = finding.mode;
    if (!pinned) {
      if (selector === 'sts') {
        mode = z.uuidv4().safeParse(claim.claimToken).success ? 'sts' : null;
      } else {
        // Commit an invalid decision under the same locks as a valid pin. No
        // replay may launch this claim while its failure is being settled.
        mode =
          selector === undefined || selector === '' || selector === 'legacy' ? null : 'invalid';
      }
    }
    const pin = { resultReadAttempt: attempt, resultReadAuth: mode ?? undefined };
    await tx
      .update(security_findings)
      .set({
        analysis_status: projectedFindingAnalysisStatus('reserve-pending'),
        analysis_error: null,
        analysis: sql`${JSON.stringify({ ...analysis, ...pin })}::jsonb`,
        analysis_completed_at: null,
        session_id: null,
        cli_session_id: null,
        updated_at: sql`now()`.mapWith(String),
      })
      .where(guard);
    return mode === 'invalid' ? 'invalid-selector' : 'written';
  });
}

/**
 * Clear analysis_status so a superseded finding no longer counts against the
 * owner's concurrency cap in claimRowsForOwner(), while the start it aborted
 * still owns the finding.
 *
 * Guarded by this attempt's claim token: the reset only lands while the queue
 * row named by `claimToken` is still active. A newer claim that already owns
 * the finding's `pending`/`running` state keeps it, so the reset cannot
 * undercount inflight work.
 */
export async function clearSupersededAnalysisStatus(
  db: WorkerDb,
  params: { findingId: string; claimToken: string }
): Promise<void> {
  await db
    .update(security_findings)
    .set({
      analysis_status: null,
      updated_at: sql`now()`.mapWith(String),
    })
    .where(
      and(
        eq(security_findings.id, params.findingId),
        like(security_findings.ignored_reason, 'superseded:%'),
        inArray(security_findings.analysis_status, [
          ...INFLIGHT_SECURITY_FINDING_ANALYSIS_STATUSES,
        ]),
        sql`EXISTS (
          SELECT 1
          FROM ${security_analysis_queue}
          WHERE ${security_analysis_queue.finding_id} = ${security_findings.id}
            AND ${security_analysis_queue.claim_token} = ${params.claimToken}
            AND ${security_analysis_queue.queue_status} IN (${activeQueueStatusListSql})
        )`
      )
    );
}

/**
 * Clears a pending start reservation when a manual launch failed before any
 * lifecycle transition owns the finding. Guarded like the scheduled-path
 * cleanup: only a `pending` status is cleared, and only when no queue row is
 * active, so a Worker that received the command keeps lifecycle control.
 */
export async function releaseOrphanedStartReservation(
  db: WorkerDb,
  findingId: string
): Promise<void> {
  await db
    .update(security_findings)
    .set({
      analysis_status: null,
      updated_at: sql`now()`.mapWith(String),
    })
    .where(
      and(
        eq(security_findings.id, findingId),
        eq(security_findings.analysis_status, SecurityFindingAnalysisStatus.PENDING),
        sql`NOT EXISTS (
          SELECT 1
          FROM ${security_analysis_queue}
          WHERE ${security_analysis_queue.finding_id} = ${security_findings.id}
            AND ${security_analysis_queue.queue_status} IN (${activeQueueStatusListSql})
        )`
      )
    );
}

export async function reconcileStaleAnalysisQueueRows(db: WorkerDb): Promise<{
  requeuedPendingCount: number;
  failedRunningCount: number;
}> {
  const completedStatusSql = sqlStringLiteral(SecurityFindingAnalysisStatus.COMPLETED);
  const staleRequeueProjection = projectFindingAnalysisStatus('stale-requeue');
  if (staleRequeueProjection.type !== 'clear') {
    throw new Error('Stale requeue must clear the finding projection');
  }
  const unconfirmedFailureStatus = projectedFindingAnalysisStatus('stale-unconfirmed-failed');
  const runLostFailureStatus = projectedFindingAnalysisStatus('stale-run-lost');
  const legacyConvergentFindingStatusesSql = sqlStatusListSql([
    SecurityFindingAnalysisStatus.COMPLETED,
    SecurityFindingAnalysisStatus.FAILED,
    SecurityFindingAnalysisStatus.RUNNING,
  ]);

  // Legacy drift convergence: an existing terminal/running finding projection
  // wins over a stale active queue row; completed/failed findings are never downgraded.
  await db.execute(sql`
    UPDATE security_analysis_queue
    SET
      queue_status = security_findings.analysis_status,
      failure_code = CASE
        WHEN security_findings.analysis_status = ${completedStatusSql} THEN NULL
        ELSE security_analysis_queue.failure_code
      END,
      last_error_redacted = CASE
        WHEN security_findings.analysis_status = ${completedStatusSql} THEN NULL
        ELSE security_analysis_queue.last_error_redacted
      END,
      updated_at = now()
    FROM security_findings
    WHERE security_analysis_queue.finding_id = security_findings.id
      AND security_analysis_queue.queue_status = ${pendingQueueStatusSql}
      AND security_analysis_queue.claimed_at <= now() - interval '15 minutes'
      AND security_findings.analysis_status IN (${legacyConvergentFindingStatusesSql})
  `);

  // A pending claim that reached prepare must be settled, not sent again.
  await db.execute(sql`
    WITH unconfirmed_rows AS (
      UPDATE security_analysis_queue
      SET
        queue_status = ${failedQueueStatusSql},
        attempt_count = attempt_count + 1,
        next_retry_at = NULL,
        updated_at = now()
      WHERE queue_status = ${pendingQueueStatusSql}
        AND claimed_at <= now() - interval '15 minutes'
        AND failure_code = 'START_CALL_AMBIGUOUS'
        AND last_error_redacted = ${UNCONFIRMED_SESSION_REGISTRATION_MESSAGE}
      RETURNING finding_id
    )
    UPDATE security_findings
    SET
      analysis_status = ${sqlStringLiteral(unconfirmedFailureStatus)},
      analysis_error = ${UNCONFIRMED_SESSION_REGISTRATION_MESSAGE},
      analysis_completed_at = now(),
      updated_at = now()
    WHERE id IN (SELECT finding_id FROM unconfirmed_rows)
      AND analysis_status = ${sqlStringLiteral(SecurityFindingAnalysisStatus.PENDING)}
  `);

  const requeuedPending = await db.execute<{ id: string }>(sql`
    WITH requeued_rows AS (
      UPDATE security_analysis_queue
      SET
        queue_status = ${queuedStatusSql},
        claim_token = NULL,
        claimed_at = NULL,
        claimed_by_job_id = NULL,
        failure_code = NULL,
        last_error_redacted = NULL,
        next_retry_at = NULL,
        updated_at = now()
      WHERE queue_status = ${pendingQueueStatusSql}
        AND claimed_at <= now() - interval '15 minutes'
        AND (
          failure_code IS DISTINCT FROM 'START_CALL_AMBIGUOUS'
          OR last_error_redacted IS DISTINCT FROM ${UNCONFIRMED_SESSION_REGISTRATION_MESSAGE}
        )
      RETURNING finding_id
    )
    UPDATE security_findings
    SET
      analysis_status = NULL,
      updated_at = now()
    WHERE id IN (SELECT finding_id FROM requeued_rows)
    RETURNING id
  `);

  const terminalFindingStatusesSql = sqlStatusListSql(TERMINAL_SECURITY_FINDING_ANALYSIS_STATUSES);
  await db.execute(sql`
    UPDATE security_analysis_queue
    SET
      queue_status = security_findings.analysis_status,
      failure_code = CASE
        WHEN security_findings.analysis_status = ${completedStatusSql} THEN NULL
        ELSE security_analysis_queue.failure_code
      END,
      last_error_redacted = CASE
        WHEN security_findings.analysis_status = ${completedStatusSql} THEN NULL
        ELSE security_analysis_queue.last_error_redacted
      END,
      updated_at = now()
    FROM security_findings
    WHERE security_analysis_queue.finding_id = security_findings.id
      AND security_analysis_queue.queue_status = ${runningQueueStatusSql}
      AND security_analysis_queue.updated_at <= now() - interval '2 hours'
      AND security_findings.analysis_status IN (${terminalFindingStatusesSql})
  `);

  const runningFindingStatusSql = sqlStringLiteral(SecurityFindingAnalysisStatus.RUNNING);
  const failedRunning = await db.execute<{ id: string }>(sql`
    WITH failed_rows AS (
      UPDATE security_analysis_queue
      SET
        queue_status = ${failedQueueStatusSql},
        failure_code = 'RUN_LOST',
        last_error_redacted = 'Automated stale running reconciliation',
        updated_at = now()
      FROM security_findings
      WHERE security_analysis_queue.finding_id = security_findings.id
        AND security_analysis_queue.queue_status = ${runningQueueStatusSql}
        AND security_analysis_queue.updated_at <= now() - interval '2 hours'
        AND security_findings.analysis_status = ${runningFindingStatusSql}
      RETURNING security_analysis_queue.finding_id
    )
    UPDATE security_findings
    SET
      analysis_status = ${sqlStringLiteral(runLostFailureStatus)},
      analysis_error = 'Analysis run lost during stale-row reconciliation',
      analysis_completed_at = now(),
      updated_at = now()
    WHERE id IN (SELECT finding_id FROM failed_rows)
    RETURNING id
  `);

  return {
    requeuedPendingCount: requeuedPending.rows.length,
    failedRunningCount: failedRunning.rows.length,
  };
}
