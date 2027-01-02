import type { WorkerDb } from '@kilocode/db/client';
import {
  security_analysis_queue,
  security_analysis_owner_state,
  security_findings,
  agent_configs,
  kilocode_users,
  organization_memberships,
} from '@kilocode/db/schema';
import type { SecurityAnalysisQueueStatus } from '@kilocode/db/schema-types';
import { and, asc, eq, inArray, isNull, not, like, or, sql, type SQL } from 'drizzle-orm';
import { UNCONFIRMED_SESSION_REGISTRATION_MESSAGE } from '@kilocode/worker-utils/cloud-agent-next-client';
import { SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN } from '@kilocode/worker-utils/security-finding-audit';
import {
  getSecuritySeverityRank,
  LOWEST_SECURITY_SEVERITY_RANK,
} from '@kilocode/worker-utils/security-severity';
import { z } from 'zod';
import type { QueueOwner, SecurityAgentConfig, SecurityFindingAnalysis } from '../types.js';
import { ignoredReasonGuard, projectFindingAnalysisStatus } from '../analysis-start-lifecycle.js';
import {
  type analysisCallbackFindingSelection,
  securityFindingSelection,
} from './finding-selection.js';
import {
  AUTO_ANALYSIS_OWNER_CAP,
  SECURITY_ANALYSIS_OWNER_CAP,
  safeParseSecurityAgentConfig,
} from '@kilocode/worker-utils/security-auto-analysis-policy';

function queueStatusSql(status: SecurityAnalysisQueueStatus): SQL {
  return sql.raw(`'${status}'`);
}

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

function ownerMatchSql(owner: QueueOwner) {
  return owner.type === 'org'
    ? sql`owned_by_organization_id = ${owner.id}::uuid`
    : sql`owned_by_user_id = ${owner.id}`;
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
        WHERE q.queue_status = ${queueStatusSql('queued')}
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
        WHERE q.queue_status = ${queueStatusSql('queued')}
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
        WHERE q.queue_status = ${queueStatusSql('queued')}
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
        WHERE q.queue_status = ${queueStatusSql('queued')}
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

type ClaimSummaryRow = {
  config: unknown;
  is_enabled: boolean | null;
  total_inflight: number | string | null;
  auto_inflight: number | string | null;
  claim_limit: number | string | null;
  rows: ClaimedQueueRow[] | null;
};

/**
 * Rolls back the claim transaction when the raw JSONB eligibility predicate
 * allowed a claim but the parsed config falls back to defaults. Carries the
 * empty result that the caller returns after rollback.
 */
class ClaimRowsRollback extends Error {
  constructor(readonly result: ClaimRowsForOwnerResult) {
    super('rollback claim rows for owner');
    this.name = 'ClaimRowsRollback';
  }
}

export async function claimRowsForOwner(
  db: WorkerDb,
  params: { owner: QueueOwner; jobId: string; maxPerOwner: number }
): Promise<ClaimRowsForOwnerResult> {
  try {
    return await db.transaction(async tx => {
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

      // The owner-state lock above must stay a separate statement before this
      // one: under READ COMMITTED an EvalPlanQual recheck only refreshes the
      // locked owner row, while subqueries keep their pre-wait snapshot. This
      // statement runs after the lock wait completes so the config read,
      // inflight counts, claim budget, and SKIP LOCKED claim share a fresh
      // post-lock snapshot in a single round trip.
      const summaryRows = await tx.execute<ClaimSummaryRow>(sql`
        WITH config_row AS (
          SELECT config, is_enabled
          FROM agent_configs
          WHERE agent_type = 'security_scan'
            AND platform = 'github'
            AND ${ownerMatch}
          LIMIT 1
        ),
        eligibility AS (
          SELECT
            config_row.config AS config,
            coalesce(config_row.is_enabled, false) AS is_enabled,
            (
              NOT ${blocked}
              AND coalesce(config_row.is_enabled, false)
              -- JSON-encoded string configs are admitted optimistically here and
              -- validated against the parsed config below, which rolls back the
              -- claim when the decoded config is disabled or malformed. Parsing
              -- the inner string in SQL is avoided because the JSON-input
              -- validation helper requires PostgreSQL 16, while production runs
              -- PostgreSQL 15.
              AND coalesce(
                config_row.config ->> 'auto_analysis_enabled' = 'true'
                OR jsonb_typeof(config_row.config) = 'string',
                false
              )
              AND ${params.maxPerOwner} > 0
            ) AS eligible
          FROM (SELECT 1) AS anchor
          LEFT JOIN config_row ON true
        ),
        counts AS (
          SELECT
            CASE
              WHEN eligibility.eligible THEN (
                SELECT count(*)::int
                FROM security_findings
                WHERE ${ownerMatch}
                  AND analysis_status IN ('pending', 'running')
              )
              ELSE 0
            END AS total_inflight,
            CASE
              WHEN eligibility.eligible THEN (
                SELECT count(*)::int
                FROM security_analysis_queue
                WHERE ${ownerMatch}
                  AND queue_status IN (${queueStatusSql('pending')}, ${queueStatusSql('running')})
              )
              ELSE 0
            END AS auto_inflight
          FROM eligibility
        ),
        budget AS (
          SELECT
            eligibility.config AS config,
            eligibility.is_enabled AS is_enabled,
            counts.total_inflight AS total_inflight,
            counts.auto_inflight AS auto_inflight,
            CASE
              WHEN eligibility.eligible THEN
                GREATEST(
                  0,
                  LEAST(
                    ${params.maxPerOwner},
                    ${SECURITY_ANALYSIS_OWNER_CAP} - counts.total_inflight,
                    ${AUTO_ANALYSIS_OWNER_CAP} - counts.auto_inflight
                  )
                )
              ELSE 0
            END AS claim_limit
          FROM eligibility
          CROSS JOIN counts
        ),
        claimed AS (
          UPDATE security_analysis_queue
          SET
            queue_status = ${queueStatusSql('pending')},
            claimed_at = now(),
            claimed_by_job_id = ${params.jobId},
            claim_token = gen_random_uuid()::text,
            updated_at = now()
          WHERE id IN (
            SELECT id
            FROM security_analysis_queue
            WHERE queue_status = ${queueStatusSql('queued')}
              AND ${ownerMatch}
              AND coalesce(next_retry_at, '-infinity'::timestamptz) <= now()
            ORDER BY severity_rank ASC, queued_at ASC, id ASC
            LIMIT (SELECT claim_limit FROM budget)
            FOR UPDATE SKIP LOCKED
          )
          RETURNING
            id,
            finding_id,
            claim_token,
            attempt_count,
            owned_by_organization_id::text,
            owned_by_user_id
        )
        SELECT
          budget.config AS config,
          budget.is_enabled AS is_enabled,
          budget.total_inflight AS total_inflight,
          budget.auto_inflight AS auto_inflight,
          budget.claim_limit AS claim_limit,
          (SELECT coalesce(json_agg(claimed_row), '[]'::json) FROM claimed AS claimed_row) AS rows
        FROM budget
      `);

      const summary = summaryRows.rows[0];
      const parsedConfig = parseSecurityConfig(summary?.config);
      const isAgentEnabled = summary?.is_enabled ?? false;
      const claimedRows = Array.isArray(summary?.rows) ? summary.rows : [];
      const emptyResult: ClaimRowsForOwnerResult = {
        rows: [],
        config: parsedConfig,
        isAgentEnabled,
        autoAnalysisEnabledAt,
        blocked,
      };

      if (!isAgentEnabled || !parsedConfig.auto_analysis_enabled || blocked) {
        if (claimedRows.length > 0) {
          throw new ClaimRowsRollback(emptyResult);
        }
        return emptyResult;
      }

      return {
        rows: claimedRows,
        config: parsedConfig,
        isAgentEnabled,
        autoAnalysisEnabledAt,
        blocked,
      };
    });
  } catch (error) {
    if (error instanceof ClaimRowsRollback) return error.result;
    throw error;
  }
}

export async function updateQueueFromPending(
  db: WorkerDb,
  params: {
    rowId: string;
    claimToken: string;
    status: Exclude<SecurityAnalysisQueueStatus, 'pending'>;
    failureCode: string | null;
    errorMessage: string | null;
    incrementAttempt: boolean;
    nextRetryAt: string | null;
    preserveUnconfirmedRegistrationMarker?: boolean;
  }
): Promise<{ updated: boolean; attemptCount: number | null }> {
  const rows = await db.execute<{ attempt_count: number }>(sql`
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
        WHEN ${params.status} = ${queueStatusSql('queued')} THEN NULL
        ELSE claimed_at
      END,
      claimed_by_job_id = CASE
        WHEN ${params.status} = ${queueStatusSql('queued')} THEN NULL
        ELSE claimed_by_job_id
      END,
      claim_token = CASE
        WHEN ${params.status} = ${queueStatusSql('queued')} THEN NULL
        ELSE claim_token
      END,
      updated_at = now()
    WHERE id = ${params.rowId}::uuid
      AND queue_status = ${queueStatusSql('pending')}
      AND claim_token = ${params.claimToken}
      AND (
        NOT ${params.preserveUnconfirmedRegistrationMarker ?? false}
        OR failure_code IS DISTINCT FROM 'START_CALL_AMBIGUOUS'
        OR last_error_redacted IS DISTINCT FROM ${UNCONFIRMED_SESSION_REGISTRATION_MESSAGE}
      )
    RETURNING attempt_count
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
      AND queue_status = ${queueStatusSql('pending')}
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
    getSecuritySeverityRank(params.finding.severity) ?? LOWEST_SECURITY_SEVERITY_RANK;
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
      queue_status: 'pending',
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
        queue_status: 'pending',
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
        inArray(security_analysis_queue.queue_status, ['queued', 'completed', 'failed']),
        and(
          eq(security_analysis_queue.queue_status, 'pending'),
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
      if (queue.status === 'running') {
        return { status: 'launch-started' };
      }
      if (queue.status !== 'pending') {
        return { status: 'no-op' };
      }
    } else if (queue.status !== 'running') {
      return { status: 'no-op' };
    }

    const oldCloudAgentSessionId = finding.cloudAgentSessionId;
    await tx
      .update(security_analysis_queue)
      .set({
        queue_status: 'pending',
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
    status: Exclude<SecurityAnalysisQueueStatus, 'queued' | 'pending'>;
    failureCode: string | null;
    errorMessage: string | null;
  }
): Promise<void> {
  const projectedStatus = projectFindingAnalysisStatus(params.status, params.failureCode);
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
        AND queue_status = ${queueStatusSql('pending')}
      RETURNING finding_id
    )
    UPDATE security_findings
    SET
      analysis_status = ${projectedStatus},
      updated_at = now()
    WHERE id = ${params.findingId}::uuid
      AND EXISTS (SELECT 1 FROM queue_update)
      AND ${ignoredReasonGuard}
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
  const jobId = `manual-restart:${params.commandId}`;
  const projectedStatus = projectFindingAnalysisStatus('failed', params.failureCode);
  await db.execute(sql`
    WITH queue_update AS (
      UPDATE security_analysis_queue
      SET
        queue_status = ${queueStatusSql('failed')},
        failure_code = ${params.failureCode},
        last_error_redacted = ${params.errorMessage},
        updated_at = now()
      WHERE finding_id = ${params.findingId}::uuid
        AND queue_status = ${queueStatusSql('pending')}
        AND (claimed_by_job_id = ${jobId} OR claim_token = ${jobId})
      RETURNING finding_id
    )
    UPDATE security_findings
    SET
      analysis_status = ${projectedStatus},
      updated_at = now()
    WHERE id = ${params.findingId}::uuid
      AND EXISTS (SELECT 1 FROM queue_update)
      AND ${ignoredReasonGuard}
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

export async function markOwnerTokenFailure(db: WorkerDb, owner: QueueOwner): Promise<void> {
  await db.execute(sql`
    UPDATE security_analysis_owner_state
    SET
      blocked_until = CASE
        WHEN block_reason IS NOT NULL
          AND block_reason <> 'GITHUB_TOKEN_UNAVAILABLE'
          AND blocked_until > now()
        THEN blocked_until
        ELSE GREATEST(COALESCE(blocked_until, now()), now() + interval '6 hours')
      END,
      block_reason = CASE
        WHEN block_reason IS NOT NULL
          AND block_reason <> 'GITHUB_TOKEN_UNAVAILABLE'
          AND blocked_until > now()
        THEN block_reason
        ELSE 'GITHUB_TOKEN_UNAVAILABLE'
      END,
      updated_at = now()
    WHERE ${ownerWhereOwnerState(owner)}
  `);
}

export async function clearOwnerTokenFailure(db: WorkerDb, owner: QueueOwner): Promise<void> {
  await db.execute(sql`
    UPDATE security_analysis_owner_state
    SET
      blocked_until = CASE
        WHEN block_reason = 'GITHUB_TOKEN_UNAVAILABLE' THEN NULL
        ELSE blocked_until
      END,
      block_reason = CASE
        WHEN block_reason = 'GITHUB_TOKEN_UNAVAILABLE' THEN NULL
        ELSE block_reason
      END,
      updated_at = now()
    WHERE ${ownerWhereOwnerState(owner)}
  `);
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

export type AnalysisCallbackFindingRecord = Pick<
  SecurityFindingRecord,
  keyof typeof analysisCallbackFindingSelection
>;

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
        inArray(security_analysis_queue.queue_status, ['pending', 'running'])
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
  const rows = await db
    .update(security_findings)
    .set({
      analysis_status: 'pending',
      updated_at: sql`now()`.mapWith(String),
    })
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
          eq(security_analysis_queue.queue_status, 'pending')
        )
      )
      .for('update');
    if (!queue) return 'stale';
    const guard = and(
      eq(security_findings.id, claim.findingId),
      or(
        isNull(security_findings.analysis_status),
        eq(security_findings.analysis_status, 'pending')
      ),
      or(
        isNull(security_findings.ignored_reason),
        not(like(security_findings.ignored_reason, SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN))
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
        analysis_status: 'pending',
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
        like(security_findings.ignored_reason, SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN),
        inArray(security_findings.analysis_status, ['pending', 'running']),
        sql`EXISTS (
          SELECT 1
          FROM ${security_analysis_queue}
          WHERE ${security_analysis_queue.finding_id} = ${security_findings.id}
            AND ${security_analysis_queue.claim_token} = ${params.claimToken}
            AND ${security_analysis_queue.queue_status} IN (${queueStatusSql('pending')}, ${queueStatusSql('running')})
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
        eq(security_findings.analysis_status, 'pending'),
        sql`NOT EXISTS (
          SELECT 1
          FROM ${security_analysis_queue}
          WHERE ${security_analysis_queue.finding_id} = ${security_findings.id}
            AND ${security_analysis_queue.queue_status} IN (${queueStatusSql('pending')}, ${queueStatusSql('running')})
        )`
      )
    );
}

export async function reconcileStaleAnalysisQueueRows(db: WorkerDb): Promise<{
  requeuedPendingCount: number;
  failedRunningCount: number;
}> {
  const failedProjection = projectFindingAnalysisStatus('failed', 'START_CALL_AMBIGUOUS');
  const queuedProjection = projectFindingAnalysisStatus('queued');
  const lostRunningProjection = projectFindingAnalysisStatus('failed', 'RUN_LOST');

  // A pending claim that reached prepare must be settled, not sent again.
  await db.execute(sql`
    WITH unconfirmed_rows AS (
      UPDATE security_analysis_queue
      SET
        queue_status = ${queueStatusSql('failed')},
        attempt_count = attempt_count + 1,
        next_retry_at = NULL,
        updated_at = now()
      WHERE queue_status = ${queueStatusSql('pending')}
        AND claimed_at <= now() - interval '15 minutes'
        AND failure_code = 'START_CALL_AMBIGUOUS'
        AND last_error_redacted = ${UNCONFIRMED_SESSION_REGISTRATION_MESSAGE}
      RETURNING finding_id
    )
    UPDATE security_findings
    SET
      analysis_status = ${failedProjection},
      analysis_error = ${UNCONFIRMED_SESSION_REGISTRATION_MESSAGE},
      analysis_completed_at = now(),
      updated_at = now()
    WHERE id IN (SELECT finding_id FROM unconfirmed_rows)
      AND ${ignoredReasonGuard}
  `);

  const requeuedPending = await db.execute<{ id: string }>(sql`
    WITH requeued_rows AS (
      UPDATE security_analysis_queue
      SET
        queue_status = ${queueStatusSql('queued')},
        claim_token = NULL,
        claimed_at = NULL,
        claimed_by_job_id = NULL,
        failure_code = NULL,
        last_error_redacted = NULL,
        next_retry_at = NULL,
        updated_at = now()
      WHERE queue_status = ${queueStatusSql('pending')}
        AND claimed_at <= now() - interval '15 minutes'
        AND (
          failure_code IS DISTINCT FROM 'START_CALL_AMBIGUOUS'
          OR last_error_redacted IS DISTINCT FROM ${UNCONFIRMED_SESSION_REGISTRATION_MESSAGE}
        )
      RETURNING finding_id
    )
    UPDATE security_findings
    SET
      analysis_status = ${queuedProjection},
      updated_at = now()
    WHERE id IN (SELECT finding_id FROM requeued_rows)
    RETURNING id
  `);

  const failedRunning = await db.execute<{ id: string }>(sql`
    WITH failed_rows AS (
      UPDATE security_analysis_queue
      SET
        queue_status = ${queueStatusSql('failed')},
        failure_code = 'RUN_LOST',
        last_error_redacted = 'Automated stale running reconciliation',
        updated_at = now()
      WHERE queue_status = ${queueStatusSql('running')}
        AND updated_at <= now() - interval '2 hours'
      RETURNING finding_id
    ),
    finding_update AS (
      UPDATE security_findings
      SET
        analysis_status = ${lostRunningProjection},
        analysis_error = CASE
          WHEN analysis_status = 'failed' AND analysis_error IS NOT NULL THEN analysis_error
          ELSE 'Analysis run lost during stale-row reconciliation'
        END,
        analysis_completed_at = coalesce(analysis_completed_at, now()),
        updated_at = now()
      WHERE id IN (SELECT finding_id FROM failed_rows)
        AND ${ignoredReasonGuard}
      RETURNING id
    )
    SELECT finding_id AS id FROM failed_rows
  `);

  return {
    requeuedPendingCount: requeuedPending.rows.length,
    failedRunningCount: failedRunning.rows.length,
  };
}
