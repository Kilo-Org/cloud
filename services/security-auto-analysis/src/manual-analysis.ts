import { randomUUID } from 'crypto';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  isTerminalSecurityAgentCommandTransitionOutcome,
  markSecurityAgentCommandRetriesExhausted,
  requireSecurityAgentCommandTransitionOrTerminal,
  transitionSecurityAgentCommandWithCurrentState,
  type SecurityAgentCommandTransitionOutcome,
} from '@kilocode/db';
import {
  security_audit_log,
  security_analysis_owner_state,
  type SecurityAgentCommand,
} from '@kilocode/db/schema';
import { SecurityAuditLogAction } from '@kilocode/db/schema-types';
import { findEffectiveOrganizationMemberRole } from '@kilocode/worker-utils/organization-membership';
import { resolveRuntimeEnvironment } from '@kilocode/worker-utils/runtime-authorization-contract';
import { eq, sql } from 'drizzle-orm';
import {
  ensureManualAnalysisQueueRow,
  getAnalysisActorById,
  getSecurityAgentConfigForOwner,
  getSecurityFindingById,
  prepareActiveAnalysisRestart,
  releaseOrphanedStartReservation,
  settlePreparedActiveRestartClaim,
  transitionManualAnalysisQueueFromStart,
  type SecurityFindingRecord,
} from './db/queries.js';
import { transitionAnalysisStartLifecycle } from './analysis-start-lifecycle.js';
import { GitHubEgressRouteError } from './github-egress.js';
import { gitTokenReadAuth } from './git-token-rpc-auth.js';
import { InsufficientCreditsError, startSecurityAnalysis } from './launch.js';
import { readSecurityAutoAnalysisSecret } from './secrets';
import { interruptAnalysisCloudAgentSession } from './session-interrupt.js';
import { extractQueueTraceContext, traceLogFields, type TraceContext } from './trace.js';
import { generateControlToken } from './token.js';
import {
  RetryableGitHubRepositoryError,
  resolveFindingRepository,
  type FindingRepositoryResolution,
} from './repository-identity.js';
import {
  findingMatchesOwner,
  resolveSecurityAgentModels,
  SECURITY_ANALYSIS_OWNER_CAP,
  type QueueOwner,
} from './types.js';

import {
  ManualAnalysisStartCommandSchema,
  ManualAnalysisStartRequestSchema,
  type ManualAnalysisStartCommand,
} from '@kilocode/worker-utils/security-auto-analysis-policy';

export { ManualAnalysisStartCommandSchema, ManualAnalysisStartRequestSchema };
export type { ManualAnalysisStartCommand };

/**
 * Deliveries a manual start command may take. The `security-manual-analysis-command-queue`
 * consumer in wrangler.jsonc allows `max_retries: 3`, so the last delivery the handler sees
 * is attempt `max_retries + 1`; the exhaustion path below relies on that equality to settle
 * the command instead of retrying it into the dead letter queue. manual-analysis.test.ts
 * reads wrangler.jsonc and fails when the two drift apart.
 */
export const MANUAL_ANALYSIS_COMMAND_MAX_ATTEMPTS = 4;

/**
 * Backoff for a replayed start: 30s, 60s, then 120s, capped there. Without it the deliveries
 * are consumed back to back and the whole budget settles within seconds although the reason
 * for the replay (an admission read that could not decide) is transient.
 */
function manualAnalysisRetryDelaySeconds(attempts: number): number {
  const baseDelaySeconds = 30;
  const maxDelaySeconds = 120;
  return Math.min(maxDelaySeconds, baseDelaySeconds * 2 ** Math.max(0, attempts - 1));
}

/**
 * A manual start whose credit admission read could not decide. Nothing is
 * written for it: the queue row keeps this command's claim and the finding
 * keeps its pending reservation, so the consumer's retry replays the same
 * command payload with the same parameters.
 */
export class RetryableManualAnalysisStartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryableManualAnalysisStartError';
  }
}

function commandOwner(command: ManualAnalysisStartCommand): QueueOwner {
  return command.owner.organizationId
    ? { type: 'org', id: command.owner.organizationId }
    : { type: 'user', id: command.owner.userId ?? command.actorUserId };
}

type ManualAnalysisRepository = { token: string; githubRepo: string };

/**
 * A finding with an immutable repository ID is resolved by that ID; only older rows without
 * one keep the name-based token lookup.
 */
async function resolveManualAnalysisRepository(
  env: CloudflareEnv,
  db: WorkerDb,
  finding: SecurityFindingRecord,
  actorUserId: string,
  owner: QueueOwner,
  ctx: ExecutionContext | undefined
): Promise<ManualAnalysisRepository | null> {
  const orgId = owner.type === 'org' ? owner.id : undefined;
  if (finding.provider_repository_id) {
    let resolved: FindingRepositoryResolution;
    try {
      resolved = await resolveFindingRepository({
        env,
        db,
        providerRepositoryId: finding.provider_repository_id,
        userId: actorUserId,
        orgId,
        expectedIntegrationId: finding.platform_integration_id,
        ctx,
      });
    } catch (error) {
      if (
        error instanceof RetryableGitHubRepositoryError ||
        error instanceof GitHubEgressRouteError
      ) {
        throw new RetryableManualAnalysisStartError(error.message);
      }
      throw error;
    }
    return resolved.status === 'ok'
      ? { token: resolved.token, githubRepo: resolved.fullName }
      : null;
  }
  const request = {
    githubRepo: finding.repo_full_name,
    userId: actorUserId,
    orgId,
    ...(finding.platform_integration_id
      ? { expectedIntegrationId: finding.platform_integration_id }
      : {}),
  };
  const auth = await gitTokenReadAuth(env, ctx);
  const lookup = await (auth === undefined
    ? env.GIT_TOKEN_SERVICE.getTokenForRepo(request)
    : env.GIT_TOKEN_SERVICE.getTokenForRepo(request, auth));
  return lookup.success ? { token: lookup.token, githubRepo: finding.repo_full_name } : null;
}

/**
 * Repository, owner config, and secrets are independent lookups against separate backends, so
 * they run concurrently once admission and actor checks complete. `allSettled` keeps a failure
 * in one lookup from becoming an unhandled rejection while this helper applies its precedence:
 * retryable repository failures replay until the final attempt, exhausted or missing repository
 * lookups settle the claim and release any orphaned reservation, and config or secret failures
 * rethrow.
 */
export async function resolveManualAnalysisPrerequisites(params: {
  env: CloudflareEnv;
  db: WorkerDb;
  finding: SecurityFindingRecord;
  actorUserId: string;
  owner: QueueOwner;
  ctx?: ExecutionContext;
  isFinalAttempt: boolean;
  settleRepositoryFailure: (params: {
    failureCode: 'TEMP_TOKEN_FAILURE' | 'GITHUB_TOKEN_UNAVAILABLE';
    errorMessage: string;
  }) => Promise<void>;
}): Promise<
  | { status: 'failed'; resultCode: 'TEMP_TOKEN_FAILURE' }
  | { status: 'token-missing' }
  | {
      status: 'ready';
      repository: ManualAnalysisRepository;
      config: Awaited<ReturnType<typeof getSecurityAgentConfigForOwner>>;
      nextAuthSecret: string;
      callbackTokenSecret: string | undefined;
    }
> {
  const readCallbackToken =
    params.env.ENVIRONMENT === 'development'
      ? readSecurityAutoAnalysisSecret(params.env, 'CALLBACK_TOKEN_SECRET', params.ctx)
      : undefined;
  const [repository, config, nextAuthSecret, callbackTokenSecret] = await Promise.allSettled([
    resolveManualAnalysisRepository(
      params.env,
      params.db,
      params.finding,
      params.actorUserId,
      params.owner,
      params.ctx
    ),
    getSecurityAgentConfigForOwner(params.db, params.owner),
    readSecurityAutoAnalysisSecret(params.env, 'NEXTAUTH_SECRET', params.ctx),
    readCallbackToken,
  ]);
  if (repository.status === 'rejected') {
    const error: unknown = repository.reason;
    if (!(error instanceof RetryableManualAnalysisStartError) || !params.isFinalAttempt) {
      throw error;
    }
    await params.settleRepositoryFailure({
      failureCode: 'TEMP_TOKEN_FAILURE',
      errorMessage: error.message,
    });
    await releaseOrphanedStartReservation(params.db, params.finding.id);
    return { status: 'failed', resultCode: 'TEMP_TOKEN_FAILURE' };
  }
  const resolvedRepository = repository.value;
  if (!resolvedRepository) {
    await params.settleRepositoryFailure({
      failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
      errorMessage: 'GitHub token unavailable',
    });
    await releaseOrphanedStartReservation(params.db, params.finding.id);
    return { status: 'token-missing' };
  }
  if (config.status === 'rejected') throw config.reason;
  if (nextAuthSecret.status === 'rejected') throw nextAuthSecret.reason;
  if (callbackTokenSecret.status === 'rejected') throw callbackTokenSecret.reason;
  return {
    status: 'ready',
    repository: resolvedRepository,
    config: config.value,
    nextAuthSecret: nextAuthSecret.value,
    callbackTokenSecret: callbackTokenSecret.value,
  };
}

export async function processManualAnalysisStart(params: {
  db: WorkerDb;
  env: CloudflareEnv;
  command: ManualAnalysisStartCommand;
  /**
   * Whether this delivery is the last one the consumer's attempt budget
   * allows. A start that could not decide is replayed through the command
   * message until then, and settled as failed on the final delivery.
   */
  isFinalAttempt: boolean;
  ctx?: ExecutionContext;
  trace?: TraceContext;
}): Promise<{
  status:
    | 'started'
    | 'duplicate'
    | 'owner-cap'
    | 'finding-missing'
    | 'actor-missing'
    | 'token-missing'
    | 'failed';
  resultCode?: string;
}> {
  const owner = commandOwner(params.command);
  const finding = await getSecurityFindingById(params.db, params.command.findingId);
  if (!finding || !findingMatchesOwner(finding, owner)) {
    return { status: 'finding-missing' };
  }
  const isActiveRestart = params.command.restartActive === true;
  if (!finding.platform_integration_id) {
    // The command has no launch path; clear the pending admission state.
    await releaseOrphanedStartReservation(params.db, finding.id);
    return { status: 'token-missing' };
  }
  let preReserved = false;
  if (!isActiveRestart) {
    // Admission decision under the per-owner lock (the same
    // `security_analysis_owner_state` row the scheduled claim path locks).
    // A finding already `pending` carries the web's admission reservation, so
    // its slot is already counted at reservation time and the count here must
    // not include it again.
    const admission = await params.db.transaction(async tx => {
      const ownerWhere =
        owner.type === 'org'
          ? eq(security_analysis_owner_state.owned_by_organization_id, owner.id)
          : eq(security_analysis_owner_state.owned_by_user_id, owner.id);
      const ownerValues =
        owner.type === 'org'
          ? { owned_by_organization_id: owner.id, owned_by_user_id: null }
          : { owned_by_organization_id: null, owned_by_user_id: owner.id };
      // Lock first; the owner-state row is only created on the cold path so
      // the claiming hot path performs no speculative write.
      const lockOwnerState = () =>
        tx
          .select({ id: security_analysis_owner_state.id })
          .from(security_analysis_owner_state)
          .where(ownerWhere)
          .for('update')
          .limit(1);
      const lockedState = await lockOwnerState();
      if (lockedState.length === 0) {
        await tx.insert(security_analysis_owner_state).values(ownerValues).onConflictDoNothing();
        await lockOwnerState();
      }

      // Under READ COMMITTED the owner-state FOR UPDATE above must stay a
      // separate statement before reading any other table so the lock wait
      // completes before this statement takes its snapshot. After that, fold
      // finding eligibility, the disjoint partial-index-friendly inflight
      // count arms, and the conditional lease update into one round trip.
      const ownerFindingMatch =
        owner.type === 'org'
          ? sql`f.owned_by_organization_id = ${owner.id}::uuid`
          : sql`f.owned_by_user_id = ${owner.id}`;
      const ownerQueueMatch =
        owner.type === 'org'
          ? sql`q.owned_by_organization_id = ${owner.id}::uuid`
          : sql`q.owned_by_user_id = ${owner.id}`;
      const admissionResult = await tx.execute<{
        kind: 'not_eligible' | 'in_progress' | 'pre_reserved' | 'owner_cap' | 'leased';
      }>(sql`
        WITH finding_status AS (
          SELECT status, analysis_status
          FROM security_findings
          WHERE id = ${params.command.findingId}::uuid
          LIMIT 1
        ),
        decision AS (
          SELECT
            CASE
              WHEN EXISTS (
                SELECT 1 FROM finding_status WHERE status <> 'open'
              ) THEN 'not_eligible'
              WHEN EXISTS (
                SELECT 1 FROM finding_status WHERE analysis_status = 'running'
              ) THEN 'in_progress'
              WHEN EXISTS (
                SELECT 1 FROM finding_status WHERE analysis_status = 'pending'
              ) THEN 'pre_reserved'
              ELSE 'candidate'
            END AS kind
        ),
        inflight AS (
          SELECT
            CASE
              WHEN (SELECT kind FROM decision) = 'candidate' THEN (
                (
                  SELECT count(*)::int
                  FROM security_findings f
                  WHERE ${ownerFindingMatch}
                    AND f.analysis_status IN ('pending', 'running')
                    AND f.id <> ${params.command.findingId}::uuid
                ) + (
                  SELECT count(*)::int
                  FROM security_analysis_queue q
                  INNER JOIN security_findings f ON f.id = q.finding_id
                  WHERE ${ownerQueueMatch}
                    AND ${ownerFindingMatch}
                    AND f.analysis_status IS NULL
                    AND q.queue_status IN ('pending', 'running')
                    AND q.finding_id <> ${params.command.findingId}::uuid
                )
              )
              ELSE 0
            END AS total
        ),
        lease AS (
          UPDATE security_findings
          SET
            analysis_status = 'pending',
            updated_at = now()
          WHERE id = ${params.command.findingId}::uuid
            AND status = 'open'
            AND (
              analysis_status IS NULL
              OR analysis_status = 'completed'
              OR analysis_status = 'failed'
            )
            AND (SELECT kind FROM decision) = 'candidate'
            AND (SELECT total FROM inflight) < ${SECURITY_ANALYSIS_OWNER_CAP}
          RETURNING id
        )
        SELECT
          CASE
            WHEN decision.kind <> 'candidate' THEN decision.kind
            WHEN inflight.total >= ${SECURITY_ANALYSIS_OWNER_CAP} THEN 'owner_cap'
            WHEN EXISTS (SELECT 1 FROM lease) THEN 'leased'
            ELSE 'in_progress'
          END AS kind
        FROM decision
        CROSS JOIN inflight
      `);
      return { kind: admissionResult.rows[0]?.kind ?? 'in_progress' };
    });

    if (admission.kind === 'owner_cap') {
      await releaseOrphanedStartReservation(params.db, finding.id);
      return { status: 'owner-cap' };
    }
    if (admission.kind === 'not_eligible') {
      await releaseOrphanedStartReservation(params.db, finding.id);
      return { status: 'finding-missing' };
    }
    if (admission.kind === 'in_progress') {
      return { status: 'duplicate' };
    }
    // Both `pre_reserved` (web admission) and `leased` (taken here) leave the
    // finding `pending`; the lease step in `startSecurityAnalysis` must not
    // run again against that state.
    preReserved = true;
  }

  const actor = await getAnalysisActorById(params.db, params.command.actorUserId);
  if (!actor) {
    await releaseOrphanedStartReservation(params.db, finding.id);
    return { status: 'actor-missing' };
  }

  let claimToken: string;
  let repository: ManualAnalysisRepository;
  let config: Awaited<ReturnType<typeof getSecurityAgentConfigForOwner>>;
  let nextAuthSecret: string;
  let callbackTokenSecret: string | undefined;

  if (isActiveRestart) {
    const prerequisites = await resolveManualAnalysisPrerequisites({
      env: params.env,
      db: params.db,
      finding,
      actorUserId: actor.id,
      owner,
      ctx: params.ctx,
      isFinalAttempt: params.isFinalAttempt,
      // On a restart redelivery after `prepareActiveAnalysisRestart` moved the
      // queue row to `pending`, settle that command's claim on the final
      // delivery so stale reconciliation cannot requeue it to the scheduled
      // consumer. A first-delivery failure has no restart claim, so the active
      // run stays untouched.
      settleRepositoryFailure: async ({ failureCode, errorMessage }) => {
        await settlePreparedActiveRestartClaim(params.db, {
          findingId: finding.id,
          commandId: params.command.commandId,
          failureCode,
          errorMessage,
        });
      },
    });
    if (prerequisites.status !== 'ready') return prerequisites;
    repository = prerequisites.repository;
    config = prerequisites.config;
    nextAuthSecret = prerequisites.nextAuthSecret;
    callbackTokenSecret = prerequisites.callbackTokenSecret;

    const authToken = await generateControlToken(
      actor,
      nextAuthSecret,
      resolveRuntimeEnvironment(params.env.ENVIRONMENT),
      owner.type === 'org' ? owner.id : undefined
    );
    const restart = await prepareActiveAnalysisRestart(params.db, {
      findingId: finding.id,
      owner,
      commandId: params.command.commandId,
    });
    if (restart.status !== 'ready') return { status: 'duplicate' };

    claimToken = restart.claimToken;
    if (restart.oldCloudAgentSessionId) {
      await interruptAnalysisCloudAgentSession({
        env: params.env,
        authToken,
        cloudAgentSessionId: restart.oldCloudAgentSessionId,
        findingId: finding.id,
        commandId: params.command.commandId,
        trace: params.trace,
      });
    }
  } else {
    claimToken = randomUUID();
    // The job id is stable for the command, so a re-delivered command revives
    // the pending row its earlier delivery claimed instead of reading it as
    // another launch's duplicate.
    const jobId = `manual:${params.command.commandId}`;
    if (!(await ensureManualAnalysisQueueRow(params.db, { finding, claimToken, jobId }))) {
      return { status: 'duplicate' };
    }

    const prerequisites = await resolveManualAnalysisPrerequisites({
      env: params.env,
      db: params.db,
      finding,
      actorUserId: actor.id,
      owner,
      ctx: params.ctx,
      isFinalAttempt: params.isFinalAttempt,
      // The last allowed delivery gives up before launch. Settle the claim and
      // release the pending reservation so stale reconciliation cannot requeue
      // this manual request for scheduled auto-analysis.
      settleRepositoryFailure: async ({ failureCode, errorMessage }) => {
        await transitionManualAnalysisQueueFromStart(params.db, {
          findingId: finding.id,
          claimToken,
          status: 'failed',
          failureCode,
          errorMessage,
        });
      },
    });
    if (prerequisites.status !== 'ready') return prerequisites;
    repository = prerequisites.repository;
    config = prerequisites.config;
    nextAuthSecret = prerequisites.nextAuthSecret;
    callbackTokenSecret = prerequisites.callbackTokenSecret;
  }

  const resolvedModels = resolveSecurityAgentModels(config);
  const triageModel =
    params.command.requestedModels?.triageModel ??
    params.command.requestedModels?.model ??
    resolvedModels.triageModel;
  const analysisModel =
    params.command.requestedModels?.analysisModel ??
    params.command.requestedModels?.model ??
    resolvedModels.analysisModel;
  let result: Awaited<ReturnType<typeof startSecurityAnalysis>>;
  try {
    result = await startSecurityAnalysis({
      db: params.db,
      env: params.env,
      ctx: params.ctx,
      findingId: finding.id,
      finding,
      actorUser: actor,
      githubToken: repository.token,
      githubRepo: repository.githubRepo,
      triageModel,
      analysisModel,
      analysisMode: config.analysis_mode,
      nextAuthSecret,
      callbackTokenSecret,
      forceSandbox: isActiveRestart ? true : params.command.forceSandbox,
      retrySandboxOnly: isActiveRestart ? true : params.command.retrySandboxOnly,
      manualCommandId: params.command.commandId,
      preReserved: isActiveRestart ? false : preReserved,
      lifecycleClaim: {
        source: 'manual',
        findingId: finding.id,
        claimToken,
      },
      trace: params.trace,
    });
  } catch (error) {
    if (!(error instanceof InsufficientCreditsError)) throw error;

    await transitionAnalysisStartLifecycle(params.db, {
      claim: {
        source: 'manual',
        findingId: finding.id,
        claimToken,
      },
      outcome: {
        type: 'start-failed',
        errorMessage: error.message,
        queueStatus: 'failed',
        failureCode: 'INSUFFICIENT_CREDITS',
        incrementAttempt: false,
        nextRetryAt: null,
      },
    });
    return { status: 'failed', resultCode: 'INSUFFICIENT_CREDITS' };
  }
  if (!result.started) {
    if (result.failureNeedsLifecycleTransition) {
      if (result.failureCode === 'REQUEUE_TEMPORARY_PRECONDITION' && !params.isFinalAttempt) {
        // Keep this command's pending claim and reservation. If triage
        // finished before STS became unavailable, the next delivery reuses
        // the result already saved for this command.
        throw new RetryableManualAnalysisStartError(
          result.error ?? 'Security analysis start failed'
        );
      }
      // On a final REQUEUE_TEMPORARY_PRECONDITION delivery (or any other
      // failure needing a lifecycle transition), settle the row terminal so
      // stale-row reconciliation cannot hand it to the scheduled consumer.
      await transitionAnalysisStartLifecycle(params.db, {
        claim: {
          source: 'manual',
          findingId: finding.id,
          claimToken,
        },
        outcome: {
          type: 'start-failed',
          errorMessage: result.error ?? 'Security analysis start failed',
          queueStatus: 'failed',
          failureCode: result.failureCode ?? 'START_CALL_AMBIGUOUS',
          incrementAttempt: false,
          nextRetryAt: null,
        },
      });
    } else {
      await transitionManualAnalysisQueueFromStart(params.db, {
        findingId: finding.id,
        claimToken,
        status: 'failed',
        failureCode: result.failureCode ?? 'START_CALL_AMBIGUOUS',
        errorMessage: result.error ?? null,
      });
      await releaseOrphanedStartReservation(params.db, finding.id);
    }
    // The command settles with the same code the queue row recorded, so a
    // declared failure keeps its reason instead of collapsing into the generic
    // launch failure.
    return { status: 'failed', resultCode: result.failureCode ?? 'START_CALL_AMBIGUOUS' };
  }

  await params.db.insert(security_audit_log).values({
    owned_by_organization_id: finding.owned_by_organization_id,
    owned_by_user_id: finding.owned_by_user_id,
    actor_id: actor.id,
    actor_email: null,
    actor_name: null,
    action: SecurityAuditLogAction.FindingAnalysisStarted,
    resource_type: 'security_finding',
    resource_id: finding.id,
    metadata: {
      source: 'user',
      model: analysisModel,
      triageModel,
      analysisModel,
      analysisMode: config.analysis_mode,
      triageOnly: result.triageOnly ?? false,
      ...(isActiveRestart ? { restartActive: true } : {}),
    },
  });
  return {
    status: 'started',
    resultCode: isActiveRestart ? 'ANALYSIS_RESTART_STARTED' : undefined,
  };
}

function manualAnalysisCommandTerminalState(result: {
  status:
    | 'started'
    | 'duplicate'
    | 'owner-cap'
    | 'finding-missing'
    | 'actor-missing'
    | 'token-missing'
    | 'failed';
  resultCode?: string;
}): { status: 'succeeded' | 'failed' | 'no_op'; resultCode: string } {
  switch (result.status) {
    case 'started':
      return {
        status: 'succeeded',
        resultCode: result.resultCode ?? 'ANALYSIS_LAUNCH_STARTED',
      };
    case 'duplicate':
      return { status: 'no_op', resultCode: 'ALREADY_IN_PROGRESS' };
    case 'owner-cap':
      return { status: 'failed', resultCode: 'OWNER_CAP_REACHED' };
    case 'finding-missing':
      return { status: 'failed', resultCode: 'FINDING_UNAVAILABLE' };
    case 'actor-missing':
      return { status: 'failed', resultCode: 'ACTOR_RESOLUTION_FAILED' };
    case 'token-missing':
      return { status: 'failed', resultCode: 'GITHUB_TOKEN_UNAVAILABLE' };
    case 'failed':
      return { status: 'failed', resultCode: result.resultCode ?? 'ANALYSIS_LAUNCH_FAILED' };
  }
}

async function resolveAuthoritativeManualAnalysisCommand(
  db: WorkerDb,
  persisted: SecurityAgentCommand,
  message: ManualAnalysisStartCommand
): Promise<ManualAnalysisStartCommand | null> {
  if (persisted.command_type !== 'start_analysis') return null;
  if (typeof persisted.finding_id !== 'string' || persisted.finding_id.length === 0) return null;
  if (persisted.finding_id.toLowerCase() !== message.findingId.toLowerCase()) return null;

  const persistedMetadataActor =
    typeof persisted.result_metadata?.actorUserId === 'string' &&
    persisted.result_metadata.actorUserId.length > 0
      ? persisted.result_metadata.actorUserId
      : null;

  let persistedOwner: ManualAnalysisStartCommand['owner'];
  let persistedActorUserId: string;
  if (persisted.owned_by_organization_id && !persisted.owned_by_user_id) {
    if (
      message.owner.organizationId?.toLowerCase() !==
        persisted.owned_by_organization_id.toLowerCase() ||
      message.owner.userId !== undefined
    ) {
      return null;
    }
    if (persistedMetadataActor !== null) {
      if (persistedMetadataActor !== message.actorUserId) return null;
      persistedActorUserId = persistedMetadataActor;
    } else {
      // Pre-deploy in-flight org commands persisted no result_metadata.actorUserId:
      // verify effective organization membership (any role, including parent-org inheritance)
      // matching organizationMemberMutationProcedure, which enforces no role filter.
      const effectiveRole = await findEffectiveOrganizationMemberRole(db, {
        kiloUserId: message.actorUserId,
        organizationId: persisted.owned_by_organization_id,
      });
      if (effectiveRole === null) {
        return null;
      }
      persistedActorUserId = message.actorUserId;
    }
    persistedOwner = { organizationId: persisted.owned_by_organization_id };
  } else if (persisted.owned_by_user_id && !persisted.owned_by_organization_id) {
    if (
      message.owner.userId !== persisted.owned_by_user_id ||
      message.owner.organizationId !== undefined
    ) {
      return null;
    }
    if (persistedMetadataActor !== null && persistedMetadataActor !== persisted.owned_by_user_id) {
      return null;
    }
    if (message.actorUserId !== persisted.owned_by_user_id) {
      return null;
    }
    persistedOwner = { userId: persisted.owned_by_user_id };
    persistedActorUserId = persistedMetadataActor ?? persisted.owned_by_user_id;
  } else {
    return null;
  }

  return {
    ...message,
    commandId: persisted.id,
    findingId: persisted.finding_id,
    owner: persistedOwner,
    actorUserId: persistedActorUserId,
  };
}

export async function consumeManualAnalysisBatch(
  batch: MessageBatch<unknown>,
  env: CloudflareEnv,
  ctx?: ExecutionContext
): Promise<void> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 30_000 });
  for (const message of batch.messages) {
    const extracted = extractQueueTraceContext(message.body);
    const trace = extracted.trace;
    const parsed = ManualAnalysisStartCommandSchema.safeParse(extracted.body);
    if (!parsed.success) {
      console.error('Invalid manual security analysis command', {
        errors: parsed.error.issues,
        ...traceLogFields(trace),
      });
      message.ack();
      continue;
    }
    try {
      const running = await transitionSecurityAgentCommandWithCurrentState(db, {
        commandId: parsed.data.commandId,
        fromStatuses: ['accepted', 'running'],
        status: 'running',
      });
      if (requireSecurityAgentCommandTransitionOrTerminal(running, 'running') === 'terminal') {
        console.info('Manual security analysis command delivery already terminal', {
          command_id: parsed.data.commandId,
          command_type: 'start_analysis',
          owner_type: parsed.data.owner.organizationId ? 'org' : 'user',
          result_code: running.command?.result_code,
          attempts: message.attempts,
          ...traceLogFields(trace),
        });
        message.ack();
        continue;
      }

      const authoritativeCommand = running.command
        ? await resolveAuthoritativeManualAnalysisCommand(db, running.command, parsed.data)
        : null;
      if (!authoritativeCommand) {
        if (running.command?.finding_id) {
          await settlePreparedActiveRestartClaim(db, {
            findingId: running.command.finding_id,
            commandId: parsed.data.commandId,
            failureCode: 'STATE_GUARD_REJECTED',
            errorMessage: 'Manual analysis command payload did not match persisted command record',
          });
          await releaseOrphanedStartReservation(db, running.command.finding_id);
        }
        const mismatchTransition = await transitionSecurityAgentCommandWithCurrentState(db, {
          commandId: parsed.data.commandId,
          fromStatuses: ['running'],
          status: 'failed',
          resultCode: 'COMMAND_PAYLOAD_MISMATCH',
          lastErrorRedacted:
            'Manual analysis command payload did not match persisted command record',
        });
        requireSecurityAgentCommandTransitionOrTerminal(mismatchTransition, 'terminal');
        console.error('Manual security analysis command payload mismatched persisted record', {
          command_id: parsed.data.commandId,
          attempts: message.attempts,
          ...traceLogFields(trace),
        });
        message.ack();
        continue;
      }

      const result = await processManualAnalysisStart({
        db,
        env,
        command: authoritativeCommand,
        isFinalAttempt: message.attempts >= MANUAL_ANALYSIS_COMMAND_MAX_ATTEMPTS,
        ctx,
        trace,
      });
      const terminal = manualAnalysisCommandTerminalState(result);
      const terminalTransition = await transitionSecurityAgentCommandWithCurrentState(db, {
        commandId: authoritativeCommand.commandId,
        fromStatuses: ['running'],
        status: terminal.status,
        resultCode: terminal.resultCode,
      });
      requireSecurityAgentCommandTransitionOrTerminal(terminalTransition, 'terminal');
      console.info('Manual security analysis command completed', {
        command_id: authoritativeCommand.commandId,
        command_type: 'start_analysis',
        owner_type: authoritativeCommand.owner.organizationId ? 'org' : 'user',
        result_code: terminal.resultCode,
        attempts: message.attempts,
        ...traceLogFields(trace),
      });
      message.ack();
    } catch (error) {
      if (
        error instanceof RetryableManualAnalysisStartError &&
        message.attempts < MANUAL_ANALYSIS_COMMAND_MAX_ATTEMPTS
      ) {
        console.info('Manual security analysis command will replay the start', {
          command_id: parsed.data.commandId,
          command_type: 'start_analysis',
          owner_type: parsed.data.owner.organizationId ? 'org' : 'user',
          attempts: message.attempts,
          max_attempts: MANUAL_ANALYSIS_COMMAND_MAX_ATTEMPTS,
          ...traceLogFields(trace),
        });
        message.retry({ delaySeconds: manualAnalysisRetryDelaySeconds(message.attempts) });
        continue;
      }

      let exhaustionOutcome: SecurityAgentCommandTransitionOutcome | undefined;
      if (message.attempts >= MANUAL_ANALYSIS_COMMAND_MAX_ATTEMPTS) {
        try {
          exhaustionOutcome = await markSecurityAgentCommandRetriesExhausted(
            db,
            parsed.data.commandId
          );
          if (isTerminalSecurityAgentCommandTransitionOutcome(exhaustionOutcome)) {
            console.info(
              'Manual security analysis command delivery already terminal after failure',
              {
                command_id: parsed.data.commandId,
                command_type: 'start_analysis',
                owner_type: parsed.data.owner.organizationId ? 'org' : 'user',
                result_code: exhaustionOutcome.command?.result_code,
                attempts: message.attempts,
                ...traceLogFields(trace),
              }
            );
            message.ack();
            continue;
          }
        } catch {
          console.error('Failed to record exhausted manual security analysis command', {
            command_id: parsed.data.commandId,
            command_type: 'start_analysis',
            owner_type: parsed.data.owner.organizationId ? 'org' : 'user',
            attempts: message.attempts,
            ...traceLogFields(trace),
          });
        }
      }

      console.error('Manual security analysis start failed', {
        command_id: parsed.data.commandId,
        command_type: 'start_analysis',
        owner_type: parsed.data.owner.organizationId ? 'org' : 'user',
        attempts: message.attempts,
        result_code: exhaustionOutcome?.transitioned ? 'QUEUE_RETRIES_EXHAUSTED' : undefined,
        error_type: error instanceof Error ? error.name : 'UnknownError',
        ...traceLogFields(trace),
      });
      message.retry();
    }
  }
}
