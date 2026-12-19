import { randomUUID } from 'crypto';
import {
  resolveFindingRepository,
  type FindingRepositoryResolution,
} from './repository-identity.js';
import { GitHubEgressRouteError } from './github-egress.js';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { decideAutoAnalysisEligibility } from '@kilocode/worker-utils/security-auto-analysis-policy';
import { UNCONFIRMED_SESSION_REGISTRATION_MESSAGE } from '@kilocode/worker-utils/cloud-agent-next-client';
import {
  claimRowsForOwner,
  clearOwnerActorResolutionFailure,
  getSecurityFindingsByIds,
  markOwnerActorResolutionFailure,
  markOwnerCreditFailure,
  resolveAutoAnalysisActor,
  updateQueueFromPending,
  type ClaimedQueueRow,
  type SecurityFindingRecord,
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
  status: 'queued' | 'running' | 'completed' | 'failed';
  failureCode?: AutoAnalysisFailureCode;
  errorMessage?: string;
  incrementAttempt?: boolean;
  nextRetryAt?: Date | null;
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

function ownerKey(owner: QueueOwner): string {
  return `${owner.type}:${owner.id}`;
}

const statementTimeoutMs = 30_000;
// The worker pool has a single connection and the owner's rows launch concurrently, so a row
// waiting for the connection can wait behind a sibling's statement for almost its full statement
// timeout plus connection setup. Keep the acquire bound above one statement's budget so a slow
// sibling does not fail a row that never ran.
const connectionTimeoutMs = statementTimeoutMs * 2;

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
 * nor records a failure code, matching what reconciliation does for stale pending rows.
 */
async function releasePendingClaims(params: {
  db: WorkerDb;
  rows: readonly ClaimedQueueRow[];
  jobId: string;
  owner: QueueOwner;
}): Promise<void> {
  await Promise.all(
    params.rows.map(async row => {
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
    })
  );
}

async function processOwnerMessage(params: {
  env: CloudflareEnv;
  owner: QueueOwner;
  dispatchId: string;
  ctx?: ExecutionContext;
}): Promise<ProcessCounters> {
  const db = getWorkerDb(params.env.HYPERDRIVE.connectionString, {
    statement_timeout: statementTimeoutMs,
    connectionTimeoutMillis: connectionTimeoutMs,
  });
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

  const releaseClaims = () =>
    releasePendingClaims({
      db,
      rows: claim.rows,
      jobId,
      owner: params.owner,
    });

  // The claim above marked every row `pending`; `claimRowsForOwner` only reads `queued`, so a
  // rejected read here would strand the rows until the 15 minute reconciliation. Release them for
  // this message's retry before rethrowing.
  let servingSecrets: [string, string | undefined];
  let findingsById: Map<string, SecurityFindingRecord>;
  try {
    const secretsPromise: Promise<[string, string | undefined]> = Promise.all([
      readSecurityAutoAnalysisSecret(params.env, 'NEXTAUTH_SECRET', params.ctx),
      params.env.ENVIRONMENT === 'development'
        ? readSecurityAutoAnalysisSecret(params.env, 'CALLBACK_TOKEN_SECRET', params.ctx)
        : undefined,
    ]);
    [servingSecrets, findingsById] = await Promise.all([
      secretsPromise,
      getSecurityFindingsByIds(
        db,
        claim.rows.map(row => row.finding_id)
      ),
    ]);
  } catch (error) {
    await releaseClaims();
    throw error;
  }

  const [nextAuthSecret, callbackTokenSecret] = servingSecrets;

  type LaunchableRow = {
    row: ClaimedQueueRow;
    finding: SecurityFindingRecord;
    launchOwner: QueueOwner;
    providerRepositoryId: string;
  };
  type LaunchableRowWithActor = LaunchableRow & {
    actorResolution: NonNullable<Awaited<ReturnType<typeof resolveAutoAnalysisActor>>>;
  };

  const creditGatedOwners = new Set<string>();
  const ownerCreditFailureWrites = new Map<string, Promise<void>>();
  const markOwnerCreditFailureOnce = (owner: QueueOwner): Promise<void> => {
    const key = ownerKey(owner);
    const existing = ownerCreditFailureWrites.get(key);
    if (existing) return existing;
    const pending = Promise.resolve(markOwnerCreditFailure(db, owner));
    ownerCreditFailureWrites.set(key, pending);
    return pending;
  };

  const settleCreditGatedRow = async (item: {
    row: ClaimedQueueRow;
    owner: QueueOwner;
    actorResolution?: { user: { id: string }; mode: ActorResolutionMode };
  }): Promise<void> => {
    if (
      (await markQueuePendingState({
        db,
        rowId: item.row.id,
        claimToken: item.row.claim_token,
        status: 'queued',
        failureCode: 'INSUFFICIENT_CREDITS',
        nextRetryAt: new Date(Date.now() + 30 * 60 * 1000),
        logContext: {
          jobId,
          owner: item.owner,
          findingId: item.row.finding_id,
          attemptCount: item.row.attempt_count,
          actorUserId: item.actorResolution?.user.id,
          actorResolutionMode: item.actorResolution?.mode,
        },
      })) === 'applied'
    ) {
      counters.requeued += 1;
    }
  };

  const settleLaunchFailure = async (params: {
    row: ClaimedQueueRow;
    catchOwner: QueueOwner;
    error: unknown;
  }): Promise<void> => {
    const { row, catchOwner, error } = params;
    const classification = classifyLaunchException(error);

    if (classification.class === 'credit_gated') {
      creditGatedOwners.add(ownerKey(catchOwner));
      await markOwnerCreditFailureOnce(catchOwner);

      const settlement = await transitionAnalysisStartLifecycle(db, {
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
      logQueueTransition({
        jobId,
        owner: catchOwner,
        findingId: row.finding_id,
        queueId: row.id,
        fromState: settlement.fromState ?? 'pending',
        toState: 'queued',
        failureCode: classification.code,
        attemptCount: settlement.attemptCount ?? row.attempt_count,
        outcome: settlement.transitioned ? 'applied' : 'guard_rejected',
      });

      if (settlement.transitioned) counters.requeued += 1;
      return;
    }

    const nextAttemptCount = row.attempt_count + 1;
    const terminal =
      classification.class !== 'retryable' || nextAttemptCount >= AUTO_ANALYSIS_MAX_ATTEMPTS;

    if (terminal) {
      if (
        (await markQueuePendingState({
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
        })) === 'applied'
      ) {
        counters.failed += 1;
      }
      return;
    }

    if (
      (await markQueuePendingState({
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
      })) === 'applied'
    ) {
      counters.requeued += 1;
    }
  };

  const launchableRows: LaunchableRow[] = [];

  for (const row of claim.rows) {
    counters.processed += 1;

    try {
      const finding = findingsById.get(row.finding_id);
      if (!finding) {
        if (
          (await markQueuePendingState({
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
          })) === 'applied'
        ) {
          counters.failed += 1;
        }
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
        if (
          (await markQueuePendingState({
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
          })) === 'applied'
        ) {
          counters.skipped += 1;
        }
        continue;
      }

      // Analysis is bound to the immutable repository ID; a finding without one is refused.
      if (!finding.provider_repository_id) {
        if (
          (await markQueuePendingState({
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
          })) === 'applied'
        ) {
          counters.skipped += 1;
        }
        continue;
      }

      const launchOwner = ownerFromQueueRow(row);
      if (!launchOwner) {
        if (
          (await markQueuePendingState({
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
          })) === 'applied'
        ) {
          counters.failed += 1;
        }
        continue;
      }

      launchableRows.push({
        row,
        finding,
        launchOwner,
        providerRepositoryId: finding.provider_repository_id,
      });
    } catch (error) {
      try {
        await settleLaunchFailure({
          row,
          catchOwner: ownerFromQueueRow(row) ?? params.owner,
          error,
        });
      } catch (settlementError) {
        await releaseClaims();
        throw settlementError;
      }
    }
  }

  const ownerGroups = new Map<string, { owner: QueueOwner; rows: LaunchableRow[] }>();
  for (const item of launchableRows) {
    const key = ownerKey(item.launchOwner);
    const existing = ownerGroups.get(key);
    if (existing) {
      existing.rows.push(item);
    } else {
      ownerGroups.set(key, { owner: item.launchOwner, rows: [item] });
    }
  }

  const pendingLaunches: LaunchableRowWithActor[] = [];
  for (const group of ownerGroups.values()) {
    try {
      const actorResolution = await resolveAutoAnalysisActor(db, group.owner);

      if (!actorResolution) {
        await markOwnerActorResolutionFailure(db, group.owner);
        const retryAt = new Date(Date.now() + 30 * 60 * 1000);
        for (const item of group.rows) {
          if (
            (await markQueuePendingState({
              db,
              rowId: item.row.id,
              claimToken: item.row.claim_token,
              status: 'queued',
              failureCode: 'ACTOR_RESOLUTION_FAILED',
              nextRetryAt: retryAt,
              logContext: {
                jobId,
                owner: group.owner,
                findingId: item.row.finding_id,
                attemptCount: item.row.attempt_count,
              },
            })) === 'applied'
          ) {
            counters.requeued += 1;
          }
        }
        continue;
      }

      await clearOwnerActorResolutionFailure(db, group.owner);
      for (const item of group.rows) {
        pendingLaunches.push({ ...item, actorResolution });
      }
    } catch (error) {
      try {
        for (const item of group.rows) {
          await settleLaunchFailure({
            row: item.row,
            catchOwner: item.launchOwner,
            error,
          });
        }
      } catch (settlementError) {
        await releaseClaims();
        throw settlementError;
      }
    }
  }

  const processLaunchableRow = async (item: LaunchableRowWithActor): Promise<void> => {
    const { row, finding, launchOwner, actorResolution, providerRepositoryId } = item;

    try {
      if (creditGatedOwners.has(ownerKey(launchOwner))) {
        await settleCreditGatedRow({ row, owner: launchOwner, actorResolution });
        return;
      }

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
          if (
            (await markQueuePendingState({
              db,
              rowId: row.id,
              claimToken: row.claim_token,
              status: terminal ? 'failed' : 'queued',
              failureCode: 'TEMP_TOKEN_FAILURE',
              errorMessage: error.message,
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
            })) === 'applied'
          ) {
            if (terminal) {
              counters.failed += 1;
            } else {
              counters.requeued += 1;
            }
          }
          return;
        }
        if (
          (await markQueuePendingState({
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
          })) === 'applied'
        ) {
          counters.requeued += 1;
        }
        return;
      }

      if (repository.status === 'token_unavailable') {
        const nextAttemptCount = row.attempt_count + 1;
        const terminal = nextAttemptCount >= AUTO_ANALYSIS_MAX_ATTEMPTS;
        if (
          (await markQueuePendingState({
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
          })) === 'applied'
        ) {
          if (terminal) {
            counters.failed += 1;
          } else {
            counters.requeued += 1;
          }
        }
        return;
      }
      if (repository.status === 'missing') {
        if (
          (await markQueuePendingState({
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
          })) === 'applied'
        ) {
          counters.skipped += 1;
        }
        return;
      }

      if (creditGatedOwners.has(ownerKey(launchOwner))) {
        await settleCreditGatedRow({ row, owner: launchOwner, actorResolution });
        return;
      }

      const models = resolveSecurityAgentModels(claim.config);
      const startResult = await startSecurityAnalysis({
        db,
        env: params.env,
        ctx: params.ctx,
        findingId: finding.id,
        actorUser: actorResolution.user,
        githubToken: repository.token,
        githubRepo: repository.fullName,
        triageModel: models.triageModel,
        analysisModel: models.analysisModel,
        analysisMode: claim.config.analysis_mode,
        nextAuthSecret,
        callbackTokenSecret,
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
        const settle = () =>
          transitionAnalysisStartLifecycle(db, {
            claim: {
              source: 'scheduled',
              findingId: row.finding_id,
              queueRowId: row.id,
              claimToken: row.claim_token,
            },
            outcome: {
              type: 'start-failed',
              errorMessage: UNCONFIRMED_SESSION_REGISTRATION_MESSAGE,
              queueStatus: 'failed',
              failureCode: 'START_CALL_AMBIGUOUS',
              incrementAttempt: true,
              nextRetryAt: null,
            },
          });
        try {
          const settlement = await settle().catch(settle);
          logQueueTransition({
            jobId,
            owner: launchOwner,
            findingId: row.finding_id,
            queueId: row.id,
            fromState: settlement.fromState ?? 'pending',
            toState: 'failed',
            failureCode: 'START_CALL_AMBIGUOUS',
            attemptCount: settlement.attemptCount ?? row.attempt_count,
            actorUserId: actorResolution.user.id,
            actorResolutionMode: actorResolution.mode,
            outcome: settlement.transitioned ? 'applied' : 'guard_rejected',
          });
          if (settlement.transitioned) counters.failed += 1;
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
        if (
          (await markQueuePendingState({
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
          })) === 'applied'
        ) {
          counters.skipped += 1;
        }
        return;
      }

      const nextAttemptCount = row.attempt_count + 1;
      const isRetryable = classification.class === 'retryable';
      const terminal = !isRetryable || nextAttemptCount >= AUTO_ANALYSIS_MAX_ATTEMPTS;
      const retryAt = terminal ? null : nextRetryAt(nextAttemptCount);

      if (startResult.failureNeedsLifecycleTransition) {
        const settlement = await transitionAnalysisStartLifecycle(db, {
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
        logQueueTransition({
          jobId,
          owner: launchOwner,
          findingId: row.finding_id,
          queueId: row.id,
          fromState: settlement.fromState ?? 'pending',
          toState: terminal ? 'failed' : 'queued',
          failureCode: classification.code,
          attemptCount: settlement.attemptCount ?? nextAttemptCount,
          actorUserId: actorResolution.user.id,
          actorResolutionMode: actorResolution.mode,
          outcome: settlement.transitioned ? 'applied' : 'guard_rejected',
        });
        if (settlement.transitioned) {
          if (terminal) {
            counters.failed += 1;
          } else {
            counters.requeued += 1;
          }
        }
      } else if (terminal) {
        if (
          (await markQueuePendingState({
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
          })) === 'applied'
        ) {
          counters.failed += 1;
        }
      } else {
        if (
          (await markQueuePendingState({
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
          })) === 'applied'
        ) {
          counters.requeued += 1;
        }
      }
    } catch (error) {
      await settleLaunchFailure({
        row,
        catchOwner: ownerFromQueueRow(row) ?? params.owner,
        error,
      });
    }
  };

  const launchResults = await Promise.allSettled(
    pendingLaunches.map(item => processLaunchableRow(item))
  );
  for (const result of launchResults) {
    if (result.status === 'rejected') {
      await releaseClaims();
      throw result.reason;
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
