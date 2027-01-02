import { randomUUID } from 'crypto';
import {
  MISSING_INTEGRATION_ID_REASON,
  isPermanentGitHubTokenFailure,
  resolveFindingRepository,
  type FindingRepositoryResolution,
} from './repository-identity.js';
import { GitHubEgressRouteError } from './github-egress.js';
import { classifyAnalysisFailureMessage } from './failure-classification.js';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import type { SecurityAnalysisQueueStatus } from '@kilocode/db/schema-types';
import { decideAutoAnalysisEligibility } from '@kilocode/worker-utils/security-auto-analysis-policy';
import { UNCONFIRMED_SESSION_REGISTRATION_MESSAGE } from '@kilocode/worker-utils/cloud-agent-next-client';
import {
  claimRowsForOwner,
  clearOwnerActorResolutionFailure,
  clearOwnerTokenFailure,
  getSecurityFindingsByIds,
  markOwnerActorResolutionFailure,
  markOwnerCreditFailure,
  markOwnerTokenFailure,
  resolveAutoAnalysisActor,
  updateQueueFromPending,
  type ClaimedQueueRow,
  type SecurityFindingRecord,
} from './db/queries.js';
import { transitionAnalysisStartLifecycle } from './analysis-start-lifecycle.js';
import { serializeWorkerDb } from './db/serialized-worker-db.js';
import { errorChain, firstBoundedErrorCode, logger, sanitizedExceptionName } from './logger.js';
import { readSecurityAutoAnalysisSecret } from './secrets';
import {
  InsufficientCreditsError,
  startSecurityAnalysis,
  type PrefetchedCreditAdmission,
  type StartSecurityAnalysisResult,
} from './launch.js';
import { resolveRuntimeEnvironment } from '@kilocode/worker-utils/runtime-authorization-contract';
import { generateControlToken } from './token.js';
import { readAnalysisCreditAdmission } from './credit-admission.js';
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

type QueueStatus = SecurityAnalysisQueueStatus;

const GITHUB_TOKEN_FAILURE_COOLDOWN_MS = 6 * 60 * 60 * 1000;

type QueueTransitionOutcome = 'applied' | 'guard_rejected';

/**
 * How a queue row actually ended up, independent of its bare `queue_status`. `completed` is not
 * proof that an analysis ran: a row can complete because the finding became ineligible.
 */
type QueueDisposition = 'claimed' | 'running' | 'requeued' | 'failed' | 'skipped' | 'analyzed';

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
  /** `guard_rejected` means the fenced write matched no row, so no transition happened. */
  outcome: QueueTransitionOutcome;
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
  status: Exclude<QueueStatus, 'pending'>;
  failureCode?: AutoAnalysisFailureCode;
  errorMessage?: string;
  incrementAttempt?: boolean;
  nextRetryAt?: Date | null;
  preserveUnconfirmedRegistrationMarker?: boolean;
  logContext?: Omit<
    QueueTransitionContext,
    'queueId' | 'fromState' | 'toState' | 'failureCode' | 'outcome'
  > & {
    fromState?: QueueStatus;
    attemptCount?: number;
  };
};

function queueDisposition(
  toState: QueueStatus,
  failureCode: AutoAnalysisFailureCode | null | undefined
): QueueDisposition {
  if (
    failureCode === 'SKIPPED_NO_LONGER_ELIGIBLE' ||
    failureCode === 'SKIPPED_ALREADY_IN_PROGRESS'
  ) {
    return 'skipped';
  }
  if (toState === 'pending') return 'claimed';
  if (toState === 'running') return 'running';
  if (toState === 'completed') return 'analyzed';
  if (toState === 'failed') return 'failed';
  return 'requeued';
}

function logQueueTransition(context: QueueTransitionContext): void {
  const payload = {
    job_id: context.jobId,
    owned_by_organization_id: context.owner?.type === 'org' ? context.owner.id : null,
    owned_by_user_id: context.owner?.type === 'user' ? context.owner.id : null,
    owner_type: context.owner?.type,
    owner_id: context.owner?.id,
    finding_id: context.findingId,
    queue_id: context.queueId,
    from_state: context.fromState,
    to_state: context.toState,
    transition_outcome: context.outcome,
    disposition: queueDisposition(context.toState, context.failureCode),
    attempt_count: context.attemptCount,
    failure_code: context.failureCode ?? null,
    actor_user_id: context.actorUserId,
    actor_resolution_mode: context.actorResolutionMode,
  };
  if (context.outcome === 'guard_rejected') {
    logger.warn('Auto-analysis queue transition was not applied', payload);
    return;
  }
  logger.info('Auto-analysis queue transition', payload);
}

function classifyLaunchFailureMessage(
  errorMessage: string | undefined
): LaunchFailureClassification {
  const sharedCode = classifyAnalysisFailureMessage(errorMessage);
  if (sharedCode) {
    return { code: sharedCode, class: 'retryable' };
  }
  const message = errorMessage?.toLowerCase() ?? '';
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

async function markQueuePendingState(params: TransitionParams): Promise<QueueTransitionOutcome> {
  const result = await updateQueueFromPending(params.db, {
    rowId: params.rowId,
    claimToken: params.claimToken,
    status: params.status,
    failureCode: params.failureCode ?? null,
    errorMessage: params.errorMessage ?? null,
    incrementAttempt: params.incrementAttempt ?? false,
    nextRetryAt: params.nextRetryAt ? params.nextRetryAt.toISOString() : null,
    preserveUnconfirmedRegistrationMarker: params.preserveUnconfirmedRegistrationMarker ?? false,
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
    outcome: result.updated ? 'applied' : 'guard_rejected',
  });
  return result.updated ? 'applied' : 'guard_rejected';
}

/**
 * Returns every claim this message still owns to `queued`, so the message retry can claim the
 * rows again. The claim token fences each write: a row the loop already settled keeps its
 * outcome. A released claim is not a business attempt, so it neither increments `attempt_count`
 * nor records a failure code, matching what reconciliation does for stale pending rows. A pending
 * row carrying the unconfirmed registration marker is left untouched so stale reconciliation fails
 * it instead of relaunching an ambiguous start.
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
        preserveUnconfirmedRegistrationMarker: true,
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

function queueOwnerKey(owner: QueueOwner): string {
  return `${owner.type}:${owner.id}`;
}

export async function settleScheduledLifecycleClaim(params: {
  db: WorkerDb;
  jobId: string;
  counters: Pick<ProcessCounters, 'failed' | 'requeued'>;
  row: ClaimedQueueRow;
  owner: QueueOwner;
  outcome: {
    errorMessage: string;
    queueStatus: Extract<QueueStatus, 'queued' | 'failed'>;
    failureCode: AutoAnalysisFailureCode;
    incrementAttempt: boolean;
    nextRetryAt: string | null;
  };
  attemptCount: number;
  actor?: { userId: string; mode: ActorResolutionMode };
  retryOnce?: boolean;
}): Promise<QueueTransitionOutcome> {
  const runTransition = () =>
    transitionAnalysisStartLifecycle(params.db, {
      claim: {
        source: 'scheduled',
        findingId: params.row.finding_id,
        queueRowId: params.row.id,
        claimToken: params.row.claim_token,
      },
      outcome: {
        type: 'start-failed',
        ...params.outcome,
      },
    });
  const settlement = params.retryOnce
    ? await runTransition().catch(runTransition)
    : await runTransition();
  const transitionOutcome: QueueTransitionOutcome = settlement.transitioned
    ? 'applied'
    : 'guard_rejected';
  logQueueTransition({
    jobId: params.jobId,
    owner: params.owner,
    findingId: params.row.finding_id,
    queueId: params.row.id,
    fromState: settlement.fromState ?? 'pending',
    toState: params.outcome.queueStatus,
    failureCode: params.outcome.failureCode,
    attemptCount: settlement.attemptCount ?? params.attemptCount,
    actorUserId: params.actor?.userId,
    actorResolutionMode: params.actor?.mode,
    outcome: transitionOutcome,
  });
  if (!settlement.transitioned) return transitionOutcome;
  if (params.outcome.queueStatus === 'failed') {
    params.counters.failed += 1;
  } else {
    params.counters.requeued += 1;
  }
  return transitionOutcome;
}

async function processOwnerMessage(params: {
  env: CloudflareEnv;
  owner: QueueOwner;
  dispatchId: string;
  ctx?: ExecutionContext;
}): Promise<ProcessCounters> {
  const db = serializeWorkerDb(
    getWorkerDb(params.env.HYPERDRIVE.connectionString, { statement_timeout: 30_000 })
  );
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
      outcome: 'applied',
    });
  }

  if (claim.rows.length === 0) {
    return counters;
  }

  // The claim above marked every row `pending`; `claimRowsForOwner` only reads `queued`, so a
  // rejected read here would strand the rows until the 15 minute reconciliation. Release them for
  // this message's retry before rethrowing. The serialized wrapper queues database operations on
  // the single-connection pool; only the non-database secret reads overlap the batched finding read.
  let servingSecrets: [string, string | undefined];
  let findingsById: Map<string, SecurityFindingRecord>;
  try {
    const [secrets, findings] = await Promise.all([
      Promise.all([
        readSecurityAutoAnalysisSecret(params.env, 'NEXTAUTH_SECRET', params.ctx),
        params.env.ENVIRONMENT === 'development'
          ? readSecurityAutoAnalysisSecret(params.env, 'CALLBACK_TOKEN_SECRET', params.ctx)
          : undefined,
      ]),
      getSecurityFindingsByIds(
        db,
        claim.rows.map(row => row.finding_id)
      ),
    ]);

    servingSecrets = secrets;
    findingsById = findings;
  } catch (error) {
    await releasePendingClaims({
      db,
      rows: claim.rows,
      jobId,
      owner: params.owner,
    });
    throw error;
  }

  const [nextAuthSecret, callbackTokenSecret] = servingSecrets;
  const clearFailurePromises = new Map<string, Promise<void>>();
  const actorFailurePromises = new Map<string, Promise<void>>();
  const creditFailurePromises = new Map<string, Promise<void>>();
  const tokenFailurePromises = new Map<string, Promise<void>>();
  const actorResolutionPromises = new Map<
    string,
    Promise<Awaited<ReturnType<typeof resolveAutoAnalysisActor>>>
  >();
  const creditBlockedOwners = new Set<string>();
  const tokenBlockedOwners = new Set<string>();
  const tokenResolvedOwners = new Map<string, QueueOwner>();

  const ensureOwnerActorResolution = (
    owner: QueueOwner
  ): Promise<Awaited<ReturnType<typeof resolveAutoAnalysisActor>>> => {
    const key = queueOwnerKey(owner);
    let pending = actorResolutionPromises.get(key);
    if (!pending) {
      pending = resolveAutoAnalysisActor(db, owner);
      actorResolutionPromises.set(key, pending);
    }
    return pending;
  };

  const ensureClearOwnerActorResolutionFailure = (owner: QueueOwner): Promise<void> => {
    const key = queueOwnerKey(owner);
    let pending = clearFailurePromises.get(key);
    if (!pending) {
      pending = clearOwnerActorResolutionFailure(db, owner);
      clearFailurePromises.set(key, pending);
    }
    return pending;
  };

  const ensureMarkOwnerActorResolutionFailure = (owner: QueueOwner): Promise<void> => {
    const key = queueOwnerKey(owner);
    let pending = actorFailurePromises.get(key);
    if (!pending) {
      pending = markOwnerActorResolutionFailure(db, owner);
      actorFailurePromises.set(key, pending);
    }
    return pending;
  };

  const ensureMarkOwnerCreditFailure = (owner: QueueOwner): Promise<void> => {
    const key = queueOwnerKey(owner);
    let pending = creditFailurePromises.get(key);
    if (!pending) {
      pending = markOwnerCreditFailure(db, owner);
      creditFailurePromises.set(key, pending);
    }
    return pending;
  };

  const ensureMarkOwnerTokenFailure = (owner: QueueOwner): Promise<void> => {
    const key = queueOwnerKey(owner);
    let pending = tokenFailurePromises.get(key);
    if (!pending) {
      pending = markOwnerTokenFailure(db, owner);
      tokenFailurePromises.set(key, pending);
    }
    return pending;
  };

  const settleClaim = async (
    row: ClaimedQueueRow,
    ownerForLog: QueueOwner,
    options: {
      status: Exclude<QueueStatus, 'pending' | 'running'>;
      failureCode: AutoAnalysisFailureCode;
      errorMessage?: string;
      incrementAttempt?: boolean;
      nextRetryAt?: Date;
      attemptCount?: number;
      actor?: { userId: string; mode: ActorResolutionMode };
    }
  ): Promise<void> => {
    const outcome = await markQueuePendingState({
      db,
      rowId: row.id,
      claimToken: row.claim_token,
      status: options.status,
      failureCode: options.failureCode,
      errorMessage: options.errorMessage,
      incrementAttempt: options.incrementAttempt,
      nextRetryAt: options.nextRetryAt,
      logContext: {
        jobId,
        owner: ownerForLog,
        findingId: row.finding_id,
        attemptCount: options.attemptCount ?? row.attempt_count,
        actorUserId: options.actor?.userId,
        actorResolutionMode: options.actor?.mode,
      },
    });
    if (outcome !== 'applied') return;
    if (options.status === 'failed') {
      counters.failed += 1;
    } else if (options.status === 'completed') {
      counters.skipped += 1;
    } else {
      counters.requeued += 1;
    }
  };

  const launchRow = async (
    row: ClaimedQueueRow,
    finding: SecurityFindingRecord,
    providerRepositoryId: string,
    launchOwner: QueueOwner
  ): Promise<void> => {
    const ownerKey = queueOwnerKey(launchOwner);

    let actorResolution: Awaited<ReturnType<typeof resolveAutoAnalysisActor>>;
    try {
      actorResolution = await ensureOwnerActorResolution(launchOwner);
    } catch (error) {
      await settleClaim(row, launchOwner, {
        status: 'queued',
        failureCode: 'REQUEUE_TEMPORARY_PRECONDITION',
        errorMessage: error instanceof Error ? error.message : String(error),
        incrementAttempt: false,
        nextRetryAt: nextRetryAt(row.attempt_count),
      });
      return;
    }

    if (!actorResolution) {
      try {
        await ensureMarkOwnerActorResolutionFailure(launchOwner);
      } catch (error) {
        logger.warn('Failed to mark owner actor resolution failure', {
          owner_type: launchOwner.type,
          owner_id: launchOwner.id,
          finding_id: row.finding_id,
          queue_id: row.id,
          exception_name: sanitizedExceptionName(error),
        });
      }
      await settleClaim(row, launchOwner, {
        status: 'queued',
        failureCode: 'ACTOR_RESOLUTION_FAILED',
        nextRetryAt: new Date(Date.now() + 30 * 60 * 1000),
      });
      return;
    }

    const actorLog = {
      userId: actorResolution.user.id,
      mode: actorResolution.mode,
    };

    try {
      const failForCreditGate = () =>
        settleClaim(row, launchOwner, {
          status: 'failed',
          failureCode: 'INSUFFICIENT_CREDITS',
          actor: actorLog,
        });
      const requeueForTokenGate = (reason?: string) =>
        settleClaim(row, launchOwner, {
          status: 'queued',
          failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
          ...(reason ? { errorMessage: `GitHub token unavailable: ${reason}` } : {}),
          nextRetryAt: new Date(Date.now() + GITHUB_TOKEN_FAILURE_COOLDOWN_MS),
          actor: actorLog,
        });
      const blockOwnerForTokenFailure = async (reason: string) => {
        tokenBlockedOwners.add(ownerKey);
        try {
          await ensureMarkOwnerTokenFailure(launchOwner);
        } catch (error) {
          logger.warn('Failed to mark owner GitHub token failure', {
            owner_type: launchOwner.type,
            owner_id: launchOwner.id,
            finding_id: row.finding_id,
            queue_id: row.id,
            exception_name: sanitizedExceptionName(error),
          });
        }
        await requeueForTokenGate(reason);
      };

      await ensureClearOwnerActorResolutionFailure(launchOwner);

      if (creditBlockedOwners.has(ownerKey)) {
        await failForCreditGate();
        return;
      }
      if (tokenBlockedOwners.has(ownerKey)) {
        await requeueForTokenGate();
        return;
      }

      const prefetchedCreditAdmission = (async (): Promise<
        PrefetchedCreditAdmission | undefined
      > => {
        try {
          const environment = resolveRuntimeEnvironment(params.env.ENVIRONMENT);
          const controlToken = await generateControlToken(
            actorResolution.user,
            nextAuthSecret,
            environment,
            finding.owned_by_organization_id ?? undefined
          );
          const admission = await readAnalysisCreditAdmission({
            env: params.env,
            authToken: controlToken,
            organizationId: finding.owned_by_organization_id ?? undefined,
          });
          return { controlToken, admission };
        } catch {
          return undefined;
        }
      })();

      let repository: FindingRepositoryResolution;
      try {
        repository = await resolveFindingRepository({
          env: params.env,
          db,
          providerRepositoryId,
          userId: actorResolution.user.id,
          orgId: launchOwner.type === 'org' ? launchOwner.id : undefined,
          expectedIntegrationId: finding.platform_integration_id,
          ctx: params.ctx,
        });
      } catch (error) {
        if (error instanceof GitHubEgressRouteError) {
          const nextAttemptCount = row.attempt_count + 1;
          const terminal = nextAttemptCount >= AUTO_ANALYSIS_MAX_ATTEMPTS;
          await settleClaim(row, launchOwner, {
            status: terminal ? 'failed' : 'queued',
            failureCode: 'TEMP_TOKEN_FAILURE',
            errorMessage: error.message,
            incrementAttempt: true,
            nextRetryAt: terminal ? undefined : nextRetryAt(nextAttemptCount),
            attemptCount: nextAttemptCount,
            actor: actorLog,
          });
          return;
        }
        const nextAttemptCount = row.attempt_count + 1;
        const terminal = nextAttemptCount >= AUTO_ANALYSIS_MAX_ATTEMPTS;
        await settleClaim(row, launchOwner, {
          status: terminal ? 'failed' : 'queued',
          failureCode: 'TEMP_TOKEN_FAILURE',
          errorMessage: error instanceof Error ? error.message : String(error),
          incrementAttempt: true,
          nextRetryAt: terminal ? undefined : nextRetryAt(nextAttemptCount),
          attemptCount: nextAttemptCount,
          actor: actorLog,
        });
        return;
      }

      if (creditBlockedOwners.has(ownerKey)) {
        await failForCreditGate();
        return;
      }
      if (tokenBlockedOwners.has(ownerKey)) {
        await requeueForTokenGate();
        return;
      }

      if (repository.status === 'token_unavailable') {
        if (repository.reason === MISSING_INTEGRATION_ID_REASON) {
          await settleClaim(row, launchOwner, {
            status: 'failed',
            failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
            errorMessage: `GitHub token unavailable: ${repository.reason}`,
            incrementAttempt: false,
            actor: actorLog,
          });
          return;
        }
        if (isPermanentGitHubTokenFailure(repository.reason)) {
          await blockOwnerForTokenFailure(repository.reason);
          return;
        }
        const nextAttemptCount = row.attempt_count + 1;
        const terminal = nextAttemptCount >= AUTO_ANALYSIS_MAX_ATTEMPTS;
        await settleClaim(row, launchOwner, {
          status: terminal ? 'failed' : 'queued',
          failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
          errorMessage: `GitHub token unavailable: ${repository.reason}`,
          incrementAttempt: true,
          nextRetryAt: terminal ? undefined : nextRetryAt(nextAttemptCount),
          attemptCount: nextAttemptCount,
          actor: actorLog,
        });
        return;
      }
      if (repository.status === 'missing') {
        await settleClaim(row, launchOwner, {
          status: 'completed',
          failureCode: 'SKIPPED_NO_LONGER_ELIGIBLE',
          actor: actorLog,
        });
        return;
      }

      tokenResolvedOwners.set(ownerKey, launchOwner);

      if (creditBlockedOwners.has(ownerKey)) {
        await failForCreditGate();
        return;
      }
      if (tokenBlockedOwners.has(ownerKey)) {
        await requeueForTokenGate();
        return;
      }

      const models = resolveSecurityAgentModels(claim.config);
      const startResult = await startSecurityAnalysis({
        db,
        env: params.env,
        ctx: params.ctx,
        findingId: finding.id,
        finding,
        actorUser: actorResolution.user,
        githubToken: repository.token,
        githubRepo: repository.fullName,
        triageModel: models.triageModel,
        analysisModel: models.analysisModel,
        analysisMode: claim.config.analysis_mode,
        nextAuthSecret,
        callbackTokenSecret,
        prefetchedCreditAdmission,
        lifecycleClaim: {
          source: 'scheduled',
          findingId: row.finding_id,
          queueRowId: row.id,
          claimToken: row.claim_token,
        },
        onAnalysisTransition: transition => {
          logQueueTransition({
            jobId,
            owner: launchOwner,
            findingId: row.finding_id,
            queueId: row.id,
            fromState: transition.fromState ?? 'pending',
            toState: transition.toState,
            attemptCount: transition.attemptCount ?? row.attempt_count,
            actorUserId: actorResolution.user.id,
            actorResolutionMode: actorResolution.mode,
            outcome: transition.transitioned ? 'applied' : 'guard_rejected',
          });
        },
      });

      if (startResult.started) {
        if (startResult.triageOnly) {
          counters.completed += 1;
        } else {
          counters.launched += 1;
        }
        return;
      }

      if (startResult.registrationUnconfirmed) {
        try {
          await settleScheduledLifecycleClaim({
            db,
            jobId,
            counters,
            row,
            owner: launchOwner,
            outcome: {
              errorMessage: UNCONFIRMED_SESSION_REGISTRATION_MESSAGE,
              queueStatus: 'failed',
              failureCode: 'START_CALL_AMBIGUOUS',
              incrementAttempt: true,
              nextRetryAt: null,
            },
            attemptCount: row.attempt_count,
            actor: actorLog,
            retryOnce: true,
          });
        } catch (error) {
          logger.warn('Unconfirmed analysis registration settlement left for stale recovery', {
            queue_id: row.id,
            exception_name: sanitizedExceptionName(error),
          });
        }
        return;
      }

      const classification = classifyLaunchStartResult(startResult);
      if (
        classification.code === 'SKIPPED_ALREADY_IN_PROGRESS' ||
        classification.code === 'SKIPPED_NO_LONGER_ELIGIBLE'
      ) {
        await settleClaim(row, launchOwner, {
          status: 'completed',
          failureCode: classification.code,
          actor: actorLog,
        });
        return;
      }

      const nextAttemptCount = row.attempt_count + 1;
      const isRetryable = classification.class === 'retryable';
      const terminal = !isRetryable || nextAttemptCount >= AUTO_ANALYSIS_MAX_ATTEMPTS;
      const retryAt = terminal ? null : nextRetryAt(nextAttemptCount);

      if (startResult.failureNeedsLifecycleTransition) {
        await settleScheduledLifecycleClaim({
          db,
          jobId,
          counters,
          row,
          owner: launchOwner,
          outcome: {
            errorMessage: startResult.error ?? 'Security analysis start failed',
            queueStatus: terminal ? 'failed' : 'queued',
            failureCode: classification.code,
            incrementAttempt: true,
            nextRetryAt: retryAt?.toISOString() ?? null,
          },
          attemptCount: nextAttemptCount,
          actor: actorLog,
        });
        return;
      }

      await settleClaim(row, launchOwner, {
        status: terminal ? 'failed' : 'queued',
        failureCode: classification.code,
        errorMessage: startResult.error,
        incrementAttempt: true,
        nextRetryAt: retryAt ?? undefined,
        attemptCount: nextAttemptCount,
        actor: actorLog,
      });
    } catch (error) {
      const classification = classifyLaunchException(error);
      if (classification.class === 'credit_gated') {
        creditBlockedOwners.add(ownerKey);
        await ensureMarkOwnerCreditFailure(launchOwner);

        await settleScheduledLifecycleClaim({
          db,
          jobId,
          counters,
          row,
          owner: launchOwner,
          outcome: {
            errorMessage: error instanceof Error ? error.message : String(error),
            queueStatus: 'failed',
            failureCode: classification.code,
            incrementAttempt: false,
            nextRetryAt: null,
          },
          attemptCount: row.attempt_count,
          actor: actorLog,
        });
        return;
      }

      const nextAttemptCount = row.attempt_count + 1;
      const terminal =
        classification.class !== 'retryable' || nextAttemptCount >= AUTO_ANALYSIS_MAX_ATTEMPTS;

      await settleClaim(row, launchOwner, {
        status: terminal ? 'failed' : 'queued',
        failureCode: classification.code,
        errorMessage: error instanceof Error ? error.message : String(error),
        incrementAttempt: true,
        nextRetryAt: terminal ? undefined : nextRetryAt(nextAttemptCount),
        attemptCount: nextAttemptCount,
      });
    }
  };

  counters.processed += claim.rows.length;
  const tasks: Promise<void>[] = [];

  for (const row of claim.rows) {
    const finding = findingsById.get(row.finding_id);
    if (!finding) {
      tasks.push(
        settleClaim(row, params.owner, {
          status: 'failed',
          failureCode: 'STATE_GUARD_REJECTED',
          errorMessage: 'Finding missing while processing auto-analysis queue',
        })
      );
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

    // Analysis is bound to the immutable repository ID; a finding without one is refused.
    if (!stillEligible || !finding.provider_repository_id) {
      tasks.push(
        settleClaim(row, params.owner, {
          status: 'completed',
          failureCode: 'SKIPPED_NO_LONGER_ELIGIBLE',
        })
      );
      continue;
    }

    const launchOwner = ownerFromQueueRow(row);
    if (!launchOwner) {
      tasks.push(
        settleClaim(row, params.owner, {
          status: 'failed',
          failureCode: 'MISSING_OWNERSHIP',
        })
      );
      continue;
    }

    tasks.push(launchRow(row, finding, finding.provider_repository_id, launchOwner));
  }

  const results = await Promise.allSettled(tasks);
  const rejected = results.find(result => result.status === 'rejected');
  if (rejected?.status === 'rejected') {
    await releasePendingClaims({
      db,
      rows: claim.rows,
      jobId,
      owner: params.owner,
    });
    throw rejected.reason;
  }

  for (const [ownerKey, owner] of tokenResolvedOwners) {
    if (!tokenBlockedOwners.has(ownerKey)) {
      await clearOwnerTokenFailure(db, owner);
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
    } catch (error) {
      const errorCode = firstBoundedErrorCode(errorChain(error));
      logger.error('Failed processing owner queue message', {
        queue: batch.queue,
        owner_type: owner.type,
        owner_id: owner.id,
        attempts: message.attempts,
        error: 'owner_processing_failed',
        exception_name: sanitizedExceptionName(error),
        ...(errorCode ? { error_code: errorCode } : {}),
      });

      message.retry();
    }
  }
}
