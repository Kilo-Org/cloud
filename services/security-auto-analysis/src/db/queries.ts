import type { WorkerDb } from '@kilocode/db/client';
import {
  security_analysis_queue,
  security_analysis_owner_state,
  security_findings,
  agent_configs,
  kilocode_users,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { and, asc, count, eq, inArray, isNull, lte, not, like, or, sql } from 'drizzle-orm';
import { UNCONFIRMED_SESSION_REGISTRATION_MESSAGE } from '@kilocode/worker-utils/cloud-agent-next-client';
import { z } from 'zod';
import type {
  ActorResolutionMode,
  QueueOwner,
  SecurityAgentConfig,
  SecurityFindingAnalysis,
} from '../types.js';
import {
  AUTO_ANALYSIS_OWNER_CAP,
  DEFAULT_SECURITY_AGENT_CONFIG,
  SecurityAgentConfigSchema,
  SECURITY_ANALYSIS_OWNER_CAP,
} from '../types.js';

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
  let configValue: unknown = config;

  if (typeof configValue === 'string') {
    try {
      configValue = JSON.parse(configValue);
    } catch {
      configValue = {};
    }
  }

  const parsed = SecurityAgentConfigSchema.partial().safeParse(configValue ?? {});
  if (!parsed.success) {
    return DEFAULT_SECURITY_AGENT_CONFIG;
  }

  const resolvedConfig: SecurityAgentConfig = {
    ...DEFAULT_SECURITY_AGENT_CONFIG,
    ...parsed.data,
  };

  // Preserve legacy unified model fallback instead of masking it with split model defaults.
  if (parsed.data.model_slug !== undefined) {
    if (parsed.data.triage_model_slug === undefined) {
      resolvedConfig.triage_model_slug = undefined;
    }
    if (parsed.data.analysis_model_slug === undefined) {
      resolvedConfig.analysis_model_slug = undefined;
    }
  }

  resolvedConfig.remediation_model_slug =
    parsed.data.remediation_model_slug ??
    parsed.data.analysis_model_slug ??
    parsed.data.model_slug ??
    DEFAULT_SECURITY_AGENT_CONFIG.remediation_model_slug;

  return resolvedConfig;
}

function ownerWhereQueue(owner: QueueOwner) {
  return owner.type === 'org'
    ? eq(security_analysis_queue.owned_by_organization_id, owner.id)
    : eq(security_analysis_queue.owned_by_user_id, owner.id);
}

function ownerWhereFindings(owner: QueueOwner) {
  return owner.type === 'org'
    ? eq(security_findings.owned_by_organization_id, owner.id)
    : eq(security_findings.owned_by_user_id, owner.id);
}

function ownerWhereOwnerState(owner: QueueOwner) {
  return owner.type === 'org'
    ? eq(security_analysis_owner_state.owned_by_organization_id, owner.id)
    : eq(security_analysis_owner_state.owned_by_user_id, owner.id);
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

export async function discoverDueOwners(db: WorkerDb, limit: number): Promise<QueueOwner[]> {
  const rows = await db
    .selectDistinct({
      owned_by_organization_id: security_analysis_queue.owned_by_organization_id,
      owned_by_user_id: security_analysis_queue.owned_by_user_id,
    })
    .from(security_analysis_queue)
    .leftJoin(
      security_analysis_owner_state,
      or(
        and(
          sql`${security_analysis_queue.owned_by_organization_id} IS NOT NULL`,
          eq(
            security_analysis_queue.owned_by_organization_id,
            security_analysis_owner_state.owned_by_organization_id
          )
        ),
        and(
          sql`${security_analysis_queue.owned_by_user_id} IS NOT NULL`,
          eq(
            security_analysis_queue.owned_by_user_id,
            security_analysis_owner_state.owned_by_user_id
          )
        )
      )
    )
    .where(
      and(
        eq(security_analysis_queue.queue_status, 'queued'),
        lte(
          sql`coalesce(${security_analysis_queue.next_retry_at}, '-infinity'::timestamptz)`,
          sql`now()`
        ),
        or(
          isNull(security_analysis_owner_state.blocked_until),
          lte(security_analysis_owner_state.blocked_until, sql`now()`)
        )
      )
    )
    .orderBy(
      asc(security_analysis_queue.owned_by_organization_id),
      asc(security_analysis_queue.owned_by_user_id)
    )
    .limit(limit);

  const owners: QueueOwner[] = [];
  for (const row of rows) {
    if (row.owned_by_organization_id) {
      owners.push({ type: 'org', id: row.owned_by_organization_id });
    } else if (row.owned_by_user_id) {
      owners.push({ type: 'user', id: row.owned_by_user_id });
    }
  }
  return owners;
}

export async function claimRowsForOwner(
  db: WorkerDb,
  params: { owner: QueueOwner; jobId: string; maxPerOwner: number }
): Promise<ClaimRowsForOwnerResult> {
  const orgId = params.owner.type === 'org' ? params.owner.id : null;
  const userId = params.owner.type === 'user' ? params.owner.id : null;

  return db.transaction(async tx => {
    await tx
      .insert(security_analysis_owner_state)
      .values({
        owned_by_organization_id: orgId,
        owned_by_user_id: userId,
      })
      .onConflictDoNothing();

    const stateRows = await tx
      .select({
        blocked_until: security_analysis_owner_state.blocked_until,
        auto_analysis_enabled_at: security_analysis_owner_state.auto_analysis_enabled_at,
      })
      .from(security_analysis_owner_state)
      .where(ownerWhereOwnerState(params.owner))
      .for('update')
      .limit(1);

    const state = stateRows[0] ?? { blocked_until: null, auto_analysis_enabled_at: null };

    const blocked =
      state.blocked_until !== null && Number.isFinite(Date.parse(state.blocked_until))
        ? Date.parse(state.blocked_until) > Date.now()
        : false;

    const configRows = await tx
      .select({
        config: agent_configs.config,
        is_enabled: agent_configs.is_enabled,
      })
      .from(agent_configs)
      .where(
        and(
          eq(agent_configs.agent_type, 'security_scan'),
          eq(agent_configs.platform, 'github'),
          params.owner.type === 'org'
            ? eq(agent_configs.owned_by_organization_id, params.owner.id)
            : eq(agent_configs.owned_by_user_id, params.owner.id)
        )
      )
      .limit(1);

    const parsedConfig = parseSecurityConfig(configRows[0]?.config);
    const isAgentEnabled = configRows[0]?.is_enabled ?? false;

    const emptyResult: ClaimRowsForOwnerResult = {
      rows: [],
      config: parsedConfig,
      isAgentEnabled,
      autoAnalysisEnabledAt: state.auto_analysis_enabled_at,
      blocked,
    };

    if (!isAgentEnabled || !parsedConfig.auto_analysis_enabled || blocked) {
      return emptyResult;
    }

    const [totalInflightResult] = await tx
      .select({ total: count() })
      .from(security_findings)
      .where(
        and(
          ownerWhereFindings(params.owner),
          inArray(security_findings.analysis_status, ['pending', 'running'])
        )
      );

    const [autoInflightResult] = await tx
      .select({ total: count() })
      .from(security_analysis_queue)
      .where(
        and(
          ownerWhereQueue(params.owner),
          inArray(security_analysis_queue.queue_status, ['pending', 'running'])
        )
      );

    const totalInflight = totalInflightResult?.total ?? 0;
    const autoInflight = autoInflightResult?.total ?? 0;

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
        WHERE queue_status = 'queued'
          AND ${
            params.owner.type === 'org'
              ? sql`owned_by_organization_id = ${orgId}::uuid`
              : sql`owned_by_user_id = ${userId}`
          }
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
      autoAnalysisEnabledAt: state.auto_analysis_enabled_at,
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
        WHEN ${params.status} = 'queued' THEN NULL
        ELSE claimed_at
      END,
      claimed_by_job_id = CASE
        WHEN ${params.status} = 'queued' THEN NULL
        ELSE claimed_by_job_id
      END,
      claim_token = CASE
        WHEN ${params.status} = 'queued' THEN NULL
        ELSE claim_token
      END,
      updated_at = now()
    WHERE id = ${params.rowId}::uuid
      AND queue_status = 'pending'
      AND claim_token = ${params.claimToken}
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
      AND queue_status = 'pending'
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
      if (queue.status === 'running' || finding.analysisStatus === 'running') {
        return { status: 'launch-started' };
      }
      if (
        queue.status !== 'pending' ||
        (finding.analysisStatus !== null && finding.analysisStatus !== 'pending')
      ) {
        return { status: 'no-op' };
      }
    } else if (queue.status !== 'running' || finding.analysisStatus !== 'running') {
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
    status: 'running' | 'completed' | 'failed';
    failureCode: string | null;
    errorMessage: string | null;
  }
): Promise<void> {
  await db.execute(sql`
    UPDATE security_analysis_queue
    SET
      queue_status = ${params.status},
      failure_code = ${params.failureCode},
      last_error_redacted = ${params.errorMessage},
      updated_at = now()
    WHERE finding_id = ${params.findingId}::uuid
      AND claim_token = ${params.claimToken}
      AND queue_status = 'pending'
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

// Matches the web app's 'security-scan' bot type in apps/web/src/lib/bot-users/types.ts.
const SECURITY_SCAN_BOT_DISPLAY_NAME = 'Security Scan Bot';
const BOT_AVATAR_PLACEHOLDER =
  'data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iNDgiIGhlaWdodD0iNDgiIHZpZXdCb3g9IjAgMCA0OCA0OCIgZmlsbD0ibm9uZSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48Y2lyY2xlIGN4PSIyNCIgY3k9IjI0IiByPSIyNCIgZmlsbD0iIzY2NjY2NiIvPjwvc3ZnPg==';

export function securityScanBotUserId(organizationId: string): string {
  return `bot-security-scan-${organizationId}`;
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

async function selectSecurityScanBot(db: WorkerDb, botId: string) {
  const [row] = await db
    .select({
      id: kilocode_users.id,
      is_bot: kilocode_users.is_bot,
      api_token_pepper: kilocode_users.api_token_pepper,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, botId))
    .limit(1);
  return row;
}

/**
 * Returns the organization's Security Scan Bot, creating the user and its
 * `member` membership when absent, so organization-owned automatic work is
 * attributed and charged to the bot instead of a human member. Returns null
 * when the organization is missing or deleted, the bot is blocked, its id is
 * held by a non-bot user, or its membership has a role other than `member`.
 */
export async function ensureSecurityScanBotUser(
  db: WorkerDb,
  organizationId: string
): Promise<ActorUser | null> {
  const [organization] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
    .limit(1);
  if (!organization) return null;

  const botId = securityScanBotUserId(organizationId);
  let bot = await selectSecurityScanBot(db, botId);

  if (!bot) {
    await db
      .insert(kilocode_users)
      .values({
        id: botId,
        google_user_email: `security-scan-bot-${organizationId}@kilocode.internal`,
        google_user_name: SECURITY_SCAN_BOT_DISPLAY_NAME,
        google_user_image_url: BOT_AVATAR_PLACEHOLDER,
        stripe_customer_id: `bot_stripe_${randomHex(8)}`,
        is_bot: true,
        is_admin: false,
        auto_top_up_enabled: false,
        api_token_pepper: randomHex(32),
      })
      .onConflictDoNothing({ target: kilocode_users.id });
    bot = await selectSecurityScanBot(db, botId);
  }

  if (!bot || !bot.is_bot || bot.blocked_at !== null || bot.blocked_reason !== null) {
    return null;
  }

  if (bot.api_token_pepper === null) {
    await db
      .update(kilocode_users)
      .set({ api_token_pepper: randomHex(32) })
      .where(and(eq(kilocode_users.id, botId), isNull(kilocode_users.api_token_pepper)));
    bot = await selectSecurityScanBot(db, botId);
    if (!bot?.api_token_pepper) return null;
  }

  const [membership] = await db
    .select({ role: organization_memberships.role })
    .from(organization_memberships)
    .where(
      and(
        eq(organization_memberships.organization_id, organizationId),
        eq(organization_memberships.kilo_user_id, botId)
      )
    )
    .limit(1);
  if (membership) {
    // Runtime admission accepts only an owner, admin or member; refuse any
    // other role rather than silently changing it.
    if (membership.role !== 'member') return null;
  } else {
    await db
      .insert(organization_memberships)
      .values({ organization_id: organizationId, kilo_user_id: botId, role: 'member' })
      .onConflictDoNothing({
        target: [organization_memberships.organization_id, organization_memberships.kilo_user_id],
      });
  }

  return {
    id: bot.id,
    name: SECURITY_SCAN_BOT_DISPLAY_NAME,
    api_token_pepper: bot.api_token_pepper,
  };
}

/**
 * Resolves the user that automatic analysis and remediation run as. A personal
 * owner runs as themselves; an organization runs as its Security Scan Bot.
 */
export async function resolveAutoAnalysisActor(
  db: WorkerDb,
  owner: QueueOwner
): Promise<{ user: ActorUser; mode: ActorResolutionMode } | null> {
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

  const bot = await ensureSecurityScanBotUser(db, owner.id);
  return bot ? { user: bot, mode: 'organization_bot' } : null;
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
    .select({
      id: security_findings.id,
      platform_integration_id: security_findings.platform_integration_id,
      repo_full_name: security_findings.repo_full_name,
      provider_repository_id: security_findings.provider_repository_id,
      source: security_findings.source,
      source_id: security_findings.source_id,
      created_at: security_findings.created_at,
      status: security_findings.status,
      severity: security_findings.severity,
      package_name: security_findings.package_name,
      package_ecosystem: security_findings.package_ecosystem,
      dependency_scope: security_findings.dependency_scope,
      cve_id: security_findings.cve_id,
      ghsa_id: security_findings.ghsa_id,
      cwe_ids: security_findings.cwe_ids,
      cvss_score: security_findings.cvss_score,
      dependabot_html_url: security_findings.dependabot_html_url,
      title: security_findings.title,
      description: security_findings.description,
      vulnerable_version_range: security_findings.vulnerable_version_range,
      patched_version: security_findings.patched_version,
      manifest_path: security_findings.manifest_path,
      first_detected_at: security_findings.first_detected_at,
      fixed_at: security_findings.fixed_at,
      sla_due_at: security_findings.sla_due_at,
      raw_data: security_findings.raw_data,
      last_synced_at: security_findings.last_synced_at,
      analysis_status: security_findings.analysis_status,
      analysis: security_findings.analysis,
      analysis_started_at: security_findings.analysis_started_at,
      analysis_completed_at: security_findings.analysis_completed_at,
      session_id: security_findings.session_id,
      cli_session_id: security_findings.cli_session_id,
      ignored_reason: security_findings.ignored_reason,
      owned_by_organization_id: security_findings.owned_by_organization_id,
      owned_by_user_id: security_findings.owned_by_user_id,
    })
    .from(security_findings)
    .where(eq(security_findings.id, findingId))
    .limit(1);

  return rows[0] ?? null;
}

export type SecurityFindingRecord = NonNullable<Awaited<ReturnType<typeof getSecurityFindingById>>>;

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
        like(security_findings.ignored_reason, 'superseded:%'),
        inArray(security_findings.analysis_status, ['pending', 'running']),
        sql`EXISTS (
          SELECT 1
          FROM ${security_analysis_queue}
          WHERE ${security_analysis_queue.finding_id} = ${security_findings.id}
            AND ${security_analysis_queue.claim_token} = ${params.claimToken}
            AND ${security_analysis_queue.queue_status} IN ('pending', 'running')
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
            AND ${security_analysis_queue.queue_status} IN ('pending', 'running')
        )`
      )
    );
}

export async function reconcileStaleAnalysisQueueRows(db: WorkerDb): Promise<{
  requeuedPendingCount: number;
  failedRunningCount: number;
}> {
  await db.execute(sql`
    UPDATE security_analysis_queue
    SET
      queue_status = security_findings.analysis_status,
      failure_code = CASE
        WHEN security_findings.analysis_status = 'completed' THEN NULL
        ELSE security_analysis_queue.failure_code
      END,
      last_error_redacted = CASE
        WHEN security_findings.analysis_status = 'completed' THEN NULL
        ELSE security_analysis_queue.last_error_redacted
      END,
      updated_at = now()
    FROM security_findings
    WHERE security_analysis_queue.finding_id = security_findings.id
      AND security_analysis_queue.queue_status = 'pending'
      AND security_analysis_queue.claimed_at <= now() - interval '15 minutes'
      AND security_findings.analysis_status IN ('completed', 'failed', 'running')
  `);

  // A pending claim that reached prepare must be settled, not sent again.
  await db.execute(sql`
    WITH unconfirmed_rows AS (
      UPDATE security_analysis_queue
      SET
        queue_status = 'failed',
        attempt_count = attempt_count + 1,
        next_retry_at = NULL,
        updated_at = now()
      WHERE queue_status = 'pending'
        AND claimed_at <= now() - interval '15 minutes'
        AND failure_code = 'START_CALL_AMBIGUOUS'
        AND last_error_redacted = ${UNCONFIRMED_SESSION_REGISTRATION_MESSAGE}
      RETURNING finding_id
    )
    UPDATE security_findings
    SET
      analysis_status = 'failed',
      analysis_error = ${UNCONFIRMED_SESSION_REGISTRATION_MESSAGE},
      analysis_completed_at = now(),
      updated_at = now()
    WHERE id IN (SELECT finding_id FROM unconfirmed_rows)
      AND analysis_status = 'pending'
  `);

  const requeuedPending = await db.execute<{ id: string }>(sql`
    WITH requeued_rows AS (
      UPDATE security_analysis_queue
      SET
        queue_status = 'queued',
        claim_token = NULL,
        claimed_at = NULL,
        claimed_by_job_id = NULL,
        failure_code = NULL,
        last_error_redacted = NULL,
        next_retry_at = NULL,
        updated_at = now()
      WHERE queue_status = 'pending'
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

  await db.execute(sql`
    UPDATE security_analysis_queue
    SET
      queue_status = security_findings.analysis_status,
      failure_code = CASE
        WHEN security_findings.analysis_status = 'completed' THEN NULL
        ELSE security_analysis_queue.failure_code
      END,
      last_error_redacted = CASE
        WHEN security_findings.analysis_status = 'completed' THEN NULL
        ELSE security_analysis_queue.last_error_redacted
      END,
      updated_at = now()
    FROM security_findings
    WHERE security_analysis_queue.finding_id = security_findings.id
      AND security_analysis_queue.queue_status = 'running'
      AND security_analysis_queue.updated_at <= now() - interval '2 hours'
      AND security_findings.analysis_status IN ('completed', 'failed')
  `);

  const failedRunning = await db.execute<{ id: string }>(sql`
    WITH failed_rows AS (
      UPDATE security_analysis_queue
      SET
        queue_status = 'failed',
        failure_code = 'RUN_LOST',
        last_error_redacted = 'Automated stale running reconciliation',
        updated_at = now()
      FROM security_findings
      WHERE security_analysis_queue.finding_id = security_findings.id
        AND security_analysis_queue.queue_status = 'running'
        AND security_analysis_queue.updated_at <= now() - interval '2 hours'
        AND security_findings.analysis_status = 'running'
      RETURNING security_analysis_queue.finding_id
    )
    UPDATE security_findings
    SET
      analysis_status = 'failed',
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
