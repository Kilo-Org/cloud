import { randomUUID } from 'crypto';
import { z } from 'zod';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { decideAutoAnalysisEligibility } from '@kilocode/worker-utils/security-auto-analysis-policy';
import {
  claimRowsForOwner,
  clearOwnerActorResolutionFailure,
  getSecurityFindingById,
  markOwnerActorResolutionFailure,
  markOwnerCreditFailure,
  resolveAutoAnalysisActor,
  updateQueueFromPending,
  type ClaimedQueueRow,
} from './db/queries.js';
import { transitionAnalysisStartLifecycle } from './analysis-start-lifecycle.js';
import { logger, sanitizedExceptionName } from './logger.js';
import { readSecurityAutoAnalysisSecret } from './secrets';
import {
  InsufficientCreditsError,
  startSecurityAnalysis,
  type StartSecurityAnalysisResult,
} from './launch.js';
import {
  AutoAnalysisOwnerMessageSchema,
  AUTO_ANALYSIS_MAX_ATTEMPTS,
  AUTO_ANALYSIS_OWNER_CAP,
  resolveSecurityAgentModels,
  type ActorResolutionMode,
  type AutoAnalysisFailureCode,
  type ProcessCounters,
  type QueueOwner,
  type SecurityAgentConfig,
} from './types.js';

type QueueStatus = 'queued' | 'pending' | 'running' | 'completed' | 'failed';

type QueueTransitionContext = {
  jobId?: string;
  owner?: QueueOwner;
  findingId?: string;
  queueId: string;
  fromState: QueueStatus;
  toState: QueueStatus;
  attemptCount?: number;
  failureCode?: AutoAnalysisFailureCode | null;
  actorUserId?: string;
  actorResolutionMode?: ActorResolutionMode;
};

type LaunchFailureClass = 'retryable' | 'non_retryable' | 'credit_gated';

type LaunchFailureClassification = {
  code: AutoAnalysisFailureCode;
  class: LaunchFailureClass;
};

type TransitionParams = {
  db: WorkerDb;
  rowId: string;
  claimToken: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  failureCode?: AutoAnalysisFailureCode;
  errorMessage?: string;
  incrementAttempt?: boolean;
  nextRetryAt?: Date | null;
  logContext?: Omit<QueueTransitionContext, 'queueId' | 'fromState' | 'toState' | 'failureCode'> & {
    fromState?: QueueStatus;
    attemptCount?: number;
  };
};

function logQueueTransition(context: QueueTransitionContext): void {
  logger.info('Auto-analysis queue transition', {
    job_id: context.jobId,
    owned_by_organization_id: context.owner?.type === 'org' ? context.owner.id : null,
    owned_by_user_id: context.owner?.type === 'user' ? context.owner.id : null,
    owner_type: context.owner?.type,
    owner_id: context.owner?.id,
    finding_id: context.findingId,
    queue_id: context.queueId,
    from_state: context.fromState,
    to_state: context.toState,
    attempt_count: context.attemptCount,
    failure_code: context.failureCode ?? null,
    actor_user_id: context.actorUserId,
    actor_resolution_mode: context.actorResolutionMode,
  });
}

function classifyLaunchFailureMessage(
  errorMessage: string | undefined
): LaunchFailureClassification {
  const message = errorMessage?.toLowerCase() ?? '';
  if (message.includes('timeout') || message.includes('timed out')) {
    return { code: 'NETWORK_TIMEOUT', class: 'retryable' };
  }
  if (
    message.includes('502') ||
    message.includes('503') ||
    message.includes('504') ||
    message.includes('5xx') ||
    message.includes('upstream')
  ) {
    return { code: 'UPSTREAM_5XX', class: 'retryable' };
  }
  if (
    message.includes('permission denied') ||
    message.includes('forbidden') ||
    message.includes('403')
  ) {
    return { code: 'PERMISSION_DENIED_PERMANENT', class: 'non_retryable' };
  }
  if (message.includes('invalid config') || message.includes('invalid configuration')) {
    return { code: 'INVALID_CONFIG', class: 'non_retryable' };
  }
  if (message.includes('unsupported severity')) {
    return { code: 'UNSUPPORTED_SEVERITY', class: 'non_retryable' };
  }
  return { code: 'START_CALL_AMBIGUOUS', class: 'retryable' };
}

const NON_RETRYABLE_DECLARED_FAILURES: readonly AutoAnalysisFailureCode[] = [
  'PERMISSION_DENIED_PERMANENT',
  'INVALID_CONFIG',
  'UNSUPPORTED_SEVERITY',
];

function classifyLaunchStartResult(
  startResult: StartSecurityAnalysisResult
): LaunchFailureClassification {
  if (startResult.error === 'Analysis already in progress') {
    return { code: 'SKIPPED_ALREADY_IN_PROGRESS', class: 'non_retryable' };
  }
  if (startResult.error?.includes("analysis requires 'open' status")) {
    return { code: 'SKIPPED_NO_LONGER_ELIGIBLE', class: 'non_retryable' };
  }
  const declared = startResult.failureCode;
  if (declared !== undefined) {
    return {
      code: declared,
      class: NON_RETRYABLE_DECLARED_FAILURES.includes(declared) ? 'non_retryable' : 'retryable',
    };
  }

  return classifyLaunchFailureMessage(startResult.error);
}

function classifyLaunchException(error: unknown): LaunchFailureClassification {
  if (error instanceof InsufficientCreditsError) {
    return { code: 'INSUFFICIENT_CREDITS', class: 'credit_gated' };
  }

  const message = error instanceof Error ? error.message : String(error);
  return classifyLaunchFailureMessage(message);
}

function ownerFromQueueRow(row: ClaimedQueueRow): QueueOwner | null {
  if (row.owned_by_organization_id) {
    return { type: 'org', id: row.owned_by_organization_id };
  }
  if (row.owned_by_user_id) {
    return { type: 'user', id: row.owned_by_user_id };
  }

  return null;
}

function isEligibleForAutoLaunch(params: {
  findingCreatedAt: string;
  findingStatus: string;
  findingSeverity: string | null;
  autoAnalysisEnabledAt: string | null;
  config: SecurityAgentConfig;
  isAgentEnabled: boolean;
}): boolean {
  return decideAutoAnalysisEligibility({
    findingCreatedAt: params.findingCreatedAt,
    findingStatus: params.findingStatus,
    findingSeverity: params.findingSeverity,
    autoAnalysisEnabledAt: params.autoAnalysisEnabledAt,
    isAgentEnabled: params.isAgentEnabled,
    autoAnalysisEnabled: params.config.auto_analysis_enabled,
    autoAnalysisMinSeverity: params.config.auto_analysis_min_severity,
    autoAnalysisIncludeExisting: params.config.auto_analysis_include_existing,
  }).eligible;
}

function nextRetryAt(attemptCount: number): Date {
  const baseDelayMs = 15_000 * 2 ** Math.max(0, attemptCount);
  const cappedDelayMs = Math.min(15 * 60 * 1000, baseDelayMs);
  const jitterMs = Math.round(cappedDelayMs * Math.random() * 0.2);
  return new Date(Date.now() + cappedDelayMs + jitterMs);
}

async function markQueuePendingState(params: TransitionParams): Promise<void> {
  const result = await updateQueueFromPending(params.db, {
    rowId: params.rowId,
    claimToken: params.claimToken,
    status: params.status,
    failureCode: params.failureCode ?? null,
    errorMessage: params.errorMessage ?? null,
    incrementAttempt: params.incrementAttempt ?? false,
    nextRetryAt: params.nextRetryAt ? params.nextRetryAt.toISOString() : null,
  });

  const attemptCount =
    params.logContext?.attemptCount !== undefined
      ? params.logContext.attemptCount
      : (result.attemptCount ?? undefined);

  logQueueTransition({
    queueId: params.rowId,
    fromState: params.logContext?.fromState ?? 'pending',
    toState: params.status,
    failureCode: params.failureCode ?? null,
    jobId: params.logContext?.jobId,
    owner: params.logContext?.owner,
    findingId: params.logContext?.findingId,
    attemptCount,
    actorUserId: params.logContext?.actorUserId,
    actorResolutionMode: params.logContext?.actorResolutionMode,
  });

  if (!result.updated) {
    logger.warn('Queue transition was not applied due to guard mismatch', {
      queue_id: params.rowId,
      desired_status: params.status,
    });
  }
}

/**
 * Returns every claim this message still owns to `queued`, so the message retry can claim the
 * rows again. The claim token fences each write: a row the loop already settled keeps its
 * outcome. A released claim is not a business attempt, so it neither increments `attempt_count`
 * nor records a failure code, matching what reconciliation does for stale pending rows.
 */
async function releasePendingClaims(params: {
  db: WorkerDb;
  rows: readonly ClaimedQueueRow[];
  jobId: string;
  owner: QueueOwner;
}): Promise<void> {
  for (const row of params.rows) {
    try {
      await markQueuePendingState({
        db: params.db,
        rowId: row.id,
        claimToken: row.claim_token,
        status: 'queued',
        logContext: {
          jobId: params.jobId,
          owner: params.owner,
          findingId: row.finding_id,
          attemptCount: row.attempt_count,
        },
      });
    } catch (error) {
      // Keep releasing the rest and let the caller rethrow the original failure.
      logger.warn('Failed to release an auto-analysis claim after an aborted batch', {
        job_id: params.jobId,
        finding_id: row.finding_id,
        queue_id: row.id,
        exception_name: sanitizedExceptionName(error),
      });
    }
  }
}

async function resolveGitHubToken(params: {
  env: CloudflareEnv;
  owner: QueueOwner;
  actorUserId: string;
  githubRepo: string;
  expectedIntegrationId: string | null;
}): Promise<string | undefined> {
  if (!params.expectedIntegrationId) return undefined;
  const lookup = await params.env.GIT_TOKEN_SERVICE.getTokenForRepo({
    githubRepo: params.githubRepo,
    userId: params.actorUserId,
    orgId: params.owner.type === 'org' ? params.owner.id : undefined,
    expectedIntegrationId: params.expectedIntegrationId,
  });

  if (!lookup.success) {
    if (lookup.reason === 'database_not_configured') {
      throw new Error('database_not_configured');
    }

    return undefined;
  }

  return lookup.token;
}

const githubRepositorySchema = z.object({ id: z.number(), full_name: z.string().min(1) });

type RepositoryResolution = { status: 'ok'; fullName: string } | { status: 'missing' };

/**
 * Resolves the repository's current name from its immutable ID with the installation token,
 * so a stale or reused name can never select another repository. `missing` means the ID is
 * not visible to this installation.
 */
async function resolveRepositoryById(
  githubToken: string,
  repositoryId: string
): Promise<RepositoryResolution> {
  const response = await fetch(`https://api.github.com/repositories/${repositoryId}`, {
    headers: {
      Authorization: `Bearer ${githubToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'cloudflare-security-auto-analysis',
    },
  });
  if (response.status === 404 || response.status === 403) return { status: 'missing' };
  if (!response.ok) throw new Error(`GitHub repository lookup failed: ${response.status}`);
  const repository = githubRepositorySchema.parse(await response.json());
  if (String(repository.id) !== repositoryId) return { status: 'missing' };
  return { status: 'ok', fullName: repository.full_name };
}

async function processOwnerMessage(params: {
  env: CloudflareEnv;
  owner: QueueOwner;
  dispatchId: string;
  ctx?: ExecutionContext;
}): Promise<ProcessCounters> {
  const db = getWorkerDb(params.env.HYPERDRIVE.connectionString, { statement_timeout: 30_000 });
  const jobId = randomUUID();
  const counters: ProcessCounters = {
    processed: 0,
    launched: 0,
    completed: 0,
    failed: 0,
    requeued: 0,
    skipped: 0,
  };

  const claim = await claimRowsForOwner(db, {
    owner: params.owner,
    jobId,
    maxPerOwner: AUTO_ANALYSIS_OWNER_CAP,
  });

  for (const claimedRow of claim.rows) {
    logQueueTransition({
      jobId,
      owner: params.owner,
      findingId: claimedRow.finding_id,
      queueId: claimedRow.id,
      fromState: 'queued',
      toState: 'pending',
      attemptCount: claimedRow.attempt_count,
    });
  }

  if (claim.rows.length === 0) {
    return counters;
  }

  // The claim above marked every row `pending`; `claimRowsForOwner` only reads `queued`, so a
  // rejected read here would strand the rows until the 15 minute reconciliation. Release them for
  // this message's retry before rethrowing.
  let servingSecrets: [string, string, string];
  try {
    servingSecrets = await Promise.all([
      readSecurityAutoAnalysisSecret(params.env, 'NEXTAUTH_SECRET', params.ctx),
      readSecurityAutoAnalysisSecret(params.env, 'INTERNAL_API_SECRET', params.ctx),
      readSecurityAutoAnalysisSecret(params.env, 'CALLBACK_TOKEN_SECRET', params.ctx),
    ]);
  } catch (error) {
    await releasePendingClaims({
      db,
      rows: claim.rows,
      jobId,
      owner: params.owner,
    });
    throw error;
  }

  const [nextAuthSecret, internalApiSecret, callbackTokenSecret] = servingSecrets;

  ownerLoop: for (const [rowIndex, row] of claim.rows.entries()) {
    counters.processed += 1;

    try {
      const finding = await getSecurityFindingById(db, row.finding_id);
      if (!finding) {
        await markQueuePendingState({
          db,
          rowId: row.id,
          claimToken: row.claim_token,
          status: 'failed',
          failureCode: 'STATE_GUARD_REJECTED',
          errorMessage: 'Finding missing while processing auto-analysis queue',
          logContext: {
            jobId,
            owner: params.owner,
            findingId: row.finding_id,
            attemptCount: row.attempt_count,
          },
        });
        counters.failed += 1;
        continue;
      }

      const stillEligible = isEligibleForAutoLaunch({
        findingCreatedAt: finding.created_at,
        findingStatus: finding.status,
        findingSeverity: finding.severity,
        autoAnalysisEnabledAt: claim.autoAnalysisEnabledAt,
        config: claim.config,
        isAgentEnabled: claim.isAgentEnabled,
      });

      if (!stillEligible) {
        await markQueuePendingState({
          db,
          rowId: row.id,
          claimToken: row.claim_token,
          status: 'completed',
          failureCode: 'SKIPPED_NO_LONGER_ELIGIBLE',
          logContext: {
            jobId,
            owner: params.owner,
            findingId: row.finding_id,
            attemptCount: row.attempt_count,
          },
        });
        counters.completed += 1;
        continue;
      }

      // Analysis is bound to the immutable repository ID; a finding without one is refused.
      if (!finding.provider_repository_id) {
        await markQueuePendingState({
          db,
          rowId: row.id,
          claimToken: row.claim_token,
          status: 'completed',
          failureCode: 'SKIPPED_NO_LONGER_ELIGIBLE',
          logContext: {
            jobId,
            owner: params.owner,
            findingId: row.finding_id,
            attemptCount: row.attempt_count,
          },
        });
        counters.completed += 1;
        continue;
      }

      const launchOwner = ownerFromQueueRow(row);
      if (!launchOwner) {
        await markQueuePendingState({
          db,
          rowId: row.id,
          claimToken: row.claim_token,
          status: 'failed',
          failureCode: 'MISSING_OWNERSHIP',
          logContext: {
            jobId,
            owner: params.owner,
            findingId: row.finding_id,
            attemptCount: row.attempt_count,
          },
        });
        counters.failed += 1;
        continue;
      }

      const actorResolution = await resolveAutoAnalysisActor(db, launchOwner);
      if (!actorResolution) {
        await markOwnerActorResolutionFailure(db, launchOwner);

        await markQueuePendingState({
          db,
          rowId: row.id,
          claimToken: row.claim_token,
          status: 'queued',
          failureCode: 'ACTOR_RESOLUTION_FAILED',
          nextRetryAt: new Date(Date.now() + 30 * 60 * 1000),
          logContext: {
            jobId,
            owner: launchOwner,
            findingId: row.finding_id,
            attemptCount: row.attempt_count,
          },
        });
        counters.requeued += 1;

        for (const remainingRow of claim.rows.slice(rowIndex + 1)) {
          await markQueuePendingState({
            db,
            rowId: remainingRow.id,
            claimToken: remainingRow.claim_token,
            status: 'queued',
            failureCode: 'ACTOR_RESOLUTION_FAILED',
            nextRetryAt: new Date(Date.now() + 30 * 60 * 1000),
            logContext: {
              jobId,
              owner: launchOwner,
              findingId: remainingRow.finding_id,
              attemptCount: remainingRow.attempt_count,
            },
          });
          counters.requeued += 1;
        }

        break ownerLoop;
      }

      await clearOwnerActorResolutionFailure(db, launchOwner);

      let githubToken: string | undefined;
      try {
        githubToken = await resolveGitHubToken({
          env: params.env,
          owner: launchOwner,
          actorUserId: actorResolution.user.id,
          githubRepo: finding.repo_full_name,
          expectedIntegrationId: finding.platform_integration_id,
        });
      } catch (error) {
        await markQueuePendingState({
          db,
          rowId: row.id,
          claimToken: row.claim_token,
          status: 'queued',
          failureCode: 'TEMP_TOKEN_FAILURE',
          errorMessage: error instanceof Error ? error.message : String(error),
          nextRetryAt: nextRetryAt(row.attempt_count + 1),
          logContext: {
            jobId,
            owner: launchOwner,
            findingId: row.finding_id,
            attemptCount: row.attempt_count,
            actorUserId: actorResolution.user.id,
            actorResolutionMode: actorResolution.mode,
          },
        });
        counters.requeued += 1;
        continue;
      }

      if (!githubToken) {
        const nextAttemptCount = row.attempt_count + 1;
        const terminal = nextAttemptCount >= AUTO_ANALYSIS_MAX_ATTEMPTS;
        await markQueuePendingState({
          db,
          rowId: row.id,
          claimToken: row.claim_token,
          status: terminal ? 'failed' : 'queued',
          failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
          incrementAttempt: true,
          nextRetryAt: terminal ? undefined : nextRetryAt(nextAttemptCount),
          logContext: {
            jobId,
            owner: launchOwner,
            findingId: row.finding_id,
            attemptCount: nextAttemptCount,
            actorUserId: actorResolution.user.id,
            actorResolutionMode: actorResolution.mode,
          },
        });
        if (terminal) {
          counters.failed += 1;
        } else {
          counters.requeued += 1;
        }
        continue;
      }

      let repository: RepositoryResolution;
      try {
        repository = await resolveRepositoryById(githubToken, finding.provider_repository_id);
      } catch (error) {
        await markQueuePendingState({
          db,
          rowId: row.id,
          claimToken: row.claim_token,
          status: 'queued',
          failureCode: 'TEMP_TOKEN_FAILURE',
          errorMessage: error instanceof Error ? error.message : String(error),
          nextRetryAt: nextRetryAt(row.attempt_count + 1),
          logContext: {
            jobId,
            owner: launchOwner,
            findingId: row.finding_id,
            attemptCount: row.attempt_count,
          },
        });
        counters.requeued += 1;
        continue;
      }
      if (repository.status === 'missing') {
        await markQueuePendingState({
          db,
          rowId: row.id,
          claimToken: row.claim_token,
          status: 'completed',
          failureCode: 'SKIPPED_NO_LONGER_ELIGIBLE',
          logContext: {
            jobId,
            owner: launchOwner,
            findingId: row.finding_id,
            attemptCount: row.attempt_count,
          },
        });
        counters.completed += 1;
        continue;
      }

      const models = resolveSecurityAgentModels(claim.config);
      const startResult = await startSecurityAnalysis({
        db,
        env: params.env,
        findingId: finding.id,
        actorUser: actorResolution.user,
        githubToken,
        githubRepo: repository.fullName,
        triageModel: models.triageModel,
        analysisModel: models.analysisModel,
        analysisMode: claim.config.analysis_mode,
        nextAuthSecret,
        internalApiSecret,
        callbackTokenSecret,
        lifecycleClaim: {
          source: 'scheduled',
          findingId: row.finding_id,
          queueRowId: row.id,
          claimToken: row.claim_token,
        },
      });

      if (startResult.started) {
        if (startResult.triageOnly) {
          counters.completed += 1;
        } else {
          counters.launched += 1;
        }
        continue;
      }

      const classification = classifyLaunchStartResult(startResult);
      if (classification.code === 'SKIPPED_ALREADY_IN_PROGRESS') {
        await markQueuePendingState({
          db,
          rowId: row.id,
          claimToken: row.claim_token,
          status: 'completed',
          failureCode: classification.code,
          logContext: {
            jobId,
            owner: launchOwner,
            findingId: row.finding_id,
            attemptCount: row.attempt_count,
            actorUserId: actorResolution.user.id,
            actorResolutionMode: actorResolution.mode,
          },
        });
        counters.skipped += 1;
        continue;
      }

      const nextAttemptCount = row.attempt_count + 1;
      const isRetryable = classification.class === 'retryable';
      const terminal = !isRetryable || nextAttemptCount >= AUTO_ANALYSIS_MAX_ATTEMPTS;
      const retryAt = terminal ? null : nextRetryAt(nextAttemptCount);

      if (startResult.failureNeedsLifecycleTransition) {
        await transitionAnalysisStartLifecycle(db, {
          claim: {
            source: 'scheduled',
            findingId: row.finding_id,
            queueRowId: row.id,
            claimToken: row.claim_token,
          },
          outcome: {
            type: 'start-failed',
            errorMessage: startResult.error ?? 'Security analysis start failed',
            queueStatus: terminal ? 'failed' : 'queued',
            failureCode: classification.code,
            incrementAttempt: true,
            nextRetryAt: retryAt?.toISOString() ?? null,
          },
        });
        if (terminal) {
          counters.failed += 1;
        } else {
          counters.requeued += 1;
        }
      } else if (terminal) {
        await markQueuePendingState({
          db,
          rowId: row.id,
          claimToken: row.claim_token,
          status: 'failed',
          failureCode: classification.code,
          errorMessage: startResult.error,
          incrementAttempt: true,
          logContext: {
            jobId,
            owner: launchOwner,
            findingId: row.finding_id,
            attemptCount: nextAttemptCount,
            actorUserId: actorResolution.user.id,
            actorResolutionMode: actorResolution.mode,
          },
        });
        counters.failed += 1;
      } else {
        await markQueuePendingState({
          db,
          rowId: row.id,
          claimToken: row.claim_token,
          status: 'queued',
          failureCode: classification.code,
          errorMessage: startResult.error,
          incrementAttempt: true,
          nextRetryAt: retryAt,
          logContext: {
            jobId,
            owner: launchOwner,
            findingId: row.finding_id,
            attemptCount: nextAttemptCount,
            actorUserId: actorResolution.user.id,
            actorResolutionMode: actorResolution.mode,
          },
        });
        counters.requeued += 1;
      }
    } catch (error) {
      const classification = classifyLaunchException(error);
      const catchOwner = ownerFromQueueRow(row) ?? params.owner;

      if (classification.class === 'credit_gated') {
        await markOwnerCreditFailure(db, catchOwner);

        await transitionAnalysisStartLifecycle(db, {
          claim: {
            source: 'scheduled',
            findingId: row.finding_id,
            queueRowId: row.id,
            claimToken: row.claim_token,
          },
          outcome: {
            type: 'start-failed',
            errorMessage: error instanceof Error ? error.message : String(error),
            queueStatus: 'queued',
            failureCode: classification.code,
            incrementAttempt: false,
            nextRetryAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          },
        });

        counters.requeued += 1;

        for (const remainingRow of claim.rows.slice(rowIndex + 1)) {
          await markQueuePendingState({
            db,
            rowId: remainingRow.id,
            claimToken: remainingRow.claim_token,
            status: 'queued',
            failureCode: classification.code,
            nextRetryAt: new Date(Date.now() + 30 * 60 * 1000),
            logContext: {
              jobId,
              owner: catchOwner,
              findingId: remainingRow.finding_id,
              attemptCount: remainingRow.attempt_count,
            },
          });
          counters.requeued += 1;
        }
        break;
      }

      const nextAttemptCount = row.attempt_count + 1;
      const terminal =
        classification.class !== 'retryable' || nextAttemptCount >= AUTO_ANALYSIS_MAX_ATTEMPTS;

      if (terminal) {
        await markQueuePendingState({
          db,
          rowId: row.id,
          claimToken: row.claim_token,
          status: 'failed',
          failureCode: classification.code,
          errorMessage: error instanceof Error ? error.message : String(error),
          incrementAttempt: true,
          logContext: {
            jobId,
            owner: catchOwner,
            findingId: row.finding_id,
            attemptCount: nextAttemptCount,
          },
        });
        counters.failed += 1;
      } else {
        await markQueuePendingState({
          db,
          rowId: row.id,
          claimToken: row.claim_token,
          status: 'queued',
          failureCode: classification.code,
          errorMessage: error instanceof Error ? error.message : String(error),
          incrementAttempt: true,
          nextRetryAt: nextRetryAt(nextAttemptCount),
          logContext: {
            jobId,
            owner: catchOwner,
            findingId: row.finding_id,
            attemptCount: nextAttemptCount,
          },
        });
        counters.requeued += 1;
      }
    }
  }

  logger.info('Processed owner auto-analysis message', {
    dispatch_id: params.dispatchId,
    job_id: jobId,
    owner_type: params.owner.type,
    owner_id: params.owner.id,
    ...counters,
  });

  return counters;
}

export async function consumeOwnerBatch(
  batch: MessageBatch<unknown>,
  env: CloudflareEnv,
  ctx?: ExecutionContext
): Promise<void> {
  for (const message of batch.messages) {
    const parsedMessage = AutoAnalysisOwnerMessageSchema.safeParse(message.body);
    if (!parsedMessage.success) {
      logger.error('Invalid owner queue message shape', {
        queue: batch.queue,
        error: parsedMessage.error.message,
      });
      message.ack();
      continue;
    }

    const owner: QueueOwner =
      parsedMessage.data.ownerType === 'org'
        ? { type: 'org', id: parsedMessage.data.ownerId }
        : { type: 'user', id: parsedMessage.data.ownerId };

    try {
      await processOwnerMessage({
        env,
        owner,
        dispatchId: parsedMessage.data.dispatchId,
        ctx,
      });

      message.ack();
    } catch {
      logger.error('Failed processing owner queue message', {
        queue: batch.queue,
        owner_type: owner.type,
        owner_id: owner.id,
        attempts: message.attempts,
        error: 'owner_processing_failed',
      });

      message.retry();
    }
  }
}
